// The start state and log replay (CONTRACT.md §6.4 step 6-7, §6.6, §7).
// Owner during Phase 0: `match-core`. Pure and synchronous: nothing here reads
// a clock, a random source or the network, so every peer, a reload and a fresh
// client all rebuild the same states from the same log.
import type { GameState } from '../../types';
import { createInitialGameState } from '../../game/engine';
import { applyAction } from '../../game/reducer';
import { computeDeadline, turnWindow } from '../../game/pending';
import { decodeAction } from '../../game/actions/parse';
import type { Uid } from '../../game/actions/types';
import type { GameEvent } from '../../game/events';
import {
  ANCIENT_IDS, LIMITS, actionEntries, isDigest, onlineGameConfig,
  type DisputeWhy, type Limits, type MatchHead, type ResultClaim,
} from '../../net/contract';
import { stateDigest, toActOf, whyOf } from './moves';
import type { AppliedMove, Finding, GenesisInputs } from './types';

/** Engine ranks of both players at genesis (casual Phase 0: no ratings). */
export const GENESIS_RANK = 100;
const SEED_RE = /^[0-9a-f]{32}$/;

export interface StartState {
  /** createInitialGameState(...) before the picks. */
  readonly genesis: GameState;
  /** S0: both picks applied, a first, then b. */
  readonly state: GameState;
  /** stateDigest(S0): the start marker's h. */
  readonly digest: string;
  /** toActOf(S0): the start marker's toAct. */
  readonly toAct: Uid;
  /**
   * S0's server time: the later pick's `at`. The start marker is written with
   * the second pick or after it, so this is at or before the marker's `at`.
   * Entry 1's turn check measures from it, and so does the first turn window (§6.6).
   */
  readonly at: number;
}

export type StartResult = ({ readonly ok: true } & StartState) | { readonly ok: false; readonly reason: string };

/**
 * The genesis state of a match (no Ancients yet): createInitialGameState(mid,
 * a, b, 100, 100, {seed, now: meta.at, cfg: onlineGameConfig(limits)}).
 * Throws only on a malformed seed.
 */
export function buildGenesis(g: Pick<GenesisInputs, 'mid' | 'meta' | 'seed' | 'limits'>): GameState {
  if (!SEED_RE.test(g.seed)) throw new Error('replay: the seed must be 32 lowercase hex characters');
  return createInitialGameState(g.mid, g.meta.a, g.meta.b, GENESIS_RANK, GENESIS_RANK, {
    seed: g.seed,
    now: g.meta.at,
    cfg: onlineGameConfig(g.limits ?? LIMITS),
  });
}

/**
 * S0 (CONTRACT.md §7): the genesis, then selectAncient for `a` with
 * ctx.now = its pick's `at`, then for `b` with its own `at`. The pending
 * deadline and the first player's turn window are then measured from the later
 * pick (§6.8: before the first move both run from the later Ancient pick),
 * which only matters when `b` picked first. Never throws.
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
    // Without the deadline b's pick left: its window started at b's pick, and would go on.
    const picked: GameState = { ...second.state, deadline: null };
    const s0: GameState = { ...picked, deadline: computeDeadline(picked, { now: later, online: true }) };
    const toAct = toActOf(s0);
    if (toAct === '') return { ok: false, reason: 'nobody acts first' };
    return { ok: true, genesis, state: s0, digest: stateDigest(s0), toAct, at: later };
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

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const finding = (seq: number, why: DisputeWhy, detail: string): EntryResult => ({ ok: false, finding: { seq, why, detail } });

/** What the turn check of entry n needs besides the state before it (§6.6 step 3). */
export interface TurnClock {
  /** Server time of entry n - 1; for entry 1, StartState.at. */
  readonly prevAt: number;
  /**
   * How long the waiting player's claimTimeout has to wait (limits.turnMs). The turn
   * window, the other way to claim, is in the state: its length in `cfg`, its start
   * in the deadline.
   */
  readonly turnMs: number;
}

/**
 * §6.6 step 3: the rules' writer check (§4.7) against the replayed state, which
 * no head can falsify. The writer of entry `move.seq` must be toActOf(state),
 * the state before it, except for concede (either player), claimAbandon (the
 * rules check presence) and a claimTimeout by the waiting player, either
 *  - at least `turnMs` after the previous entry. The rules measure it from
 *    head.at, which is entry n - 1's `at`; or
 *  - at least windowMs after the pending player's turn window started, as the
 *    replayed state has it (§6.8). The rules measure it from head.ws, which is the
 *    `at` of the last entry that changed who is to act.
 * Before there is such an entry the rules measure both from the start marker's
 * `at`, at or after StartState.at, so no honest log fails this. After the game has
 * ended, applyAction refuses every entry instead. Null when it checks out.
 */
