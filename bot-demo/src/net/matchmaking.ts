// Casual quick-match matchmaking: the queue at mm/q/{uid}, pairing in one atomic update, and
// "Play Willow while you wait" (docs/multiplayer/CONTRACT.md §4.2–4.4 and §6.2).
// Owner during Phase 0: `mm`.
// The types below are shared: `lobby` (LobbyScreen, MatchFoundBanner) is written against them in
// parallel. Keep these names and shapes. You may add members; tell the main session if you do.
//
// How it works
// - join(): arm onDisconnect(mm/q/{me}).remove(), then set(mm/q/{me}, {at: TS, v}); presence
//   'queue'; a retainOnline() hold of its own, so the entry survives when the player leaves the
//   lobby route (into Willow, say); a watch on active/{me}.
// - Pairing (§6.2): every queued client reads the queue query orderByChild('at').limitToFirst(100)
//   and the lobby's online query, so they all see the same candidates: unclaimed entries of this
//   protocol version, younger than queueMaxAgeMs, whose owner's presence is on. Sorted by (at, uid)
//   they are paired in order, the 1st with the 2nd, the 3rd with the 4th, and so on. The older entry
//   of a pair initiates; the newer one initiates too once it has waited NEWER_INITIATES_AFTER_MS
//   unclaimed. A pairing is ONE root update(pairUpdate(...)), never a transaction; a permission
//   error means another client won the race, so the client looks again after a bounded, jittered
//   backoff.
// - Full queue query (§6.2): while our entry exists but the query is full without it (older
//   entries fill all QUEUE_QUERY_LIMIT rows), the client also reads from its own position,
//   orderByChild('at').startAt(ourAt, me).limitToFirst(100), and pairs on that window, where it
//   is the oldest. Presence rows need no connection, so rows that only claim to be online could
//   otherwise hide every newer player.
// - Cleanup (§4.2): each look at the queue deletes a few entries anyone may delete: those at least
//   queueMaxAgeMs old, whoever owns them, also while the online list is capped, and those at least
//   queueStaleMs old whose owner is offline, while the online list is complete. An honest player
//   who waits queueMaxAgeMs is deleted too and writes a new entry, losing its place.
// - active/{me} appearing means paired, whoever paired: read the meta and the opponent's name,
//   delete the own entry and cancel its onDisconnect, keep the hold until reset().
// - The SDK applies a write locally before the server answers it, and serves that copy to every
//   listener (one added later included) and to get(). So while any pairing update of ours is in
//   flight, a cancelled session's too, active/{me} and the meta may show our mid even if the
//   server will refuse it. Those values are ignored until every attempt has settled; then the
//   current session looks at active/{me} again. If a meta cannot be read, active/{me} is read
//   once more and its match followed instead.
// - Reconnects: every new connection re-arms the onDisconnect and re-creates the entry when it is
//   gone (with a new `at`). An entry deleted while connected (a late onDisconnect of another tab
//   or an earlier page load, a stale delete) is written again the same way, also when that
//   happened during a pairing attempt of ours: the entry is checked again when the attempt settles.
// - Our own claim (§6.2): a claim on our entry while active/{me} names no match means its creator
//   cleared our lock at once (a dispute allows that), and nobody can pair a claimed entry. Once no
//   attempt of ours is in flight (and, for a claim that just arrived, after CLAIM_GRACE_MS, since a
//   pairing's claim and lock can arrive as two messages), the owner deletes it and writes a new one.
// - Every protocol time decision uses ctx.serverNow(), never the local clock.
//
// The SDK is reached through client.sdk.database only: no value imports from 'firebase/*'.
import type { DataSnapshot, Query } from 'firebase/database';
import type { OnlineContext } from '../main';
import type { Uid } from '../game/actions/types';
import {
  LIMITS,
  MATCHES_ROOT,
  PROTOCOL_VERSION,
  QUEUE_QUERY_MAX,
  QUEUE_ROOT,
  activePath,
  isGuestName,
  isMatchId,
  isUid,
  isUsername,
  metaPath,
  otherPlayer,
  pairUpdate,
  presencePath,
  queueEntryPath,
  type Limits,
  type MatchId,
  type MatchMeta,
} from './contract';
import { retainOnline as retainPageConnection, type FirebaseClient } from './firebase';
import { ONLINE_QUERY_LIMIT, subscribeOnline, type OnlineSnapshot } from './presence';

export type MatchmakingState =
  | { readonly phase: 'idle' }
  | { readonly phase: 'joining' }
  | {
      readonly phase: 'searching';
      /** Server time (ms) at which the queue entry was written. */
      readonly since: number;
      /** True while the player plays Willow during the wait (presence `st: 'willow'`). */
      readonly willow: boolean;
    }
  | {
      readonly phase: 'paired';
      readonly mid: MatchId;
      /** `name` is null when the opponent's presence row cannot be read. */
      readonly opponent: { readonly uid: Uid; readonly name: string | null };
    }
  | { readonly phase: 'error'; readonly message: string };

