// The start state and log replay (CONTRACT.md §6.4 step 6-7, §6.6, §7).
// Pure and synchronous: nothing here reads a clock, a random source or the network, so
// every peer, a reload and a fresh client all rebuild the same states from the same log.
import type { GameState } from '../../types';
import { createInitialGameState } from '../../game/engine';
import { applyAction } from '../../game/reducer';
import { computeDeadline, gameClockEnd } from '../../game/clock';
import { decodeAction } from '../../game/actions/parse';
import type { Uid } from '../../game/actions/types';
import type { GameEvent } from '../../game/events';
import {
  ANCIENT_IDS, LIMITS, actionEntries, headAfter, headAtStart, isDigest, onlineGameConfig,
  type DisputeWhy, type Limits, type MatchHead, type ResultClaim,
} from '../../net/contract';
import { isObject } from '../../net/rows';
import { stateDigest, toActOf, whyOf } from './moves';
import type { AppliedMove, Finding, GenesisInputs } from './types';

const SEED_RE = /^[0-9a-f]{32}$/;

export interface StartState {
  /** S0: both picks applied, a first, then b. */
  readonly state: GameState;
  /** stateDigest(S0): the start marker's h. */
  readonly digest: string;
  /** toActOf(S0): the start marker's toAct. */
  readonly toAct: Uid;
  /**
   * S0's server time: the later pick's `at`. The start marker is written with
   * the second pick or after it, so this is at or before the marker's `at`.
   * The first wait and its clocks run from it (§6.8).
   */
  readonly at: number;
}

export type StartResult = ({ readonly ok: true } & StartState) | { readonly ok: false; readonly reason: string };

/**
 * The genesis state of a match (no Ancients yet): createInitialGameState(mid,
 * a, b, {seed, now: meta.at, cfg: onlineGameConfig(limits)}).
 * Throws only on a malformed seed.
 */
export function buildGenesis(g: Pick<GenesisInputs, 'mid' | 'meta' | 'seed' | 'limits'>): GameState {
  if (!SEED_RE.test(g.seed)) throw new Error('replay: the seed must be 32 lowercase hex characters');
  return createInitialGameState(g.mid, g.meta.a, g.meta.b, {
    seed: g.seed,
    now: g.meta.at,
    cfg: onlineGameConfig(g.limits ?? LIMITS),
  });
}

/**
 * S0 (CONTRACT.md §7): the genesis, then selectAncient for `a` with
 * ctx.now = its pick's `at`, then for `b` with its own `at`. The first wait is
 * then measured from the later pick (§6.8), which only matters when `b` picked
 * first. Never throws.
 */
export function buildStartState(g: GenesisInputs): StartResult {
  try {
    const { a, b } = g.meta;
    const pa = g.picks[a];
    const pb = g.picks[b];
    if (!pa || !pb) return { ok: false, reason: 'both Ancient picks are needed' };
    for (const p of [pa, pb]) {
      if (!(ANCIENT_IDS as readonly string[]).includes(p.d)) return { ok: false, reason: `bad Ancient pick ${String(p.d)}` };
      if (typeof p.at !== 'number' || !Number.isFinite(p.at)) return { ok: false, reason: 'a pick has no server time' };
    }
    const genesis = buildGenesis(g);
    const first = applyAction(genesis, a, { t: 'selectAncient', defId: pa.d }, { now: pa.at, online: true });
    if (!first.ok) return { ok: false, reason: `a's pick: ${first.reason}` };
    const second = applyAction(first.state, b, { t: 'selectAncient', defId: pb.d }, { now: pb.at, online: true });
    if (!second.ok) return { ok: false, reason: `b's pick: ${second.reason}` };
    const later = Math.max(pa.at, pb.at);
    // Without the deadline that b's pick left: its turn clock runs from b's pick, and would go on.
    const picked: GameState = { ...second.state, deadline: null };
    const s0: GameState = { ...picked, deadline: computeDeadline(picked, { now: later, online: true }) };
    const toAct = toActOf(s0);
    if (toAct === '') return { ok: false, reason: 'nobody acts first' };
    return { ok: true, state: s0, digest: stateDigest(s0), toAct, at: later };
  } catch (e) {
    return { ok: false, reason: `start state: ${e instanceof Error ? e.message : String(e)}` };
  }
}

/** The start marker (head seq 0) against S0 (§6.4 step 7). Null when it checks out. */
export function checkStartMarker(start: Pick<StartState, 'digest' | 'toAct'>, head: Pick<MatchHead, 'seq' | 'toAct' | 'h'>): Finding | null {
  if (head.seq !== 0) return null;
  if (head.toAct !== start.toAct) {
    return { seq: 0, why: 'start', detail: `start marker toAct ${String(head.toAct)}, expected ${start.toAct}` };
  }
  if (head.h !== start.digest) return { seq: 0, why: 'start', detail: `start marker h ${String(head.h)}, expected ${start.digest}` };
  return null;
}

export interface AppliedEntry {
  readonly move: AppliedMove;
  readonly state: GameState;
  readonly events: readonly GameEvent[];
  readonly digest: string;
}