export function checkTurn(state: GameState, move: Pick<AppliedMove, 'seq' | 'by' | 'action' | 'at'>, clock: TurnClock): Finding | null {
  const toAct = toActOf(state);
  const t = move.action.t;
  if (toAct === '' || move.by === toAct || t === 'concede' || t === 'claimAbandon') return null;
  if (t !== 'claimTimeout') return { seq: move.seq, why: 'toAct', detail: `${t} by ${move.by}, but ${toAct} is to act` };
  const waited = move.at - clock.prevAt;
  if (waited >= clock.turnMs) return null;
  const window = turnWindow(state, true);
  const kept = move.at - (state.deadline?.windowAt ?? move.at);
  if (window && kept >= window.ms) return null;
  return {
    seq: move.seq,
    why: 'toAct',
    detail: `claimTimeout by ${move.by}, ${waited} ms after the previous entry; the waiting player needs ${clock.turnMs} ms`
      + (window ? `, or ${window.ms} ms of ${toAct}'s turn window (${kept} ms so far)` : ''),
  };
}

/**
 * Checks and applies log entry `n` (the raw value read from actions/{actionKey(n)})
 * on `state`, CONTRACT.md §6.6 steps 1-5: the entry's shape, its payload
 * (decodeAction, `t` agreeing), its writer (checkTurn with `clock`), legality
 * (applyAction with ctx.now = the entry's server `at`), and its digest.
 */
export function applyEntry(state: GameState, n: number, raw: unknown, clock: TurnClock): EntryResult {
  if (!isObject(raw)) return finding(n, 'parse', 'the entry is not an object');
  const { by, at, h, t, a } = raw;
  if (raw.n !== n) return finding(n, 'parse', `entry n ${String(raw.n)} at seq ${n}`);
  if (typeof by !== 'string' || (by !== state.player1 && by !== state.player2)) return finding(n, 'parse', 'entry by is not a player');
  if (typeof at !== 'number' || !Number.isFinite(at)) return finding(n, 'parse', 'entry at is not a number');
  if (!isDigest(h)) return finding(n, 'parse', 'entry h is not a digest');
  const decoded = decodeAction(a);
  if (!decoded.ok) return finding(n, 'parse', `payload: ${decoded.reason}`);
  const action = decoded.action;
  if (action.t !== t) return finding(n, 'parse', `entry t ${String(t)} but payload ${action.t}`);
  const move: AppliedMove = { seq: n, by, action, at };
  const turn = checkTurn(state, move, clock);
  if (turn) return { ok: false, finding: turn };
  const applied = applyAction(state, by, action, { now: at, online: true });
  if (!applied.ok) return finding(n, 'illegal', `${action.t} by ${by}: ${applied.reason}`);
  const d = stateDigest(applied.state);
  if (d !== h) return finding(n, 'digest', `digest ${d}, entry says ${h}`);
  return { ok: true, applied: { move, state: applied.state, events: applied.events, digest: d } };
}

/** At the tip (`seq === head.seq`, seq >= 1): head.toAct must be toActOf(state) (§6.6). Null when it checks out. */
export function checkTip(state: GameState, seq: number, head: Pick<MatchHead, 'seq' | 'toAct'> | null | undefined): Finding | null {
  if (!head || seq < 1 || head.seq !== seq) return null;
  const expected = toActOf(state);
  return head.toAct === expected ? null : { seq, why: 'toAct', detail: `head toAct ${String(head.toAct)}, expected ${expected}` };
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
  /** S0's server time (StartState.at): entry 1's turn check measures from it. */
  readonly startAt: number;
  /** The rules' limits (turnMs, for the turn check). Defaults to LIMITS; tests pass TEST_LIMITS. */
  readonly limits?: Pick<Limits, 'turnMs'>;
  /** Check the tip against this head: toAct once the replay reaches head.seq. */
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
 * (later entries may still be on their way). Pure: match-resilience uses it for
 * reload and rejoin, and a fresh client reaches the same state and digest as
 * the players.
 */
export function replay(start: GameState, log: unknown, opts: ReplayOptions): ReplayResult {
  const pairs = Array.isArray(log) ? (log as Array<[number, unknown]>) : actionEntries(log);
  const byN = new Map<number, unknown>();
  for (const [n, v] of pairs) if (!byN.has(n)) byN.set(n, v);
  let state = start;
  let seq = 0;
  const digests: string[] = [stateDigest(start)];
  const moves: AppliedMove[] = [];
  const events: Array<readonly GameEvent[]> = [];
  const done = (f: Finding | null): ReplayResult => ({ ok: f === null, state, seq, digests, moves, events, finding: f });
  const upTo = opts.upTo ?? Number.POSITIVE_INFINITY;
  const tipAndClaim = (): Finding | null => {
    const tip = checkTip(state, seq, opts.head);
    if (tip) return tip;
    const claim = opts.claim;
    if (claim && typeof claim.seq === 'number' && claim.seq === seq) return checkClaim(state, claim, opts.head);
    return null;
  };
  const turnMs = (opts.limits ?? LIMITS).turnMs;
  let prevAt = opts.startAt;
  for (let n = 1; n <= upTo && byN.has(n); n++) {
    const r = applyEntry(state, n, byN.get(n), { prevAt, turnMs });
    if (!r.ok) return done(r.finding);
    prevAt = r.applied.move.at;
    state = r.applied.state;
    seq = n;
    digests.push(r.applied.digest);
    moves.push(r.applied.move);
    events.push(r.applied.events);
  }
  return done(tipAndClaim());
}
