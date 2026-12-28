// OnlineMatchSession: the per-match protocol client (CONTRACT.md §6.3–§6.7).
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
//    seq order, and its digest is checked (§6.6). A mismatch is a dispute. The
//    head isn't listened to: it follows from each entry (headAfter());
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
import type { DataSnapshot } from 'firebase/database';
import type { GameState } from '../../types';
import type { ActionType, AncientId, GameAction, Uid } from '../../game/actions/types';
import type { GameEvent } from '../../game/events';
import { applyAction } from '../../game/reducer';
import { errorText, isPermissionDenied } from '../../net/answers';
import { retainOnline, type FirebaseClient } from '../../net/firebase';
import { Listeners } from '../../net/listeners';
import { fromServer, headOf, metaOf } from '../../net/matchRows';
import { isObject } from '../../net/rows';
import { serverNow as pageServerNow } from '../../net/serverTime';
import { readName, type PresenceStatus } from '../../net/presence';
import {
  ANCIENT_IDS, BUDGET_FREE_ACTIONS, LIMITS, PROTOCOL_VERSION, actionKey, actionsPath, activePath, claimPath, commitPath, finalAt,
  headAfter, headAtStart, headPath, isDisputed, isRankedMeta, isSettled, isSkin, matchPath, moveUpdate, okPath, otherPlayer, parseActionKey,
  pickUpdate, presencePath, resultPath, revealPath, setupPath, startUpdate, voidPath,
  type Limits, type MatchHead, type MatchId, type MatchMeta, type MatchPresenceValue,
  type MatchResult, type MatchSetup, type Outcome, type ResultVoid, type SetupPick, type Stamped,
} from '../../net/contract';
import { browserStore, memoryStore, type KeyValueStore } from '../../net/store';
import { inTime } from '../../net/waiting';
import {
  commitFor, cryptoRandomBytes, deriveSeed, newSecret, nextSetupDeadline, revealMatchesCommit,
  type RandomBytes, type SetupDeadline,
} from './handshake';
import { OwnMatchPresence } from './matchPresence';
import { ANY_TIME_ACTIONS, claimDue, prepareMove, toActOf } from './moves';
import { sessionClosed, sessionOpened } from './openSessions';
import { applyEntry, buildGenesis, buildStartState, checkClaim, checkStartMarker, checkTip, type StartState } from './replay';
import {
  NOT_FINAL_AGAIN_MS, applyRanked, clearPending, confirmRanked, disputeMatch, onRankedActivity, rankedActivity,
  type ApplyAnswer, type RankedOptions,
} from './ranked';
import { applyDueAt, buildDebugLog, disputeSeq, hasResult, nextFinalityAt, outcomeAt, rankedResultOf, type RankedResult } from './result';
import { forgetSecret, loadSecret, saveDebugLog, saveSecret } from './storage';
import { DEADLINE_MARGIN_MS, retryAfter } from './times';
import { webCryptoDigest, type DigestProvider } from './sha256';
import type {
  Finding, OpponentInfo, PickView, SecretStatus, SessionListener, SessionPhase, SessionUpdate,
  SimpleResult, SubmitFailure, SubmitOptions, SubmitResult,
} from './types';

/** How long the last move may wait for its claim, or a claim for its move, before the match is read again. */
export const CATCH_UP_AFTER_MS = 1500;
/**
 * When neither pick carried the start marker (simultaneous picks), the later
 * picker writes it; the earlier picker only this long after the later pick,
 * if it is still missing.
 */
export const START_FALLBACK_MS = 1500;
/** The longest opponentNameRead() (and so whenReady()) waits for the opponent's guest name. */
export const OPPONENT_NAME_WAIT_MS = 2000;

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
   * true): noshow, noreveal, noancient, maxseq, version, and stale only for a player
   * who committed but lost the secret (see dueDeadline).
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

interface Waiter {
  readonly seq: number;
  /** The payload that was sent: another player's move, or none, may come to stand at `seq`. */
  readonly a: string;
  readonly resolve: (r: SubmitResult) => void;
}

