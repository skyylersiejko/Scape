// Private messages (SOCIAL.md §4.5 and §6.1-§6.3), without a screen.
//
// DmThread is one thread, dm/{lo}/{hi}, with a friend or with another player who has an account:
// its newest messages while somebody looks, older ones on request, and sending, with the same states
// and limits as the lobby chat (rate.ts). Between players who aren't friends every message also
// writes both rows of the chat list, dml, and the first one of a new chat counts against the day's
// new chats. Who blocked whom is never said: a refusal that nothing explains is "Couldn't send".
//
// DmHeads follows the head of every friend's thread and the player's list of its other chats, for
// the unread marks. They are kept on the device (`lastRead`), so another device knows nothing of
// them: a thread is unread while its newest message is the other one's and is newer than the last
// one read here. Nobody else on this device changes them meanwhile: one tab of a browser is online
// at a time (tabLock.ts).

import type { Uid } from '../game/actions/types';
import type { OnlineContext } from '../main';
import { LOADING, accountOf, watchMissing, type Missing } from './account';
import { configOf } from './config';
import { isUid, isUsername, profilePath, usernameKey, usernamePath } from './contract';
import type { FirebaseClient } from './firebase';
import type { PageFriends } from './friends';
import { Listeners } from './listeners';
import { MessageWindow, Outgoing, messageAt, type Older, type Sending } from './messages';
import { allowanceOf, dayUsedText, rateLimitsOf, ratesOf, type ActResult, type RateLimits } from './rate';
import { isCount, isObject } from './rows';
import {
  RINGS,
  dmFirstUpdate,
  dmHeadPath,
  dmListPath,
  dmListRowPath,
  dmListedUpdate,
  dmMessagesPath,
  dmUpdate,
  type DmListRow,
  type RateKind,
  type RateRow,
  type Rings,
  type ThreadHead,
  type ThreadMessage,
} from './social-contract';
import { browserStore, memoryStore, type KeyValueStore } from './store';

/** So many of the newest messages are kept up to date while a thread is open. */
export const DM_WINDOW = 30;
/** So many older ones come with each loadMore(). */
export const DM_PAGE = 30;
/** The newest chats with players who aren't friends that the page follows (SOCIAL.md §6.3). */
export const DM_LIST_WINDOW = 20;

/** The day's limit is looked at again this often: a new day may have begun. */
const LOOK_AGAIN_MS = 15_000;
const BLOCKED: Missing = { what: 'closed', text: 'Unblock this player to write to them', route: { name: 'friends' } };
const ONLY_FRIENDS: Missing = { what: 'closed', text: 'You write only to friends now. Change it in your profile', route: { name: 'profile' } };
const NO_ACCOUNT: Missing = { what: 'closed', text: "This player can't get messages", route: null };
const NEW_CLOSED: Missing = { what: 'closed', text: 'New chats are unavailable right now', route: null };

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

/** The thread with one other player, a friend or not. */
export class DmThread {
  private readonly offs: Array<() => void> = [];
  private readonly listeners = new Listeners('a private thread');
  private readonly releaseFriends: () => void;
  private readonly window: MessageWindow<ThreadMessage>;
  private readonly outgoing: Outgoing;
  private gate: Missing | null = LOADING;
  private followingRates = false;
  /** Whether this player's own list has the chat (dml/{me}/{other}); undefined until read. */
  private listed: boolean | undefined;
  /** The other one's username, exactly as its profile has it; null when it has none. */
  private otherName: string | null | undefined;
  private disposed = false;

