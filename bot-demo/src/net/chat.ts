// The lobby chat without a screen (SOCIAL.md §4.3 and §6): the newest messages while somebody
// looks, older ones on request, and posting. ui/ChatPanel.ts shows it.
//
// The messages are one query: the newest LOBBY_WINDOW by their number. follow(false) ends it, so a
// lobby that nobody looks at downloads nothing. When the switch flags/chatRead changes, the server
// cuts the query and tells nobody (VERDICT-P1 B4), so every change of it ends the query here and
// starts it again, if this player may still read.
//
// A message is known by its number s, never by its slot: the slots are used again.

import { readStaffRole } from '../admin/registry';
import type { OnlineContext } from '../main';
import { accountOf, watchMissing, type Missing, type PageAccount } from './account';
import { configOf, type ConfigWatch } from './config';
import { profilePath, utcDay, type ChatReadMode } from './contract';
import { allowanceOf, dayUsedText, limitedAct, rateLimitsOf, ratesOf, timeText, type ActResult, type Wait } from './rate';
import {
  RINGS,
  blocksPath,
  isSlowMode,
  lobbyHeadPath,
  lobbyMessagesPath,
  lobbyPostUpdate,
  ringMessages,
  type LobbyHead,
  type LobbyMessage,
  type Rings,
} from './social-contract';

/** So many of the newest messages are kept up to date. */
export const LOBBY_WINDOW = 20;
/** So many older ones come with each loadMore(). */
export const LOBBY_PAGE = 20;
/** Looks again this often, for what changes with time alone: the day ends, an account gets old enough. */
const LOOK_AGAIN_MS = 15_000;
const LOADING: Missing = { what: 'loading', text: 'One moment…', route: null };
const CLOSED: Missing = { what: 'closed', text: 'The chat is closed right now', route: null };
/** Pauses before a query that was refused is tried again: a fresh sign-in may still be on its way. */
const START_AGAIN_MS = [1_000, 3_000, 10_000];

/**
 * - `loading`: the server has not answered yet
 * - `open`: here are the messages
 * - `accounts`: only accounts may read right now, and this player has none
 * - `closed`: nobody may read right now
 * - `failed`: the messages can't be loaded; retry() tries again
 */
export type Reading = 'loading' | 'open' | 'accounts' | 'closed' | 'failed';

/** Everything there is to show. */
export interface LobbyChatView {
  readonly reading: Reading;
  /** Oldest first, without those of players whom this player has blocked. */
  readonly messages: readonly LobbyMessage[];
  /** Whether loadMore() has something to load. */
  readonly older: 'none' | 'some' | 'loading' | 'failed';
  /** What this player needs before it can post, in its own words; null when it may. */
  readonly missing: Missing | null;
  /** Longest message, in UTF-16 units. */
  readonly maxLen: number;
  /** In slow mode: the time between two posts, for everybody together. Null otherwise. */
  readonly slowGapMs: number | null;
  /** The post that is on its way, and what it waits for. */
  readonly sending: { readonly text: string; readonly wait: Wait | null } | null;
}

export class LobbyChat {
  private readonly config: ConfigWatch;
  private readonly account: PageAccount;
  private readonly offs: Array<() => void> = [];
  private readonly listeners = new Set<() => void>();
  private disposed = false;

  // Reading
  private following = false;
  /** flags/chatRead as it was when the query started; null before /config is there. */
  private mode: ChatReadMode | null = null;
  private endQuery: (() => void) | null = null;
  /** The query has started and not answered yet. */
  private fresh = false;
  private refusals = 0;
  private startAgain: ReturnType<typeof setTimeout> | undefined;
  private live: LobbyMessage[] | null = null;
  /** What comes before `live`: loaded on request, or pushed out of the window by newer ones. */
  private older: LobbyMessage[] = [];
  private loadingOlder: 'loading' | 'failed' | null = null;
  private reachedOldest = false;
  private blocked: ReadonlySet<string> | null = null;

  // Posting
  private gate: Missing | null = LOADING;
  private head: LobbyHead | null | undefined;
  /** When this account claimed its username; null while that is being read. */
  private claimedAt: number | null | undefined;
  private staff: boolean | undefined;
  private sending: LobbyChatView['sending'] = null;
  private stopSending: AbortController | null = null;
  /** The number of the player's own message while the server has not taken it. */
  private unconfirmed: number | null = null;
  private followingRates = false;

