// The lobby chat without a screen (SOCIAL.md §4.3 and §6): the newest messages while somebody
// looks, older ones on request, and posting. ui/ChatPanel.ts shows it.
//
// The messages are one query: the newest LOBBY_WINDOW by their number. follow(false) ends it, so a
// lobby that nobody looks at downloads nothing. When the switch flags/chatRead changes, the server
// cuts the query and tells nobody (VERDICT-P1 B4), so every change of it ends the query here and
// starts it again, if this player may still read.

import type { OnlineContext } from '../main';
import { LOADING, accountOf, watchMissing, type Missing, type PageAccount } from './account';
import { configOf, type ConfigWatch } from './config';
import { profilePath, utcDay, type ChatReadMode } from './contract';
import { Listeners } from './listeners';
import { MessageWindow, Outgoing, messageAt, type Older, type Sending } from './messages';
import { readStaffRole } from './mod';
import { allowanceOf, dayUsedText, rateLimitsOf, ratesOf, timeText, type ActResult } from './rate';
import {
  RINGS,
  blocksPath,
  isSlowMode,
  lobbyHeadPath,
  lobbyMessagesPath,
  lobbyPostUpdate,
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
const CLOSED: Missing = { what: 'closed', text: 'The chat is closed right now', route: null };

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
  readonly older: Older;
  /** What this player needs before it can post, in its own words; null when it may. */
  readonly missing: Missing | null;
  /** Longest message, in UTF-16 units. */
  readonly maxLen: number;
  /** In slow mode: the time between two posts, for everybody together. Null otherwise. */
  readonly slowGapMs: number | null;
  readonly sending: Sending | null;
}

export class LobbyChat {
  private readonly config: ConfigWatch;
  private readonly account: PageAccount;
  private readonly offs: Array<() => void> = [];
  private readonly listeners = new Listeners('the lobby chat');
  private disposed = false;

  // Reading
  private readonly window: MessageWindow<LobbyMessage>;
  private following = false;
  /** flags/chatRead as it was when the query started; null before /config is there. */
  private mode: ChatReadMode | null = null;
  private blocked: ReadonlySet<string> | null = null;

  // Posting
  private readonly outgoing: Outgoing;
  private gate: Missing | null = LOADING;
  private head: LobbyHead | null | undefined;
  /** When this account claimed its username; null while that is being read. */
  private claimedAt: number | null | undefined;
  private staff: boolean | undefined;
  private followingRates = false;

  constructor(private readonly ctx: OnlineContext, private readonly rings: Rings = RINGS) {
    this.config = configOf(ctx.client);
    this.account = accountOf(ctx);
    this.window = new MessageWindow<LobbyMessage>(ctx.client, {
      path: lobbyMessagesPath(), size: rings.lobby, window: LOBBY_WINDOW, page: LOBBY_PAGE,
      beside: () => {
        const off = this.followBlocks();
        void this.readHead();
        return off;
      },
      heard: (newest) => {
        if (newest && this.head && utcDay(newest.at) > this.head.d) void this.readHead(); // its count began again
      },
    }, () => this.changed());
    this.outgoing = new Outgoing(ctx, () => this.changed());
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
    return this.listeners.add(listener);
  }

  get view(): LobbyChatView {
    const reading = this.reading();
    const [messages, older] = reading === 'open' ? [this.window.messages ?? [], this.window.older] : [[], 'none' as const];
    return {
      reading,
      messages: messages.filter((message) => !this.blocked?.has(message.by) && !this.outgoing.holds(message)),
      older,
      missing: this.missing(),
      maxLen: this.config.value.limits.chatMaxLen ?? 0,
      slowGapMs: this.isSlow() ? this.config.value.limits.lobbySlowGapMs ?? null : null,
      sending: this.outgoing.sending,
    };
  }

  /** Ends everything. A post that still waits is called off. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.listeners.clear();
    this.cancel();
    this.window.follow(false);
    for (const off of this.offs.splice(0)) off();
  }

  private changed(): void {
    if (this.disposed) return;
    this.readOwn();
    this.listeners.tell();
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
    this.window.retry();
    this.changed();
  }

  private reading(): Reading {
    const { step, email } = this.account.state;
    if (this.mode === null) return 'loading';
    if (this.mode === 'none') return 'closed';
    if (this.mode === 'accounts' && email === null) return step === 'loading' ? 'loading' : 'accounts';
    if (this.window.failed) return 'failed';
    return this.window.messages !== null && this.blocked !== null ? 'open' : 'loading';
  }

  /** Starts or ends the query, after something that it depends on has changed. */
  private sync(): void {
    if (this.disposed) return;
    const mode = this.config.settled ? this.config.value.flags.chatRead : null;
    if (mode !== this.mode) this.window.cut();
    this.mode = mode;
    const mayRead = mode === 'all' || (mode === 'accounts' && this.account.state.email !== null);
    if (!mayRead) this.window.clear();
    this.window.follow(mayRead && this.following);
    this.changed();
  }

  private followBlocks(): () => void {
    const { client, uid } = this.ctx;
    const { onValue, ref } = client.sdk.database;
    return onValue(ref(client.db, blocksPath(uid)), (snap) => {
      this.blocked = new Set(Object.keys((snap.val() as object | null) ?? {}));
      this.changed();
    }, (error) => {
      console.warn('[scape] chat: the players you blocked could not be read:', error);
      this.blocked ??= new Set();
      this.changed();
    });
  }

  /** Loads the messages before the oldest one here. */
  loadMore(): Promise<void> {
    return this.window.loadMore();
  }

  /** Staff has deleted message s. */
  forget(s: number): void {
    this.window.forget(s);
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
    const since = Math.max(0, (this.window.messages?.at(-1)?.s ?? 0) - this.head.s);
    return isSlowMode({ d: this.head.d, dn: this.head.dn + since }, day, lobbySoftDay);
  }

  /**
   * Posts one message: text that isMessageText() accepts, with the limit `maxLen`. One at a time;
   * `sending` shows it until the server has taken it or nothing came of it. Never rejects.
   */
  post(text: string): Promise<ActResult> {
    const { client, uid } = this.ctx;
    const { get, ref } = client.sdk.database;
    return this.outgoing.send<LobbyHead>({
      kind: 'chat',
      gate: () => this.missing()?.text ?? null,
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
        read: (s) => messageAt<LobbyMessage>(client, lobbyMessagesPath(), s),
      },
      build: ({ rates, day, head }, ts) =>
        lobbyPostUpdate({ by: uid, rates, day, n: this.account.state.username!, t: text, head: head!, st: this.staff }, ts, this.rings),
    });
  }

  /** Calls off a post that waits. One that is under way can't be taken back. */
  cancel(): void {
    this.outgoing.cancel();
  }

  /** Staff posts carry a badge, and the rules refuse it from anybody else. So staff is asked for every time, others once. */
  private async readStaff(): Promise<void> {
    if (this.staff !== false) this.staff = (await readStaffRole(this.ctx)) !== null;
  }
}