export type EntryResult = { readonly ok: true; readonly applied: AppliedEntry } | { readonly ok: false; readonly finding: Finding };

const finding = (seq: number, why: DisputeWhy, detail: string): EntryResult => ({ ok: false, finding: { seq, why, detail } });

/** What the turn check needs besides the state before the entry (§6.6 step 3). */
export type ClaimGrace = Pick<Limits, 'turnGraceMs'>;

/**
 * §6.6 step 3: the rules' writer check (§4.7) against the replayed state, which
 * no head can falsify. The writer of entry `move.seq` must be toActOf(state),
 * the state before it, except for concede (either player), claimAbandon (the
 * rules check presence) and a claimTimeout by the waiting player at least
 * `turnGraceMs` after the pending player's deadline (§6.8). The rules know only
 * the game clock to the millisecond; of the turn clock they know that no claim comes
 * within that grace after the entry before. The pending player's own moves count until
 * that grace after the end of their game clock: the rules say so too, but by the stored
 * head, and one that was false for a while may have put this player's time on the other
 * one's clock. After the game has ended, applyAction refuses every entry instead. Null
 * when it checks out.
 */
export function checkTurn(state: GameState, move: Pick<AppliedMove, 'seq' | 'by' | 'action' | 'at'>, { turnGraceMs }: ClaimGrace): Finding | null {
  const toAct = toActOf(state);
  const t = move.action.t;
  if (toAct === '' || t === 'concede' || t === 'claimAbandon') return null;
  if (move.by === toAct) {
    const past = t === 'claimTimeout' ? null : gameClockEnd(state);
    if (past === null || move.at - past < turnGraceMs) return null;
    return { seq: move.seq, why: 'toAct', detail: `${t} by ${move.by}, ${move.at - past} ms after the end of their game clock` };
  }
  if (t !== 'claimTimeout') return { seq: move.seq, why: 'toAct', detail: `${t} by ${move.by}, but ${toAct} is to act` };
  const late = move.at - (state.deadline?.at ?? move.at);
  if (late >= turnGraceMs) return null;
  return {
    seq: move.seq,
    why: 'toAct',
    detail: `claimTimeout by ${move.by}, ${late} ms after ${toAct}'s deadline; the waiting player needs ${turnGraceMs} ms`,
  };
}

/**
 * Checks and applies log entry `n` (the raw value read from actions/{actionKey(n)})
 * on `state`, CONTRACT.md §6.6 steps 1-5: the entry's shape, its payload
 * (decodeAction), its writer (checkTurn with `grace`), legality
 * (applyAction with ctx.now = the entry's server `at`), and its digest.
 */
export function applyEntry(state: GameState, n: number, raw: unknown, grace: ClaimGrace): EntryResult {
  if (!isObject(raw)) return finding(n, 'parse', 'the entry is not an object');
  const { by: seat, at, h, a } = raw;
  if (seat !== 'a' && seat !== 'b') return finding(n, 'parse', 'entry by is not a seat');
  if (typeof at !== 'number' || !Number.isFinite(at)) return finding(n, 'parse', 'entry at is not a number');
  if (!isDigest(h)) return finding(n, 'parse', 'entry h is not a digest');
  const decoded = decodeAction(a);
  if (!decoded.ok) return finding(n, 'parse', `payload: ${decoded.reason}`);
  const action = decoded.action;
  const by = seat === 'a' ? state.player1 : state.player2; // as buildGenesis seats them
  const move: AppliedMove = { seq: n, by, action, at };
  const turn = checkTurn(state, move, grace);
  if (turn) return { ok: false, finding: turn };
  const applied = applyAction(state, by, action, { now: at, online: true });
  if (!applied.ok) return finding(n, 'illegal', `${action.t} by ${by}: ${applied.reason}`);
  const d = stateDigest(applied.state);
  if (d !== h) return finding(n, 'digest', `digest ${d}, entry says ${h}`);
  return { ok: true, applied: { move, state: applied.state, events: applied.events, digest: d } };
}

/** What of a head follows from the log. */
const OF_THE_LOG = ['toAct', 'by', 'at', 'h', 'na', 'nb', 'ws', 'pw', 'ta', 'tb'] as const satisfies ReadonlyArray<keyof MatchHead>;

/**
 * The stored head against the one that follows from the log (§6.6), once both are at the same move. The rules count
 * the players' time by the stored one, and can't know a false toAct: it lets a player's waiting time run on the other
 * player's game clock. One that is taken back leaves the right toAct and wrong times behind it. So everything is
 * compared. Null when it checks out, and for the start marker, which checkStartMarker() looks at.
 */
export function checkTip(own: MatchHead, stored: MatchHead | null | undefined): Finding | null {
  if (!stored || own.seq < 1 || stored.seq !== own.seq) return null;
  const off = OF_THE_LOG.filter((f) => stored[f] !== own[f]);
  if (off.length === 0) return null;
  return { seq: own.seq, why: 'toAct', detail: `head ${off.map((f) => `${f} ${String(stored[f])}, expected ${String(own[f])}`).join('; ')}` };
}