  constructor(
    private readonly ctx: OnlineContext,
    readonly other: Uid,
    private readonly friends: PageFriends,
    private readonly rings: Rings = RINGS,
  ) {
    if (!isUid(other) || other === ctx.uid) throw new Error('dm: a thread is with another player');
    this.window = new MessageWindow<ThreadMessage>(ctx.client, {
      path: dmMessagesPath(ctx.uid, other), size: rings.dm, window: DM_WINDOW, page: DM_PAGE,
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
    this.readChat();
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

  /** The other one's username as its profile has it, once read; null when it has none. */
  get name(): string | null {
    return this.otherName ?? null;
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

  /** The own row of the list, which says which update a message needs, and the other one's name. */
  private readChat(): void {
    const { client, uid: me } = this.ctx;
    const { get, onValue, ref } = client.sdk.database;
    this.offs.push(onValue(ref(client.db, dmListRowPath(me, this.other)), (snap) => {
      this.listed = snap.val() !== null;
      this.changed();
    }, (error) => {
      // A first message with a stamp it may not need still goes out.
      console.warn('[scape] dm: the list of chats could not be read:', error);
      this.listed = false;
      this.changed();
    }));
    get(ref(client.db, `${profilePath(this.other)}/n`)).then((snap) => {
      const n: unknown = snap.val();
      this.otherName = typeof n === 'string' ? n : null;
      this.changed();
    }, (error: unknown) => {
      console.warn("[scape] dm: the other player's name could not be read:", error);
      this.otherName = null;
      this.changed();
    });
  }

  private missing(): Missing | null {
    if (this.friends.view.reading === 'loading') return LOADING;
    if (this.gate) return this.gate;
    const relation = this.friends.relation(this.other);
    if (relation === 'blocked') return BLOCKED;
    const now = this.ctx.serverNow();
    const config = configOf(this.ctx.client).value;
    const rows = ratesOf(this.ctx).rows;
    if (relation !== 'friend') {
      if (this.friends.view.onlyFriends) return ONLY_FRIENDS;
      if (this.listed === undefined || this.otherName === undefined) return LOADING;
      if (this.otherName === null) return NO_ACCOUNT;
      if (!this.listed) {
        const limits = rateLimitsOf(config, 'dmn');
        if (!limits) return NEW_CLOSED;
        const used = usedUp('dmn', limits, rows?.dmn, now);
        if (used) return { what: 'limit', text: used, route: null };
      }
    }
    const limits = rateLimitsOf(config, 'dm');
    const used = limits && usedUp('dm', limits, rows?.dm, now);
    return used ? { what: 'limit', text: used, route: null } : null;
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
   * that nothing explains says "Couldn't send": the other one may have blocked this player, or
   * write only to friends.
   */
  async send(text: string): Promise<ActResult> {
    const missing = this.missing();
    if (missing) return { ok: false, why: 'gate', text: missing.text };
    const { client, uid: me } = this.ctx;
    const { get, ref } = client.sdk.database;
    return this.outgoing.send<ThreadHead>({
      kind: 'dm',
      gate: () => this.missing()?.text ?? null,
      message: {
        text,
        head: async () => (await get(ref(client.db, dmHeadPath(me, this.other)))).val() as ThreadHead | null,
        read: (s) => messageAt<ThreadMessage>(client, dmMessagesPath(me, this.other), s),
      },
      // Asked again for every try: a friendship or the list may have changed in between.
      build: ({ rates, day, head }, ts) => {
        const p = { by: me, rates, day, to: this.other, t: text, head };
        if (this.friends.relation(this.other) === 'friend') return dmUpdate(p, ts, this.rings);
        const chat = { ...p, n: accountOf(this.ctx).state.username ?? '', toName: this.otherName ?? '' };
        return (this.listed ? dmListedUpdate : dmFirstUpdate)(chat, ts, this.rings);
      },
    });
  }

  /** Calls off a message that waits. One that is under way can't be taken back. */
  cancel(): void {
    this.outgoing.cancel();
  }
}

/** "You've used up today's …" while none of `kind` are left, else null. */
function usedUp(kind: RateKind, limits: RateLimits, row: RateRow | undefined, now: number): string | null {
  const allowance = allowanceOf(row, limits, now);
  return allowance.left > 0 ? null : dayUsedText(kind, limits, allowance, now);
}

// ── Unread ────────────────────────────────────────────────────────────────────

/** A chat with a player who isn't a friend, as the player's own list has it (dml/{me}/{uid}). */
export interface DmChat extends DmListRow {
  readonly uid: Uid;
}

export const READ_STORE_PREFIX = 'scape.dm.read.v1.';
/** The device keeps the marks of so many threads. */
const READ_KEPT = 300;
const pageStore = memoryStore();

/**
 * The head of each friend's thread and the newest chats with other players, and what this device
 * has read of them. One listener per friend, because a head changes only when somebody writes in
 * that thread, and one for the list.
 */
export class DmHeads {
  private readonly heads = new Map<Uid, { readonly off: () => void; head: ThreadHead | null | undefined }>();
  private readonly listeners = new Listeners('the unread messages');
  private readonly offs: Array<() => void> = [];
  private readonly releaseFriends: () => void;
  private lastRead: Record<string, number>;
  /** dml/{me}, newest first; null while it isn't followed. */
  private list: DmChat[] | null = null;
  private offList: (() => void) | null = null;
  private disposed = false;

  constructor(
    private readonly ctx: OnlineContext,
    private readonly friends: PageFriends,
    private readonly store: KeyValueStore | null = browserStore() ?? pageStore,
  ) {
    this.lastRead = this.readMarks();
    this.releaseFriends = friends.hold();
    const account = accountOf(ctx);
    this.offs.push(friends.subscribe(() => this.sync()), account.subscribe(() => this.sync()));
    this.sync();
  }

  /**
   * The other one's messages that this device hasn't shown yet: at most the number of messages
   * since the last one read here. None from a blocked player.
   */
  unread(uid: Uid): number {
    const newest = this.newest(uid);
    if (!newest || newest.by === this.ctx.uid) return 0;
    return Math.max(0, newest.s - (this.lastRead[uid] ?? 0));
  }

  /** Of all friends and chats together. */
  total(): number {
    return this.uids().reduce((sum, uid) => sum + this.unread(uid), 0);
  }

  /** When the newest message that is unread here was written, in server time; 0 when there is none. */
  newestUnreadAt(): number {
    return this.uids().reduce((at, uid) => (this.unread(uid) > 0 ? Math.max(at, this.newest(uid)?.at ?? 0) : at), 0);
  }

  /** The chats with players who aren't friends, newest first, without blocked players. */
  chats(): readonly DmChat[] {
    return (this.list ?? []).filter(({ uid }) => {
      const relation = this.friends.relation(uid);
      return relation !== 'friend' && relation !== 'blocked';
    });
  }

  /** Everything up to message s of the thread with `uid` has been on screen. */
  markRead(uid: Uid, s: number): void {
    const { [uid]: read = 0, ...others } = this.lastRead;
    if (!Number.isSafeInteger(s) || read >= s) return;
    // The newest marks last, so that the oldest go first.
    this.lastRead = { ...Object.fromEntries(Object.entries(others).slice(-(READ_KEPT - 1))), [uid]: s };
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
    this.offList?.();
    this.offList = null;
    this.listeners.clear();
    this.releaseFriends();
  }

  private key(): string {
    return `${READ_STORE_PREFIX}${this.ctx.uid}`;
  }

  /** The friends and the other players with a chat. */
  private uids(): Uid[] {
    return [...this.friends.view.friends.map(({ uid }) => uid), ...this.chats().map(({ uid }) => uid)];
  }

  /** The newest message of the thread with `uid`, as far as it is known; none from a blocked player. */
  private newest(uid: Uid): Pick<ThreadHead, 's' | 'by' | 'at'> | null | undefined {
    const relation = this.friends.relation(uid);
    if (relation === 'blocked') return null;
    return relation === 'friend' ? this.heads.get(uid)?.head : this.list?.find((chat) => chat.uid === uid);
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

  /** One listener for each friend of now, and one for the list once the player has a username. */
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
    const { limitToLast, onValue, orderByChild, query, ref } = this.ctx.client.sdk.database;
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
    // Only a player with a username can be written to (the rows carry it).
    const listing = accountOf(this.ctx).state.username !== null;
    if (listing && !this.offList) {
      const chats = query(ref(this.ctx.client.db, dmListPath(this.ctx.uid)), orderByChild('at'), limitToLast(DM_LIST_WINDOW));
      this.offList = onValue(chats, (snap) => {
        this.list = chatRows(snap.val());
        for (const chat of this.list) if (chat.by === this.ctx.uid) this.markRead(chat.uid, chat.s);
        this.listeners.tell();
      }, (error) => {
        console.warn('[scape] dm: the list of chats could not be read:', error);
      });
    } else if (!listing && this.offList) {
      this.offList();
      [this.offList, this.list] = [null, null];
      moved = true;
    }
    if (moved) this.listeners.tell();
  }
}

/** The rows of dml/{me} as read, newest first. The rules have checked them; this only keeps what can be shown. */
export function chatRows(raw: unknown): DmChat[] {
  if (!isObject(raw)) return [];
  const out: DmChat[] = [];
  for (const [uid, row] of Object.entries(raw)) {
    if (!isUid(uid) || !isObject(row)) continue;
    const { s, by, n, at } = row;
    if (isCount(s) && typeof by === 'string' && typeof n === 'string' && isCount(at)) out.push({ uid, s, by, n, at });
  }
  return out.sort((x, y) => y.at - x.at);
}

// ── Somebody to write to ──────────────────────────────────────────────────────

export type FoundPlayer = { readonly ok: true; readonly uid: Uid; readonly name: string } | { readonly ok: false; readonly text: string };

/** The player with this username, as typed, with the name as the profile has it; or why there is none. */
export async function findPlayer(ctx: OnlineContext, typed: string): Promise<FoundPlayer> {
  const name = typed.trim();
  if (!isUsername(name)) return { ok: false, text: 'A username has 3 to 16 letters, digits or _' };
  const { get, ref } = ctx.client.sdk.database;
  try {
    // A reserved name is claimed by '-', which is not a uid.
    const owner: unknown = (await get(ref(ctx.client.db, usernamePath(usernameKey(name))))).val();
    if (typeof owner !== 'string' || !isUid(owner)) return { ok: false, text: `Nobody is called ${name}` };
    if (owner === ctx.uid) return { ok: false, text: "That's you" };
    const real: unknown = (await get(ref(ctx.client.db, `${profilePath(owner)}/n`))).val();
    return { ok: true, uid: owner, name: typeof real === 'string' ? real : name };
  } catch {
    return { ok: false, text: ctx.presence.isConnected() ? "Couldn't look for that name. Try again" : 'No connection. Try again when it is back' };
  }
}

// ── One for the page ──────────────────────────────────────────────────────────

const shared = new WeakMap<FirebaseClient, { heads: DmHeads; holds: number }>();

/**
 * The page's DmHeads, for the chat dock, the friends panel and #/friends together. Each caller
 * gets it with a hold and lets go with the function it returns; with the last one it goes.
 */
export function holdDmHeads(ctx: OnlineContext, friends: PageFriends): { readonly heads: DmHeads; release(): void } {
  let entry = shared.get(ctx.client);
  if (!entry) shared.set(ctx.client, (entry = { heads: new DmHeads(ctx, friends), holds: 0 }));
  entry.holds += 1;
  const mine = entry;
  let released = false;
  return {
    heads: mine.heads,
    release() {
      if (released) return;
      released = true;
      mine.holds -= 1;
      if (mine.holds > 0) return;
      mine.heads.dispose();
      if (shared.get(ctx.client) === mine) shared.delete(ctx.client);
    },
  };
}
