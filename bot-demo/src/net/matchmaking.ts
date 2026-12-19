// Matchmaking in two modes, casual and ranked: the queue at mm/q/{uid} or mm/r/{uid}, pairing in
// one atomic update, and "Play Willow while you wait" (docs/multiplayer/CONTRACT.md §4.2–4.4,
// §4.12, §6.2 and §6.12). One matchmaker per page, and one search at a time, whichever mode.
// Owner during Phase 0: `mm`; during Phase 1: `p1-ranked-queue`.
// The types below are shared: the lobby (LobbyScreen, MatchFoundBanner, the panels) is written
// against them. Keep these names and shapes. You may add members; tell the main session if you do.
//
// How it works. The ranked queue is the same thing on mm/r; what differs is at the end.
// - join(): arm onDisconnect(mm/q/{me}).remove(), then set(mm/q/{me}, {at: TS, v}); presence
//   'queue'; a retainOnline() hold of its own, so the entry survives when the player leaves the
//   lobby route (into Willow, say); a watch on active/{me}. In casual the entry goes out with its
//   stamp rate/{me}/q = {at: TS} in one update, at least QUEUE_JOIN_GAP_MS after this page's last
//   join (review quota Q1). A join refused for no visible reason may be another tab's or page's
//   gap, so it is tried once more a gap later.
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
// - Blocks: nobody this player has blocked is a candidate. The other direction can't be seen: the
//   rules refuse the pairing, and a refusal carries no reason. So a player whose pairing was refused
//   while both entries still looked free is left alone for REFUSED_FOR_MS. In casual that only puts
//   the others first: a lost race is the usual reason there, so with nobody else it tries again.
// - No-shows (review quota Q7): when the last casual match ended as 'noshow' by this player's own
//   void, its opponent never came. The next casual search reads that void first, and leaves the
//   opponent out for NOSHOW_SHUN_MS, even with nobody else: a ghost that keeps an entry in the queue
//   would otherwise cost noShowMs at every search. Ranked bounds no-shows its own way (PLAN §8.3).
// - Every protocol time decision uses ctx.serverNow(), never the local clock.
//
// What ranked does differently (§6.12)
// - join('ranked') waits until nothing is missing (account.ts watchMissing), writes the player's
//   first ratings row if there is none, and puts the rating into the entry. The same watch ends the
//   search when something goes missing later, such as ranked being switched off: the rules would
//   refuse every pairing from then on, and the player would wait for nothing.
// - Who pairs with whom: from the oldest entry on, each one that is still free gets the oldest
//   later one within config/limits/maxGap.
// - A pairing freezes both ratings and what is at stake, and the rules take only the true values.
//   So both ratings and both counters of the pair are read first. That takes a round trip, so the
//   same decision is made again before the update is sent.
//
// The SDK is reached through client.sdk.database only: no value imports from 'firebase/*'.
import type { DatabaseReference, DataSnapshot, Query } from 'firebase/database';
import type { OnlineContext } from '../main';
import type { Uid } from '../game/actions/types';
import { watchMissing, type Missing } from './account';
import { configOf } from './config';
import {
  LIMITS,
  MATCHES_ROOT,
  PROTOCOL_VERSION,
  QUEUE_QUERY_MAX,
  QUEUE_ROOT,
  RANKED_QUEUE_QUERY_MAX,
  RANKED_QUEUE_ROOT,
  activePath,
  initRatingUpdate,
  isGuestName,
  isMatchId,
  isUid,
  isUsername,
  metaPath,
  otherPlayer,
  pairUpdate,
  presencePath,
  queueEntryPath,
  rankedPairUpdate,
  rankedQueueEntryPath,
  ratingPath,
  rkPpPath,
  utcDay,
  voidPath,
  type Limits,
  type MatchId,
  type MatchMode,
  type PairRow,
  type RankedPairInput,
  type RatingRow,
  type ServerStamp,
} from './contract';
import { rankedStakes } from './elo';
import { retainOnline as retainPageConnection, type FirebaseClient } from './firebase';
import { ONLINE_QUERY_LIMIT, subscribeOnline, type OnlineSnapshot } from './presence';
import { blocksPath, ratesPath } from './social-contract';

