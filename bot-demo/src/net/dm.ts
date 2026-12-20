// Private messages between friends (SOCIAL.md §4.5 and §6.1-§6.3), without a screen.
//
// DmThread is one thread, dm/{lo}/{hi}: its newest messages while somebody looks, older ones on
// request, and sending, with the same states and limits as the lobby chat (rate.ts). Only friends
// write; when a friendship ends, the thread stays readable and writing stops.
//
// DmHeads follows the head of every friend's thread, for the unread marks. They are kept on the
// device (`lastRead`), so another device knows nothing of them: a thread is unread while its newest
// message is the friend's and is newer than the last one read here. Nobody else on this device
// changes them meanwhile: one tab of a browser is online at a time (tabLock.ts).

import type { Uid } from '../game/actions/types';
import type { OnlineContext } from '../main';
import { LOADING, watchMissing, type Missing } from './account';
import { configOf } from './config';
import { isUid } from './contract';
import type { PageFriends } from './friends';
import { Listeners } from './listeners';
import { MessageWindow, Outgoing, messageAt, type Older, type Sending } from './messages';
import { allowanceOf, dayUsedText, rateLimitsOf, ratesOf, type ActResult } from './rate';
import {
  RINGS,
  dmHeadPath,
  dmMessagesPath,
  dmUpdate,
  type Rings,
  type ThreadHead,
  type ThreadMessage,
} from './social-contract';
import { browserStore, memoryStore, type KeyValueStore } from './store';

/** So many of the newest messages are kept up to date while a thread is open. */
export const DM_WINDOW = 30;
/** So many older ones come with each loadMore(). */
export const DM_PAGE = 30;

/** The day's limit is looked at again this often: a new day may have begun. */
const LOOK_AGAIN_MS = 15_000;
const NOT_FRIENDS: Missing = { what: 'closed', text: 'You can only message friends', route: null };

export type DmReading = 'loading' | 'open' | 'failed';

export interface DmView {
  readonly reading: DmReading;
  /** Oldest first. */
  readonly messages: readonly ThreadMessage[];
  readonly older: Older;
  /** What stops this player from writing here, in its own words; null when it may. */
  readonly missing: Missing | null;
  /** Longest message, in UTF-16 units. */
  readonly maxLen: number;
  readonly sending: Sending | null;
}

/** The thread with one friend. */
export class DmThread {
  private readonly offs: Array<() => void> = [];
  private readonly listeners = new Listeners('a private thread');
  private readonly releaseFriends: () => void;
  private readonly window: MessageWindow<ThreadMessage>;
  private readonly outgoing: Outgoing;
  private gate: Missing | null = LOADING;
  private followingRates = false;
  private disposed = false;

  constructor(
    private readonly ctx: OnlineContext,
    readonly friend: Uid,
    private readonly friends: PageFriends,
    private readonly rings: Rings = RINGS,
  ) {
    if (!isUid(friend) || friend === ctx.uid) throw new Error('dm: a thread is with another player');
    this.window = new MessageWindow<ThreadMessage>(ctx.client, {
      path: dmMessagesPath(ctx.uid, friend), size: rings.dm, window: DM_WINDOW, page: DM_PAGE,
    }, () => this.changed());
    this.outgoing = new Outgoing(ctx, () => this.changed());
    this.releaseFriends = friends.hold();
    this.offs.push(
      friends.subscribe(() => this.changed()),
      configOf(ctx.client).subscribe(() => this.changed()),
      watchMissing(ctx, 'dm', (missing) => {
        this.gate = missing;
        this.changed();
      }),
    );
    const timer = setInterval(() => this.changed(), LOOK_AGAIN_MS);
    this.offs.push(() => clearInterval(timer));
  }

  /** Calls `listener` whenever the view may have changed. Returns the function that stops it. */
  subscribe(listener: () => void): () => void {
    return this.listeners.add(listener);
  }

  get view(): DmView {
    const { messages, older, failed } = this.window;
    return {
      reading: failed ? 'failed' : messages === null ? 'loading' : 'open',
      messages: (messages ?? []).filter((message) => !this.outgoing.holds(message)),
      older,
      missing: this.missing(),
      maxLen: configOf(this.ctx.client).value.limits.dmMaxLen ?? 0,
      sending: this.outgoing.sending,
    };
  }

  /** Ends everything. A message that still waits is called off. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.listeners.clear();
    this.cancel();
    this.window.follow(false);
    for (const off of this.offs.splice(0)) off();
    this.releaseFriends();
  }

  private changed(): void {
    if (this.disposed) return;
    if (!this.gate && !this.followingRates) {
      // The day's limit, once nothing else is in the way: guests never need the rows.
      this.followingRates = true;
      this.offs.push(ratesOf(this.ctx).subscribe(() => this.changed()));
    }
    this.listeners.tell();
  }

  private missing(): Missing | null {
    if (this.friends.view.reading === 'loading') return LOADING;
    if (this.gate) return this.gate;
    if (this.friends.relation(this.friend) !== 'friend') return NOT_FRIENDS;
    const now = this.ctx.serverNow();
    const limits = rateLimitsOf(configOf(this.ctx.client).value, 'dm');
    const allowance = limits && allowanceOf(ratesOf(this.ctx).rows?.dm, limits, now);
    if (!limits || !allowance || allowance.left > 0) return null;
    return { what: 'limit', text: dayUsedText('dm', limits, allowance, now), route: null };
  }

  // ── Reading ──

  /** True while the messages are worth their download: somebody is looking. */
  follow(on: boolean): void {
    if (this.disposed) return;
    this.window.follow(on);
    this.changed();
  }