export interface Matchmaker {
  /** The current state. */
  state(): MatchmakingState;
  /** Calls `cb` at once with the current state, then on every change. Returns an unsubscribe function. */
  subscribe(cb: (state: MatchmakingState) => void): () => void;
  /**
   * idle or error → joining → searching (or straight to paired when a match is already active).
   * On failure the phase becomes 'error' and the promise rejects with an Error carrying the same
   * message, which can be shown to the player. No-op in the other phases. When JOIN_TIMEOUT_MS
   * passes after the entry write was sent, the server may hold the entry: like cancel(), the
   * matchmaker then keeps watching until its removal has landed, and if a match was made with it
   * meanwhile, the phase becomes 'paired' after the error.
   */
  join(): Promise<void>;
  /**
   * joining or searching → idle at once: removes the queue entry (after a write still in flight)
   * and its onDisconnect, sets presence back to 'lobby', and releases the connection hold once the
   * server has removed the entry. If a match was made before that, the phase then becomes
   * 'paired'. error → idle. No-op otherwise.
   */
  cancel(): Promise<void>;
  /**
   * "Play Willow while you wait". true: presence 'willow'; the queue entry and the connection hold
   * stay. false: presence 'queue' again. No-op unless searching.
   */
  setWillow(on: boolean): void;
  /**
   * paired → idle, once the player has gone to the match (the match route holds its own
   * connection). Releases the matchmaker's connection hold. Also error → idle.
   */
  reset(): void;
  /** Stops listeners and releases holds (tests, page teardown). Leaves any queue entry to its onDisconnect. */
  dispose(): void;
}

export type MatchmakerContext = Pick<OnlineContext, 'client' | 'uid' | 'presence' | 'serverNow'>;

export interface MatchmakerOptions {
  /** Defaults to LIMITS; tests pass TEST_LIMITS. */
  readonly limits?: Limits;
  /**
   * The connection hold taken from join() until cancel(), reset() or dispose(). Defaults to
   * firebase.ts retainOnline (the page's connection); tests with several clients pass one per client.
   */
  readonly retainOnline?: () => () => void;
  /** §6.2: a newer entry initiates too once it has waited this long unclaimed (server ms). */
  readonly newerInitiatesAfterMs?: number;
  /**
   * Unexpected write and listener errors, with what was being done ('join', 'pair', 'leave', 'match',
   * 'name', 'read', 'stale delete', 'subscriber', or a listener: 'active', 'entry', 'queue',
   * 'online'); console.warn when omitted. Lost pairing races and refused joins are not errors.
   */
  readonly onError?: (error: unknown, what: string) => void;
}

// ── Constants ─────────────────────────────────────────────────────────────────

/** Rows read by the queue query: contract.ts QUEUE_QUERY_MAX, 100 (the rules allow no more). */
export const QUEUE_QUERY_LIMIT = QUEUE_QUERY_MAX;
/** §6.2: the newer entry of a pair initiates too once it has waited this long unclaimed (server ms). */
export const NEWER_INITIATES_AFTER_MS = 5_000;
/** join() gives up (phase 'error') when the entry write has not been answered within this time. */
export const JOIN_TIMEOUT_MS = 10_000;

/** What the player is told. Short and plain. */
export const MATCHMAKING_ERRORS = Object.freeze({
  join: "Couldn't join the queue. Try again.",
  timeout: "Couldn't reach the server. Try again.",
  lost: 'Lost your place in the queue. Try again.',
  match: "Couldn't open your match. Try again.",
  stopped: 'Matchmaking has stopped.',
});

/** First backoff after a lost pairing race; it doubles per loss, up to PAIR_RETRY_MAX_MS, with jitter. */
const PAIR_RETRY_BASE_MS = 200;
const PAIR_RETRY_MAX_MS = 2_000;
/** Lost races in a row before a longer pause. */
const PAIR_RETRY_LIMIT = 6;
const PAIR_COOLDOWN_MS = 5_000;
/** Stale entries deleted per look at the queue, and how soon the same one is tried again. */
const STALE_DELETES_PER_SCAN = 3;
const STALE_RETRY_MS = 10_000;
const META_READ_TRIES = 3;
const META_RETRY_MS = 500;
const NAME_READ_TIMEOUT_MS = 3_000;
/** A listener the server cancelled is re-added after this delay, doubling up to the max. */
const WATCH_RETRY_MS = 1_000;
const WATCH_RETRY_MAX_MS = 15_000;
/** While searching, a failed re-creation of the entry is retried this often before giving up. */
const ESTABLISH_RETRY_MS = 2_000;
const ESTABLISH_RETRY_LIMIT = 5;
/**
 * A claim that appears on our entry with no match in active/{me} is acted on after this long:
 * the claim and the lock of one pairing update can reach us as two messages.
 */
const CLAIM_GRACE_MS = 1_000;

// ── Pure helpers (exported for tests and tools) ───────────────────────────────

/** A queue entry that may be paired. */
export interface QueueCandidate {
  readonly uid: Uid;
  readonly at: number;
}

export interface EligibleOptions {
  /** Owners whose presence is on. Omitted or null when unknown: nobody is left out for it. */
  readonly online?: ReadonlySet<Uid> | null;
  /** This player's uid: kept even when it is missing from `online`. */
  readonly me?: Uid;
  /** Server time now, for `maxAgeMs`. */
  readonly now?: number;
  /**
   * Entries at least this old (server ms) are left out, this player's own too: anyone may delete
   * them (queueMaxAgeMs, §4.2). Omitted: none is too old.
   */
  readonly maxAgeMs?: number;
}

/** Queue order (§6.2): the smaller `at` first, ties by the smaller uid. */
export function compareEntries(x: QueueCandidate, y: QueueCandidate): number {
  if (x.at !== y.at) return x.at - y.at;
  return x.uid < y.uid ? -1 : x.uid > y.uid ? 1 : 0;
}

/**
 * The entries of a queue read (mm/q as val()) that may be paired, in queue order: a valid uid key,
 * a numeric `at`, `v === PROTOCOL_VERSION`, no claim, younger than `maxAgeMs`, and an owner whose
 * presence is on.
 */