/** What a ranked match is about for this player, as its meta froze it at the pairing. */
export interface RankedTerms {
  /** Rating points gained by a win. */
  readonly win: number;
  /** Rating points lost by a loss, as a positive number; less just above config/elo/floor. */
  readonly lose: number;
  /** One of the two is in placement: neither rating moves, whatever `win` and `lose` say. */
  readonly placement: boolean;
}

/** `mode` is there for a ranked search only; a casual one looks as it did before there was ranked. */
export type MatchmakingState =
  | { readonly phase: 'idle' }
  | { readonly phase: 'joining'; readonly mode?: 'ranked' }
  | {
      readonly phase: 'searching';
      readonly mode?: 'ranked';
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
      /** There when the match is a ranked one, whatever was searched for. */
      readonly ranked?: RankedTerms;
    }
  | { readonly phase: 'error'; readonly message: string; readonly mode?: 'ranked' };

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
   *
   * `mode` is 'casual' when left out. A ranked search also ends in 'error' as soon as something the
   * player needs for ranked is missing, with account.ts's sentence about it: at the join, and at any
   * time later.
   */
  join(mode?: MatchMode): Promise<void>;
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
   * Follows what this player still needs for ranked, during a ranked search. Defaults to account.ts
   * watchMissing(ctx, 'ranked', …); tests without an account pass their own.
   */
  readonly watchRanked?: (listener: (missing: Pick<Missing, 'what' | 'text'> | null) => void) => () => void;
  /**
   * Unexpected write and listener errors, with what was being done ('join', 'pair', 'leave', 'match',
   * 'name', 'read', 'stale delete', 'subscriber', or a listener: 'active', 'entry', 'queue',
   * 'online', 'blocks'); console.warn when omitted. Lost pairing races and refused joins are not errors.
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
/**
 * The shortest time between two writes of a casual entry by one player: the rules' QUEUE_JOIN_GAP_MS
 * (tools/rules/lib/lobby.mjs; a test keeps the two equal). Each one changes what every searcher
 * reads. Counted in server time from the answer to this page's last join.
 */
export const QUEUE_JOIN_GAP_MS = 2_000;
/** Added to every wait for that gap, against timers that fire a little early. */
const JOIN_GAP_MARGIN_MS = 100;

/** rate/{uid}/q = {at}: when the player last wrote a casual entry. Only the owner reads it. */
export function queueStampPath(uid: Uid): string {
  return `${ratesPath(uid)}/q`;
}

/** A casual join: the entry and its stamp in one update, both at server time `ts`. */
export function casualJoinUpdate(uid: Uid, ts: ServerStamp): Record<string, unknown> {
  return {
    [queueEntryPath(uid)]: { at: ts, v: PROTOCOL_VERSION },
    [queueStampPath(uid)]: { at: ts },
  };
}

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
/** §6.2, §6.12: how long a player is left alone after a refusal that nothing explains (server ms). */
export const REFUSED_FOR_MS = 60_000;
/** How long the opponent of a casual no-show is left out of this page's casual searches (server ms). */
export const NOSHOW_SHUN_MS = 30 * 60_000;
/** A ranked pairing gives up on the rows it needs after this long, and looks again. */
const RANKED_READ_TIMEOUT_MS = 5_000;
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

/** Where each mode's queue is. Both are ordered by `at`, and the rules allow both the same deletes. */
const QUEUES: Readonly<Record<MatchMode, {
  readonly root: string;
  /** The most rows the rules let one query read. */
  readonly limit: number;
  readonly entryPath: (uid: Uid) => string;
}>> = {
  casual: { root: QUEUE_ROOT, limit: QUEUE_QUERY_LIMIT, entryPath: queueEntryPath },
  ranked: { root: RANKED_QUEUE_ROOT, limit: RANKED_QUEUE_QUERY_MAX, entryPath: rankedQueueEntryPath },
};

// ── Pure helpers (exported for tests and tools) ───────────────────────────────

