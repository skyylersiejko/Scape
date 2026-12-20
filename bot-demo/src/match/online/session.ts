// OnlineMatchSession: the per-match protocol client (CONTRACT.md §6.3–§6.7).
// Owner during Phase 0: `match-core`.
//
// One session per mounted match. start() reads matches/{mid}, joins (match
// presence, lobby status 'match', a connection hold) and then follows the match
// from whatever stage it is in, so the same call serves a fresh pairing and a
// reload (§6.10):
//
//  - handshake: commit (secret stored first), reveal once both commits exist,
//    check the opponent's reveal, derive the seed (§6.4); setup deadlines
//    (noshow, noreveal, noancient) are written automatically when they fall due;
//  - picks: pick(defId); the second picker merges the start marker; either
//    client writes it when both picks exist without one; the marker is checked
//    against S0;
//  - moves: submit(action) checks locally, then writes the action and head (and
//    the claim, when the move ends the game) in ONE update. Every entry, the
//    viewer's own included, is applied from the log with its server `at`, in
//    seq order, and its digest is checked (§6.6). A mismatch is a dispute;
//  - result: the claimer's opponent checks the claim and writes ok; FINAL is
//    tracked with matchOutcome(); then active/{me} is cleared, lobby presence
//    goes back to 'lobby' and the hold is released (§6.7).
//
// Local writes raise optimistic events in the SDK, with serverTimestamp()
// resolved from the local clock. The session never applies those: an entry the
// session is writing is applied only after the server acked it (the SDK raises
// the server's value before it resolves the write), and S0 is built only once
// no own handshake write is in flight. So every client replays the same `at`.
//
// Firebase is reached only through client.sdk (no static firebase imports).
import type { DataSnapshot, DatabaseReference } from 'firebase/database';
import type { GameState } from '../../types';
import type { ActionType, AncientId, GameAction, Uid } from '../../game/actions/types';
import type { GameEvent } from '../../game/events';
import { applyAction } from '../../game/reducer';
import { retainOnline, type FirebaseClient } from '../../net/firebase';
import { serverNow as pageServerNow } from '../../net/serverTime';
import type { PresenceStatus } from '../../net/presence';
import {
  ANCIENT_IDS, BUDGET_FREE_ACTIONS, FORFEIT_WHYS, LIMITS, actionKey, actionsPath, activePath, claimPath, headPath,
  isRankedMeta, isSkin, isUid, matchPath, matchPresencePath, moveUpdate, okPath, otherPlayer, parseActionKey, pickUpdate,
  presencePath, resultPath, setupPath, startUpdate, voidPath,
  type ClaimWhy, type Limits, type MatchHead, type MatchId, type MatchMeta, type MatchPresenceValue,
  type MatchResult, type MatchSetup, type Outcome, type ResultVoid, type SetupPick, type Stamped,
} from '../../net/contract';
import {
  commitFor, cryptoRandomBytes, deriveSeed, newSecret, nextSetupDeadline, revealMatchesCommit,
  type RandomBytes, type SetupDeadline,
} from './handshake';
import { ANY_TIME_ACTIONS, prepareMove, toActOf } from './moves';
import { applyEntry, buildGenesis, buildStartState, checkClaim, checkStartMarker, checkTip, type StartState } from './replay';
import {
  NOT_FINAL_AGAIN_MS, applyRanked, clearPending, confirmRanked, disputeMatch, onRankedActivity, rankedActivity,
  type ApplyAnswer, type RankedOptions,
} from './ranked';
import { buildDebugLog, disputeSeq, hasResult, nextFinalityAt, outcomeAt, rankedResultOf, type RankedResult } from './result';
import { browserStore, forgetSecret, loadSecret, memoryStore, saveDebugLog, saveSecret, type KeyValueStore } from './storage';
import { webCryptoDigest, type DigestProvider } from './sha256';
import type {
  AppliedMove, Finding, OpponentInfo, PickView, SecretStatus, SessionListener, SessionPhase, SessionUpdate,
  SimpleResult, SubmitFailure, SubmitOptions, SubmitResult,
} from './types';

/** How long a head ahead of the replayed log may wait for its entries before a catch-up read. */
export const CATCH_UP_AFTER_MS = 1500;
/** Retry interval when the server refuses a setup deadline write (its clock decides). */
export const DEADLINE_RETRY_MS = 500;
/** Margin added to a server-time deadline before acting on it. */
export const DEADLINE_MARGIN_MS = 150;
/** Most refused attempts at one setup deadline before giving up. */
export const DEADLINE_MAX_TRIES = 40;
/**
 * When neither pick carried the start marker (simultaneous picks), the later
 * picker writes it; the earlier picker only this long after the later pick,
 * if it is still missing.
 */
export const START_FALLBACK_MS = 1500;
/** The longest opponentNameRead() (and so whenReady()) waits for the opponent's guest name. */
export const OPPONENT_NAME_WAIT_MS = 2000;
/**
 * The longest dispose() waits for the server to take the match presence off.
 * The write goes on after that: the SDK re-sends it after a reconnect.
 */
export const LEAVE_WAIT_MS = 2000;

export interface OnlineMatchSessionOptions {
  readonly client: FirebaseClient;
  readonly mid: MatchId;
  /** The signed-in player (auth.uid). */
  readonly uid: Uid;
  /** The card back that the opponent sees on this player's hand (contract.ts SKIN_RE). None: the game's own. */
  readonly skin?: string | null;
  /** Lobby presence: set to 'match' while the session runs and back to 'lobby' at the end. */
  readonly presence?: { setStatus(status: PresenceStatus): Promise<void>; getStatus?(): PresenceStatus } | null;
  /** The rules' limits and the game timers. Defaults to LIMITS; tests pass TEST_LIMITS. */
  readonly limits?: Limits;
  /** Server clock; defaults to net/serverTime's serverNow(). */
  readonly serverNow?: () => number;
  /** Secret and debug-log storage; defaults to localStorage (or memory without it). */
  readonly store?: KeyValueStore | null;
  /** Connection hold; defaults to net/firebase's retainOnline(). */
  readonly retain?: () => () => void;
  /** Secret bytes; defaults to crypto.getRandomValues. */
  readonly randomBytes?: RandomBytes;
  /** SHA-256 provider; defaults to crypto.subtle when present. null forces the JS SHA-256. */
  readonly digestProvider?: DigestProvider | null;
  /**
   * Write the rule-checked deadlines automatically when they fall due (default
   * true): noshow, noreveal, noancient, maxseq, and stale only for a player who
   * committed but lost the secret (see dueDeadline).
   */
  readonly setupDeadlines?: boolean;
  /**
   * Write ok automatically when the opponent's claim checks out (default true). In a
   * ranked match the ok carries the whole apply (CONTRACT.md §6.12), unless autoApply is false.
   */
  readonly autoConfirm?: boolean;
  /**
   * Ranked: apply a final result automatically (default true): at once for a forfeit or a
   * concede, with the claimer's opponent's ok, or once the claim's window has passed.
   */
  readonly autoApply?: boolean;
  /**
   * A session without a screen (resolvePending's check of an opponent's claim): it writes no
   * match presence, and a match screen's session for the same match closes it on start.
   */
  readonly headless?: boolean;
  readonly logger?: Pick<Console, 'warn' | 'info'>;
}

/**
 * What submit() answers when the viewer has written all maxActsPerPlayer moves of the match:
 * only concede and the timeouts are left (BUDGET_FREE_ACTIONS). Its own code and reason; nothing is
 * written.
 */
export const BUDGET_SPENT_CODE: SubmitFailure = 'budget';

/** The words of that answer. */
export function budgetSpentReason(limits: Pick<Limits, 'maxActsPerPlayer'>): string {
  return `You have used all ${limits.maxActsPerPlayer} moves a player has in one match. `
    + 'You can still concede; every other step now waits for its timeout.';
}

/** True for an action that the action budget never refuses (concede and the timeout claims). */
export function isBudgetFree(t: ActionType): boolean {
  return (BUDGET_FREE_ACTIONS as readonly ActionType[]).includes(t);
}

// ── The page's sessions, by client and match ──────────────────────────────────

const openSessions = new WeakMap<FirebaseClient, Map<MatchId, Set<OnlineMatchSession>>>();
const sessionWatchers = new WeakMap<FirebaseClient, Set<(mid: MatchId) => void>>();

/** True while a started session for this match is open on this client (a screen's, or a headless one). */
export function isMatchOpen(client: FirebaseClient, mid: MatchId): boolean {
  return (openSessions.get(client)?.get(mid)?.size ?? 0) > 0;
}

/** The session a match screen of this page has open on the match (not a headless check), or null. */
export function screenSessionOf(client: FirebaseClient, mid: MatchId): OnlineMatchSession | null {
  for (const s of openSessions.get(client)?.get(mid) ?? []) if (!s.headless) return s;
  return null;
}