export function eligibleEntries(raw: unknown, options: EligibleOptions = {}): QueueCandidate[] {
  if (!isRecord(raw)) return [];
  const { now, maxAgeMs } = options;
  const out: QueueCandidate[] = [];
  for (const [uid, value] of Object.entries(raw)) {
    if (!isUid(uid) || !isRecord(value)) continue;
    const { at, v, claim } = value;
    if (typeof at !== 'number' || !Number.isFinite(at) || v !== PROTOCOL_VERSION) continue;
    if (claim !== undefined && claim !== null) continue;
    if (now !== undefined && maxAgeMs !== undefined && now - at >= maxAgeMs) continue;
    if (options.online && uid !== options.me && !options.online.has(uid)) continue;
    out.push({ uid, at });
  }
  return out.sort(compareEntries);
}

export type PairingPlan =
  /** This player is not among the entries (not written yet, claimed, or outside the read). */
  | { readonly kind: 'absent' }
  /** Nobody to pair with yet. */
  | { readonly kind: 'alone' }
  /** Create the match with `partner` now; `older` is false for the newer entry's fallback. */
  | { readonly kind: 'initiate'; readonly partner: QueueCandidate; readonly older: boolean }
  /** The older `partner` initiates; from server time `until` this player initiates too. */
  | { readonly kind: 'wait'; readonly partner: QueueCandidate; readonly until: number };

/**
 * Who pairs with whom (§6.2's convention; the rules make it safe, not this). `entries` are the
 * eligible entries in queue order. They are paired in order, 1st with 2nd, 3rd with 4th, …, so
 * clients with the same view start disjoint matches in parallel. The older entry of a pair
 * initiates at once, the newer one once it has waited `newerInitiatesAfterMs` (server time).
 */
export function planPairing(
  entries: readonly QueueCandidate[],
  me: Uid,
  now: number,
  newerInitiatesAfterMs: number = NEWER_INITIATES_AFTER_MS,
): PairingPlan {
  const i = entries.findIndex((entry) => entry.uid === me);
  if (i < 0) return { kind: 'absent' };
  const older = i % 2 === 0;
  const j = older ? i + 1 : i - 1;
  if (j >= entries.length) return { kind: 'alone' };
  const partner = entries[j];
  if (older) return { kind: 'initiate', partner, older: true };
  const until = entries[i].at + newerInitiatesAfterMs;
  return now >= until ? { kind: 'initiate', partner, older: false } : { kind: 'wait', partner, until };
}

/** True for the SDK's PERMISSION_DENIED rejections (a rule said no). */
export function isPermissionDenied(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const { code, message } = error as { code?: unknown; message?: unknown };
  if (typeof code === 'string' && code.toUpperCase() === 'PERMISSION_DENIED') return true;
  return typeof message === 'string' && /permission[_ ]denied/i.test(message);
}

export type PairResult =
  | { readonly ok: true; readonly mid: MatchId }
  /** `denied`: the rules refused it, usually because another client won the race. */
  | { readonly ok: false; readonly denied: boolean; readonly error: unknown };

/**
 * One pairing attempt (§6.2 step 4): `mid = push(ref(db, 'matches')).key`, then ONE root
 * update(pairUpdate(mid, me, them, serverTimestamp())), all or nothing. Never a transaction.
 * The write is issued before the first await, so the SDK's local events run during the call.
 */
export async function tryPair(client: FirebaseClient, me: Uid, them: Uid): Promise<PairResult> {
  const db = client.sdk.database;
  try {
    const mid = db.push(db.ref(client.db, MATCHES_ROOT)).key;
    if (!isMatchId(mid)) throw new Error(`matchmaking: unexpected push id ${String(mid)}`);
    await db.update(db.ref(client.db), pairUpdate(mid, me, them, db.serverTimestamp()));
    return { ok: true, mid };
  } catch (error) {
    return { ok: false, denied: isPermissionDenied(error), error };
  }
}

// ── The matchmaker ────────────────────────────────────────────────────────────

const IDLE: MatchmakingState = Object.freeze({ phase: 'idle' });

type Timer = ReturnType<typeof setTimeout>;

/** joining → searching → pairing (reading the match) → paired. */
type Stage = 'joining' | 'searching' | 'pairing' | 'paired';

/** One trip through the queue, from join() to cancel(), reset(), an error or dispose(). */
interface Session {
  stage: Stage;
  /** Listeners off, timers cleared, hold released. */
  closed: boolean;
  /** cancel() was called; kept until the server has removed the entry. */
  leaving: boolean;
  release: (() => void) | null;
  willow: boolean;
  connected: boolean;
  /** Bumped on every connection change: a request of an earlier connection may never be answered. */
  epoch: number;
  establishing: number | null;
  establishAgain: boolean;
  establishFailures: number;
  /** A leftover claimed entry was removed once in this session. */
  healed: boolean;
  /** An entry write (set) was sent: the server may hold the entry even if no answer came. */
  entrySent: boolean;
  /** Latest values seen by the watchers; undefined until the first one arrives. */
  entry: unknown;
  active: unknown;
  queue: unknown;
  /** The read from our own position (§6.2) while our entry is outside the full queue query. */
  ownQueue: unknown;
  /** The `at` that read starts at, or null when there is none. */
  ownWindowAt: number | null;
  stopOwnWindow: (() => void) | null;
  online: OnlineSnapshot | null;
  /** Our own pairing update is in flight (set before the SDK raises its local events). */
  pairingInFlight: boolean;
  pairing: Promise<void> | null;
  /** A match this session created. */
  ownMid: MatchId | null;
  pairedMid: MatchId | null;
  /** Lost races in a row, and the server time before which no new attempt starts. */
  failures: number;
  nextAttemptAt: number;
  evaluating: boolean;
  evalAgain: boolean;
  evalTimer: Timer | null;
  joinTimer: Timer | null;
  /** Looks at a claim on our own entry once CLAIM_GRACE_MS has passed. */
  claimTimer: Timer | null;
  staleTried: Map<Uid, number>;
  timers: Set<Timer>;
  stopActive: (() => void) | null;
  stopScan: Array<() => void>;
  joinWaiter: { readonly resolve: () => void; readonly reject: (error: Error) => void } | null;
}