/** A rule-checked deadline write: a setup forfeit or void, or the stale, maxseq or version void. */
type Deadline = SetupDeadline | { readonly kind: 'void'; readonly why: 'stale' | 'maxseq' | 'version' };

function readRecord<T>(v: unknown): Record<string, T> {
  return isObject(v) ? (v as Record<string, T>) : {};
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
  /**
   * The head: from the server until the game runs, then always the one of the state shown. Each
   * entry carries it on, and the server's own takes its place whenever it is read (readLog()).
   */
  private _head: MatchHead | null = null;
  /** Stops listening to the head; nothing once the game runs. */
  private headOff: (() => void) | null = null;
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
  private secretStatus: SecretStatus = 'unknown';
  private readonly revealOk = new Map<Uid, boolean>();
  private seed: string | null = null;
  private genesis: GameState | null = null;
  private pregame: GameState | null = null;
  private startState: StartState | null = null;
  private handshakeWrites = 0;

  // Game.
  private current: GameState | null = null;
  private applied = -1;
  private digests: string[] = [];
  private inFlightSeq: number | null = null;
  private waiters: Waiter[] = [];
  private queue: Promise<unknown> = Promise.resolve();
  private _finding: Finding | null = null;

  // Tasks: one-shot writes and async checks, by name.
  private readonly busy = new Set<string>();
  private readonly done = new Set<string>();
  private startTries = 0;
  private startRetryAt = 0;
  private deadlineTries = 0;
  private deadlineRetryAt = 0;

  // Ranked (CONTRACT.md §6.12).
  /** This page has replayed the opponent's claim, and it is true. */
  private agreed = false;
  private applyRunning = false;
  /** What this session's apply came to; null before it has. */
  private applyAnswer: ApplyAnswer | null = null;
  /** After a 'not-final' answer: not before this server time again. */
  private applyAgainAt = 0;
  /** A final result this session applies later (server time, see applyDueAt()); 0 when none. */
  private applyWaitUntil = 0;

  // Listeners and lifecycle.
  private readonly offs: Array<() => void> = [];
  /** Takes the log's listener off; null while there is none (followLog()). */
  private logOff: (() => void) | null = null;
  private readonly updates = new Listeners<[SessionUpdate]>("a match's moves");
  private readonly changes = new Listeners('a match');
  private readonly rankedResults = new Listeners<[RankedResult]>("a ranked match's result");
  private startPromise: Promise<void> | null = null;
  private joined = false;
  private disposed = false;
  private finished = false;
  private _error: string | null = null;
  private release: (() => void) | null = null;
  private connected = false;
  /** This player's row at the match; null without a screen. */
  private readonly myRow: OwnMatchPresence | null;
  private evaluating = false;
  private again = false;
  private wakeTimer: ReturnType<typeof setTimeout> | null = null;
  private wakeAt = Number.POSITIVE_INFINITY;
  /** Since when the last move or its claim is missing (schedule()). */
  private missingSince: number | null = null;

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
    this.myRow = this.headless ? null : new OwnMatchPresence(this.client, this.mid, this.viewerUid, (what, e) => this.log.warn(`[scape] ${what}`, errorText(e)));
    // The path builders throw on a malformed mid or uid before anything is read.
    matchPath(this.mid);
    presencePath(this.viewerUid);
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
   * ended before it started, or one of another version). whenReady() waits for
   * the state while this is true.
   */
  get rebuilding(): boolean {
    const meta = this._meta;
    if (!this.joined || this._error || this.disposed || this.current || this._finding || !this._head || !meta) return false;
    if (meta.v !== PROTOCOL_VERSION) return false;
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
    await inTime(this.nameRead, timeoutMs);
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
    let last = '';
    const hear = (result: RankedResult) => {
      const next = JSON.stringify(result);
      if (next === last) return;
      last = next;
      listener(result);
    };
    const off = this.rankedResults.add(hear);
    hear(this.rankedResult);
    return off;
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

  /** The head of state(): seq, who wrote it and when, who is to act and since when. */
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
    return this.updates.add(listener);
  }

  /**
   * Any change of the session: phase, head, presence, result, outcome, state.
   * dispose() fires it one last time (phase 'ended') before it drops the
   * listeners.
   */
  onChange(listener: () => void): () => void {
    return this.changes.add(listener);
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
   * the applied seq still equals `ifSeq`; otherwise resolve
   * `{ok: false, code: 'stale'}` without checking or writing. Use it for moves
   * decided on a given state (a claimTimeout armed for head N must not apply to
   * the step after the player's own move N+1).
   */
  submit(action: GameAction, opts: SubmitOptions = {}): Promise<SubmitResult> {
    const run = this.queue.then(() => this.submitNow(action, opts));
    this.queue = run.catch(() => undefined);
    return run;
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
      const refused = await this.sendPick(defId, pickOnly, map);
      if (refused !== null) return { ok: false, reason: refused };
      this.pregame = this.withMyPick(defId);
      if (this.pregame && !this.current) this.updates.tell({ state: this.pregame, events: [], move: null });
      return { ok: true };
    } finally {
      this.handshakeWrites -= 1;
      this.busy.delete('pick');
      this.evaluate();
    }
  }

  /** Writes the pick, with the start marker when `map` has one. Null once it counts, otherwise why it doesn't. */
  private async sendPick(defId: AncientId, pickOnly: Record<string, unknown>, map: Record<string, unknown>): Promise<string | null> {
    const db = this.db;
    try {
      try {
        await db.update(db.ref(this.client.db), map);
      } catch (e) {
        // A merged start marker that was refused must not block the pick itself.
        if (map === pickOnly || !isPermissionDenied(e) || hasResult(this._result) || this.disposed) throw e;
        await db.update(db.ref(this.client.db), pickOnly);
      }
      return null;
    } catch (e) {
      // Refused, and there all the same: the connection ended before the server's answer came, and the SDK sent it again.
      if (this._setup.anc?.[this.viewerUid]?.d === defId) return null;
      return isPermissionDenied(e) ? 'the pick was refused (the window may have closed)' : errorText(e);
    }
  }

  /**
   * Reads the log from the next unapplied seq and the stored head (§6.6): after a refused
   * write, on reconnect, and when the last move or its claim doesn't come.
   */
  catchUp(): Promise<void> {
    if (!this._meta || this.disposed) return Promise.resolve();
    if (!this.catchingUp) {
      this.catchingUp = this.readLog().finally(() => {
        this.catchingUp = null;
        this.followLog();
      });
    }
    return this.catchingUp;
  }

  private catchingUp: Promise<void> | null = null;

  private async readLog(): Promise<void> {
    const db = this.db;
    try {
      const from = Math.max(1, this.applied + 1);
      // With an end, which followLog()'s query doesn't have: the SDK answers a query that is listened to from what
      // it shows there, and that includes a move of this page's that the server is about to refuse.
      const all = [db.orderByKey(), db.startAt(actionKey(from)), db.endAt(actionKey(this.limits.maxSeq))];
      const q = db.query(db.ref(this.client.db, actionsPath(this.mid)), ...all);
      const [log, onServer] = await Promise.all([db.get(q), fromServer(this.client, this.mid, 'head')]);
      if (this.disposed) return;
      log.forEach((child) => {
        this.ingestEntry(child.key, child.val());
      });
      this.pump();
      if (this.inFlightSeq === null) this.tip(headOf(onServer));
    } catch (e) {
      if (!this.disposed) this.log.warn('[scape] match catch-up failed:', errorText(e));
    } finally {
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
    if (this.logOff) this.offs.push(this.logOff);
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
    this.updates.clear();
    this.rankedResults.clear();
    sessionClosed(this.client, this);
    // One last change past emitChange()'s disposed guard: phase reads 'ended'
    // now, and whoever waits on it (whenReady()) must hear so.
    this.changes.tell();
    this.changes.clear();
    const release = this.release;
    this.release = null;
    // Start the leave writes before releasing the hold: the connection stays open
    // for OFFLINE_GRACE_MS after the last hold. Whichever request a close cuts
    // off, presence ends up off (see OwnMatchPresence.leave()).
    const leaving = this.joined && this._meta && !this._error ? this.myRow?.leave() : this.myRow?.stop();
    if (!wasFinished) this.setLobbyStatus('lobby');
    release?.();
    await leaving;
  }

  // ── Join ───────────────────────────────────────────────────────────────────

  private async join(): Promise<void> {
    if (this.disposed) return;
    sessionOpened(this.client, this);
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
    const meta = metaOf(node.meta);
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
    this._head = headOf(node.head);
    this._result = isObject(node.result) ? (node.result as MatchResult) : null;
    this._presence = readRecord<MatchPresenceValue>(node.presence);
    for (const [key, value] of Object.entries(readRecord<unknown>(node.actions))) this.ingestEntry(key, value);
    this.listen();
    this.joined = true;
    if (!hasResult(this._result)) this.setLobbyStatus('match');
    void this.readOpponentName();
    this.evaluate();
  }

  /** What becomes of a listener that the server ends. */
  private listenerFailed(what: string): (e: Error) => void {
    return (e) => {
      if (this.disposed) return;
      this.log.warn(`[scape] match listener (${what}) failed:`, e.message);
      if (isPermissionDenied(e) && !this._error) this.fail('the match can no longer be read');
    };
  }

  private listen(): void {
    const db = this.db;
    const base = this.client.db;
    this.offs.push(db.onValue(db.ref(base, '.info/connected'), (snap) => this.onConnected(snap.val() === true)));
    this.offs.push(db.onValue(db.ref(base, setupPath(this.mid)), (snap) => {
      this._setup = isObject(snap.val()) ? (snap.val() as MatchSetup) : {};
      this.evaluate();
    }, this.listenerFailed('setup')));
    if (!this._head) {
      this.headOff = db.onValue(db.ref(base, headPath(this.mid)), (snap) => {
        this._head = headOf(snap.val());
        this.evaluate();
      }, this.listenerFailed('head'));
      this.offs.push(this.headOff);
    }
    this.offs.push(db.onValue(db.ref(base, resultPath(this.mid)), (snap) => {
      this._result = isObject(snap.val()) ? (snap.val() as MatchResult) : null;
      this.evaluate();
    }, this.listenerFailed('result')));
    this.offs.push(db.onValue(db.ref(base, `${matchPath(this.mid)}/presence`), (snap) => {
      this._presence = readRecord<MatchPresenceValue>(snap.val());
      this.myRow?.onRow(this._presence[this.viewerUid]);
      this.evaluate();
    }, this.listenerFailed('presence')));
    this.followLog();
  }

  /**
   * Listens to the log from the first entry that isn't here yet. When a connection comes back, the
   * server sends a listener everything in its range again if anything there has changed: so this
   * listener goes with the connection, and comes back when the missed entries are in (catchUp()).
   * It waits for an own move that is on its way: the SDK would show it here with the time that it
   * guesses, and that could be applied before the server's.
   */
  private followLog(): void {
    if (this.logOff || this.disposed || this.inFlightSeq !== null) return;
    const db = this.db;
    const from = Math.max(0, this.applied, ...this.entries.keys()) + 1;
    const q = db.query(db.ref(this.client.db, actionsPath(this.mid)), db.orderByKey(), db.startAt(actionKey(from)));
    const put = (snap: DataSnapshot) => {
      this.ingestEntry(snap.key, snap.val());
      this.evaluate();
    };
    const taken = (snap: DataSnapshot) => {
      const n = parseActionKey(snap.key);
      if (n !== null && n > this.applied) this.entries.delete(n);
      this.evaluate();
    };
    const failed = this.listenerFailed('actions');
    const offs = [db.onChildAdded(q, put, failed), db.onChildChanged(q, put, failed), db.onChildRemoved(q, taken, failed)];
    this.logOff = () => {
      for (const off of offs) off();
    };
  }

  /** Keeps one raw log entry until it is applied. An applied one is history: the log is write-once. */
  private ingestEntry(key: string | null, value: unknown): void {
    const n = parseActionKey(key);
    if (n !== null && n > this.applied && value !== null && value !== undefined) this.entries.set(n, value);
  }

  private async readOpponentName(): Promise<void> {
    const o = this.opponentUid();
    try {
      if (!o) return;
      const name = await readName(this.client, o);
      if (name === null || this.disposed) return;
      this.oppName = name;
      this.emitChange();
    } catch {
      // The name is cosmetic.
    } finally {
      this.nameSettle();
    }
  }

  private onConnected(now: boolean): void {
    if (this.disposed || now === this.connected) return;
    this.connected = now;
    this.myRow?.onConnected(now);
    if (this.current && now) void this.catchUp();
    if (this.current && !now && this.inFlightSeq === null) {
      this.logOff?.();
      this.logOff = null;
    }
    this.emitChange();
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
    if (this._error || !this._meta) return;
    // Another version's match can't be played here: its moves, its times and what the rules want of a head are others.
    if (this._meta.v === PROTOCOL_VERSION) {
      this.handshake();
      this.startGame();
      this.pump();
    }
    this.sendDispute();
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
    return outcomeAt(this._meta, result, this.clock(), this.limits);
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
    if (this.secretStatus === 'unknown' && !this.busy.has('secret')) {
      if (c[me]) {
        const stored = this.secret ?? loadSecret(this.store, this.mid);
        if (!stored) {
          this.secretStatus = 'missing';
        } else {
          void this.task('secret', async () => {
            const ok = await revealMatchesCommit(stored, c[me].h, this.digestProvider);
            this.secret = ok ? stored : null;
            this.secretStatus = ok ? 'ok' : 'mismatch';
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
          const commit = (looks: { k?: string }) => db.set(db.ref(this.client.db, commitPath(this.mid, me)), { h, at: db.serverTimestamp(), ...looks });
          if (this.skin === null) await commit({});
          // Refused with the card back, for a row that the database doesn't have: looks must not cost a match.
          else await commit({ k: this.skin }).catch(() => commit({}));
          this.secretStatus = 'ok';
        }, () => {
          // Refused: the commit exists already (another tab) or a result froze the setup.
        });
      }
    }

    // Reveal once both commits exist.
    if (
      !frozen && c[me] && c[other] && !r[me] && this.secretStatus === 'ok' && this.secret
      && !this.busy.has('commit') && !this.busy.has('reveal')
    ) {
      const s = this.secret;
      void this.task('reveal', async () => {
        const db = this.db;
        await db.set(db.ref(this.client.db, revealPath(this.mid, me)), { s, at: db.serverTimestamp() });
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
        if (!this.current && !this._head) this.updates.tell({ state: this.pregame ?? this.genesis, events: [], move: null });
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
      if (this.clock() < this.startWriteAt(picks) || performance.now() < this.startRetryAt) return;
      void this.task('start', async () => {
        // Ask the server first, so that the normal flow never writes a marker
        // the rules refuse: a head on the server is on its way to our listener.
        let onServer: unknown = null;
        try {
          onServer = await fromServer(this.client, this.mid, 'head');
        } catch {
          // Unknown: write anyway; a refusal is harmless.
        }
        if (onServer !== null) {
          this._head ??= headOf(onServer);
          return;
        }
        if (this._head || hasResult(this._result) || this.disposed) return;
        const db = this.db;
        this.handshakeWrites += 1;
        try {
          await db.update(db.ref(this.client.db), startUpdate(this.mid, this.viewerUid, built.toAct, built.digest, db.serverTimestamp(), built.at));
        } finally {
          this.handshakeWrites -= 1;
        }
      }, () => {
        // Refused: the other client wrote the marker first, or a result exists; either is on its way here. If it is
        // neither, the server takes no marker of this page's: not again at once.
        this.startTries += 1;
        this.startRetryAt = performance.now() + retryAfter(this.startTries);
      });
      return;
    }
    // The moves up to this head (the game went on while this page was away) come through a listener of their own.
    if (this.busy.has('start') || this.entries.size < this._head.seq) return;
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
    this.digests = [built.digest];
    this.pregame = null;
    this.headOff?.();
    // From here on the head is this page's own, worked out from the picks and the log. The stored one is only compared with it.
    const stored = this._head;
    this._head = headAtStart(stored.by, built.toAct, built.digest, stored.at, built.at);
    // A resume replays what the log already held in one go, shown as one snapshot.
    this.pump(stored.seq);
    this.updates.tell({ state: this.current, events: [], move: null });
    this.tip(stored);
  }

  /** Applies confirmed log entries in seq order (§6.6), each with a notification, or the ones up to `silentUpTo` without any. */
  private pump(silentUpTo?: number): void {
    if (!this.current || this._finding) return;
    for (;;) {
      const n = this.applied + 1;
      if (silentUpTo !== undefined && n > silentUpTo) break;
      if (this.inFlightSeq === n) break; // our own write: wait for the server's value
      if (!this.entries.has(n)) break;
      const raw = this.entries.get(n);
      const r = applyEntry(this.current, n, raw, this.limits);
      if (!r.ok) {
        this.raiseDispute(r.finding);
        return;
      }
      const { state, events, move, digest } = r.applied;
      this.entries.delete(n);
      this.rawLog[actionKey(n)] = raw;
      this.current = state;
      this.applied = n;
      this.digests[n] = digest;
      this._head = headAfter({ meta: this._meta!, head: this._head! }, { seq: n, by: move.by, toAct: toActOf(state), h: digest }, move.at);
      if (silentUpTo === undefined) this.updates.tell({ state, events, move });
      this.resolveWaiters(n, move.by, raw, state, events);
    }
  }

  /**
   * The stored head against this page's own (§6.6). Its writer may have put a false toAct there, or
   * taken one back that moved their waiting time onto the other player's game clock. The rules
   * then refuse this player's next write, and a refused write reads the stored one (readLog()).
   */
  private tip(stored: MatchHead | null): void {
    const bad = this.current && this._head && checkTip(this._head, stored);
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
    if (claim && claim.by !== me && !setupForfeit && !this._finding && !isDisputed(result) && !result!.void) {
      // The claim and the ending entry come in one update but through two listeners.
      if (this.current && this.applied >= (claim.seq ?? 0)) {
        const bad = checkClaim(this.current, claim, this._head);
        if (bad) {
          this.raiseDispute(bad);
        } else {
          this.agreed = true;
          if (this.autoConfirm && !result!.ok?.[me] && !this.busy.has('ok') && !this.done.has('ok')) this.confirm(ranked, !!result!.applied);
        }
      } else {
        unchecked = true;
      }
    }
    // So does it until this page's own dispute is in.
    if (this._finding && !isDisputed(result) && !result!.void) unchecked = true;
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
   * Ranked (CONTRACT.md §6.12): apply a final result when it is this player's turn
   * (applyDueAt()), and let go of its rk/pend lock once the match is applied, void or disputed.
   */
  private settleRanked(outcome: Outcome): void {
    const result = this.confirmedResult;
    this.applyWaitUntil = 0;
    // Never a result that this page has found to be wrong.
    if (this.autoApply && !this._finding && outcome.kind === 'final' && !result?.applied && !this.busy.has('ok')) {
      const claim = result!.claim!;
      // The opponent's claim waits here until this page's own replay agrees with it.
      const due = claim.by === this.viewerUid || this.agreed
        ? applyDueAt(this._meta!, { ...result, claim }, this.viewerUid, this.limits)
        : finalAt(claim, this.limits);
      const at = Math.max(due, this.applyAgainAt);
      if (this.clock() >= at) this.applyFinal();
      else if (!this.done.has('apply')) this.applyWaitUntil = at;
    }
    if (isSettled(result) && !this.done.has('pend') && !this.busy.has('pend')) {
      void this.task('pend', async () => {
        // Once: the resolver of the next start clears a lock that is left.
        this.done.add('pend');
        await clearPending(this.client, this.mid, { uid: this.viewerUid, logger: this.log });
      });
    }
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
    // noancient; a full log (maxseq) and another version's match (version),
    // which nobody could finish; and stale only for a lost secret. Never stale
    // otherwise: TEST_LIMITS make every match stale after 10 s.
    if (this.autoDeadlines && !hasResult(this._result)) {
      const plan = this.dueDeadline();
      if (plan) {
        const wait = Math.max(plan.at + DEADLINE_MARGIN_MS - now, this.deadlineRetryAt - performance.now());
        if (wait > 0) wake = Math.min(wake, now + wait);
        else if (!this.busy.has('deadline')) this.writeDeadline(plan.deadline);
      }
    }

    // A start marker neither pick carried: wake when this client may write it.
    if (!this._head && !this.startState && this.seed && !hasResult(this._result)) {
      const picks = this.bothPicks();
      const at = picks ? Math.max(this.startWriteAt(picks), now + this.startRetryAt - performance.now()) : 0;
      if (at > now) wake = Math.min(wake, at);
    }

    // Finality of a claim by time.
    if (hasResult(this._result)) {
      const at = nextFinalityAt(meta, this._result, now, this.limits);
      if (at !== null) wake = Math.min(wake, at + DEADLINE_MARGIN_MS);
    }
    if (this.applyWaitUntil > now && !this.done.has('apply')) wake = Math.min(wake, this.applyWaitUntil);

    // The move that ends the game and its claim come in one update. When one of them doesn't,
    // the match is read again: an ending written without its claim has a false toAct (tip()).
    const missing = this.current !== null && this.inFlightSeq === null && this._finding === null
      && (hasResult(this._result) ? (this._result?.claim?.seq ?? 0) > this.applied : toActOf(this.current) === '');
    if (missing) {
      this.missingSince ??= now;
      if (now >= this.missingSince + CATCH_UP_AFTER_MS) {
        this.missingSince = now;
        void this.catchUp();
      }
      wake = Math.min(wake, this.missingSince + CATCH_UP_AFTER_MS);
    } else {
      this.missingSince = null;
    }

    this.setWake(wake);
  }

  /** The next rule-checked deadline this player may write, and when (server time). */
  private dueDeadline(): { readonly deadline: Deadline; readonly at: number } | null {
    const meta = this._meta!;
    // Begun by another version of the game: without a result it would hold both players for ever.
    if (meta.v !== PROTOCOL_VERSION) return { deadline: { kind: 'void', why: 'version' }, at: 0 };
    if (!this._head) {
      const setup = nextSetupDeadline(meta, this._setup, this.viewerUid, this.limits);
      if (setup) return setup;
      // Committed, but the secret is lost (missing here, or not the committed
      // one) and never revealed: no setup deadline can apply to this player, and
      // an opponent who left will not claim noreveal. Only stale ends the match.
      const lost = this.secretStatus === 'missing' || this.secretStatus === 'mismatch';
      if (lost && this.phase === 'handshake' && !this._setup.r?.[this.viewerUid]) {
        return { deadline: { kind: 'void', why: 'stale' }, at: meta.at + this.limits.staleMatchMs };
      }
      return null;
    }
    // A full log: no move fits (the head rule caps seq at maxSeq), so only the
    // maxseq void ends the match. Either player writes it.
    if (this.applied >= this.limits.maxSeq && this.inFlightSeq === null) {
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
      this.deadlineRetryAt = performance.now() + retryAfter(this.deadlineTries);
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
    if (opts.ifSeq !== undefined && this.applied !== opts.ifSeq) {
      return fail('stale', `the match moved on from seq ${opts.ifSeq} to ${this.applied}`);
    }
    if (!this.current || this._finding || this._error || hasResult(this._result)) {
      return fail('not-playing', hasResult(this._result) ? 'the match is over' : 'the match is not in play');
    }
    const seq = this.applied + 1;
    if (seq > this.limits.maxSeq) return fail('refused', 'the match reached its move limit');
    const prepared = prepareMove(this.current, this.viewerUid, raw, { mid: this.mid, seq, now: this.clock() });
    if (!prepared.ok) return fail('illegal', prepared.reason);
    if (toActOf(this.current) !== this.viewerUid && !ANY_TIME_ACTIONS.has(prepared.action.t)) {
      return fail('not-your-turn', 'it is not your turn');
    }
    // The action budget (CONTRACT.md §4.7): the rules would refuse it, so say why and write nothing.
    if (this.movesLeft() === 0 && !isBudgetFree(prepared.action.t)) {
      return fail(BUDGET_SPENT_CODE, budgetSpentReason(this.limits));
    }
    const db = this.db;
    const due = claimDue(this.current, this.viewerUid, prepared.action, this.limits);
    const map = moveUpdate({ ...prepared.write, ...(due !== undefined && { due }) }, db.serverTimestamp(), { meta: this._meta!, head: this._head! });
    const applied = new Promise<SubmitResult>((resolve) => this.waiters.push({ seq, a: prepared.write.a, resolve }));
    this.inFlightSeq = seq;
    try {
      await db.update(db.ref(this.client.db), map);
    } catch (e) {
      this.inFlightSeq = null;
      this.evaluate();
      // Whatever is sent next waits for what the server has: on a slow line the next claim would be on its way
      // before the stored head is here, and a head is compared only with nothing in flight (readLog()).
      const before = this.catchingUp !== null;
      await this.catchUp();
      // That one had begun before the move was refused, as on a line that has just come back: it can't show the move.
      if (before && this.waiters.some((w) => w.seq === seq)) await this.catchUp();
      // Answered meanwhile: the move is in the log. The connection ended before the server's answer came, and
      // the SDK sent the move again.
      if (!this.waiters.some((w) => w.seq === seq)) return applied;
      this.dropWaiters(seq);
      if (isPermissionDenied(e)) {
        return fail('refused', 'the server refused the move (the head moved or a result exists); the state was re-read');
      }
      return fail('error', errorText(e));
    }
    this.inFlightSeq = null;
    this.evaluate();
    this.followLog();
    return applied;
  }

  /** The move at `seq` was applied: whoever sent it hears so. */
  private resolveWaiters(seq: number, by: Uid, raw: unknown, state: GameState, events: readonly GameEvent[]): void {
    const keep: Waiter[] = [];
    for (const w of this.waiters) {
      if (w.seq === seq && by === this.viewerUid && isObject(raw) && raw.a === w.a) w.resolve({ ok: true, seq, state, events });
      else keep.push(w);
    }
    this.waiters = keep;
  }

  private dropWaiters(seq: number): void {
    this.waiters = this.waiters.filter((w) => w.seq !== seq);
  }

  // ── Disputes and failures ──────────────────────────────────────────────────

  /** §6.6: record the mismatch, save the debug log, and write dispute/{me}. */
  private raiseDispute(f: Finding): void {
    if (this._finding) return;
    this._finding = f;
    this.log.warn('[scape] no contest', { mid: this.mid, seq: f.seq, why: f.why, detail: f.detail });
    for (const w of this.waiters.splice(0)) w.resolve({ ok: false, code: 'not-playing', reason: `no contest: ${f.detail}` });
    if (!this.done.has('debug')) {
      this.done.add('debug');
      this.saveDebug(f.why, f.seq, f.detail);
    }
    this.sendDispute();
  }

  /**
   * Writes the dispute of the finding, once. While a result of this page's own is on its way it waits:
   * behind one that the server takes it would be refused, and one that the server refuses must not
   * keep it back. Every pass asks again (evaluateOnce()). None after a void or a final claim.
   */
  private sendDispute(): void {
    const f = this._finding;
    if (!f || this.settling || this.done.has('disputed')) return;
    const result = this._result;
    if (!!result?.void || !!result?.dispute?.[this.viewerUid] || this.outcomeOf(result).kind === 'final') return;
    this.done.add('disputed');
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

  private emitChange(): void {
    if (this.disposed) return;
    this.changes.tell();
    if (this.rankedResults.size > 0) this.rankedResults.tell(this.rankedResult);
  }

  private setLobbyStatus(status: PresenceStatus): void {
    if (!this.lobby || this.lobby.getStatus?.() === status) return;
    this.lobby.setStatus(status).catch((e: unknown) => this.log.warn('[scape] lobby status:', errorText(e)));
  }
}
