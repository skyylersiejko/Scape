// Private messages between friends (SOCIAL.md §4.5 and §6.1-§6.3), without a screen.
//
// DmThread is one thread, dm/{lo}/{hi}: its newest messages while somebody looks, older ones on
// request, and sending, with the same states and limits as the lobby chat (rate.ts). Only friends
// write; when a friendship ends, the thread stays readable and writing stops.
//
// DmHeads follows the head of every friend's thread, for the unread marks. They are kept on the
// device (`lastRead`), so another device knows nothing of them: a thread is unread while its newest
// message is the friend's and is newer than the last one read here.
//
// A message is known by its number s, never by its slot: the slots are used again.

import type { Uid } from '../game/actions/types';
import type { OnlineContext } from '../main';
import { browserStore, memoryStore, type KeyValueStore } from '../match/online/storage';
import { watchMissing, type Missing } from './account';
import { configOf } from './config';
import { isUid } from './contract';
import type { PageFriends } from './friends';
import { allowanceOf, dayUsedText, limitedAct, rateLimitsOf, ratesOf, type ActResult, type Wait } from './rate';
import {
  RINGS,
  dmHeadPath,
  dmMessagesPath,
  dmUpdate,
  ringMessages,
  type Rings,
  type ThreadHead,
  type ThreadMessage,
} from './social-contract';

/** So many of the newest messages are kept up to date while a thread is open. */
export const DM_WINDOW = 30;
/** So many older ones come with each loadMore(). */
export const DM_PAGE = 30;

/** The day's limit is looked at again this often: a new day may have begun. */
const LOOK_AGAIN_MS = 15_000;
const LOADING: Missing = { what: 'loading', text: 'One moment…', route: null };
const NOT_FRIENDS: Missing = { what: 'closed', text: 'You can only message friends', route: null };

export type DmReading = 'loading' | 'open' | 'failed';

export interface DmView {
  readonly reading: DmReading;
  /** Oldest first. */
  readonly messages: readonly ThreadMessage[];
  /** Whether loadMore() has something to load. */
  readonly older: 'none' | 'some' | 'loading' | 'failed';
  /** What stops this player from writing here, in its own words; null when it may. */
  readonly missing: Missing | null;
  /** Longest message, in UTF-16 units. */
  readonly maxLen: number;
  /** The message that is on its way, and what it waits for. */
  readonly sending: { readonly text: string; readonly wait: Wait | null } | null;
}

/** The thread with one friend. */
export class DmThread {
  private readonly offs: Array<() => void> = [];
  private readonly listeners = new Set<() => void>();
  private readonly releaseFriends: () => void;
  private followingRates = false;
  private disposed = false;

  // Reading
  private following = false;
  private endQuery: (() => void) | null = null;
  /** The query has started and not answered yet. */
  private fresh = false;
  private failed = false;
  private live: ThreadMessage[] | null = null;
  /** What comes before `live`: loaded on request, or pushed out of the window by newer ones. */
  private older: ThreadMessage[] = [];
  private loadingOlder: 'loading' | 'failed' | null = null;
  private reachedOldest = false;

  // Writing
  private gate: Missing | null = LOADING;
  private sending: DmView['sending'] = null;
  private stopSending: AbortController | null = null;
  /** The number of the player's own message while the server has not taken it. */
  private unconfirmed: number | null = null;