export function createMatchmaker(ctx: MatchmakerContext, options: MatchmakerOptions = {}): Matchmaker {
  const limits = options.limits ?? LIMITS;
  const retain = options.retainOnline ?? retainPageConnection;
  const newerAfterMs = options.newerInitiatesAfterMs ?? NEWER_INITIATES_AFTER_MS;
  const report =
    options.onError ?? ((error: unknown, what: string) => console.warn(`[scape] matchmaking (${what}):`, error));
  const { client } = ctx;
  const db = client.sdk.database;
  const me = ctx.uid;
  const entryRef = db.ref(client.db, queueEntryPath(me)); // throws on a malformed uid
  const activeRef = db.ref(client.db, activePath(me));
  const queueQuery = db.query(db.ref(client.db, QUEUE_ROOT), db.orderByChild('at'), db.limitToFirst(QUEUE_QUERY_LIMIT));

  let state: MatchmakingState = IDLE;
  const subscribers = new Set<(state: MatchmakingState) => void>();
  let session: Session | null = null;
  /** Cancelled sessions waiting for the server to remove their entry. */
  const lingering = new Set<Session>();
  /**
   * Our pairing updates the server has not answered yet, across every session: a new session's
   * listener and get() see a cancelled session's unanswered update as if it had been accepted.
   */
  let pairingsInFlight = 0;
  let disposed = false;

  function setState(next: MatchmakingState): void {
    if (sameState(state, next)) return;
    state = next;
    for (const cb of [...subscribers]) {
      try {
        cb(next);
      } catch (error) {
        report(error, 'subscriber');
      }
    }
  }

  const live = (s: Session): boolean => !s.closed && !disposed;
  /** In the queue: joining or searching, and not cancelled. */
  const queued = (s: Session): boolean => live(s) && !s.leaving && (s.stage === 'joining' || s.stage === 'searching');

  function later(s: Session, ms: number, fn: () => void): Timer {
    const timer = setTimeout(() => {
      s.timers.delete(timer);
      if (live(s)) fn();
    }, Math.max(0, ms));
    s.timers.add(timer);
    return timer;
  }

  function cancelTimer(s: Session, timer: Timer | null): void {
    if (timer === null) return;
    clearTimeout(timer);
    s.timers.delete(timer);
  }

  /** Keeps a listener on while the session lives; re-adds it after the server cancels it. */
  function keepWatching(s: Session, what: string, start: (onError: (error: unknown) => void) => () => void): () => void {
    let stopped = false;
    let off: (() => void) | null = null;
    let retry: Timer | null = null;
    let delay = WATCH_RETRY_MS;
    const subscribe = (): void => {
      off = start((error) => {
        if (stopped) return;
        off = null;
        report(error, what);
        retry = later(s, delay, () => {
          retry = null;
          if (!stopped) subscribe();
        });
        delay = Math.min(delay * 2, WATCH_RETRY_MAX_MS);
      });
    };
    subscribe();
    return () => {
      if (stopped) return;
      stopped = true;
      cancelTimer(s, retry);
      off?.();
      off = null;
    };
  }

  function watchValue(s: Session, what: string, target: Query, onData: (value: unknown) => void): () => void {
    return keepWatching(s, what, (onError) => db.onValue(target, (snap: DataSnapshot) => onData(snap.val()), onError));
  }

  function newSession(): Session {
    return {
      stage: 'joining',
      closed: false,
      leaving: false,
      release: null,
      willow: false,
      connected: false,
      epoch: 0,
      establishing: null,
      establishAgain: false,
      establishFailures: 0,
      healed: false,
      entrySent: false,
      entry: undefined,
      active: undefined,
      queue: undefined,
      ownQueue: undefined,
      ownWindowAt: null,
      stopOwnWindow: null,
      online: null,
      pairingInFlight: false,
      pairing: null,
      ownMid: null,
      pairedMid: null,
      failures: 0,
      nextAttemptAt: 0,
      evaluating: false,
      evalAgain: false,
      evalTimer: null,
      joinTimer: null,
      claimTimer: null,
      staleTried: new Map(),
      timers: new Set(),
      stopActive: null,
      stopScan: [],
      joinWaiter: null,
    };
  }

  function settleJoin(s: Session): void {
    const waiter = s.joinWaiter;
    s.joinWaiter = null;
    waiter?.resolve();
  }

  function rejectJoin(s: Session, error: Error): void {
    const waiter = s.joinWaiter;
    s.joinWaiter = null;
    waiter?.reject(error);
  }

  function stopScanning(s: Session): void {
    for (const stop of s.stopScan.splice(0)) stop();
    stopOwnWindow(s);
    cancelTimer(s, s.evalTimer);
    s.evalTimer = null;
    cancelTimer(s, s.claimTimer);
    s.claimTimer = null;
  }

  function stopActive(s: Session): void {
    const stop = s.stopActive;
    s.stopActive = null;
    stop?.();
  }

  function closeSession(s: Session): void {
    if (s.closed) return;
    s.closed = true;
    stopScanning(s);
    stopActive(s);
    for (const timer of s.timers) clearTimeout(timer);
    s.timers.clear();
    s.evalTimer = null;
    s.joinTimer = null;
    s.claimTimer = null;
    lingering.delete(s);
    const release = s.release;
    s.release = null;
    release?.();
    settleJoin(s);
  }

  /** Deletes the own entry, then cancels its onDisconnect. Resolves once the server removed it. */
  function leaveQueue(): Promise<void> {
    const removed = db.remove(entryRef);
    // Never awaited: an onDisconnect request may go unanswered when the connection drops.
    db.onDisconnect(entryRef).cancel().catch((error: unknown) => report(error, 'leave'));
    return removed.catch((error: unknown) => report(error, 'leave'));
  }

  function fail(s: Session, message: string): void {
    if (session !== s || !live(s)) return;
    const wasQueued = s.stage === 'joining' || s.stage === 'searching';
    const wasSearching = s.stage === 'searching';
    rejectJoin(s, new Error(message));
    closeSession(s); // watchers off first, so deleting the entry does not look like a lost entry
    session = null;
    if (wasQueued) void leaveQueue();
    if (wasSearching) void ctx.presence.setStatus('lobby');
    setState({ phase: 'error', message });
  }

  /**
   * JOIN_TIMEOUT_MS passed after the entry write was sent, but unanswered: the server may hold the
   * entry, and a pairing with it too. The error shows at once (a stalled link may never answer),
   * and the session leaves as after cancel(): it keeps its active/{me} watcher and its hold until
   * the entry's removal has landed, then follows a match that was made (finishLeaving).
   */
  function timedOut(s: Session): void {
    if (session !== s || !queued(s)) return;
    const message = MATCHMAKING_ERRORS.timeout;
    s.leaving = true;
    stopScanning(s);
    const removed = leaveQueue();
    session = null;
    lingering.add(s);
    rejectJoin(s, new Error(message));
    setState({ phase: 'error', message });
    void finishLeaving(s, removed);
  }

  // ── Joining and keeping the entry ──

  function join(): Promise<void> {
    if (disposed) return Promise.reject(new Error(MATCHMAKING_ERRORS.stopped));
    // A session while idle: a cancelled one found it was paired after all and is opening the match.
    if ((state.phase !== 'idle' && state.phase !== 'error') || session !== null) return Promise.resolve();
    const s = newSession();
    session = s;
    s.release = retain();
    const done = new Promise<void>((resolve, reject) => {
      s.joinWaiter = { resolve, reject };
    });
    s.joinTimer = later(s, JOIN_TIMEOUT_MS, () => {
      s.joinTimer = null;
      if (!queued(s) || s.stage !== 'joining') return;
      if (s.entrySent) timedOut(s);
      else fail(s, MATCHMAKING_ERRORS.timeout);
    });
    s.stopActive = watchValue(s, 'active', activeRef, (value) => onActive(s, value));
    s.stopScan.push(
      watchValue(s, 'entry', entryRef, (value) => onEntry(s, value)),
      watchValue(s, 'queue', queueQuery, (value) => {
        s.queue = value;
        syncOwnWindow(s);
        evaluate(s);
      }),
      keepWatching(s, 'online', (onError) =>
        subscribeOnline(
          client,
          (snapshot) => {
            s.online = snapshot;
            evaluate(s);
          },
          { limit: ONLINE_QUERY_LIMIT, onError },
        ),
      ),
      ctx.presence.onConnectionChange((connected) => onConnection(s, connected)),
    );
    // A cached active/{me} may already have moved the session on.
    if (s.stage !== 'joining') {
      stopScanning(s);
      stopActive(s);
    }
    setState({ phase: 'joining' }); // last: subscribers may call back into the matchmaker
    return done;
  }

  function onConnection(s: Session, connected: boolean): void {
    if (!live(s) || connected === s.connected) return;
    s.connected = connected;
    s.epoch += 1;
    if (!connected) return;
    establish(s); // joining: write the entry; searching: re-arm, and re-create the entry if it is gone
    evaluate(s);
  }

  /**
   * Arms onDisconnect(mm/q/{me}).remove(), then writes the entry: always while joining, and while
   * searching only when it is gone. One run per connection; a new connection starts a new run.
   */
  function establish(s: Session): void {
    if (!queued(s) || !s.connected) return;
    if (s.establishing === s.epoch) {
      s.establishAgain = true;
      return;
    }
    const epoch = s.epoch;
    s.establishing = epoch;
    const current = (): boolean => queued(s) && s.epoch === epoch;
    void (async () => {
      try {
        for (;;) {
          s.establishAgain = false;
          try {
            // Arm first: if the connection drops between the two writes, the server still removes it.
            await db.onDisconnect(entryRef).remove();
            if (!current()) return;
            if (!(s.stage === 'searching' && isRecord(s.entry))) {
              s.entrySent = true;
              await db.set(entryRef, { at: db.serverTimestamp(), v: PROTOCOL_VERSION });
              if (!current()) return;
              s.establishFailures = 0;
              if (s.stage === 'joining') enterSearching(s);
            }
          } catch (error) {
            if (!current()) return;
            if ((await establishFailed(s, error)) !== 'retry' || !current()) return;
            continue;
          }
          if (!s.establishAgain || !current()) return;
        }
      } finally {
        if (s.establishing === epoch) s.establishing = null;
      }
    })();
  }

  /**
   * The entry write failed. The rules refuse a join while active/{me} exists (then we are paired)
   * or while the entry carries a claim (a leftover of an earlier match, which the owner may delete).
   */
  async function establishFailed(s: Session, error: unknown): Promise<'retry' | 'stop'> {
    try {
      if (isPermissionDenied(error)) {
        const mid = isMatchId(s.active) ? s.active : await readValue(activeRef);
        if (!queued(s)) return 'stop';
        if (isMatchId(mid)) {
          enterPaired(s, mid);
          return 'stop';
        }
        if (!s.healed) {
          const entry = await readValue(entryRef);
          if (!queued(s)) return 'stop';
          if (isRecord(entry) && entry.claim !== undefined && entry.claim !== null) {
            s.healed = true;
            await db.remove(entryRef);
            return 'retry';
          }
        }
      } else {
        report(error, 'join');
      }
    } catch (failure) {
      report(failure, 'join');
    }
    if (!queued(s)) return 'stop';
    if (s.stage === 'joining') {
      fail(s, MATCHMAKING_ERRORS.join);
    } else {
      s.establishFailures += 1;
      if (s.establishFailures > ESTABLISH_RETRY_LIMIT) fail(s, MATCHMAKING_ERRORS.lost);
      else later(s, ESTABLISH_RETRY_MS, () => establish(s));
    }
    return 'stop';
  }

  async function readValue(target: Query): Promise<unknown> {
    try {
      return (await db.get(target)).val();
    } catch (error) {
      report(error, 'read');
      return undefined;
    }
  }

  function enterSearching(s: Session): void {
    s.stage = 'searching';
    cancelTimer(s, s.joinTimer);
    s.joinTimer = null;
    const entry = s.entry;
    const since = isRecord(entry) && typeof entry.at === 'number' ? entry.at : ctx.serverNow();
    void ctx.presence.setStatus('queue');
    settleJoin(s);
    setState({ phase: 'searching', since, willow: s.willow });
    syncOwnWindow(s);
    evaluate(s);
  }

  function onEntry(s: Session, value: unknown): void {
    s.entry = value;
    // Gone while searching: a late onDisconnect (another tab, an earlier page load), or a stale
    // delete. During our own attempt, the attempt's end checks it instead.
    if (value === null && s.stage === 'searching' && !s.pairingInFlight) establish(s);
    // Claimed: active/{me} should name the match; give it CLAIM_GRACE_MS to arrive. While an
    // attempt of ours is in flight this is our own claim's local copy.
    if (isClaimed(value) && s.stage === 'searching' && pairingsInFlight === 0 && s.claimTimer === null) {
      s.claimTimer = later(s, CLAIM_GRACE_MS, () => {
        s.claimTimer = null;
        checkOwnClaim(s);
      });
    }
    syncOwnWindow(s); // a new entry has a new `at`
  }

  /**
   * §6.2: our entry carries a claim. Follow active/{me} when it names the match; otherwise the
   * claim's creator has cleared our lock already, and nobody can pair a claimed entry, so delete
   * it (the owner may) and write a new one.
   */
  function checkOwnClaim(s: Session): void {
    if (!queued(s) || s.stage !== 'searching' || pairingsInFlight > 0 || !isClaimed(s.entry)) return;
    if (isMatchId(s.active)) {
      enterPaired(s, s.active);
      return;
    }
    db.remove(entryRef).catch((error: unknown) => report(error, 'leave'));
    s.entry = null; // as the SDK's local event says at once; establish() writes the new entry
    establish(s);
  }

  function onActive(s: Session, value: unknown): void {
    s.active = value;
    // While a pairing update of ours is in flight (this session's or a cancelled one's) this may
    // be the SDK's local copy of it, which the server can still refuse; it is looked at again
    // once every attempt has settled.
    if (pairingsInFlight > 0 || s.leaving || !isMatchId(value)) return;
    if (queued(s)) enterPaired(s, value);
  }

  // ── Pairing ──

  function evaluate(s: Session): void {
    if (!queued(s) || s.stage !== 'searching' || !s.connected || s.pairingInFlight) return;
    if (s.evaluating) {
      s.evalAgain = true; // our own writes raise local events while we look
      return;
    }
    s.evaluating = true;
    try {
      let rounds = 0;
      do {
        s.evalAgain = false;
        scan(s);
      } while (s.evalAgain && ++rounds < 4 && queued(s) && s.stage === 'searching' && !s.pairingInFlight);
    } finally {
      s.evaluating = false;
    }
  }

  function scan(s: Session): void {
    const snapshot = s.online;
    if (s.queue === undefined || snapshot === null) return; // wait for both first reads
    cancelTimer(s, s.evalTimer);
    s.evalTimer = null;
    const now = ctx.serverNow();
    // The online list is complete unless it hit its limit; then presence is not known for everyone.
    const online = snapshot.capped ? null : new Set(snapshot.users.map((user) => user.uid));
    // Pair on the queue query, or on the read from our own position while the query is full
    // without us (§6.2).
    const read = s.ownWindowAt !== null && s.ownQueue !== undefined ? s.ownQueue : s.queue;
    removeStale(s, now, online, read === s.queue ? [s.queue] : [s.queue, read]);
    if (now < s.nextAttemptAt) {
      scheduleScan(s, s.nextAttemptAt - now);
      return;
    }
    const candidates = eligibleEntries(read, { online, me, now, maxAgeMs: limits.queueMaxAgeMs });
    const plan = planPairing(candidates, me, now, newerAfterMs);
    if (plan.kind === 'initiate') attemptPair(s, plan.partner.uid);
    else if (plan.kind === 'wait') scheduleScan(s, plan.until - now);
  }

  /**
   * §6.2: while our entry exists but the queue query is full without it (QUEUE_QUERY_LIMIT older
   * rows), also read the queue from our own position, so older rows cannot hide newer players.
   * Started, moved to a new `at` or stopped as the entry and the query change.
   */
  function syncOwnWindow(s: Session): void {
    const { entry, queue } = s;
    const at =
      queued(s) &&
      s.stage === 'searching' &&
      isRecord(entry) &&
      typeof entry.at === 'number' &&
      isRecord(queue) &&
      !Object.prototype.hasOwnProperty.call(queue, me) &&
      Object.keys(queue).length >= QUEUE_QUERY_LIMIT
        ? entry.at
        : null;
    if (at === s.ownWindowAt) return;
    stopOwnWindow(s);
    if (at === null) return;
    s.ownWindowAt = at;
    const window = db.query(
      db.ref(client.db, QUEUE_ROOT),
      db.orderByChild('at'),
      db.startAt(at, me),
      db.limitToFirst(QUEUE_QUERY_LIMIT),
    );
    s.stopOwnWindow = watchValue(s, 'queue', window, (value) => {
      s.ownQueue = value;
      evaluate(s);
    });
  }

  function stopOwnWindow(s: Session): void {
    const stop = s.stopOwnWindow;
    s.stopOwnWindow = null;
    s.ownWindowAt = null;
    s.ownQueue = undefined;
    stop?.();
  }

  function scheduleScan(s: Session, ms: number): void {
    cancelTimer(s, s.evalTimer);
    s.evalTimer = later(s, ms + 1, () => {
      s.evalTimer = null;
      evaluate(s);
    });
  }

  /**
   * §4.2: anyone may delete an entry at least queueMaxAgeMs old, whoever owns it (also while the
   * online list is capped: presence plays no part), and one at least queueStaleMs old whose owner's
   * presence is not on (only while the online list is complete, `online` not null).
   */
  function removeStale(s: Session, now: number, online: ReadonlySet<Uid> | null, reads: readonly unknown[]): void {
    let budget = STALE_DELETES_PER_SCAN;
    for (const read of reads) {
      if (!isRecord(read)) continue;
      for (const [uid, value] of Object.entries(read)) {
        if (budget === 0) return;
        if (uid === me || !isUid(uid) || !isRecord(value) || typeof value.at !== 'number') continue;
        const age = now - value.at;
        const tooOld = age >= limits.queueMaxAgeMs;
        const stale = online !== null && !online.has(uid) && age >= limits.queueStaleMs;
        if (!tooOld && !stale) continue;
        const tried = s.staleTried.get(uid);
        if (tried !== undefined && now - tried < STALE_RETRY_MS) continue;
        s.staleTried.set(uid, now);
        budget -= 1;
        // Another client may delete it first; then the rules refuse ours, which is fine.
        db.remove(db.ref(client.db, queueEntryPath(uid))).catch((error: unknown) => {
          if (!isPermissionDenied(error)) report(error, 'stale delete');
        });
      }
    }
  }

  function attemptPair(s: Session, them: Uid): void {
    s.pairingInFlight = true;
    pairingsInFlight += 1;
    const attempt = tryPair(client, me, them).then((result) => {
      s.pairingInFlight = false;
      s.pairing = null;
      pairingsInFlight -= 1;
      afterAttempt(s, result);
      // A session started after this one was cancelled ignored active/{me} meanwhile: the
      // server's value is known now.
      const current = session;
      if (pairingsInFlight === 0 && current !== null && current !== s && queued(current)) {
        onActive(current, current.active);
      }
    });
    s.pairing = attempt;
  }

  /** The server answered one of our pairing updates. */
  function afterAttempt(s: Session, result: PairResult): void {
    if (result.ok) {
      s.ownMid = result.mid;
      s.failures = 0;
      if (queued(s)) enterPaired(s, result.mid); // a cancelled session adopts it when it has left
      return;
    }
    if (!result.denied) report(result.error, 'pair');
    if (!queued(s)) return;
    // The SDK has reverted our local copy by now, so these are the server's values: someone else
    // may have paired us meanwhile, or our entry may have changed while the attempt was in flight.
    if (isMatchId(s.active)) {
      enterPaired(s, s.active);
      return;
    }
    if (s.stage === 'searching') {
      if (s.entry === null) establish(s); // deleted meanwhile: its null event came during the attempt
      else checkOwnClaim(s); // claimed by a pairing whose lock on us is gone already
    }
    backoff(s);
    evaluate(s);
  }

  /** Bounded, jittered backoff after a lost race; a longer pause after PAIR_RETRY_LIMIT in a row. */
  function backoff(s: Session): void {
    s.failures += 1;
    let delay: number;
    if (s.failures > PAIR_RETRY_LIMIT) {
      s.failures = 0;
      delay = PAIR_COOLDOWN_MS;
    } else {
      const cap = Math.min(PAIR_RETRY_MAX_MS, PAIR_RETRY_BASE_MS * 2 ** (s.failures - 1));
      delay = cap / 2 + (Math.random() * cap) / 2;
    }
    s.nextAttemptAt = ctx.serverNow() + delay;
  }

  // ── Paired ──

  function enterPaired(s: Session, mid: MatchId): void {
    if (!live(s) || s.pairedMid !== null) return;
    s.pairedMid = mid;
    s.stage = 'pairing';
    stopScanning(s);
    stopActive(s);
    cancelTimer(s, s.joinTimer);
    s.joinTimer = null;
    void leaveQueue();
    void (async () => {
      let found = mid;
      let players = await readPlayers(s, found);
      if (!live(s) || session !== s) return;
      if (players === null) {
        // The mid may have been a copy of a write the server refused: follow what active/{me}
        // holds now instead.
        const held = await readValue(activeRef);
        if (!live(s) || session !== s) return;
        if (isMatchId(held) && held !== found) {
          found = held;
          s.pairedMid = held;
          players = await readPlayers(s, found);
          if (!live(s) || session !== s) return;
        }
      }
      const opponent = players ? otherPlayer(players, me) : '';
      if (opponent === '') {
        fail(s, MATCHMAKING_ERRORS.match);
        return;
      }
      const name = await readName(s, opponent);
      if (!live(s) || session !== s) return;
      s.stage = 'paired';
      settleJoin(s);
      setState({ phase: 'paired', mid: found, opponent: { uid: opponent, name } });
    })();
  }

  /** a and b of matches/{mid}/meta, if this player is one of them. */
  async function readPlayers(s: Session, mid: MatchId): Promise<Pick<MatchMeta, 'a' | 'b'> | null> {
    for (let attempt = 1; attempt <= META_READ_TRIES; attempt += 1) {
      try {
        const value: unknown = (await db.get(db.ref(client.db, metaPath(mid)))).val();
        if (isRecord(value) && isUid(value.a) && isUid(value.b) && value.a !== value.b) {
          return value.a === me || value.b === me ? { a: value.a, b: value.b } : null;
        }
        if (value !== null) return null; // malformed: reading again will not help
      } catch (error) {
        report(error, 'match');
      }
      if (attempt < META_READ_TRIES) {
        await new Promise<void>((resolve) => later(s, META_RETRY_MS * attempt, resolve));
      }
    }
    return null;
  }

  /** presence/{uid}/n, else the name from the online list, else null. */
  async function readName(s: Session, uid: Uid): Promise<string | null> {
    try {
      const read = db.get(db.ref(client.db, `${presencePath(uid)}/n`));
      const snap = await new Promise<DataSnapshot | null>((resolve, reject) => {
        const timer = later(s, NAME_READ_TIMEOUT_MS, () => resolve(null));
        read.then(
          (value) => {
            cancelTimer(s, timer);
            resolve(value);
          },
          (error: unknown) => {
            cancelTimer(s, timer);
            reject(error);
          },
        );
      });
      const value: unknown = snap?.val();
      if (isGuestName(value) || isUsername(value)) return value;
    } catch (error) {
      report(error, 'name');
    }
    const listed = s.online?.users.find((user) => user.uid === uid)?.name;
    return isGuestName(listed) || isUsername(listed) ? listed : null;
  }

  // ── Leaving ──

  function cancel(): Promise<void> {
    const s = session;
    if (!s || !queued(s)) {
      if (state.phase === 'error' && session === null) setState(IDLE); // nothing queued: clear the error
      return Promise.resolve();
    }
    s.leaving = true;
    stopScanning(s);
    cancelTimer(s, s.joinTimer);
    s.joinTimer = null;
    const removed = leaveQueue();
    session = null;
    lingering.add(s);
    void ctx.presence.setStatus('lobby');
    settleJoin(s);
    setState(IDLE);
    return finishLeaving(s, removed);
  }

  /**
   * After cancel() or a join timeout: once the server has removed the entry and our own pairing
   * attempt (if any) has settled, nobody can pair this player any more. A match made before that
   * still stands, and the opponent is waiting for it, so the player is shown as paired (also over
   * the timeout's error). Otherwise the watcher and the hold go.
   */
  async function finishLeaving(s: Session, removed: Promise<void>): Promise<void> {
    await removed;
    if (s.pairing) await s.pairing;
    if (s.closed) return;
    lingering.delete(s);
    const mid = s.ownMid ?? (isMatchId(s.active) ? s.active : null);
    if (mid !== null && !disposed && session === null && state.phase !== 'paired') {
      session = s;
      s.leaving = false;
      enterPaired(s, mid);
      return;
    }
    closeSession(s);
  }

  function setWillow(on: boolean): void {
    const s = session;
    if (!s || !queued(s) || s.stage !== 'searching' || state.phase !== 'searching') return;
    const { since } = state;
    s.willow = on;
    void ctx.presence.setStatus(on ? 'willow' : 'queue');
    setState({ phase: 'searching', since, willow: on });
  }

  function reset(): void {
    if (state.phase !== 'paired' && state.phase !== 'error') return;
    const s = session;
    session = null;
    if (s) closeSession(s);
    setState(IDLE);
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    const s = session;
    session = null;
    if (s) closeSession(s);
    for (const other of [...lingering]) closeSession(other);
    subscribers.clear();
  }

  function subscribe(cb: (state: MatchmakingState) => void): () => void {
    if (!disposed) subscribers.add(cb);
    try {
      cb(state);
    } catch (error) {
      report(error, 'subscriber');
    }
    return () => {
      subscribers.delete(cb);
    };
  }

  return {
    state: () => state,
    subscribe,
    join,
    cancel,
    setWillow,
    reset,
    dispose,
  };
}

function sameState(a: MatchmakingState, b: MatchmakingState): boolean {
  switch (a.phase) {
    case 'searching':
      return b.phase === 'searching' && a.since === b.since && a.willow === b.willow;
    case 'paired':
      return (
        b.phase === 'paired' &&
        a.mid === b.mid &&
        a.opponent.uid === b.opponent.uid &&
        a.opponent.name === b.opponent.name
      );
    case 'error':
      return b.phase === 'error' && a.message === b.message;
    default:
      return a.phase === b.phase;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A queue entry that carries a claim. */
function isClaimed(value: unknown): boolean {
  return isRecord(value) && value.claim !== undefined && value.claim !== null;
}
