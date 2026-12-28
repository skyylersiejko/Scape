// The offline half of final-blow.emulator.test.ts (not a test file): from a match's
// start state, a seeded search for a sequence of legal moves that opens a final-blow
// window (the owner's 0 WP rules, 3 Dec 2026; `state.finalBlow`, game/finalBlow.ts),
// the moves that strike a window out, and the simulation that turns moves into the
// writes a session makes.
//
// A walk plays the moves of the player the online code names (toActOf), choosing among
// driver.ts's candidates that the reducer accepts online, with one step of look-ahead:
//  - a move that opens a wanted window is taken at once;
//  - a move that ends the game, or opens a window that is not wanted, is never taken;
//  - among the rest a seeded weighted choice leans on damage at the opponent (attacks,
//    Smoldering Volcano, Ignites and Spikes while another blow stays in hand) and on
//    landscapes and beings, and never harvests a landscape (no candidate does), so
//    that whoever hits zero first may still strike back.
// At a dead end (every legal move ends the game, often a combat declared a step
// earlier) the walk goes back a few moves and on with fresh choices. A walk that
// reaches its bound gives up, and the next seed is tried. The moves found are then
// replayed through prepareMove (simulate), the pre-check and write a session makes.
//
// A window is struck out by fixed rules (strikeOutSteps): the striker's plan and pass,
// then Willow's rules for whoever holds priority, until the game ends. Its moves are a
// function of the window's state, so a search that wants a window by how its race ends
// (raceOf, in the acceptance a walk applies to each window it could open) and the test
// that plays the window out over the network (the same function on the same state) see
// one sequence of moves.
//
// Deterministic for a given start state and options: no clock (move n is simulated at
// the start time plus n * MOVE_MS, which moves only the deadlines, and the digests are
// timeless), and the only randomness is seededRandom(seed), one seed per walk.
import type { GameState } from '../../../src/types';
import type { GameAction, Uid } from '../../../src/game/actions/types';
import { answerFinalBlow, chooseFinalBlow } from '../../../src/game/ai';
import { CARD_DEFS } from '../../../src/game/constants';
import { getPlayerState } from '../../../src/game/engine';
import { finalBlowPlan } from '../../../src/game/finalBlow';
import { opponentOf } from '../../../src/game/pending';
import { applyAction } from '../../../src/game/reducer';
import type { MoveWrite } from '../../../src/net/contract';
import { ANY_TIME_ACTIONS, prepareMove, toActOf } from '../../../src/match/online/moves';
import { candidateActions, seededRandom } from './driver';

/** One move: who sends it and what. */
export interface Step {
  readonly by: Uid;
  readonly action: GameAction;
  /** Milliseconds since the move before it, in the simulation (default MOVE_MS): a timeout claim waits out the deadline. */
  readonly after?: number;
}

/** A simulated run of moves from a start state. */
export interface Simulated {
  readonly steps: Step[];
  /** states[0] is the start; states[i] follows steps[i - 1]. */
  readonly states: GameState[];
  /** writes[i] is the move write prepareMove built for steps[i]: its digest, its toAct and any claim. */
  readonly writes: MoveWrite[];
}

/** The moves from S0 into a window: the last state has `finalBlow` set. */
export interface WindowPath extends Simulated {
  /** The seed of the walk that found it (walks go 1, 2, 3, ...). */
  readonly seed: number;
}

/** Where a simulation starts: the match id the writes carry, and the log seq and server time of the start state. */
export interface SimClock {
  readonly mid: string;
  /** 0 for S0. */
  readonly seq: number;
  /** StartState.at for S0. */
  readonly at: number;
}

export interface WindowSearchOptions {
  /** The match id the writes carry. */
  readonly mid: string;
  /** The server time of the start state (StartState.at). */
  readonly at: number;
  /** How many walks to try at most (seeds 1..walks). */
  readonly walks: number;
  /** The longest walk, in moves. */
  readonly maxMoves: number;
  /** Moves one walk may try in all, those undone at dead ends included (default 4 * maxMoves). */
  readonly budget?: number;
  /** The windows wanted (default: any). A window that is not wanted is never opened. */
  readonly accept?: (window: GameState) => boolean;
}

/** The simulated time between two moves. */
const MOVE_MS = 1_000;
/** The farthest a dead end takes a walk back, in moves. */
const MAX_BACK = 24;

const BLOW_SPELLS: ReadonlySet<string> = new Set(['ignite', 'spike']);

const isBlow = (defId: string): boolean => {
  const def = CARD_DEFS[defId];
  return def?.type === 'spell' && BLOW_SPELLS.has(def.spellType ?? '');
};

/** Ignites and Spikes in `uid`'s hand. */
function blowsInHand(state: GameState, uid: Uid): number {
  return getPlayerState(state, uid).hand.filter((c) => isBlow(c.defId)).length;
}

/** True when `state` has an open final-blow window. */
const windowOpen = (state: GameState): boolean => !!state.finalBlow && !state.winner;

/** Passing priority: the striker's decline on a window's empty stack; over blows, the stack resolves once both have passed. */
export const PASS: GameAction = { t: 'passPriority' };