/**
 * A log-based claim against the replayed state at its seq (§6.6, §6.7):
 * claim.seq === head.seq, claim.h === head.h, claim.w === state.winner and
 * claim.why === whyOf(state). `state` must be the state after entry claim.seq.
 * Null when it checks out.
 */
export function checkClaim(
  state: GameState,
  claim: Pick<ResultClaim, 'w' | 'why' | 'seq' | 'h'>,
  head: Pick<MatchHead, 'seq' | 'h'> | null | undefined,
): Finding | null {
  const seq = typeof claim.seq === 'number' ? claim.seq : 0;
  const bad = (detail: string): Finding => ({ seq: Math.max(0, Math.min(seq, Number.MAX_SAFE_INTEGER)), why: 'claim', detail });
  if (typeof claim.seq !== 'number') return bad('a log-based claim without seq');
  if (!head || head.seq !== claim.seq) return bad(`claim seq ${claim.seq}, head seq ${String(head?.seq)}`);
  if (claim.h !== head.h) return bad(`claim h ${String(claim.h)}, head h ${head.h}`);
  if (!state.winner || claim.w !== state.winner) return bad(`claim names ${claim.w}, the log's winner is ${String(state.winner ?? 'nobody')}`);
  const why = whyOf(state);
  if (claim.why !== why) return bad(`claim why ${claim.why}, the log says ${String(why)}`);
  return null;
}

export interface ReplayOptions {
  /** The rules' limits (the grace of the turn check). Defaults to LIMITS; tests pass TEST_LIMITS. */
  readonly limits?: ClaimGrace;
  /** Check this stored head once the replay reaches head.seq (checkTip). */
  readonly head?: MatchHead | null;
  /** Check this log-based claim once the replay reaches claim.seq. */
  readonly claim?: ResultClaim | null;
  /** Stop after this seq. */
  readonly upTo?: number;
}

export interface ReplayResult {
  /** True when no check failed. A replay that stops at a gap is still ok. */
  readonly ok: boolean;
  /** The state after the last good entry (`start` when none applied). */
  readonly state: GameState;
  /** Seq of `state`: 0 is the start state. */
  readonly seq: number;
  /** Every state, per seq: states[0] is `start`. */
  readonly states: readonly GameState[];
  /** The timeless digest per seq; digests[0] is the start state's. */
  readonly digests: readonly string[];
  /** Every applied entry, in order. */
  readonly moves: readonly AppliedMove[];
  /** The events of every applied entry, per move (same order as `moves`). */
  readonly events: ReadonlyArray<readonly GameEvent[]>;
  /** The first check that failed. */
  readonly finding: Finding | null;
}

/**
 * Rebuilds a match from its start state S0 (buildStartState) and its log,
 * checking every entry (§6.6), its writer included. `log` is the `actions` node
 * as read with val(), or its actionEntries() pairs. Entries are applied for
 * n = 1, 2, … with no gaps; the replay stops at the first gap without a finding
 * (later entries may still be on their way). Pure. The staff's page judges whole
 * matches with it (match/replay/ReplayModel.ts); a session, also one that resumes,
 * applies the entries one by one (applyEntry) and reaches the same states.
 */
export function replay(start: GameState, log: unknown, opts: ReplayOptions = {}): ReplayResult {
  const pairs = Array.isArray(log) ? (log as Array<[number, unknown]>) : actionEntries(log);
  const byN = new Map<number, unknown>();
  for (const [n, v] of pairs) if (!byN.has(n)) byN.set(n, v);
  let state = start;
  let seq = 0;
  const states: GameState[] = [start];
  const digests: string[] = [stateDigest(start)];
  const meta = { a: start.player1, b: start.player2 }; // as buildGenesis seats them
  let own: MatchHead = headAtStart('', toActOf(start), digests[0], 0, start.deadline?.since ?? 0);
  const moves: AppliedMove[] = [];
  const events: Array<readonly GameEvent[]> = [];
  const done = (f: Finding | null): ReplayResult => ({ ok: f === null, state, seq, states, digests, moves, events, finding: f });
  const upTo = opts.upTo ?? Number.POSITIVE_INFINITY;
  const tipAndClaim = (): Finding | null => {
    const tip = checkTip(own, opts.head);
    if (tip) return tip;
    const claim = opts.claim;
    if (claim && typeof claim.seq === 'number' && claim.seq === seq) return checkClaim(state, claim, opts.head);
    return null;
  };
  const grace = opts.limits ?? LIMITS;
  for (let n = 1; n <= upTo && byN.has(n); n++) {
    const r = applyEntry(state, n, byN.get(n), grace);
    if (!r.ok) return done(r.finding);
    state = r.applied.state;
    seq = n;
    own = headAfter({ meta, head: own }, { seq, by: r.applied.move.by, toAct: toActOf(state), h: r.applied.digest }, r.applied.move.at);
    states.push(state);
    digests.push(r.applied.digest);
    moves.push(r.applied.move);
    events.push(r.applied.events);
  }
  return done(tipAndClaim());
}