  /** Tries again after `failed`. */
  retry(): void {
    this.window.retry();
    this.changed();
  }

  /** Loads the messages before the oldest one here. */
  loadMore(): Promise<void> {
    return this.window.loadMore();
  }

  // ── Writing ──

  /**
   * Sends one message: text that isMessageText() accepts, with the limit `maxLen`. One at a time;
   * `sending` shows it until the server has taken it or nothing came of it. Never rejects. A refusal
   * that nothing explains says "Couldn't send", also when the friend has just blocked this player:
   * after that the friendship is over, and `missing` says only that messages are for friends.
   */
  async send(text: string): Promise<ActResult> {
    const missing = this.missing();
    if (missing) return { ok: false, why: 'gate', text: missing.text };
    const { client, uid: me } = this.ctx;
    const { get, ref } = client.sdk.database;
    return this.outgoing.send<ThreadHead>({
      kind: 'dm',
      gate: () => this.gate?.text ?? null,
      message: {
        text,
        head: async () => (await get(ref(client.db, dmHeadPath(me, this.friend)))).val() as ThreadHead | null,
        read: (s) => messageAt<ThreadMessage>(client, dmMessagesPath(me, this.friend), s),
      },
      build: ({ rates, day, head }, ts) => dmUpdate({ by: me, rates, day, to: this.friend, t: text, head }, ts, this.rings),
    });
  }

  /** Calls off a message that waits. One that is under way can't be taken back. */
  cancel(): void {
    this.outgoing.cancel();
  }
}

// ── Unread ────────────────────────────────────────────────────────────────────

export const READ_STORE_PREFIX = 'scape.dm.read.v1.';
/** The device keeps the marks of so many threads. */
const READ_KEPT = 300;
const pageStore = memoryStore();

/**
 * The head of each friend's thread, and what this device has read of it. One listener per friend:
 * a head changes only when somebody writes in that thread.
 */
export class DmHeads {
  private readonly heads = new Map<Uid, { readonly off: () => void; head: ThreadHead | null | undefined }>();
  private readonly listeners = new Listeners('the unread messages');
  private readonly offs: Array<() => void> = [];
  private readonly releaseFriends: () => void;
  private lastRead: Record<string, number>;
  private disposed = false;

  constructor(
    private readonly ctx: OnlineContext,
    private readonly friends: PageFriends,
    private readonly store: KeyValueStore | null = browserStore() ?? pageStore,
  ) {
    this.lastRead = this.readMarks();
    this.releaseFriends = friends.hold();
    this.offs.push(friends.subscribe(() => this.sync()));
    this.sync();
  }

  /** The friend's messages that this device hasn't shown yet: at most the number of messages since the last one read here. */
  unread(friend: Uid): number {
    const head = this.heads.get(friend)?.head;
    if (!head || head.by === this.ctx.uid) return 0;
    return Math.max(0, head.s - (this.lastRead[friend] ?? 0));
  }

  /** Of all friends together. */
  total(): number {
    return this.friends.view.friends.reduce((sum, { uid }) => sum + this.unread(uid), 0);
  }

  /** Everything up to message s of the thread with `friend` has been on screen. */
  markRead(friend: Uid, s: number): void {
    const { [friend]: read = 0, ...others } = this.lastRead;
    if (!Number.isSafeInteger(s) || read >= s) return;
    // The newest marks last, so that the oldest go first.
    this.lastRead = { ...Object.fromEntries(Object.entries(others).slice(-(READ_KEPT - 1))), [friend]: s };
    try {
      this.store?.setItem(this.key(), JSON.stringify(this.lastRead));
    } catch {
      // full or blocked: it holds for this page
    }
    this.listeners.tell();
  }

  subscribe(listener: () => void): () => void {
    return this.listeners.add(listener);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const off of this.offs.splice(0)) off();
    for (const { off } of this.heads.values()) off();
    this.heads.clear();
    this.listeners.clear();
    this.releaseFriends();
  }

  private key(): string {
    return `${READ_STORE_PREFIX}${this.ctx.uid}`;
  }

  private readMarks(): Record<string, number> {
    try {
      const raw: unknown = JSON.parse(this.store?.getItem(this.key()) ?? '{}');
      if (raw === null || typeof raw !== 'object') return {};
      return Object.fromEntries(Object.entries(raw).filter(([uid, s]) => isUid(uid) && Number.isSafeInteger(s)));
    } catch {
      return {}; // not ours, or storage is blocked
    }
  }

  /** One listener for each friend of now. */
  private sync(): void {
    if (this.disposed) return;
    const wanted = new Set(this.friends.view.friends.map(({ uid }) => uid));
    let moved = false;
    for (const [uid, { off }] of this.heads) {
      if (wanted.has(uid)) continue;
      off();
      this.heads.delete(uid);
      moved = true;
    }
    const { onValue, ref } = this.ctx.client.sdk.database;
    for (const uid of wanted) {
      if (this.heads.has(uid)) continue;
      const entry: { off: () => void; head: ThreadHead | null | undefined } = { off: () => {}, head: undefined };
      this.heads.set(uid, entry);
      entry.off = onValue(ref(this.ctx.client.db, dmHeadPath(this.ctx.uid, uid)), (snap) => {
        entry.head = snap.val() as ThreadHead | null;
        // Whoever wrote last has read what came before, on whichever device.
        if (entry.head?.by === this.ctx.uid) this.markRead(uid, entry.head.s);
        this.listeners.tell();
      }, (error) => {
        console.warn('[scape] dm: the newest message of a thread could not be read:', error);
      });
      moved = true;
    }
    if (moved) this.listeners.tell();
  }
}