/**
 * The moves that strike out the open window `window`. The striker plays finalBlowPlan's
 * actions in order (the harvests, then each cast at the opponent: what the popup's
 * "Final blow" sends) and passes. Then, whenever priority comes back, Willow's fixed
 * rules decide for whoever holds it (ai.ts, W2 and W3): the opponent races with
 * answerFinalBlow's card (an Ignite or Spike at the striker it can pay for) or passes;
 * the striker adds chooseFinalBlow's blow to put its card last again, or passes. Until
 * the game ends.
 *
 * Played with the online reducer at time 0: no decision here reads the clock (it moves
 * only the deadlines), so the moves are a function of the window's state. raceOf judges
 * these moves, and the test simulates and sends these moves. Throws when the striker has
 * no plan, the reducer refuses a move, or the game has not ended within 20 turns of
 * priority.
 */
export function strikeOutSteps(window: GameState): Step[] {
  const striker = window.finalBlow?.uid;
  if (!striker || !windowOpen(window)) throw new Error('strike-out: no open final-blow window');
  const plan = finalBlowPlan(window, striker);
  if (!plan) throw new Error('strike-out: the striker has no final blow in its own window');
  const steps: Step[] = [];
  let state = window;
  const play = (by: Uid, actions: readonly GameAction[]): void => {
    for (const action of actions) {
      const r = applyAction(state, by, action, { now: 0, online: true });
      if (!r.ok) throw new Error(`strike-out: ${by} ${JSON.stringify(action)} was refused: ${r.reason}`);
      steps.push({ by, action });
      state = r.state;
    }
  };
  play(striker, [...plan.actions, PASS]);
  for (let turns = 0; turns < 20; turns++) {
    if (state.winner) return steps;
    const actor = toActOf(state) as Uid;
    const blows = actor === striker ? chooseFinalBlow(state, actor) : answerFinalBlow(state, actor);
    play(actor, blows ? blows.actions : [PASS]);
  }
  throw new Error('strike-out: the game did not end within 20 turns of priority');
}

/** Who cast each card in `steps`, in order (in a window every playCard is a blow). */
export const castersIn = (steps: readonly Step[]): Uid[] =>
  steps.filter((st) => st.action.t === 'playCard').map((st) => st.by);

/** How a window's race ends: no race, or whose card is the last cast on the window's stack. */
export type RaceEnd = 'no race' | 'opponent last' | 'striker last';

/**
 * How the race ends when `window` is struck out (strikeOutSteps): 'no race' when the
 * opponent casts no card; otherwise who casts the last card, 'opponent last' or
 * 'striker last' (the striker casts again after the opponent's last answer). Only the
 * casts count, not who wins: the tests assert the winner.
 */
export function raceOf(window: GameState): RaceEnd {
  const striker = window.finalBlow!.uid;
  const casters = castersIn(strikeOutSteps(window));
  if (casters.every((by) => by === striker)) return 'no race';
  return casters[casters.length - 1] === striker ? 'striker last' : 'opponent last';
}

/**
 * Plays `steps` from `start` through prepareMove, as the writers would: move i gets log
 * seq clock.seq + i and a time MOVE_MS (or its own `after`) past the one before.
 * Throws on the first move prepareMove refuses, or one sent by a player the state does
 * not name (toActOf), unless anyone may send it (concede and the claims).
 */
export function simulate(start: GameState, steps: readonly Step[], clock: SimClock): Simulated {
  const states: GameState[] = [start];
  const writes: MoveWrite[] = [];
  let state = start;
  let now = clock.at;
  steps.forEach((step, i) => {
    const seq = clock.seq + i + 1;
    const toAct = toActOf(state);
    if (step.by !== toAct && !ANY_TIME_ACTIONS.has(step.action.t)) {
      throw new Error(`seq ${seq}: ${step.by} sends ${step.action.t}, but ${toAct || 'nobody'} is to act`);
    }
    now += step.after ?? MOVE_MS;
    const p = prepareMove(state, step.by, step.action, { mid: clock.mid, seq, now });
    if (!p.ok) throw new Error(`seq ${seq} (${step.by} ${JSON.stringify(step.action)}): ${p.reason}`);
    writes.push(p.write);
    states.push(p.next);
    state = p.next;
  });
  return { steps: [...steps], states, writes };
}

/** `sim` continued with more steps from its last state, the log seq and the clock running on (`clock` is sim's own). */
export function extend(sim: Simulated, steps: readonly Step[], clock: SimClock): Simulated {
  const elapsed = sim.steps.reduce((t, s) => t + (s.after ?? MOVE_MS), 0);
  const more = simulate(sim.states[sim.states.length - 1], steps, {
    mid: clock.mid, seq: clock.seq + sim.steps.length, at: clock.at + elapsed,
  });
  return {
    steps: [...sim.steps, ...more.steps],
    states: [...sim.states, ...more.states.slice(1)],
    writes: [...sim.writes, ...more.writes],
  };
}