/** Calls `listener` with the match whenever a session of the client opens or closes. */
export function onMatchSessions(client: FirebaseClient, listener: (mid: MatchId) => void): () => void {
  let all = sessionWatchers.get(client);
  if (!all) sessionWatchers.set(client, (all = new Set()));
  const entry = (mid: MatchId) => listener(mid);
  all.add(entry);
  return () => void all.delete(entry);
}

function sessionsChanged(client: FirebaseClient, mid: MatchId): void {
  for (const listener of [...(sessionWatchers.get(client) ?? [])]) {
    try {
      listener(mid);
    } catch (e) {
      console.warn('[scape] a session listener threw:', errorText(e));
    }
  }
}

interface Waiter {
  readonly seq: number;
  readonly resolve: (r: SubmitResult) => void;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** A rule-checked deadline write: a setup forfeit or void, or the stale or maxseq void. */
type Deadline = SetupDeadline | { readonly kind: 'void'; readonly why: 'stale' | 'maxseq' };

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** True for the SDK's permission_denied write and listen errors. */
export function isPermissionDenied(e: unknown): boolean {
  const code = isObject(e) && 'code' in e ? String(e.code) : '';
  return /permission[_ ]denied/i.test(code) || /permission[_ ]denied/i.test(errorText(e));
}

function readMeta(v: unknown): MatchMeta | null {
  if (!isObject(v)) return null;
  const { a, b, at } = v;
  if (!isUid(a) || !isUid(b) || a === b || typeof at !== 'number') return null;
  return v as unknown as MatchMeta;
}

function readHead(v: unknown): MatchHead | null {
  if (!isObject(v)) return null;
  const { seq, by, at, toAct, h, na, nb, ws } = v;
  if (typeof by !== 'string' || typeof toAct !== 'string' || typeof h !== 'string') return null;
  if (![seq, at, na, nb, ws].every((x) => typeof x === 'number')) return null;
  return v as unknown as MatchHead;
}

function readRecord<T>(v: unknown): Record<string, T> {
  return isObject(v) ? (v as Record<string, T>) : {};
}

function samePresence(x: MatchPresenceValue | null | undefined, y: MatchPresenceValue | null | undefined): boolean {
  if (!x || !y) return !x && !y;
  return x.on === y.on && x.at === y.at;
}

export class OnlineMatchSession {
  readonly mid: MatchId;
  readonly viewerUid: Uid;
  readonly limits: Limits;
  /** No screen: no match presence, and a screen's session for the match closes it (see the option). */
  readonly headless: boolean;

  private readonly client: FirebaseClient;
  private readonly db: FirebaseClient['sdk']['database'];
  private readonly skin: string | null;
  private readonly lobby: OnlineMatchSessionOptions['presence'];
  private readonly clock: () => number;
  private readonly store: KeyValueStore | null;
  private readonly retain: () => () => void;
  private readonly random: RandomBytes;
  private readonly digestProvider: DigestProvider | null;
  private readonly autoDeadlines: boolean;
  private readonly autoConfirm: boolean;
  private readonly autoApply: boolean;
  private readonly log: Pick<Console, 'warn' | 'info'>;

  // The match as last read.
  private _meta: MatchMeta | null = null;
  private _setup: MatchSetup = {};
  private _head: MatchHead | null = null;
  /**
   * The head the server confirmed: _head as last read while none of this
   * client's own heads (a move, a start marker) was in flight. The SDK shows an
   * own head in _head at once, with times it guessed, and the next move must
   * carry the stored ws to the millisecond (CONTRACT.md §4.7).
   */
  private confirmedHead: MatchHead | null = null;
  private _result: MatchResult | null = null;
  /**
   * The result the server confirmed: _result as last read while none of this
   * client's own result writes was in flight. The SDK shows an own write in
   * _result at once and takes it back if the server refuses it, so phase,
   * outcome and result() read this one.
   */
  private confirmedResult: MatchResult | null = null;
  private _presence: Record<Uid, MatchPresenceValue> = {};
  private readonly entries = new Map<number, unknown>();
  /** The raw log as applied, keyed by action key (for the debug log). */
  private readonly rawLog: Record<string, unknown> = {};
  private oppName: string | null = null;
  // Settles once the opponent's name has been read, or could not be (cosmetic).
  private nameSettle: () => void = () => {};
  private readonly nameRead = new Promise<void>((resolve) => {
    this.nameSettle = resolve;
  });

  // Handshake.
  private secret: string | null = null;
  private _secretStatus: SecretStatus = 'unknown';
  private readonly revealOk = new Map<Uid, boolean>();
  private seed: string | null = null;
  private genesis: GameState | null = null;
  private pregame: GameState | null = null;
  private startState: StartState | null = null;
  private handshakeWrites = 0;

  // Game.
  private current: GameState | null = null;
  private applied = -1;
  /** Server time of the last applied entry (S0's for seq 0): the next entry's turn check measures from it. */
  private lastAt = 0;
  private digests: string[] = [];
  private resumeUpTo = 0;
  private inFlightSeq: number | null = null;
  private waiters: Waiter[] = [];
  private queue: Promise<unknown> = Promise.resolve();
  private _finding: Finding | null = null;

  // Tasks: one-shot writes and async checks, by name.
  private readonly busy = new Set<string>();
  private readonly done = new Set<string>();
  private deadlineTries = 0;
  private deadlineRetryAt = 0;

  // Ranked (CONTRACT.md §6.12).
  private applyRunning = false;
  /** What this session's apply came to; null before it has. */
  private applyAnswer: ApplyAnswer | null = null;
  /** After a 'not-final' answer: not before this server time again. */
  private applyAgainAt = 0;
  /** A final result this session applies later (server time, see applyDueAt()); 0 when none. */
  private applyWaitUntil = 0;
  /** onRankedResult() listeners, each with the value it was last called with (as JSON). */
  private readonly rankedListeners = new Set<{ readonly listener: (result: RankedResult) => void; key: string }>();

  // Listeners and lifecycle.
  private readonly offs: Array<() => void> = [];
  private readonly updateListeners = new Set<SessionListener>();
  private readonly changeListeners = new Set<() => void>();
  private readonly presenceListeners = new Set<(p: MatchPresenceValue | null) => void>();
  private startPromise: Promise<void> | null = null;
  private joined = false;
  private disposed = false;
  private finished = false;
  private _error: string | null = null;
  private release: (() => void) | null = null;
  private connected = false;
  private announced = false;
  private announceEpoch = 0;
  private evaluating = false;
  private again = false;
  private wakeTimer: ReturnType<typeof setTimeout> | null = null;
  private wakeAt = Number.POSITIVE_INFINITY;
  private headAheadSince: number | null = null;

  constructor(options: OnlineMatchSessionOptions) {
    this.client = options.client;
    this.db = options.client.sdk.database;
    this.mid = options.mid;
    this.viewerUid = options.uid;
    this.skin = options.skin ?? null;
    this.lobby = options.presence ?? null;
    this.limits = options.limits ?? LIMITS;
    this.clock = options.serverNow ?? pageServerNow;
    this.store = options.store !== undefined ? options.store : (browserStore() ?? memoryStore());
    this.retain = options.retain ?? retainOnline;
    this.random = options.randomBytes ?? cryptoRandomBytes;
    this.digestProvider = options.digestProvider !== undefined ? options.digestProvider : webCryptoDigest();
    this.autoDeadlines = options.setupDeadlines ?? true;
    this.autoConfirm = options.autoConfirm ?? true;
    this.autoApply = options.autoApply ?? true;
    this.headless = options.headless ?? false;
    this.log = options.logger ?? console;
    // The path builders throw on a malformed mid or uid before anything is read.
    matchPath(this.mid);
    presencePath(this.viewerUid);
  }

  /** Creates a session and starts it. */
  static async open(options: OnlineMatchSessionOptions): Promise<OnlineMatchSession> {
    const session = new OnlineMatchSession(options);
    await session.start();
    return session;
  }

  // ── Public surface ──────────────────────────────────────────────────────────

  /**
   * 'ended' once the server has a result (this client's own result write
   * counts once the server took it), and after an error or dispose.
   */
  get phase(): SessionPhase {
    if (this._error || this.disposed) return 'ended';
    if (!this.joined) return 'joining';
    if (hasResult(this.confirmedResult)) return 'ended';
    if (this.current) return 'playing';
    if (this.seed) return 'picking';
    return 'handshake';
  }