  constructor(private readonly ctx: OnlineContext, private readonly rings: Rings = RINGS) {
    this.config = configOf(ctx.client);
    this.account = accountOf(ctx);
    this.offs.push(
      this.config.subscribe(() => this.sync()),
      this.account.subscribe(() => this.sync()),
      watchMissing(ctx, 'chat', (missing) => {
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

  get view(): LobbyChatView {
    const reading = this.reading();
    const live = (reading === 'open' && this.live) || [];
    const known = [...this.older, ...live];
    const mayBeMore = live.length === LOBBY_WINDOW && !this.reachedOldest && known[0].s > 1;
    return {
      reading,
      messages: known.filter(({ s, by }) => !this.blocked?.has(by) && !(s === this.unconfirmed && by === this.ctx.uid)),
      older: mayBeMore ? this.loadingOlder ?? 'some' : 'none',
      missing: this.missing(),
      maxLen: this.config.value.limits.chatMaxLen ?? 0,
      slowGapMs: this.isSlow() ? this.config.value.limits.lobbySlowGapMs ?? null : null,
      sending: this.sending,
    };
  }

  /** Ends everything. A post that still waits is called off. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.listeners.clear();
    this.cancel();
    this.end();
    for (const off of this.offs.splice(0)) off();
  }

  private changed(): void {
    if (this.disposed) return;
    this.readOwn();
    for (const listener of [...this.listeners]) listener();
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
    this.refusals = 0;
    this.sync();
  }

  private reading(): Reading {
    const { step, email } = this.account.state;
    if (this.mode === null) return 'loading';
    if (this.mode === 'none') return 'closed';
    if (this.mode === 'accounts' && email === null) return step === 'loading' ? 'loading' : 'accounts';
    if (this.refusals > START_AGAIN_MS.length) return 'failed';
    return this.live !== null && this.blocked !== null ? 'open' : 'loading';
  }

  /** Starts or ends the query, after something that it depends on has changed. */
  private sync(): void {
    if (this.disposed) return;
    const mode = this.config.settled ? this.config.value.flags.chatRead : null;
    if (mode !== this.mode) {
      this.end();
      this.mode = mode;
      this.refusals = 0;
    }
    const mayRead = mode === 'all' || (mode === 'accounts' && this.account.state.email !== null);
    if (!mayRead) {
      this.end();
      [this.live, this.older] = [null, []]; // closed means closed: not the old messages
    } else if (!this.following) {
      this.end();
    } else if (!this.endQuery && this.refusals <= START_AGAIN_MS.length) {
      this.start();
    }
    this.changed();
  }

  private start(): void {
    const { client, uid } = this.ctx;
    const { limitToLast, onValue, orderByChild, query, ref } = client.sdk.database;
    const offs: Array<() => void> = [];
    this.endQuery = () => { for (const off of offs.splice(0)) off(); };
    this.fresh = true;
    offs.push(onValue(ref(client.db, blocksPath(uid)), (snap) => {
      this.blocked = new Set(Object.keys((snap.val() as object | null) ?? {}));
      this.changed();
    }, (error) => {
      console.warn('[scape] chat: the players you blocked could not be read:', error);
      this.blocked ??= new Set();
      this.changed();
    }));
    offs.push(onValue(query(ref(client.db, lobbyMessagesPath()), orderByChild('s'), limitToLast(LOBBY_WINDOW)),
      (snap) => this.heard(ringMessages<LobbyMessage>(snap.val())), (error) => this.refused(error)));
    void this.readHead();
  }

  private end(): void {
    clearTimeout(this.startAgain);
    this.endQuery?.();
    this.endQuery = null;
    this.fresh = false;
  }

  /** The query was refused when it started: the switch, or a sign-in that the server has not seen yet. */
  private refused(error: Error): void {
    this.end();
    const pause = START_AGAIN_MS[this.refusals];
    this.refusals += 1;
    if (pause === undefined) console.warn('[scape] chat: the messages could not be loaded:', error);
    else this.startAgain = setTimeout(() => this.sync(), pause);
    this.changed();
  }

  /** The window as it is now. A message that has left it was pushed out by newer ones, or deleted. */
  private heard(window: LobbyMessage[]): void {
    const first = window[0]?.s ?? 0;
    // After a break nobody knows what has happened above the window, and a window that isn't full holds all there is.
    const keep = !this.fresh && window.length === LOBBY_WINDOW;
    this.older = keep ? [...this.older, ...this.live ?? []].filter(({ s }) => s < first).slice(-this.rings.lobby) : [];
    if (this.older.length === 0) this.reachedOldest = false;
    if (this.fresh) this.loadingOlder = null;
    this.live = window;
    this.fresh = false;
    this.refusals = 0;
    const newest = window.at(-1);
    if (newest && this.head && utcDay(newest.at) > this.head.d) void this.readHead(); // its count began again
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
    const { client } = this.ctx;
    const { endAt, get, limitToLast, orderByChild, query, ref } = client.sdk.database;
    try {
      const snap = await get(query(ref(client.db, lobbyMessagesPath()), orderByChild('s'), endAt(first - 1), limitToLast(LOBBY_PAGE)));
      const found = ringMessages<LobbyMessage>(snap.val());
      const start = this.firstKnown();
      if (start !== undefined && start <= first) { // otherwise the list has begun anew meanwhile
        this.older = [...found.filter(({ s }) => s < start), ...this.older];
        this.reachedOldest = found.length < LOBBY_PAGE;
      }
      this.loadingOlder = null;
    } catch (error) {
      console.warn('[scape] chat: older messages could not be loaded:', error);
      this.loadingOlder = 'failed';
    }
    this.changed();
  }

  /** Staff has deleted message s. The window tells by itself; this is for the older ones. */
  forget(s: number): void {
    this.older = this.older.filter((message) => message.s !== s);
    this.changed();
  }

  // ── Posting ──

  private missing(): Missing | null {
    if (this.gate) return this.gate;
    if (this.mode === 'none' || this.head === null) return CLOSED; // nobody could read it, or it was never opened
    const now = this.ctx.serverNow();
    const minAge = this.config.value.limits.chatMinAgeMs ?? 0;
    if (minAge > 0) {
      if (typeof this.claimedAt !== 'number') return LOADING;
      const from = this.claimedAt + minAge;
      if (from > now) return { what: 'limit', text: `New accounts can chat from ${timeText(from, now)}`, route: null };
    }
    const limits = rateLimitsOf(this.config.value, 'chat');
    const allowance = limits && allowanceOf(ratesOf(this.ctx).rows?.chat, limits, now);
    if (!limits || !allowance || allowance.left > 0) return null;
    return { what: 'limit', text: dayUsedText('chat', limits, allowance, now), route: null };
  }

  /** Asks for the player's own rows once nothing else is in the way. Guests never need them. */
  private readOwn(): void {
    if (this.gate) return;
    if (this.claimedAt === undefined && (this.config.value.limits.chatMinAgeMs ?? 0) > 0) void this.readClaimedAt();
    if (this.followingRates) return;
    this.followingRates = true;
    this.offs.push(ratesOf(this.ctx).subscribe(() => this.changed()));
  }

  private async readClaimedAt(): Promise<void> {
    this.claimedAt = null;
    const { get, ref } = this.ctx.client.sdk.database;
    try {
      const at: unknown = (await get(ref(this.ctx.client.db, `${profilePath(this.ctx.uid)}/at`))).val();
      this.claimedAt = typeof at === 'number' ? at : 0;
    } catch {
      this.claimedAt = 0; // the rules know better
    }
    this.changed();
  }

  /** The head says how many posts the day has had. The window's numbers go on from there. */
  private async readHead(): Promise<void> {
    const { get, ref } = this.ctx.client.sdk.database;
    try {
      this.head = (await get(ref(this.ctx.client.db, lobbyHeadPath()))).val() as LobbyHead | null;
      this.changed();
    } catch {
      // Nothing to show for it. Posting reads the head itself.
    }
  }

  private isSlow(): boolean {
    const { lobbySoftDay } = this.config.value.limits;
    const day = utcDay(this.ctx.serverNow());
    if (!this.head || lobbySoftDay === undefined) return false;
    const since = Math.max(0, (this.live?.at(-1)?.s ?? 0) - this.head.s);
    return isSlowMode({ d: this.head.d, dn: this.head.dn + since }, day, lobbySoftDay);
  }

  /**
   * Posts one message: text that isMessageText() accepts, with the limit `maxLen`. One at a time;
   * `sending` shows it until the server has taken it or nothing came of it. Never rejects.
   */
  async post(text: string): Promise<ActResult> {
    if (this.sending) return { ok: false, why: 'cancelled', text: '' };
    const { client, uid } = this.ctx;
    const { equalTo, get, limitToLast, orderByChild, query, ref } = client.sdk.database;
    this.sending = { text, wait: null };
    this.stopSending = new AbortController();
    this.changed();
    const result = await limitedAct<LobbyHead>(this.ctx, {
      kind: 'chat',
      signal: this.stopSending.signal,
      gate: () => this.missing()?.text ?? null,
      onWait: (wait) => {
        this.sending = { text, wait };
        this.changed();
      },
      message: {
        text,
        head: async () => {
          const [snap] = await Promise.all([get(ref(client.db, lobbyHeadPath())), this.readStaff()]);
          this.head = snap.val() as LobbyHead | null;
          return this.head;
        },
        openAt: (head, now) => {
          const { lobbyGapMs = 0, lobbySlowGapMs = 0, lobbySoftDay = 0 } = this.config.value.limits;
          return head ? head.at + (isSlowMode(head, utcDay(now), lobbySoftDay) ? lobbySlowGapMs : lobbyGapMs) : 0;
        },
        read: async (s) => ringMessages<LobbyMessage>(
          (await get(query(ref(client.db, lobbyMessagesPath()), orderByChild('s'), equalTo(s), limitToLast(1)))).val())[0] ?? null,
      },
      build: ({ rates, day, head }, ts) => {
        this.unconfirmed = head!.s + 1;
        return lobbyPostUpdate({ by: uid, rates, day, n: this.account.state.username!, t: text, head: head!, st: this.staff }, ts, this.rings);
      },
    });
    this.sending = null;
    this.stopSending = null;
    this.unconfirmed = null;
    this.changed();
    return result;
  }

  /** Calls off a post that waits. One that is under way can't be taken back. */
  cancel(): void {
    this.stopSending?.abort();
  }

  /** Staff posts carry a badge, and the rules refuse it from anybody else. So staff is asked for every time, others once. */
  private async readStaff(): Promise<void> {
    if (this.staff !== false) this.staff = (await readStaffRole(this.ctx)) !== null;
  }
}