  constructor(
    private readonly ctx: OnlineContext,
    readonly friend: Uid,
    private readonly friends: PageFriends,
    private readonly rings: Rings = RINGS,
  ) {
    if (!isUid(friend) || friend === ctx.uid) throw new Error('dm: a thread is with another player');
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
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  get view(): DmView {
    const live = this.live ?? [];
    const known = [...this.older, ...live];
    const mayBeMore = live.length === DM_WINDOW && !this.reachedOldest && known[0].s > 1;
    const me = this.ctx.uid;
    return {
      reading: this.failed ? 'failed' : this.live === null ? 'loading' : 'open',
      messages: known.filter(({ s, by }) => !(s === this.unconfirmed && by === me)),
      older: mayBeMore ? this.loadingOlder ?? 'some' : 'none',
      missing: this.missing(),
      maxLen: configOf(this.ctx.client).value.limits.dmMaxLen ?? 0,
      sending: this.sending,
    };
  }

  /** Ends everything. A message that still waits is called off. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.listeners.clear();
    this.cancel();
    this.end();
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
    for (const listener of [...this.listeners]) listener();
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
    if (this.following === on) return;
    this.following = on;
    this.sync();
  }

  /** Tries again after `failed`. */
  retry(): void {
    this.failed = false;
    this.sync();
  }

  private sync(): void {
    if (this.disposed) return;
    if (!this.following) this.end();
    else if (!this.endQuery && !this.failed) this.start();
    this.changed();
  }

  private start(): void {
    const { client, uid } = this.ctx;
    const { limitToLast, onValue, orderByChild, query, ref } = client.sdk.database;
    this.fresh = true;
    this.endQuery = onValue(query(ref(client.db, dmMessagesPath(uid, this.friend)), orderByChild('s'), limitToLast(DM_WINDOW)),
      (snap) => this.heard(ringMessages<ThreadMessage>(snap.val())),
      (error) => {
        console.warn('[scape] dm: the messages could not be loaded:', error);
        this.end();
        this.failed = true;
        this.changed();
      });
  }

  private end(): void {
    this.endQuery?.();
    this.endQuery = null;
    this.fresh = false;
  }

  /** The window as it is now. A message that has left it was pushed out by newer ones. */
  private heard(window: ThreadMessage[]): void {
    const first = window[0]?.s ?? 0;
    // After a break nobody knows what has happened above the window, and a window that isn't full holds all there is.
    const keep = !this.fresh && window.length === DM_WINDOW;
    this.older = keep ? [...this.older, ...this.live ?? []].filter(({ s }) => s < first).slice(-this.rings.dm) : [];
    if (this.older.length === 0) this.reachedOldest = false;
    if (this.fresh) this.loadingOlder = null;
    this.live = window;
    this.fresh = false;
    this.changed();
  }

  private firstKnown(): number | undefined {
    return (this.older[0] ?? this.live?.[0])?.s;
  }

  /** Loads the messages before the oldest one here. */
  async loadMore(): Promise<void> {
    const first = this.firstKnown();
    if (first === undefined || this.loadingOlder === 'loading') return;
    this.loadingOlder = 'loading';
    this.changed();
    const { client, uid } = this.ctx;
    const { endAt, get, limitToLast, orderByChild, query, ref } = client.sdk.database;
    try {
      const snap = await get(query(ref(client.db, dmMessagesPath(uid, this.friend)), orderByChild('s'), endAt(first - 1), limitToLast(DM_PAGE)));
      const found = ringMessages<ThreadMessage>(snap.val());
      const start = this.firstKnown();
      if (start !== undefined && start <= first) { // otherwise the list has begun anew meanwhile
        this.older = [...found.filter(({ s }) => s < start), ...this.older];
        this.reachedOldest = found.length < DM_PAGE;
      }
      this.loadingOlder = null;
    } catch (error) {
      console.warn('[scape] dm: older messages could not be loaded:', error);
      this.loadingOlder = 'failed';
    }
    this.changed();
  }

  // ── Writing ──

  /**
   * Sends one message: text that isMessageText() accepts, with the limit `maxLen`. One at a time;
   * `sending` shows it until the server has taken it or nothing came of it. Never rejects. A refusal
   * that nothing explains says "Couldn't send", also when the friend has just blocked this player:
   * after that the friendship is over, and `missing` says only that messages are for friends.
   */
  async send(text: string): Promise<ActResult> {
    if (this.sending) return { ok: false, why: 'cancelled', text: '' };
    const missing = this.missing();
    if (missing) return { ok: false, why: 'gate', text: missing.text };
    const { client, uid: me } = this.ctx;
    const { equalTo, get, limitToLast, orderByChild, query, ref } = client.sdk.database;
    this.sending = { text, wait: null };
    this.stopSending = new AbortController();
    this.changed();
    const result = await limitedAct<ThreadHead>(this.ctx, {
      kind: 'dm',
      signal: this.stopSending.signal,
      gate: () => this.gate?.text ?? null,
      onWait: (wait) => {
        this.sending = { text, wait };
        this.changed();
      },
      message: {
        text,
        head: async () => (await get(ref(client.db, dmHeadPath(me, this.friend)))).val() as ThreadHead | null,
        read: async (s) => ringMessages<ThreadMessage>(
          (await get(query(ref(client.db, dmMessagesPath(me, this.friend)), orderByChild('s'), equalTo(s), limitToLast(1)))).val())[0] ?? null,
      },
      build: ({ rates, day, head }, ts) => {
        this.unconfirmed = (head?.s ?? 0) + 1;
        return dmUpdate({ by: me, rates, day, to: this.friend, t: text, head }, ts, this.rings);
      },
    });
    this.sending = null;
    this.stopSending = null;
    this.unconfirmed = null;
    this.changed();
    return result;
  }

  /** Calls off a message that waits. One that is under way can't be taken back. */
  cancel(): void {
    this.stopSending?.abort();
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
  private readonly listeners = new Set<() => void>();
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
    if (typeof window !== 'undefined') {
      // Another tab of this browser has read a thread.
      const heard = (event: StorageEvent) => {
        if (event.key !== this.key()) return;
        this.lastRead = this.readMarks();
        this.changed();
      };
      window.addEventListener('storage', heard);
      this.offs.push(() => window.removeEventListener('storage', heard));
    }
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
    if (!Number.isSafeInteger(s) || (this.lastRead[friend] ?? 0) >= s) return;
    const marks = this.readMarks(); // what other tabs marked counts too
    for (const [uid, at] of Object.entries(this.lastRead)) marks[uid] = Math.max(marks[uid] ?? 0, at);
    const read = Math.max(marks[friend] ?? 0, s);
    delete marks[friend];
    // The newest marks last, so that the oldest go first.
    this.lastRead = { ...Object.fromEntries(Object.entries(marks).slice(-(READ_KEPT - 1))), [friend]: read };
    try {
      this.store?.setItem(this.key(), JSON.stringify(this.lastRead));
    } catch {
      // full or blocked: it holds for this page
    }
    this.changed();
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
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
        this.changed();
      }, (error) => {
        console.warn('[scape] dm: the newest message of a thread could not be read:', error);
      });
      moved = true;
    }
    if (moved) this.changed();
  }

  private changed(): void {
    if (this.disposed) return;
    for (const listener of [...this.listeners]) listener();
  }
}