  /**
   * True while a match that has started (its start marker, both reveals and
   * both picks exist) has no state to show yet: a resume rebuilds it from the
   * handshake data and the log, also when the match already has a result (a
   * reload after the opponent's ending move, a return after an abandon claim),
   * so that it checks the claim (ok or dispute) and shows the outcome. With all
   * of these read, the state or a finding comes. False once the state exists,
   * or when it cannot be built (a finding, an error, dispose, a match that
   * ended before it started). whenReady() waits for the state while this is
   * true.
   */
  get rebuilding(): boolean {
    const meta = this._meta;
    if (!this.joined || this._error || this.disposed || this.current || this._finding || !this._head || !meta) return false;
    const r = this._setup.r ?? {};
    const anc = this._setup.anc ?? {};
    return !!r[meta.a] && !!r[meta.b] && !!anc[meta.a] && !!anc[meta.b];
  }

  /** The opponent's uid ('' before the meta is read) and guest name (null until read). */
  get opponent(): OpponentInfo {
    return { uid: this.opponentUid(), name: this.oppName };
  }

  /**
   * Waits for the opponent's guest name: resolves with it once read, or with
   * null when it could not be read or `timeoutMs` passed first. The name is
   * cosmetic and never holds up the match; whenReady() waits on it so that a
   * reload shows the name.
   */
  async opponentNameRead(timeoutMs = OPPONENT_NAME_WAIT_MS): Promise<string | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, Math.max(0, timeoutMs));
    });
    try {
      await Promise.race([this.nameRead, timeout]);
    } finally {
      clearTimeout(timer);
    }
    return this.oppName;
  }

  /**
   * The result as the rules see it now (matchOutcome on serverNow()), from the
   * result the server confirmed: this client's own deadline, claim, ok or
   * dispute counts once the server took it.
   */
  get outcome(): Outcome {
    return this.outcomeOf(this.confirmedResult);
  }

  /**
   * A ranked match's result as the screen shows it (CONTRACT.md §6.12): confirming until
   * when, counting, applied with both changes, waiting for review, or no contest; for a
   * casual match `unranked`. From the result the server confirmed, on serverNow().
   */
  get rankedResult(): RankedResult {
    return rankedResultOf({
      meta: this._meta,
      result: this.confirmedResult,
      viewer: this.viewerUid,
      now: this.clock(),
      limits: this.limits,
      last: this.applyAnswer ?? rankedActivity(this.client, this.mid).last,
    });
  }

  /**
   * Calls `listener` with rankedResult whenever it changes (once at once, with the current
   * one). Returns the function that stops it. dispose() stops them all.
   */
  onRankedResult(listener: (result: RankedResult) => void): () => void {
    const now = this.rankedResult;
    const entry = { listener, key: JSON.stringify(now) };
    this.rankedListeners.add(entry);
    this.safeCall(() => listener(now));
    return () => void this.rankedListeners.delete(entry);
  }

  /** How many more moves the viewer may write (maxActsPerPlayer); null before the start marker. */
  movesLeft(): number | null {
    const head = this._head;
    const meta = this._meta;
    if (!head || !meta) return null;
    return Math.max(0, this.limits.maxActsPerPlayer - (this.viewerUid === meta.a ? head.na : head.nb));
  }

  /** Why the session could not run (missing match, not a participant), or null. */
  get error(): string | null {
    return this._error;
  }

  /** The mismatch this client found and disputed, or null. */
  get finding(): Finding | null {
    return this._finding;
  }

  get secretStatus(): SecretStatus {
    return this._secretStatus;
  }

  /** True while `.info/connected` is true. */
  get isConnected(): boolean {
    return this.connected;
  }

  /**
   * The state to render: null before the seed is known; the genesis (plus the
   * viewer's own Ancient pick) while picking; then the replay of the log.
   */
  state(): GameState | null {
    return this.current ?? this.pregame ?? this.genesis;
  }

  /** Seq of state() in the log: 0 for S0, -1 before it. */
  seq(): number {
    return this.applied;
  }

  /** The latest head read (it may run ahead of state() while entries arrive). */
  head(): MatchHead | null {
    return this._head;
  }

  meta(): MatchMeta | null {
    return this._meta;
  }

  setup(): MatchSetup {
    return this._setup;
  }

  /** The card back that this player came with; null for the game's own, and before their commit. */
  skinOf(uid: Uid): string | null {
    const skin = this._setup.c?.[uid]?.k;
    return isSkin(skin) ? skin : null;
  }

  /** The result the server confirmed (see outcome). */
  result(): MatchResult | null {
    return this.confirmedResult;
  }

  /** Match presence of both players, as last read. */
  presence(): Readonly<Record<Uid, MatchPresenceValue>> {
    return this._presence;
  }

  opponentPresence(): MatchPresenceValue | null {
    const o = this.opponentUid();
    return o ? (this._presence[o] ?? null) : null;
  }

  /** This client's timeless digest per seq (index = seq). */
  digestLog(): readonly string[] {
    return this.digests;
  }

  /** The picks the honest UI may show: the opponent's only once both exist. */
  picks(): PickView {
    const anc = this._setup.anc ?? {};
    const mine = anc[this.viewerUid]?.d ?? null;
    const o = this.opponentUid();
    const theirs = mine !== null && o && anc[o] ? anc[o].d : null;
    return { mine, theirs };
  }

  serverNow(): number {
    return this.clock();
  }

  /** Every applied log entry (and snapshot), in seq order. Returns the unsubscribe function. */
  subscribe(listener: SessionListener): () => void {
    this.updateListeners.add(listener);
    return () => void this.updateListeners.delete(listener);
  }

  /**
   * Any change of the session: phase, head, presence, result, outcome, state.
   * dispose() fires it one last time (phase 'ended') before it drops the
   * listeners.
   */
  onChange(listener: () => void): () => void {
    this.changeListeners.add(listener);
    return () => void this.changeListeners.delete(listener);
  }

  /** The opponent's match presence, on every change (match-resilience's abandon clock). */
  onOpponentPresence(listener: (presence: MatchPresenceValue | null) => void): () => void {
    this.presenceListeners.add(listener);
    return () => void this.presenceListeners.delete(listener);
  }

  /**
   * Joins the match (§6.3) and follows it from whatever stage it is in (§6.10).
   * Resolves once the match has been read and the listeners are attached; never
   * rejects (a fatal problem sets `error` and ends the session).
   */
  start(): Promise<void> {
    if (!this.startPromise) this.startPromise = this.join();
    return this.startPromise;
  }

  /**
   * Submits a move for the viewer (§6.5). Serialised: one move in flight. Resolves
   * once the move has come back from the log and been applied (subscribers are
   * notified first), or with the reason nothing was written or applied.
   *
   * `opts.ifSeq`: write only if, when this call reaches the front of the queue,
   * both the applied seq and the head seq still equal `ifSeq`; otherwise resolve
   * `{ok: false, code: 'stale'}` without checking or writing. Use it for moves
   * decided on a given state (a claimTimeout armed for head N must not apply to
   * the step after the player's own move N+1).
   */
  submit(action: GameAction, opts: SubmitOptions = {}): Promise<SubmitResult> {
    const run = this.queue.then(() => this.submitNow(action, opts));
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** submit() for screens: `{ok: true}` once applied. */
  async act(action: GameAction): Promise<SimpleResult> {
    const r = await this.submit(action);
    return r.ok ? { ok: true } : { ok: false, reason: r.reason };
  }

  /** Concede (§6.11): a concede move whose claim names the opponent. */
  concede(): Promise<SubmitResult> {
    return this.submit({ t: 'concede' });
  }

  /**
   * The viewer's Ancient pick (§6.4 step 5). The second picker writes the start
   * marker in the same update. Resolves once the server accepted the pick.
   */
  async pick(defId: AncientId): Promise<SimpleResult> {
    if (this.disposed) return { ok: false, reason: 'the session was closed' };
    if (this.phase !== 'picking' || !this.seed || !this._meta) return { ok: false, reason: 'the Ancient pick is not open' };
    if (!(ANCIENT_IDS as readonly string[]).includes(defId)) return { ok: false, reason: 'that is not an Ancient' };
    const me = this.viewerUid;
    if (this._setup.anc?.[me] || this.busy.has('pick')) return { ok: false, reason: 'you have already picked' };
    const other = this.opponentUid();
    const theirs = this._setup.anc?.[other];
    const db = this.db;
    const pickOnly = pickUpdate(this.mid, me, defId, db.serverTimestamp());
    let map: Record<string, unknown> = pickOnly;
    if (theirs && !this._head) {
      // The second picker merges the start marker (§6.4 step 6). The marker's h
      // and toAct do not depend on the pick times (timeless digest).
      const s = buildStartState({
        mid: this.mid,
        meta: this._meta,
        seed: this.seed,
        picks: { [me]: { d: defId, at: this.clock() }, [other]: { d: theirs.d, at: theirs.at } },
        limits: this.limits,
      });
      if (s.ok) map = { ...pickOnly, ...startUpdate(this.mid, me, s.toAct, s.digest, db.serverTimestamp()) };
    }
    this.busy.add('pick');
    this.handshakeWrites += 1;
    try {
      try {
        await db.update(db.ref(this.client.db), map);
      } catch (e) {
        // A merged start marker that was refused must not block the pick itself.
        if (map === pickOnly || !isPermissionDenied(e) || hasResult(this._result) || this.disposed) throw e;
        await db.update(db.ref(this.client.db), pickOnly);
      }
      this.pregame = this.withMyPick(defId);
      if (this.pregame && !this.current) this.notify({ state: this.pregame, events: [], move: null });
      return { ok: true };
    } catch (e) {
      return { ok: false, reason: isPermissionDenied(e) ? 'the pick was refused (the window may have closed)' : errorText(e) };
    } finally {
      this.handshakeWrites -= 1;
      this.busy.delete('pick');
      this.evaluate();
    }
  }

  /**
   * Re-reads the log from the next unapplied seq (and the head), for when the
   * listener seems to have fallen behind (§6.6), after a refused write and on
   * reconnect.
   */
  catchUp(): Promise<void> {
    if (!this._meta || this.disposed) return Promise.resolve();
    if (!this.catchingUp) {
      this.catchingUp = this.readLog().finally(() => {
        this.catchingUp = null;
      });
    }
    return this.catchingUp;
  }

  private catchingUp: Promise<void> | null = null;

  private async readLog(): Promise<void> {
    const db = this.db;
    this.busy.add('catchUp');
    try {
      const from = Math.max(1, this.applied + 1);
      const q = db.query(db.ref(this.client.db, actionsPath(this.mid)), db.orderByKey(), db.startAt(actionKey(from)));
      // Not the head from the listener cache: with a move in flight that is the
      // SDK's guess, and it would replace the server's value that comes with the ack.
      const [log, onServer] = await Promise.all([db.get(q), this.headOnServer()]);
      if (this.disposed) return;
      log.forEach((child) => {
        this.ingestEntry(child.key, child.val());
      });
      const h = onServer?.head;
      if (h && (!this._head || h.seq >= this._head.seq)) this._head = h;
    } catch (e) {
      if (!this.disposed) this.log.warn('[scape] match catch-up failed:', errorText(e));
    } finally {
      this.busy.delete('catchUp');
      this.evaluate();
    }
  }

  /**
   * Leaves the match screen (§6.11): stops listening, sets match presence off
   * (the opponent may claim abandon after abandonMs unless the match is over),
   * sets lobby presence back to 'lobby' and releases the connection hold.
   * Pending submissions resolve `disposed`.
   */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.nameSettle();
    this.clearWake();
    for (const off of this.offs.splice(0)) {
      try {
        off();
      } catch {
        // already detached
      }
    }
    for (const w of this.waiters.splice(0)) w.resolve({ ok: false, code: 'disposed', reason: 'the session was closed' });
    const wasFinished = this.finished;
    this.finished = true;
    const last = [...this.changeListeners];
    this.updateListeners.clear();
    this.changeListeners.clear();
    this.presenceListeners.clear();
    this.rankedListeners.clear();
    this.unregister();
    // One last change past emitChange()'s disposed guard: phase reads 'ended'
    // now, and whoever waits on it (whenReady()) must hear so.
    for (const l of last) this.safeCall(l);
    const release = this.release;
    this.release = null;
    // Start the leave writes before releasing the hold: the connection stays open
    // for OFFLINE_GRACE_MS after the last hold. Whichever request a close cuts
    // off, presence ends up off (see leavePresence()). A headless session wrote none.
    const leaving = this.joined && this._meta && !this._error && !this.headless ? this.leavePresence() : Promise.resolve();
    if (!wasFinished) this.setLobbyStatus('lobby');
    release?.();
    await leaving;
  }

  /**
   * Match presence off, then the armed onDisconnect cancelled. The off goes
   * first: it is a put, which the SDK re-sends after a reconnect, and one
   * connection's requests apply in order, so the cancel never applies without
   * it (and if neither does, the onDisconnect writes off at the close). Nothing
   * waits on the cancel: the SDK drops its callback when the connection closes
   * before the answer. Waits for the off at most LEAVE_WAIT_MS.
   */
  private async leavePresence(): Promise<void> {
    const warn = (e: unknown) => this.log.warn('[scape] leaving the match:', errorText(e));
    let off: Promise<void>;
    try {
      const db = this.db;
      const r = db.ref(this.client.db, matchPresencePath(this.mid, this.viewerUid));
      off = db.set(r, { on: false, at: db.serverTimestamp() }).catch(warn);
      db.onDisconnect(r).cancel().catch(warn);
    } catch (e) {
      warn(e);
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waited = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, LEAVE_WAIT_MS);
    });
    await Promise.race([off, waited]);
    clearTimeout(timer);
  }

  // ── Join ───────────────────────────────────────────────────────────────────

  /** Counts this session among the page's open ones; a screen's session closes a headless one of the same match. */
  private register(): void {
    let all = openSessions.get(this.client);
    if (!all) openSessions.set(this.client, (all = new Map()));
    let mine = all.get(this.mid);
    if (!mine) all.set(this.mid, (mine = new Set()));
    if (!this.headless) for (const other of [...mine]) if (other.headless) void other.dispose();
    mine.add(this);
    sessionsChanged(this.client, this.mid);
  }

  private unregister(): void {
    const mine = openSessions.get(this.client)?.get(this.mid);
    if (!mine?.delete(this)) return;
    if (mine.size === 0) openSessions.get(this.client)?.delete(this.mid);
    sessionsChanged(this.client, this.mid);
  }

  private async join(): Promise<void> {
    if (this.disposed) return;
    this.register();
    // The page's ranked writes for this match (an apply, a dispute) settle outside the tasks.
    this.offs.push(onRankedActivity(this.client, (mid) => {
      if (mid === this.mid) this.evaluate();
    }));
    this.release = this.retain();
    const db = this.db;
    let node: unknown;
    try {
      node = (await db.get(db.ref(this.client.db, matchPath(this.mid)))).val();
    } catch (e) {
      this.fail(isPermissionDenied(e) ? 'you are not a player in this match' : `could not read the match: ${errorText(e)}`);
      return;
    }
    if (this.disposed) return;
    if (!isObject(node)) {
      this.fail('the match does not exist');
      return;
    }
    const meta = readMeta(node.meta);
    if (!meta) {
      this.fail('the match has no valid meta');
      return;
    }
    if (meta.a !== this.viewerUid && meta.b !== this.viewerUid) {
      this.fail('you are not a player in this match');
      return;
    }
    this._meta = meta;
    this._setup = isObject(node.setup) ? (node.setup as MatchSetup) : {};
    this._head = readHead(node.head);
    this._result = isObject(node.result) ? (node.result as MatchResult) : null;
    this._presence = readRecord<MatchPresenceValue>(node.presence);
    let maxSeq = 0;
    for (const [key, value] of Object.entries(readRecord<unknown>(node.actions))) {
      const n = this.ingestEntry(key, value);
      if (n !== null) maxSeq = Math.max(maxSeq, n);
    }
    // Entries already in the log when the session starts are a resume: they are
    // replayed in one go and shown as one snapshot.
    this.resumeUpTo = maxSeq;
    this.listen(maxSeq + 1);
    this.joined = true;
    if (this.lobby && this.lobby.getStatus?.() !== 'match' && !hasResult(this._result)) this.setLobbyStatus('match');
    void this.readOpponentName();
    this.evaluate();
  }

  private listen(fromSeq: number): void {
    const db = this.db;
    const base = this.client.db;
    const onError = (what: string) => (e: Error) => {
      if (this.disposed) return;
      this.log.warn(`[scape] match listener (${what}) failed:`, e.message);
      if (isPermissionDenied(e) && !this._error) this.fail('the match can no longer be read');
    };
    this.offs.push(db.onValue(db.ref(base, '.info/connected'), (snap) => this.onConnected(snap.val() === true)));
    this.offs.push(db.onValue(db.ref(base, setupPath(this.mid)), (snap) => {
      this._setup = isObject(snap.val()) ? (snap.val() as MatchSetup) : {};
      this.evaluate();
    }, onError('setup')));
    this.offs.push(db.onValue(db.ref(base, headPath(this.mid)), (snap) => {
      this._head = readHead(snap.val());
      this.evaluate();
    }, onError('head')));
    this.offs.push(db.onValue(db.ref(base, resultPath(this.mid)), (snap) => {
      this._result = isObject(snap.val()) ? (snap.val() as MatchResult) : null;
      this.evaluate();
    }, onError('result')));
    this.offs.push(db.onValue(db.ref(base, `${matchPath(this.mid)}/presence`), (snap) => {
      const before = this.opponentPresence();
      this._presence = readRecord<MatchPresenceValue>(snap.val());
      const after = this.opponentPresence();
      if (!samePresence(before, after)) for (const l of [...this.presenceListeners]) this.safeCall(() => l(after));
      this.healOwnPresence();
      this.evaluate();
    }, onError('presence')));
    const q = db.query(db.ref(base, actionsPath(this.mid)), db.orderByKey(), db.startAt(actionKey(Math.max(1, fromSeq))));
    const put = (snap: DataSnapshot) => {
      this.ingestEntry(snap.key, snap.val());
      this.evaluate();
    };
    this.offs.push(db.onChildAdded(q, put, onError('actions')));
    this.offs.push(db.onChildChanged(q, put, onError('actions')));
    this.offs.push(db.onChildRemoved(q, (snap) => {
      const n = parseActionKey(snap.key);
      if (n !== null && n > this.applied) this.entries.delete(n);
      this.evaluate();
    }, onError('actions')));
  }

  /** Stores one raw log entry by seq; returns the seq, or null for a key that is not an action key. */
  private ingestEntry(key: string | null, value: unknown): number | null {
    const n = parseActionKey(key);
    if (n === null || value === null || value === undefined) return null;
    // An applied entry is history; the log is write-once.
    if (n > this.applied) this.entries.set(n, value);
    return n;
  }

  private async readOpponentName(): Promise<void> {
    const o = this.opponentUid();
    try {
      if (!o) return;
      const db = this.db;
      const v: unknown = (await db.get(db.ref(this.client.db, `${presencePath(o)}/n`))).val();
      if (typeof v === 'string' && !this.disposed) {
        const cleaned = v.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 24);
        this.oppName = cleaned || null;
        this.emitChange();
      }
    } catch {
      // The name is cosmetic.
    } finally {
      this.nameSettle();
    }
  }

  // ── Match presence (§4.6) ────────────────────────────────────────────────────

  private onConnected(now: boolean): void {
    if (this.disposed || now === this.connected) return;
    this.connected = now;
    if (now) {
      this.announceEpoch += 1;
      if (!this.headless) void this.announce(this.announceEpoch);
      if (this._meta && this.current) void this.catchUp();
    }
    this.emitChange();
  }

  /** On every connect: arm onDisconnect set({on: false}) first, then set({on: true}). */
  private async announce(epoch: number): Promise<void> {
    if (this.disposed || !this.connected) return;
    const db = this.db;
    const r: DatabaseReference = db.ref(this.client.db, matchPresencePath(this.mid, this.viewerUid));
    try {
      await db.onDisconnect(r).set({ on: false, at: db.serverTimestamp() });
      if (this.disposed || epoch !== this.announceEpoch) return;
      await db.set(r, { on: true, at: db.serverTimestamp() });
      if (epoch === this.announceEpoch) {
        this.announced = true;
        // An off that reached the listener before this point (the SDK raises
        // the ack's events before the write resolves, and a later write can
        // arrive with the ack) found us unannounced and was not healed.
        this.healOwnPresence();
      }
    } catch (e) {
      if (!this.disposed) this.log.warn('[scape] match presence:', errorText(e));
    }
  }

  /** Self-heal (§4.6): a late onDisconnect from an earlier connection marked this player off. */
  private healOwnPresence(): void {
    if (this.disposed || !this.connected || !this.announced) return;
    const mine = this._presence[this.viewerUid];
    if (mine && mine.on === false) {
      this.announced = false;
      void this.announce(this.announceEpoch);
    }
  }

  // ── The driver ──────────────────────────────────────────────────────────────

  /** Re-derives everything from what has been read. Re-entrant calls are folded into one more pass. */
  private evaluate(): void {
    if (this.disposed || !this.joined) return;
    if (this.evaluating) {
      this.again = true;
      return;
    }
    this.evaluating = true;
    try {
      do {
        this.again = false;
        this.evaluateOnce();
      } while (this.again && !this.disposed);
    } catch (e) {
      this.log.warn('[scape] match session error:', errorText(e));
    } finally {
      this.evaluating = false;
    }
    this.emitChange();
  }

  private evaluateOnce(): void {
    // An own result write settles in an async step that then evaluates (task(),
    // submitNow()), and nothing else changes _result within a pass.
    if (!this.settling) this.confirmedResult = this._result;
    if (this.inFlightSeq === null && this.handshakeWrites === 0) this.confirmedHead = this._head;
    if (this._error || !this._meta) return;
    this.handshake();
    this.startGame();
    this.pump();
    this.tip();
    this.settle();
    this.schedule();
  }

  /**
   * True while one of this client's own result writes is in flight: a move (it may carry a
   * claim), a deadline, an ok, or a write of ranked.ts for this match (a dispute, its record,
   * an apply). A ranked dispute is sent again until it is in: between its attempts the
   * result follows the server.
   */
  private get settling(): boolean {
    return this.inFlightSeq !== null || this.busy.has('deadline') || this.busy.has('ok')
      || rankedActivity(this.client, this.mid).writing;
  }

  /** What ranked.ts needs of this session. */
  private rankedOptions(): RankedOptions {
    return { uid: this.viewerUid, serverNow: this.clock, limits: this.limits, retain: this.retain, logger: this.log };
  }

  private outcomeOf(result: MatchResult | null): Outcome {
    return outcomeAt(this._meta, result, this._presence, this.clock(), this.limits);
  }

  private opponentUid(): Uid | '' {
    return this._meta ? otherPlayer(this._meta, this.viewerUid) : '';
  }

  /** §6.4 steps 1-4: commit, reveal, check reveals, derive the seed. */
  private handshake(): void {
    const meta = this._meta!;
    const me = this.viewerUid;
    const other = this.opponentUid() as Uid;
    const c = this._setup.c ?? {};
    const r = this._setup.r ?? {};
    const frozen = hasResult(this._result);

    // My secret: held, or loaded and checked against an existing commit. Before the commit, a
    // stored secret counts only if it was made for this match (its meta/at): under an id that has
    // come back, one kept from the earlier match was revealed there (storage.ts).
    if (this._secretStatus === 'unknown' && !this.busy.has('secret')) {
      if (c[me]) {
        const stored = this.secret ?? loadSecret(this.store, this.mid);
        if (!stored) {
          this._secretStatus = 'missing';
        } else {
          void this.task('secret', async () => {
            const ok = await revealMatchesCommit(stored, c[me].h, this.digestProvider);
            this.secret = ok ? stored : null;
            this._secretStatus = ok ? 'ok' : 'mismatch';
          });
        }
      } else if (!frozen && !this.busy.has('commit')) {
        void this.task('commit', async () => {
          const secret = this.secret ?? loadSecret(this.store, this.mid, meta.at) ?? newSecret(this.random);
          this.secret = secret;
          if (!saveSecret(this.store, this.mid, secret, meta.at)) {
            this.log.warn('[scape] the commit secret could not be stored; a reload before the reveal loses the match');
          }
          const h = await commitFor(secret, this.digestProvider);
          if (this.disposed || hasResult(this._result)) return;
          const db = this.db;
          const commit = (looks: { k?: string }) => db.set(db.ref(this.client.db, `${setupPath(this.mid)}/c/${me}`), { h, at: db.serverTimestamp(), ...looks });
          if (this.skin === null) await commit({});
          // Refused with the card back, for a row that the database doesn't have: looks must not cost a match.
          else await commit({ k: this.skin }).catch(() => commit({}));
          this._secretStatus = 'ok';
        }, () => {
          // Refused: the commit exists already (another tab) or a result froze the setup.
        });
      }
    }

    // Reveal once both commits exist.
    if (
      !frozen && c[me] && c[other] && !r[me] && this._secretStatus === 'ok' && this.secret
      && !this.busy.has('commit') && !this.busy.has('reveal')
    ) {
      const s = this.secret;
      void this.task('reveal', async () => {
        const db = this.db;
        await db.set(db.ref(this.client.db, `${setupPath(this.mid)}/r/${me}`), { s, at: db.serverTimestamp() });
      });
    }

    // Check every reveal against its commit (§6.4 step 3).
    for (const uid of [meta.a, meta.b]) {
      const rv = r[uid];
      const cv = c[uid];
      if (!rv || !cv || this.revealOk.has(uid) || this.busy.has(`verify:${uid}`)) continue;
      void this.task(`verify:${uid}`, async () => {
        const ok = await revealMatchesCommit(rv.s, cv.h, this.digestProvider);
        this.revealOk.set(uid, ok);
        if (!ok) this.raiseDispute({ seq: 0, why: 'reveal', detail: `${uid}'s reveal does not match its commit` });
      });
    }

    // The joint seed (§6.4 step 4), then the genesis to show while picking.
    if (!this.seed && this.revealOk.get(meta.a) === true && this.revealOk.get(meta.b) === true && !this.busy.has('seed')) {
      const sa = r[meta.a].s;
      const sb = r[meta.b].s;
      void this.task('seed', async () => {
        const seed = await deriveSeed(sa, sb, this.mid, this.digestProvider);
        this.genesis = buildGenesis({ mid: this.mid, meta, seed, limits: this.limits });
        this.seed = seed;
        const mine = this._setup.anc?.[me];
        this.pregame = mine ? this.withMyPick(mine.d) : null;
        if (!this.current && !this._head) this.notify({ state: this.pregame ?? this.genesis, events: [], move: null });
      });
    }
  }

  /** Genesis plus the viewer's own pick (for display while the opponent picks). */
  private withMyPick(defId: AncientId): GameState | null {
    if (!this.genesis) return null;
    const r = applyAction(this.genesis, this.viewerUid, { t: 'selectAncient', defId }, { now: this.clock(), online: true });
    return r.ok ? r.state : this.genesis;
  }

  private bothPicks(): Record<Uid, SetupPick> | null {
    const meta = this._meta!;
    const anc = this._setup.anc ?? {};
    return anc[meta.a] && anc[meta.b] ? anc : null;
  }

  /**
   * When this client may write a start marker that neither pick carried
   * (server time): at once for the later picker (pick `at`, ties by uid), and
   * START_FALLBACK_MS after the later pick for the earlier one. Normally the
   * second picker's pick carries the marker (pick()), and the first picker
   * must not race it: the pick and the head reach its listeners as separate
   * events, the pick often first.
   */
  private startWriteAt(picks: Record<Uid, SetupPick>): number {
    const me = this.viewerUid;
    const other = this.opponentUid() as Uid;
    const at = (p: SetupPick | undefined) => (typeof p?.at === 'number' ? p.at : 0);
    const mine = at(picks[me]);
    const theirs = at(picks[other]);
    return mine > theirs || (mine === theirs && me > other) ? 0 : Math.max(mine, theirs) + START_FALLBACK_MS;
  }

  /**
   * The head as the server has it, past the listener cache: get() answers from
   * an active listener's cache, but no listener covers this query at the match
   * root, so the server answers it. Null when there is no head; `head` is null
   * when the one there is malformed.
   */
  private async headOnServer(): Promise<{ readonly head: MatchHead | null } | null> {
    const db = this.db;
    const q = db.query(db.ref(this.client.db, matchPath(this.mid)), db.orderByKey(), db.equalTo('head'));
    const raw: unknown = (await db.get(q)).child('head').val();
    return raw === null || raw === undefined ? null : { head: readHead(raw) };
  }

  /** §6.4 steps 6-7: write the start marker if missing, then build and check S0. */
  private startGame(): void {
    if (this.startState || !this.seed || this._finding) return;
    const picks = this.bothPicks();
    if (!picks || this.handshakeWrites > 0) return;
    const meta = this._meta!;
    const built = buildStartState({ mid: this.mid, meta, seed: this.seed, picks, limits: this.limits });
    if (!this._head) {
      if (hasResult(this._result) || this.busy.has('start')) return;
      if (!built.ok) {
        this.raiseDispute({ seq: 0, why: 'start', detail: built.reason });
        return;
      }
      // Neither pick carried it so far as we know: the later picker writes it,
      // the earlier one only after START_FALLBACK_MS (schedule() wakes us then).
      if (this.clock() < this.startWriteAt(picks)) return;
      void this.task('start', async () => {
        // Ask the server first, so that the normal flow never writes a marker
        // the rules refuse: a head on the server is on its way to our listener.
        let onServer: { readonly head: MatchHead | null } | null = null;
        try {
          onServer = await this.headOnServer();
        } catch {
          // Unknown: write anyway; a refusal is harmless.
        }
        if (onServer) {
          const h = onServer.head;
          if (h && (!this._head || h.seq >= this._head.seq)) this._head = h;
          return;
        }
        if (this._head || hasResult(this._result) || this.disposed) return;
        const db = this.db;
        this.handshakeWrites += 1;
        try {
          await db.update(db.ref(this.client.db), startUpdate(this.mid, this.viewerUid, built.toAct, built.digest, db.serverTimestamp()));
        } finally {
          this.handshakeWrites -= 1;
        }
      }, () => {
        // Refused: the other client wrote the marker first (or a result exists).
      });
      return;
    }
    if (this.busy.has('start')) return;
    if (!built.ok) {
      this.raiseDispute({ seq: 0, why: 'start', detail: built.reason });
      return;
    }
    const bad = checkStartMarker(built, this._head);
    if (bad) {
      this.raiseDispute(bad);
      return;
    }
    this.startState = built;
    this.current = built.state;
    this.applied = 0;
    this.lastAt = built.at;
    this.digests = [built.digest];
    this.pregame = null;
    // A resume replays what the log already held in one go, shown as one snapshot.
    if (this.resumeUpTo > 0) this.pump(this.resumeUpTo, true);
    if (this.current) this.notify({ state: this.current, events: [], move: null });
  }

  /** Applies confirmed log entries in seq order (§6.6). `silentUpTo` replays without per-move notifications. */
  private pump(silentUpTo = 0, silentOnly = false): void {
    if (!this.current || this._finding) return;
    for (;;) {
      const n = this.applied + 1;
      if (silentOnly && n > silentUpTo) break;
      if (this.inFlightSeq === n) break; // our own write: wait for the server's value
      if (!this.entries.has(n)) break;
      // An entry and its head come in one update but through two listeners. A
      // subscriber may answer the entry at once, and that move counts on from this head.
      if (!this.confirmedHead || this.confirmedHead.seq < n) break;
      const raw = this.entries.get(n);
      const r = applyEntry(this.current, n, raw, { prevAt: this.lastAt, turnMs: this.limits.turnMs });
      if (!r.ok) {
        this.raiseDispute(r.finding);
        return;
      }
      this.entries.delete(n);
      this.rawLog[actionKey(n)] = raw;
      this.current = r.applied.state;
      this.applied = n;
      this.lastAt = r.applied.move.at;
      this.digests[n] = r.applied.digest;
      const update: SessionUpdate = { state: r.applied.state, events: r.applied.events, move: r.applied.move };
      if (n > silentUpTo) this.notify(update);
      this.resolveWaiters(n, r.applied.state, r.applied.events);
    }
  }

  /** At the tip: head.toAct must be toActOf(state) (§6.6). Only with server data. */
  private tip(): void {
    if (!this.current || this._finding || this.inFlightSeq !== null || this.busy.has('start')) return;
    const bad = checkTip(this.current, this.applied, this._head);
    if (bad) this.raiseDispute(bad);
  }

  /** Result handling (§6.7): check the opponent's claim, ok or dispute, lock, finality, cleanup. */
  private settle(): void {
    const result = this._result;
    if (!hasResult(result)) return;
    // Our own result write (a move with its claim, a deadline, an ok, a dispute)
    // reaches the listeners before the server accepts it, and is taken back if
    // refused: act on a result only once our write has settled (forgetting the
    // secret, clearing the lock and finishing cannot be undone).
    if (this.settling) return;
    const me = this.viewerUid;
    if (!this.done.has('secret-forgotten')) {
      this.done.add('secret-forgotten');
      forgetSecret(this.store, this.mid);
    }
    // The opponent's claim (§6.10 step 2): checked against the replay, then ok
    // or dispute. Until it is checked (or final) the lock stays, so that a
    // player who leaves first (a reload, the lobby) is offered the match again.
    let unchecked = false;
    const claim = result!.claim;
    const ranked = isRankedMeta(this._meta);
    // A setup forfeit (noreveal, ranked noancient) has no log to check: the rules checked it.
    const setupForfeit = claim?.why === 'noreveal' || claim?.why === 'noancient';
    if (claim && claim.by !== me && !setupForfeit && !this._finding && !result!.dispute && !result!.void) {
      const seq = typeof claim.seq === 'number' ? claim.seq : -1;
      // The claim, the head and the ending entry come in one update but through
      // three listeners: decide once the head and the replay have both reached it.
      const headSeq = this._head ? this._head.seq : -1;
      if (this.current && this.inFlightSeq === null && headSeq >= seq && this.applied >= Math.min(seq, headSeq)) {
        const bad = this.applied === seq && headSeq === seq
          ? checkClaim(this.current, claim, this._head)
          : { seq: Math.max(0, seq), why: 'claim' as const, detail: `claim seq ${seq}, head seq ${headSeq}, replayed ${this.applied}` };
        if (bad) {
          this.raiseDispute(bad);
        } else if (this.autoConfirm && !result!.ok?.[me] && !this.busy.has('ok') && !this.done.has('ok')) {
          this.confirm(ranked, !!result!.applied);
        }
      } else {
        unchecked = true;
      }
    }
    const outcome = this.outcome;
    if (ranked) this.settleRanked(outcome);
    if ((!unchecked || outcome.kind === 'final') && !this.done.has('active') && !this.busy.has('active')) {
      void this.task('active', async () => {
        const db = this.db;
        await db.remove(db.ref(this.client.db, activePath(me)));
        this.done.add('active');
      }, () => this.done.add('active'));
    }
    if (outcome.kind === 'nocontest' && !this.done.has('debug')) {
      this.done.add('debug');
      const d = result!.dispute ? Object.values(result!.dispute)[0] : undefined;
      const why = this._finding?.why ?? (result!.void ? result!.void.why : (d?.why ?? 'dispute'));
      const seq = this._finding?.seq ?? (d?.seq ?? (this._head?.seq ?? 0));
      this.saveDebug(why, seq);
    }
    if (outcome.kind === 'final' || outcome.kind === 'nocontest') this.finish();
  }

  /**
   * The claimer's opponent agrees with a claim that checked out (CONTRACT.md §6.7 step 2). A
   * casual match writes ok. A ranked one sends its ok with the whole apply (§6.12 step 2; a
   * concede too, so that the conceder has nothing left to send; confirmRanked() falls back to
   * the ok alone), or the ok alone with autoApply off.
   */
  private confirm(ranked: boolean, applied: boolean): void {
    const me = this.viewerUid;
    if (ranked && this.autoApply) {
      if (applied) return;
      void this.task('ok', async () => {
        const answer = await confirmRanked(this.client, this.mid, this.rankedOptions());
        this.done.add('ok');
        if (answer === 'refused') this.log.warn('[scape] the ok was refused (a dispute or a void may have come first)');
      });
      return;
    }
    void this.task('ok', async () => {
      const db = this.db;
      await db.set(db.ref(this.client.db, okPath(this.mid, me)), db.serverTimestamp());
      this.done.add('ok');
    }, () => this.done.add('ok'));
  }

  /**
   * Ranked (CONTRACT.md §6.12): apply a final result (a forfeit or a concede at once, a
   * claim once its opponent's ok is in or its window has passed), and let go of this
   * player's rk/pend lock once the match is applied, void or disputed.
   */
  private settleRanked(outcome: Outcome): void {
    const result = this.confirmedResult;
    this.applyWaitUntil = 0;
    if (this.autoApply && outcome.kind === 'final' && !result?.applied && !this.busy.has('ok')) {
      const at = Math.max(this.applyDueAt(result), this.applyAgainAt);
      if (this.clock() >= at) this.applyFinal();
      else if (!this.done.has('apply')) this.applyWaitUntil = at;
    }
    const over = !!result?.applied || !!result?.void || (!!result?.dispute && Object.keys(result.dispute).length > 0);
    if (over && !this.done.has('pend') && !this.busy.has('pend')) {
      void this.task('pend', async () => {
        // Once: the resolver of the next start clears a lock that is left.
        this.done.add('pend');
        await clearPending(this.client, this.mid, { uid: this.viewerUid, logger: this.log });
      });
    }
  }

  /**
   * When this client applies a final claim, so that the two pages of a match do not send the
   * same apply at once (the slower one would be refused): the claimer at once for a forfeit
   * (its opponent is away, or missed a setup step), else as soon as its opponent's ok is in;
   * the claimer's opponent once its own ok is written, which normally carries the apply (a
   * concede's winner included); either of them at claim.at + disputeWindowMs, when the other
   * one may be gone.
   */
  private applyDueAt(result: MatchResult | null): number {
    const claim = result?.claim;
    if (!claim || !this._meta) return 0;
    const me = this.viewerUid;
    if (claim.by === me) {
      if ((FORFEIT_WHYS as readonly ClaimWhy[]).includes(claim.why)) return 0;
      if (result!.ok?.[otherPlayer(this._meta, me)] !== undefined) return 0;
    } else if (this.done.has('ok')) {
      return 0;
    }
    return (typeof claim.at === 'number' ? claim.at : this.clock()) + this.limits.disputeWindowMs;
  }

  /** applyRanked() for this match, once (again after a 'not-final' answer, NOT_FINAL_AGAIN_MS later). */
  private applyFinal(): void {
    if (this.applyRunning || this.done.has('apply') || this.clock() < this.applyAgainAt) return;
    this.applyRunning = true;
    void applyRanked(this.client, this.mid, this.rankedOptions()).then((answer) => {
      this.applyRunning = false;
      this.applyAnswer = answer;
      if (answer === 'not-final') this.applyAgainAt = this.clock() + NOT_FINAL_AGAIN_MS;
      else this.done.add('apply');
      this.evaluate();
    });
  }

  /** The match is decided: lobby status back, release the hold (listeners stay until dispose). */
  private finish(): void {
    if (this.finished) return;
    this.finished = true;
    this.clearWake();
    this.setLobbyStatus('lobby');
    const release = this.release;
    this.release = null;
    release?.();
  }

  /** Wakes the driver for setup deadlines, finality, a stalled log, and an apply to ask again. */
  private schedule(): void {
    const now = this.clock();
    if (this.finished) {
      // A decided match: only a ranked apply waits (its time, or a 'not-final' answer: this clock ahead of the server's).
      if (this.applyWaitUntil > now && !this.done.has('apply')) this.setWake(this.applyWaitUntil);
      return;
    }
    let wake = Number.POSITIVE_INFINITY;
    const meta = this._meta!;

    // Rule-checked deadlines, automatic: the setup's noshow, noreveal and
    // noancient; a full log (maxseq), which nobody could finish; and stale only
    // for a lost secret. Never stale otherwise: TEST_LIMITS make every match
    // stale after 10 s.
    if (this.autoDeadlines && !hasResult(this._result)) {
      const plan = this.dueDeadline();
      if (plan) {
        const due = Math.max(plan.at + DEADLINE_MARGIN_MS, this.deadlineRetryAt);
        if (now >= due && !this.busy.has('deadline') && this.deadlineTries < DEADLINE_MAX_TRIES) {
          this.writeDeadline(plan.deadline);
        } else {
          wake = Math.min(wake, due);
        }
      }
    }

    // A start marker neither pick carried: wake when this client may write it.
    if (!this._head && !this.startState && this.seed && !hasResult(this._result)) {
      const picks = this.bothPicks();
      const at = picks ? this.startWriteAt(picks) : 0;
      if (at > now) wake = Math.min(wake, at);
    }

    // Finality of a claim by time (disputeWindowMs after it).
    if (hasResult(this._result)) {
      const at = nextFinalityAt(meta, this._result, this._presence, now, this.limits);
      if (at !== null) wake = Math.min(wake, at + DEADLINE_MARGIN_MS);
    }
    if (this.applyWaitUntil > now && !this.done.has('apply')) wake = Math.min(wake, this.applyWaitUntil);

    // A head ahead of the applied log: catch up if the entries do not arrive.
    if (this.current && this._head && this._head.seq > this.applied && this.inFlightSeq === null) {
      if (this.headAheadSince === null) this.headAheadSince = now;
      const due = this.headAheadSince + CATCH_UP_AFTER_MS;
      if (now >= due) {
        this.headAheadSince = now;
        void this.catchUp();
      }
      wake = Math.min(wake, this.headAheadSince + CATCH_UP_AFTER_MS);
    } else {
      this.headAheadSince = null;
    }

    this.setWake(wake);
  }

  /** The next rule-checked deadline this player may write, and when (server time). */
  private dueDeadline(): { readonly deadline: Deadline; readonly at: number } | null {
    const meta = this._meta!;
    const head = this._head;
    if (!head) {
      const setup = nextSetupDeadline(meta, this._setup, this.viewerUid, this.limits, false);
      if (setup) return setup;
      // Committed, but the secret is lost (missing here, or not the committed
      // one) and never revealed: no setup deadline can apply to this player, and
      // an opponent who left will not claim noreveal. Only stale ends the match.
      const lost = this._secretStatus === 'missing' || this._secretStatus === 'mismatch';
      if (lost && this.phase === 'handshake' && !this._setup.r?.[this.viewerUid]) {
        return { deadline: { kind: 'void', why: 'stale' }, at: meta.at + this.limits.staleMatchMs };
      }
      return null;
    }
    // A full log: no move fits (the head rule caps seq at maxSeq), so only the
    // maxseq void ends the match. Either player writes it, once caught up.
    if (head.seq >= this.limits.maxSeq && this.inFlightSeq === null && this.applied === head.seq) {
      return { deadline: { kind: 'void', why: 'maxseq' }, at: 0 };
    }
    return null;
  }

  private writeDeadline(deadline: Deadline): void {
    const me = this.viewerUid;
    this.deadlineTries += 1;
    void this.task('deadline', async () => {
      const db = this.db;
      if (deadline.kind === 'void') {
        const v: Stamped<ResultVoid> = { why: deadline.why, by: me, at: db.serverTimestamp() };
        await db.set(db.ref(this.client.db, voidPath(this.mid)), v);
      } else {
        // noreveal, or in a ranked match noancient: a forfeit, and this player wins.
        await db.set(db.ref(this.client.db, claimPath(this.mid)), { w: me, why: deadline.why, by: me, at: db.serverTimestamp() });
      }
    }, () => {
      // Not yet by the server's clock, or the opponent acted: decide again shortly.
      this.deadlineRetryAt = this.clock() + DEADLINE_RETRY_MS;
    });
  }

  private setWake(at: number): void {
    if (this.disposed || !Number.isFinite(at)) {
      if (!Number.isFinite(at)) this.clearWake();
      return;
    }
    if (this.wakeTimer !== null && at >= this.wakeAt) return;
    this.clearWake();
    this.wakeAt = at;
    const delay = Math.max(10, Math.min(at - this.clock(), 60_000));
    this.wakeTimer = setTimeout(() => {
      this.wakeTimer = null;
      this.wakeAt = Number.POSITIVE_INFINITY;
      this.evaluate();
    }, delay);
  }

  private clearWake(): void {
    if (this.wakeTimer !== null) clearTimeout(this.wakeTimer);
    this.wakeTimer = null;
    this.wakeAt = Number.POSITIVE_INFINITY;
  }

  // ── Moves (§6.5) ─────────────────────────────────────────────────────────────

  private async submitNow(raw: GameAction, opts: SubmitOptions): Promise<SubmitResult> {
    const fail = (code: SubmitFailure, reason: string): SubmitResult => ({ ok: false, code, reason });
    if (this.disposed) return fail('disposed', 'the session was closed');
    if (opts.ifSeq !== undefined && (this.applied !== opts.ifSeq || (this._head !== null && this._head.seq !== opts.ifSeq))) {
      return fail('stale', `the match moved on from seq ${opts.ifSeq} (applied ${this.applied}, head ${this._head?.seq ?? 'none'})`);
    }
    if (!this.current || this._finding || this._error || hasResult(this._result)) {
      return fail('not-playing', hasResult(this._result) ? 'the match is over' : 'the match is not in play');
    }
    if (this._head && this._head.seq > this.applied) {
      await this.catchUp();
      if (this._head && this._head.seq > this.applied) return fail('behind', 'the log is still arriving; try again');
      if (!this.current || this._finding || hasResult(this._result)) return fail('not-playing', 'the match is over');
    }
    const seq = this.applied + 1;
    if (seq > this.limits.maxSeq) return fail('refused', 'the match reached its move limit');
    const prepared = prepareMove(this.current, this.viewerUid, raw, { mid: this.mid, seq, now: this.clock() });
    if (!prepared.ok) return fail('illegal', prepared.reason);
    // The replayed state decides whose turn it is (the tip check keeps head.toAct equal to it).
    if (toActOf(this.current) !== this.viewerUid && !ANY_TIME_ACTIONS.has(prepared.action.t)) {
      return fail('not-your-turn', 'it is not your turn');
    }
    const head = this.confirmedHead;
    if (!head || head.seq !== this.applied) return fail('behind', 'the log is still arriving; try again');
    // The action budget (CONTRACT.md §4.7): the rules would refuse it, so say why and write nothing.
    const used = this.viewerUid === this._meta!.a ? head.na : head.nb;
    if (used >= this.limits.maxActsPerPlayer && !isBudgetFree(prepared.action.t)) {
      return fail(BUDGET_SPENT_CODE, budgetSpentReason(this.limits));
    }
    const db = this.db;
    const map = moveUpdate(prepared.write, db.serverTimestamp(), { meta: this._meta!, head });
    const applied = new Promise<SubmitResult>((resolve) => this.waiters.push({ seq, resolve }));
    this.inFlightSeq = seq;
    try {
      await db.update(db.ref(this.client.db), map);
    } catch (e) {
      this.inFlightSeq = null;
      this.dropWaiters(seq);
      this.evaluate();
      void this.catchUp();
      if (isPermissionDenied(e)) {
        return fail('refused', 'the server refused the move (the head moved or a result exists); the state was re-read');
      }
      return fail('error', errorText(e));
    }
    this.inFlightSeq = null;
    this.evaluate();
    return applied;
  }

  private resolveWaiters(seq: number, state: GameState, events: readonly GameEvent[]): void {
    const keep: Waiter[] = [];
    for (const w of this.waiters) {
      if (w.seq === seq) w.resolve({ ok: true, seq, state, events });
      else keep.push(w);
    }
    this.waiters = keep;
  }

  private dropWaiters(seq: number): void {
    this.waiters = this.waiters.filter((w) => w.seq !== seq);
  }

  // ── Disputes and failures ──────────────────────────────────────────────────

  /** §6.6: record the mismatch, write dispute/{me} unless the claim is final, save the debug log. */
  private raiseDispute(f: Finding): void {
    if (this._finding) return;
    this._finding = f;
    this.log.warn('[scape] no contest', { mid: this.mid, seq: f.seq, why: f.why, detail: f.detail });
    for (const w of this.waiters.splice(0)) w.resolve({ ok: false, code: 'not-playing', reason: `no contest: ${f.detail}` });
    const result = this._result;
    // Our own writes in flight count here: a dispute behind them would be refused.
    const blocked = !!result?.void || !!result?.dispute?.[this.viewerUid] || this.outcomeOf(result).kind === 'final';
    if (!this.done.has('debug')) {
      this.done.add('debug');
      this.saveDebug(f.why, f.seq, f.detail);
    }
    if (blocked || this.busy.has('dispute')) return;
    // Ranked: with its record and both counters, sent again until it is in or the claim is
    // final. Casual: alone, its record after it when an account is involved (ranked.ts).
    const seq = disputeSeq(f.seq, this.limits);
    const digest = (n: number) => (n >= 0 && typeof this.digests[n] === 'string' ? { [n === seq ? 'hx' : 'hp']: this.digests[n] } : {});
    void this.task('dispute', async () => {
      const answer = await disputeMatch(this.client, {
        mid: this.mid, meta: this._meta!, seq, why: f.why, detail: f.detail, ...digest(seq - 1), ...digest(seq),
      }, this.rankedOptions());
      if (answer === 'too-late' || answer === 'gave-up') this.log.warn('[scape] the dispute was refused (the claim may already be final)');
    });
  }

  private saveDebug(why: string, seq: number, detail?: string): void {
    const actions: Record<string, unknown> = { ...this.rawLog };
    for (const [n, v] of this.entries) actions[actionKey(n)] = v;
    const log = buildDebugLog({
      mid: this.mid,
      me: this.viewerUid,
      savedAt: Date.now(),
      why,
      seq,
      ...(detail !== undefined ? { detail } : {}),
      meta: this._meta,
      setup: this._setup,
      head: this._head,
      actions,
      presence: this._presence,
      result: this._result,
      digests: [...this.digests],
    });
    saveDebugLog(this.store, this.mid, log);
  }

  private fail(reason: string): void {
    if (this._error) return;
    this._error = reason;
    this.log.warn('[scape] online match:', reason);
    for (const w of this.waiters.splice(0)) w.resolve({ ok: false, code: 'not-playing', reason });
    this.finish();
    this.emitChange();
  }

  // ── Plumbing ───────────────────────────────────────────────────────────────

  /**
   * Runs an async step once at a time under `name`, then re-evaluates. A
   * permission error goes to `onRefused` (a lost race or a window not open yet);
   * other errors are logged.
   */
  private async task(name: string, run: () => Promise<void>, onRefused?: () => void): Promise<void> {
    if (this.busy.has(name)) return;
    this.busy.add(name);
    try {
      await run();
    } catch (e) {
      if (isPermissionDenied(e)) onRefused?.();
      else if (!this.disposed) this.log.warn(`[scape] match ${name}:`, errorText(e));
    } finally {
      this.busy.delete(name);
      this.evaluate();
    }
  }

  private notify(update: SessionUpdate): void {
    for (const l of [...this.updateListeners]) this.safeCall(() => l(update));
  }

  private emitChange(): void {
    if (this.disposed) return;
    for (const l of [...this.changeListeners]) this.safeCall(l);
    if (this.rankedListeners.size === 0) return;
    const ranked = this.rankedResult;
    const key = JSON.stringify(ranked);
    for (const entry of [...this.rankedListeners]) {
      if (entry.key === key) continue;
      entry.key = key;
      this.safeCall(() => entry.listener(ranked));
    }
  }

  private safeCall(fn: () => void): void {
    try {
      fn();
    } catch (e) {
      this.log.warn('[scape] match listener threw:', errorText(e));
    }
  }

  private setLobbyStatus(status: PresenceStatus): void {
    if (!this.lobby) return;
    this.lobby.setStatus(status).catch((e: unknown) => this.log.warn('[scape] lobby status:', errorText(e)));
  }
}

export type { AppliedMove };