/** A queue entry that may be paired. `r` is its owner's rating, in the ranked queue only. */
export interface QueueCandidate {
  readonly uid: Uid;
  readonly at: number;
  readonly r?: number;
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
 * The entries of a queue read (mm/q or mm/r as val()) that may be paired, in queue order: a valid
 * uid key, a numeric `at`, `v === PROTOCOL_VERSION`, no claim, younger than `maxAgeMs`, and an owner
 * whose presence is on.
 */
export function eligibleEntries(raw: unknown, options: EligibleOptions = {}): QueueCandidate[] {
  if (!isRecord(raw)) return [];
  const { now, maxAgeMs } = options;
  const out: QueueCandidate[] = [];
  for (const [uid, value] of Object.entries(raw)) {
    if (!isUid(uid) || !isRecord(value)) continue;
    const { at, v, r, claim } = value;
    if (typeof at !== 'number' || !Number.isFinite(at) || v !== PROTOCOL_VERSION) continue;
    if (claim !== undefined && claim !== null) continue;
    if (now !== undefined && maxAgeMs !== undefined && now - at >= maxAgeMs) continue;
    if (options.online && uid !== options.me && !options.online.has(uid)) continue;
    out.push(typeof r === 'number' ? { uid, at, r } : { uid, at });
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
  return turnOf(entries[i], entries[j], older, now, newerInitiatesAfterMs);
}

/**
 * The same for the ranked queue (§6.12), where neighbours may not fit. From the oldest entry on,
 * each one that is still free gets the oldest later one whose rating is at most `maxGap` away. An
 * entry that says no rating fits nobody. The queue, the ratings and who is online are the same for
 * everybody, so clients again start disjoint matches in parallel.
 */
export function planRankedPairing(
  entries: readonly QueueCandidate[],
  me: Uid,
  now: number,
  maxGap: number,
  newerInitiatesAfterMs: number = NEWER_INITIATES_AFTER_MS,
): PairingPlan {
  if (!entries.some((entry) => entry.uid === me)) return { kind: 'absent' };
  const free = [...entries];
  while (free.length > 0) {
    const older = free.shift()!;
    const j = free.findIndex((entry) => Math.abs((entry.r ?? NaN) - (older.r ?? NaN)) <= maxGap);
    if (j < 0) {
      if (older.uid === me) break;
      continue;
    }
    const [newer] = free.splice(j, 1);
    if (older.uid === me) return turnOf(older, newer, true, now, newerInitiatesAfterMs);
    if (newer.uid === me) return turnOf(newer, older, false, now, newerInitiatesAfterMs);
  }
  return { kind: 'alone' };
}

/** Within a pair the older entry initiates at once, the newer one once it has waited `afterMs`. */
function turnOf(mine: QueueCandidate, partner: QueueCandidate, older: boolean, now: number, afterMs: number): PairingPlan {
  if (older) return { kind: 'initiate', partner, older: true };
  const until = mine.at + afterMs;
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
export function tryPair(client: FirebaseClient, me: Uid, them: Uid): Promise<PairResult> {
  return sendPairing(client, (mid, ts) => pairUpdate(mid, me, them, ts));
}

/** The same for a ranked match (§6.12 step 3). Everything in `input` has just been read. */
export function tryRankedPair(client: FirebaseClient, input: Omit<RankedPairInput, 'mid'>): Promise<PairResult> {
  return sendPairing(client, (mid, ts) => rankedPairUpdate({ ...input, mid }, ts));
}

async function sendPairing(
  client: FirebaseClient,
  updateFor: (mid: MatchId, ts: ServerStamp) => Record<string, unknown>,
): Promise<PairResult> {
  const db = client.sdk.database;
  try {
    const mid = db.push(db.ref(client.db, MATCHES_ROOT)).key;
    if (!isMatchId(mid)) throw new Error(`matchmaking: unexpected push id ${String(mid)}`);
    await db.update(db.ref(client.db), updateFor(mid, db.serverTimestamp()));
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

/** One mode's queue, with this player's place in it. */
interface Queue {
  readonly root: string;
  readonly limit: number;
  readonly entryPath: (uid: Uid) => string;
  /** This player's own entry. */
  readonly entry: DatabaseReference;
  /** The queue query (§4.2): the oldest entries first. */
  readonly query: Query;
}

/** One trip through a queue, from join() to cancel(), reset(), an error or dispose(). */
interface Session {
  readonly mode: MatchMode;
  readonly in: Queue;
  /** Nothing is missing for this mode: the entry may be written. Always true in casual. */
  admitted: boolean;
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
  /** A casual entry write refused for no visible reason was tried again a gap later. */
  joinRetried: boolean;
  /** The end of the last casual match is being read: nobody is paired until it is in. */
  checking: boolean;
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
  /** blocks/{me}: whom this player has blocked. Unknown holds nobody up: the rules check it too. */
  blocks: unknown;
  /** The rows of a ranked pairing are being read; no other partner is looked for meanwhile. */
  preparing: boolean;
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
  const watchRanked = options.watchRanked ?? ((listener) => watchMissing(ctx, 'ranked', listener));
  const queueOf = (mode: MatchMode): Queue => {
    const { root, limit, entryPath } = QUEUES[mode];
    return {
      root, limit, entryPath,
      entry: db.ref(client.db, entryPath(me)), // throws on a malformed uid
      query: db.query(db.ref(client.db, root), db.orderByChild('at'), db.limitToFirst(limit)),
    };
  };
  const queues: Readonly<Record<MatchMode, Queue>> = { casual: queueOf('casual'), ranked: queueOf('ranked') };
  const activeRef = db.ref(client.db, activePath(me));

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
  /** Players whose pairing with us was refused for no visible reason, until which server time. */
  const refused = new Map<Uid, number>();
  /** When this page last wrote a casual entry (or was refused one), in server time. */
  let joinedAt = Number.NEGATIVE_INFINITY;
  /** The last casual match this page was paired in, until the next casual search has read its end. */
  let lastCasual: { readonly mid: MatchId; readonly opponent: Uid } | null = null;
  /** Opponents who never came to a casual match of ours, until which server time. */
  const shunned = new Map<Uid, number>();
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

  function newSession(mode: MatchMode): Session {
    return {
      mode,
      in: queues[mode],
      admitted: mode === 'casual',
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
      joinRetried: false,
      checking: false,
      healed: false,
      entrySent: false,
      entry: undefined,
      active: undefined,
      queue: undefined,
      ownQueue: undefined,
      ownWindowAt: null,
      stopOwnWindow: null,
      online: null,
      blocks: undefined,
      preparing: false,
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
  function leaveQueue(s: Session): Promise<void> {
    if (!s.admitted) return Promise.resolve(); // nothing was armed or written yet
    const removed = db.remove(s.in.entry);
    // Never awaited: an onDisconnect request may go unanswered when the connection drops.
    db.onDisconnect(s.in.entry).cancel().catch((error: unknown) => report(error, 'leave'));
    return removed.catch((error: unknown) => report(error, 'leave'));
  }

  /** What a state says about its mode: nothing in casual. */
  const modeOf = (s: Session): { readonly mode?: 'ranked' } => (s.mode === 'ranked' ? { mode: 'ranked' } : {});

  function fail(s: Session, message: string): void {
    if (session !== s || !live(s)) return;
    const wasQueued = s.stage === 'joining' || s.stage === 'searching';
    const wasSearching = s.stage === 'searching';
    rejectJoin(s, new Error(message));
    closeSession(s); // watchers off first, so deleting the entry does not look like a lost entry
    session = null;
    if (wasQueued) void leaveQueue(s);
    if (wasSearching) void ctx.presence.setStatus('lobby');
    setState({ phase: 'error', message, ...modeOf(s) });
  }

  /**
   * Ends the search with an error while the server may hold the entry, and a pairing with it too:
   * JOIN_TIMEOUT_MS passed after the entry write was sent, or something ranked needs went missing.
   * The error shows at once (a stalled link may never answer), and the session leaves as after
   * cancel(): it keeps its active/{me} watcher and its hold until the entry's removal has landed,
   * then follows a match that was made (finishLeaving).
   */
  function giveUp(s: Session, message: string): void {
    if (session !== s || !queued(s)) return;
    if (!s.entrySent) {
      fail(s, message);
      return;
    }
    const wasSearching = s.stage === 'searching';
    s.leaving = true;
    stopScanning(s);
    cancelTimer(s, s.joinTimer);
    s.joinTimer = null;
    const removed = leaveQueue(s);
    session = null;
    lingering.add(s);
    if (wasSearching) void ctx.presence.setStatus('lobby');
    rejectJoin(s, new Error(message));
    setState({ phase: 'error', message, ...modeOf(s) });
    void finishLeaving(s, removed);
  }

  // ── Joining and keeping the entry ──

  function join(mode: MatchMode = 'casual'): Promise<void> {
    if (disposed) return Promise.reject(new Error(MATCHMAKING_ERRORS.stopped));
    // A session while idle: a cancelled one found it was paired after all and is opening the match.
    if ((state.phase !== 'idle' && state.phase !== 'error') || session !== null) return Promise.resolve();
    const s = newSession(mode);
    session = s;
    s.release = retain();
    const done = new Promise<void>((resolve, reject) => {
      s.joinWaiter = { resolve, reject };
    });
    s.joinTimer = later(s, JOIN_TIMEOUT_MS, () => {
      s.joinTimer = null;
      if (queued(s) && s.stage === 'joining') giveUp(s, MATCHMAKING_ERRORS.timeout);
    });
    s.stopActive = watchValue(s, 'active', activeRef, (value) => onActive(s, value));
    s.stopScan.push(
      watchValue(s, 'entry', s.in.entry, (value) => onEntry(s, value)),
      watchValue(s, 'blocks', db.ref(client.db, blocksPath(me)), (value) => {
        s.blocks = value;
        evaluate(s);
      }),
      watchValue(s, 'queue', s.in.query, (value) => {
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
    setState({ phase: 'joining', ...modeOf(s) }); // subscribers may call back into the matchmaker
    if (mode === 'casual' && queued(s)) checkLastMatch(s);
    if (mode === 'ranked' && queued(s)) {
      const stop = watchRanked((missing) => onMissing(s, missing)); // answers at once when it can
      if (queued(s)) s.stopScan.push(stop);
      else stop();
    }
    return done;
  }

  /**
   * What ranked still needs. The entry waits until nothing is missing, and the search ends when
   * something goes missing later. The exception is a pending match: once we are in the queue, that
   * is the match we are being paired for, and active/{me} tells the rest.
   */
  function onMissing(s: Session, missing: Pick<Missing, 'what' | 'text'> | null): void {
    if (!queued(s) || missing?.what === 'loading' || (s.admitted && missing?.what === 'pending')) return;
    if (missing) {
      giveUp(s, missing.text);
    } else if (!s.admitted) {
      s.admitted = true;
      establish(s);
    }
  }

  /**
   * Q7: did the last casual match end as 'noshow' by our own void? Then its opponent never came:
   * left out for NOSHOW_SHUN_MS. Read once, as the next casual search starts.
   */
  function checkLastMatch(s: Session): void {
    const last = lastCasual;
    if (last === null) return;
    lastCasual = null;
    s.checking = true;
    void (async () => {
      let ended: unknown;
      try {
        ended = (await db.get(db.ref(client.db, voidPath(last.mid)))).val();
      } catch {
        ended = null; // pruned and its id used again, or no connection: nothing to learn
      }
      if (isRecord(ended) && ended.why === 'noshow' && ended.by === me) {
        shunned.set(last.opponent, ctx.serverNow() + NOSHOW_SHUN_MS);
      }
      s.checking = false;
      evaluate(s);
    })();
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
   * Arms onDisconnect(the entry).remove(), then writes the entry: always while joining, and while
   * searching only when it is gone. One run per connection; a new connection starts a new run.
   */
  function establish(s: Session): void {
    if (!queued(s) || !s.admitted || !s.connected) return;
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
            await db.onDisconnect(s.in.entry).remove();
            if (!current()) return;
            if (!(s.stage === 'searching' && isRecord(s.entry))) {
              if (s.mode === 'ranked') {
                const entry = { at: db.serverTimestamp(), v: PROTOCOL_VERSION, r: await ownRating() };
                if (!current()) return;
                s.entrySent = true;
                await db.set(s.in.entry, entry);
              } else {
                const wait = joinedAt + QUEUE_JOIN_GAP_MS + JOIN_GAP_MARGIN_MS - ctx.serverNow();
                if (wait > 0) {
                  await new Promise<void>((resolve) => later(s, wait, resolve));
                  if (!current()) return;
                }
                if (!(s.stage === 'searching' && isRecord(s.entry))) { // it may be back by now
                  s.entrySent = true;
                  await db.update(db.ref(client.db), casualJoinUpdate(me, db.serverTimestamp()));
                  joinedAt = ctx.serverNow();
                }
              }
              if (!current()) return;
              s.establishFailures = 0;
              s.joinRetried = false;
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

  /** The rating to queue with. The first ranked join writes the player's first one (§6.12). */
  async function ownRating(): Promise<number> {
    let row = await valueAt(ratingPath(me));
    if (row === null) {
      const { elo } = await configOf(client).first();
      if (!elo) throw new Error('matchmaking: /config has no Elo table'); // then the gate is closed, too
      try {
        await db.update(db.ref(client.db), initRatingUpdate(me, elo.start, db.serverTimestamp()));
        return elo.start;
      } catch (error) {
        if (!isPermissionDenied(error)) throw error;
        row = await valueAt(ratingPath(me)); // another tab of this player was faster
      }
    }
    if (!isRating(row)) throw new Error('matchmaking: this player has no rating');
    return row.r;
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
        if (!s.healed || s.mode === 'casual') {
          const entry = await readValue(s.in.entry);
          if (!queued(s)) return 'stop';
          if (isClaimed(entry)) {
            if (!s.healed) {
              s.healed = true;
              await db.remove(s.in.entry);
              return 'retry';
            }
          } else if (s.mode === 'casual' && !s.joinRetried) {
            // Nothing explains it: another tab or page of this player may have joined less than
            // QUEUE_JOIN_GAP_MS ago. The next try waits a gap from now.
            s.joinRetried = true;
            joinedAt = ctx.serverNow();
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

  const valueAt = async (path: string): Promise<unknown> => (await db.get(db.ref(client.db, path))).val();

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
    setState({ phase: 'searching', since, willow: s.willow, ...modeOf(s) });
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
    db.remove(s.in.entry).catch((error: unknown) => report(error, 'leave'));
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
    if (!queued(s) || s.stage !== 'searching' || !s.connected || s.preparing || s.pairingInFlight) return;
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
      } while (s.evalAgain && ++rounds < 4 && queued(s) && s.stage === 'searching' && !s.preparing && !s.pairingInFlight);
    } finally {
      s.evaluating = false;
    }
  }

  function scan(s: Session): void {
    if (s.queue === undefined || s.online === null || s.checking) return; // wait for the first reads
    cancelTimer(s, s.evalTimer);
    s.evalTimer = null;
    const now = ctx.serverNow();
    const read = queueRead(s);
    removeStale(s, now, onlineUids(s), read === s.queue ? [s.queue] : [s.queue, read]);
    if (now < s.nextAttemptAt) {
      scheduleScan(s, s.nextAttemptAt - now);
      return;
    }
    const plan = planFor(s, now);
    if (plan.kind === 'initiate') {
      const them = plan.partner.uid;
      if (s.mode === 'ranked') void prepareRanked(s, them);
      else attemptPair(s, them, () => tryPair(client, me, them));
      return;
    }
    const looks = plan.kind === 'wait' ? [plan.until] : [];
    // In ranked nothing else would say that a refused player may be tried again, nor in casual
    // that a no-show may be met again.
    looks.push(...(s.mode === 'ranked' ? refused : shunned).values());
    if (looks.length > 0) scheduleScan(s, Math.min(...looks) - now);
  }

  /** Who is online, or null while the list is at its limit: then it isn't known for everyone. */
  function onlineUids(s: Session): ReadonlySet<Uid> | null {
    return s.online === null || s.online.capped ? null : new Set(s.online.users.map((user) => user.uid));
  }

  /** What we pair on: the queue query, or the read from our own position while that is full without us (§6.2). */
  const queueRead = (s: Session): unknown =>
    s.ownWindowAt !== null && s.ownQueue !== undefined ? s.ownQueue : s.queue;

  /** Whom to pair with now, by the latest values. */
  function planFor(s: Session, now: number): PairingPlan {
    for (const [uid, until] of refused) if (until <= now) refused.delete(uid);
    for (const [uid, until] of shunned) if (until <= now) shunned.delete(uid);
    const blocked = isRecord(s.blocks) ? s.blocks : {};
    const all = eligibleEntries(queueRead(s), { online: onlineUids(s), me, now, maxAgeMs: limits.queueMaxAgeMs })
      .filter(({ uid }) => !Object.hasOwn(blocked, uid) && !(s.mode === 'casual' && shunned.has(uid)));
    const others = all.filter(({ uid }) => !refused.has(uid));
    if (s.mode === 'ranked') {
      const { maxGap } = configOf(client).value.limits;
      return maxGap === undefined ? { kind: 'alone' } : planRankedPairing(others, me, now, maxGap, newerAfterMs);
    }
    const plan = planPairing(others, me, now, newerAfterMs);
    return plan.kind === 'alone' && others.length < all.length ? planPairing(all, me, now, newerAfterMs) : plan;
  }

  /**
   * §6.2: while our entry exists but the queue query is full without it (as many older rows as it
   * reads), also read the queue from our own position, so older rows cannot hide newer players.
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
      Object.keys(queue).length >= s.in.limit
        ? entry.at
        : null;
    if (at === s.ownWindowAt) return;
    stopOwnWindow(s);
    if (at === null) return;
    s.ownWindowAt = at;
    const window = db.query(
      db.ref(client.db, s.in.root),
      db.orderByChild('at'),
      db.startAt(at, me),
      db.limitToFirst(s.in.limit),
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
        db.remove(db.ref(client.db, s.in.entryPath(uid))).catch((error: unknown) => {
          if (!isPermissionDenied(error)) report(error, 'stale delete');
        });
      }
    }
  }

  /**
   * §6.12 step 3: reads what a ranked pairing freezes, then makes the decision again, because much
   * can change in a round trip, and sends the update if it is still the same.
   */
  async function prepareRanked(s: Session, them: Uid): Promise<void> {
    s.preparing = true;
    let rows: unknown[] | null = null;
    try {
      rows = await answerWithin(s, RANKED_READ_TIMEOUT_MS, Promise.all([
        valueAt(ratingPath(me)), valueAt(ratingPath(them)), valueAt(rkPpPath(me, them)), valueAt(rkPpPath(them, me)),
      ]));
    } catch (error) {
      report(error, 'pair');
    }
    s.preparing = false;
    if (!queued(s) || s.stage !== 'searching') return;
    if (rows === null) {
      backoff(s);
      evaluate(s);
      return;
    }
    const now = ctx.serverNow();
    const input = rankedInput(them, rows, now);
    if (input === null) refused.set(them, now + REFUSED_FOR_MS); // rows no pairing can be made of
    const plan = planFor(s, now);
    if (input !== null && s.connected && plan.kind === 'initiate' && plan.partner.uid === them) {
      attemptPair(s, them, () => tryRankedPair(client, input));
    } else {
      evaluate(s);
    }
  }

  function rankedInput(them: Uid, rows: readonly unknown[], now: number): Omit<RankedPairInput, 'mid'> | null {
    const [mine, theirs, pairingsA, pairingsB] = rows;
    const { elo } = configOf(client).value;
    if (!elo || !isRating(mine) || !isRating(theirs)) return null;
    const stakes = rankedStakes(elo.rows, mine.r, theirs.r);
    return stakes && {
      a: me, b: them, ratings: { a: mine, b: theirs }, stakes, place: elo.place, day: utcDay(now),
      pairings: { a: pairingsA as PairRow | null, b: pairingsB as PairRow | null }, // the rules keep their shape
    };
  }

  /** Sends one pairing update. `send` must issue it before its first await. */
  function attemptPair(s: Session, them: Uid, send: () => Promise<PairResult>): void {
    s.pairingInFlight = true;
    pairingsInFlight += 1;
    const attempt = send().then((result) => {
      s.pairingInFlight = false;
      s.pairing = null;
      pairingsInFlight -= 1;
      afterAttempt(s, them, result);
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
  function afterAttempt(s: Session, them: Uid, result: PairResult): void {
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
    // Both entries still look free: the reason is one we can't see, a block say (§6.2).
    const read = queueRead(s);
    if (result.denied && isFree(s.entry) && isRecord(read) && isFree(read[them])) {
      refused.set(them, ctx.serverNow() + REFUSED_FOR_MS);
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
    void leaveQueue(s);
    void (async () => {
      let found = mid;
      let match = await readMatch(s, found);
      if (!live(s) || session !== s) return;
      if (match === null) {
        // The mid may have been a copy of a write the server refused: follow what active/{me}
        // holds now instead.
        const held = await readValue(activeRef);
        if (!live(s) || session !== s) return;
        if (isMatchId(held) && held !== found) {
          found = held;
          s.pairedMid = held;
          match = await readMatch(s, found);
          if (!live(s) || session !== s) return;
        }
      }
      if (match === null) {
        fail(s, MATCHMAKING_ERRORS.match);
        return;
      }
      const { opponent, ranked } = match;
      if (ranked === null) lastCasual = { mid: found, opponent };
      const name = await readName(s, opponent);
      if (!live(s) || session !== s) return;
      s.stage = 'paired';
      settleJoin(s);
      setState({ phase: 'paired', mid: found, opponent: { uid: opponent, name }, ...(ranked && { ranked }) });
    })();
  }

  /** Who this player meets in matches/{mid}, and for what when it is ranked. Null when the match is not theirs. */
  async function readMatch(s: Session, mid: MatchId): Promise<{ opponent: Uid; ranked: RankedTerms | null } | null> {
    for (let attempt = 1; attempt <= META_READ_TRIES; attempt += 1) {
      try {
        const value: unknown = (await db.get(db.ref(client.db, metaPath(mid)))).val();
        if (isRecord(value) && isUid(value.a) && isUid(value.b) && value.a !== value.b) {
          if (value.a !== me && value.b !== me) return null;
          // A casual match leaves /config alone, as it did before there was ranked.
          const ranked = value.mode === 'ranked' ? termsOf(value, value.a === me, configOf(client).value.elo?.floor) : null;
          return { opponent: otherPlayer({ a: value.a, b: value.b }, me), ranked };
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
      const snap = await answerWithin(s, NAME_READ_TIMEOUT_MS, db.get(db.ref(client.db, `${presencePath(uid)}/n`)));
      const value: unknown = snap?.val();
      if (isGuestName(value) || isUsername(value)) return value;
    } catch (error) {
      report(error, 'name');
    }
    const listed = s.online?.users.find((user) => user.uid === uid)?.name;
    return isGuestName(listed) || isUsername(listed) ? listed : null;
  }

  /** The answer to a read, or null when none comes within `ms`: without a connection the SDK waits for ever. */
  function answerWithin<T>(s: Session, ms: number, read: Promise<T>): Promise<T | null> {
    return new Promise((resolve, reject) => {
      const timer = later(s, ms, () => resolve(null));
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
    const removed = leaveQueue(s);
    session = null;
    lingering.add(s);
    void ctx.presence.setStatus('lobby');
    settleJoin(s);
    setState(IDLE);
    return finishLeaving(s, removed);
  }

  /**
   * After cancel() or giveUp(): once the server has removed the entry and our own pairing attempt
   * (if any) has settled, nobody can pair this player any more. A match made before that still
   * stands, and the opponent is waiting for it, so the player is shown as paired (also over the
   * error). Otherwise the watcher and the hold go.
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
    setState({ phase: 'searching', since, willow: on, ...modeOf(s) });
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
    case 'joining':
      return b.phase === 'joining' && a.mode === b.mode;
    case 'searching':
      return b.phase === 'searching' && a.mode === b.mode && a.since === b.since && a.willow === b.willow;
    case 'paired': // what is at stake follows from the mid
      return (
        b.phase === 'paired' &&
        a.mid === b.mid &&
        a.opponent.uid === b.opponent.uid &&
        a.opponent.name === b.opponent.name
      );
    case 'error':
      return b.phase === 'error' && a.mode === b.mode && a.message === b.message;
    default:
      return a.phase === b.phase;
  }
}

/** §6.12: `a` wins sa or loses sb, `b` wins sb or loses sa, and nothing moves when pl is true. Null for a casual meta. */
export function termsOf(meta: Record<string, unknown>, isA: boolean, floor: number | undefined): RankedTerms | null {
  const { sa, sb, pl } = meta;
  if (meta.mode !== 'ranked' || typeof sa !== 'number' || typeof sb !== 'number') return null;
  const lose = isA ? sb : sa;
  // No rating falls below config/elo/floor (§4.12): just above it, a loss costs only what is left.
  const mine = isA ? meta.ra : meta.rb;
  const room = typeof mine === 'number' && floor !== undefined ? Math.max(0, mine - floor) : lose;
  return { win: isA ? sa : sb, lose: Math.min(lose, room), placement: pl === true };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A queue entry that carries a claim. */
function isClaimed(value: unknown): boolean {
  return isRecord(value) && value.claim !== undefined && value.claim !== null;
}

/** A queue entry that is there and not claimed. */
const isFree = (value: unknown): boolean => isRecord(value) && !isClaimed(value);

/** A ratings row, as far as a pairing needs it. */
function isRating(value: unknown): value is Pick<RatingRow, 'r' | 'g'> {
  return isRecord(value) && typeof value.r === 'number' && typeof value.g === 'number';
}