/** A move a walk may make, with the state after it. */
interface Move {
  readonly action: GameAction;
  readonly next: GameState;
}

/** Every candidate move `actor` may make now, with the state after it (ctx online). */
function legalMoves(state: GameState, actor: Uid, now: number): Move[] {
  const out: Move[] = [];
  for (const action of candidateActions(state, actor)) {
    const r = applyAction(state, actor, action, { now, online: true });
    if (r.ok) out.push({ action, next: r.state });
  }
  return out;
}

/**
 * The policy's weight for a legal move that neither ends the game nor opens a window:
 * damage at the opponent and the board first; a blow at the opponent only while another
 * stays in hand; blocks, Cancels and blows at beings rarely; ending the turn mostly
 * after combat.
 */
function weightOf(state: GameState, actor: Uid, action: GameAction): number {
  switch (action.t) {
    case 'playCard': {
      const card = getPlayerState(state, actor).hand.find((c) => c.id === action.cardId);
      const def = card ? CARD_DEFS[card.defId] : undefined;
      if (!def) return 0;
      if (def.type === 'landscape') return 6;
      if (def.type === 'being') return action.pay ? 1 : 3;
      if (isBlow(def.id)) {
        const atPlayer = action.target === 'opponent' || action.target === opponentOf(state, actor);
        if (!atPlayer) return 0.1;
        return blowsInHand(state, actor) >= 2 ? 5 : 0.3;
      }
      return def.spellType === 'grow' ? 1 : 0.3;
    }
    case 'useAncient':
      return action.target === 'opponent' ? 5 : action.target === undefined ? 2 : 0.2;
    case 'declareAttackers':
      return action.cardIds.length > 1 ? 6 : 1.5;
    case 'declareBlockers':
      return 0.3;
    case 'advancePhase':
      return 3;
    case 'endTurn':
      return state.phase === 'play2' || state.phase === 'end' ? 2 : 0.3;
    default:
      return 1.5;
  }
}

/**
 * A walk's next move for `actor`: one that opens a wanted window if there is any, else
 * a weighted choice among those that neither end the game nor open a window. Null at a
 * dead end.
 */
function choose(state: GameState, actor: Uid, now: number, rand: () => number, accept: (w: GameState) => boolean): Move | null {
  const moves = legalMoves(state, actor, now);
  const wanted = moves.filter((m) => windowOpen(m.next) && accept(m.next));
  if (wanted.length > 0) return wanted[Math.floor(rand() * wanted.length)];
  const going = moves.filter((m) => !m.next.winner && !m.next.aborted && !m.next.finalBlow);
  const weights = going.map((m) => weightOf(state, actor, m.action));
  const total = weights.reduce((a, w) => a + w, 0);
  if (!(total > 0)) return null;
  let r = rand() * total;
  for (let k = 0; k < going.length; k++) {
    r -= weights[k];
    if (r < 0) return going[k];
  }
  return going[going.length - 1];
}

/**
 * One walk from `start`: the moves up to a wanted window, or null. At a dead end the
 * walk goes back 1 to MAX_BACK moves, as its seed says, and on from there with fresh
 * choices. It gives up once it has tried `budget` moves in all, or at maxMoves.
 */
function walk(start: GameState, seed: number, opts: WindowSearchOptions): Step[] | null {
  const rand = seededRandom(seed);
  const accept = opts.accept ?? (() => true);
  const budget = opts.budget ?? 4 * opts.maxMoves;
  const steps: Step[] = [];
  const states: GameState[] = [start];
  for (let tried = 0; tried < budget; tried++) {
    const depth = steps.length;
    if (depth >= opts.maxMoves) return null;
    const state = states[depth];
    const actor = toActOf(state);
    const move = actor === '' ? null : choose(state, actor, opts.at + (depth + 1) * MOVE_MS, rand, accept);
    if (!move) {
      if (depth === 0) return null;
      const back = 1 + Math.floor(rand() * Math.min(depth, MAX_BACK));
      steps.length = depth - back;
      states.length = depth - back + 1;
      continue;
    }
    steps.push({ by: actor, action: move.action });
    states.push(move.next);
    if (windowOpen(move.next)) return steps;
  }
  return null;
}

/**
 * Searches from `start` for moves that open a wanted final-blow window: walks with
 * seeds 1, 2, ... until one finds a window, at most `opts.walks` of them. The moves
 * found are replayed through prepareMove (simulate), so the states and writes are those
 * the sessions should produce. Null when no walk finds a window.
 */
export function findWindow(start: GameState, opts: WindowSearchOptions): WindowPath | null {
  const accept = opts.accept ?? (() => true);
  for (let seed = 1; seed <= opts.walks; seed++) {
    const steps = walk(start, seed, opts);
    if (!steps) continue;
    const sim = simulate(start, steps, { mid: opts.mid, seq: 0, at: opts.at });
    const window = sim.states[sim.states.length - 1];
    if (!windowOpen(window) || !accept(window)) {
      throw new Error(`walk ${seed}: replayed through prepareMove, its moves do not open the window it found`);
    }
    return { ...sim, seed };
  }
  return null;
}
