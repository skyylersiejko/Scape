// Shared fixtures for the online match unit tests (not a test file).
import type { GameState } from '../../../src/types';
import type { Uid } from '../../../src/game/actions/types';
import { applyAction } from '../../../src/game/reducer';
import { TEST_LIMITS, actionKey, type ActionEntry, type MatchHead, type ResultClaim } from '../../../src/net/contract';
import { buildStartState, type StartState } from '../../../src/match/online/replay';
import { prepareMove, toActOf } from '../../../src/match/online/moves';
import type { OnlineMatchControllerOptions } from '../../../src/match/online/OnlineMatchController';
import { seatOf } from '../../lib/log';
import { chooseAction, seededRandom, type Policy } from './driver';

export const MID = '-MmatchCoreFixture01';
export const A = 'alice1';
export const B = 'bob2';
export const META = { a: A, b: B, at: 1_764_770_000_000 } as const;
export const SEED = '00112233445566778899aabbccddeeff';
export const PICK_A = { d: 'misty_isle', at: META.at + 5_000 } as const;
export const PICK_B = { d: 'nest_of_swarm', at: META.at + 6_000 } as const;

/** A controller on whose side nothing claims a timeout: the test decides what happens. */
export const NO_CLAIMS: OnlineMatchControllerOptions = { attach: () => ({ dispose: () => {} }) };

export function start(over: { seed?: string; pickA?: { d: string; at: number }; pickB?: { d: string; at: number } } = {}): StartState {
  const s = buildStartState({
    mid: MID,
    meta: META,
    seed: over.seed ?? SEED,
    picks: { [A]: over.pickA ?? PICK_A, [B]: over.pickB ?? PICK_B },
    limits: TEST_LIMITS,
  });
  if (!s.ok) throw new Error(s.reason);
  return s;
}

/** The counters of the head after `prev`, as moveUpdate() writes them and the server stamps them. `a` is the match's a. */
export function countedOn(prev: MatchHead, by: Uid, toAct: Uid | '', at: number, a: Uid = A): Pick<MatchHead, 'na' | 'nb' | 'ws'> {
  return { na: prev.na + (by === a ? 1 : 0), nb: prev.nb + (by === a ? 0 : 1), ws: toAct === prev.toAct ? prev.ws : at };
}

export interface PlayedLog {
  /** The log as the database holds it: actions/{actionKey(n)} = entry. */
  readonly actions: Record<string, ActionEntry>;
  /** States after each seq; states[0] is S0. */
  readonly states: GameState[];
  /** Digests per seq. */
  readonly digests: string[];
  readonly head: MatchHead;
  /** The claim the ending move carried, when the game ended. */
  readonly claim: ResultClaim | null;
}

/**
 * Plays up to `moves` moves from `s0` with the driver, as the writers would:
 * prepareMove for the pending player at `now`, then the entry with a server
 * `at` a few ms later. Stops at the end of the game.
 */
export function playLog(s0: GameState, moves: number, opts: { seed?: number; policy?: (uid: Uid) => Policy; t0?: number } = {}): PlayedLog {
  const rand = seededRandom(opts.seed ?? 7);
  const policy = opts.policy ?? (() => 'rush');
  const actions: Record<string, ActionEntry> = {};
  const states: GameState[] = [s0];
  const digests: string[] = [];
  let state = s0;
  let now = opts.t0 ?? META.at + 10_000;
  let head: MatchHead = { seq: 0, by: A, at: now, toAct: toActOf(s0), h: 'h0', na: 0, nb: 0, ws: now };
  let claim: ResultClaim | null = null;
  for (let n = 1; n <= moves && !state.winner; n++) {
    const actor = toActOf(state);
    if (actor === '') break;
    const action = chooseAction(state, actor, now, rand, policy(actor));
    if (!action) throw new Error(`fixture: no legal action at seq ${n}`);
    const prepared = prepareMove(state, actor, action, { mid: MID, seq: n, now });
    if (!prepared.ok) throw new Error(`fixture: ${prepared.reason}`);
    const at = now + 7; // the server's time differs from the writer's estimate
    const w = prepared.write;
    actions[actionKey(n)] = { by: seatOf(A, actor), a: w.a, at, h: w.h };
    const applied = applyAction(state, actor, prepared.action, { now: at, online: true });
    if (!applied.ok) throw new Error(`fixture: replay refused ${applied.reason}`);
    state = applied.state;
    states.push(state);
    digests[n] = w.h;
    head = { seq: n, by: actor, at, toAct: w.toAct, h: w.h, ...countedOn(head, actor, w.toAct, at) };
    if (w.claim) claim = { w: w.claim.w, why: w.claim.why, by: actor, at, seq: n, h: w.h };
    now += 100;
  }
  return { actions, states, digests, head, claim };
}
