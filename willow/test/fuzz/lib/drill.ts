// Stacks full of Grows and Cancels (not a test file). Whole random games hardly ever bring two Grows and a Cancel onto one
// stack. So here both players hold hardly anything else: each drill begins in the middle of a game, and both play at random
// through the reducer until the stack is empty and nobody owes a choice. Every move is judged by the model of priority.ts,
// which is written from the rule book, and every state by the invariants. A second copy of the game, read back from JSON
// before each move, stays the same: that is how the other player's client has it.
import type { CardInstance, GameState, PlayerGameState } from '../../../src/types';
import type { ApplyCtx, GameAction, Uid } from '../../../src/game/actions/types';
import { ANCIENTS } from '../../../src/game/constants';
import { createInitialGameState } from '../../../src/game/engine';
import { digest } from '../../../src/game/digest';
import { legalActions } from '../../../src/game/legal';
import { getPending } from '../../../src/game/pending';
import { applyAction } from '../../../src/game/reducer';
import { throughJson } from '../../lib/state';
import { seededRandom } from '../../match/online/driver';
import { stateFindings } from './invariants';
import { T0, show } from './model';
import { PriorityWatch, type PriorityStats } from './priority';

const A = 'alice';
const B = 'bob';
/** What the hands are drawn from: mostly Grows and Cancels, and the cards that make another ritual come first. */
const HAND = ['grow', 'grow', 'grow', 'cancel', 'cancel', 'cancel', 'ignite', 'ignite', 'spike', 'landscape'] as const;
/** What anybody may do at any time, whoever the game waits for. */
const ALWAYS: ReadonlySet<string> = new Set(['concede', 'claimTimeout', 'claimAbandon']);

/** A play phase in the middle of a game, both hands full of cards for the stack, enough landscapes to pay for most of them. */
function table(seed: number, rand: () => number): GameState {
  let id = 1_000;
  const card = (defId: string, exhausted = false): CardInstance => ({ id: `c${id++}`, defId, exhausted, counters: 0 });
  const some = <T>(from: readonly T[], n: number): T[] => Array.from({ length: n }, () => from[Math.floor(rand() * from.length)]);
  const side = (from: PlayerGameState): PlayerGameState => ({
    ...from,
    hand: some(HAND, 6).map(d => card(d)),
    // Now and then no landscape is left to search for.
    deck: some(rand() < 0.15 ? ['insect', 'ignite'] : ['landscape', 'insect', 'merfolk'], 12).map(d => card(d)),
    battlefield: [...some(['landscape'], 5 + Math.floor(rand() * 3)), 'insect', 'merfolk'].map(d => card(d)),
    ancient: rand() < 0.1 ? null : card(some(ANCIENTS, 1)[0], rand() < 0.4),
    hadLandscape: true,
    // Now and then too few for a Flame Wave.
    landscapesPlayed: rand() < 0.3 ? 2 : 3,
    willPower: 40,
  });
  const s = createInitialGameState('drill', A, B, { seed: (seed >>> 0).toString(16).padStart(8, '0').repeat(4), now: T0 });
  const turn = rand() < 0.5 ? A : B;
  const [p1State, p2State] = [side(s.p1State), side(s.p2State)];
  return {
    ...s, p1State, p2State, started: true, phase: rand() < 0.5 ? 'play1' : 'play2', currentTurn: turn, priorityPlayer: turn,
    turnNumber: 9, p1TurnCount: 5, p2TurnCount: 4, nextId: id,
  };
}

/** What a drill does next: mostly a card or an Ancient while the hands are full, then passes; now and then a time-out. */
function next(s: GameState, uid: Uid, moves: readonly GameAction[], rand: () => number): GameAction {
  if (rand() < 0.03) return { t: 'claimTimeout' };
  const one = (from: readonly GameAction[]): GameAction => from[Math.floor(rand() * from.length)];
  const owed = moves.filter(m => m.t === 'reselectAncient' || m.t === 'recycle' || m.t === 'discard');
  if (owed.length > 0) return one(owed);
  const spells = moves.filter(m => m.t === 'playCard' && handOf(s, uid).some(c => c.id === m.cardId && c.defId !== 'landscape'));
  const ancients = moves.filter(m => m.t === 'useAncient');
  // By kind first: a Spike has a target for each being, and there is one way only to cast a Grow.
  const kinds = new Map(spells.map(m => [handOf(s, uid).find(c => m.t === 'playCard' && c.id === m.cardId)!.defId, spells]));
  const roll = rand();
  if (kinds.size > 0 && roll < 0.55) {
    const kind = [...kinds.keys()][Math.floor(rand() * kinds.size)];
    return one(spells.filter(m => m.t === 'playCard' && handOf(s, uid).some(c => c.id === m.cardId && c.defId === kind)));
  }
  if (ancients.length > 0 && roll < 0.62) return one(ancients);
  return { t: 'passPriority' };
}
const handOf = (s: GameState, uid: Uid): readonly CardInstance[] => (uid === s.player1 ? s.p1State : s.p2State).hand;

/** One drill: everything found, and how many moves it took. A drill in which nobody casts anything ends with the first two passes. */
export function drill(seed: number, stats: PriorityStats): { found: string[]; moves: number; over: boolean } {
  const rand = seededRandom(Math.imul(seed, 2654435761) ^ 0x9e77);
  const ctx: ApplyCtx = { now: T0, online: seed % 2 === 0 };
  const watch = new PriorityWatch(stats);
  const found: string[] = [];
  let s = table(seed, rand);
  let cast = false;
  for (let moves = 0; moves < 400; moves++) {
    const wait = getPending(s);
    if (!wait || s.winner || s.finalBlow) return { found, moves, over: true };
    if (s.stack.length === 0 && cast && wait.kind !== 'newAncient') return { found, moves, over: true };
    const uid = wait.actors[0];
    const mayAct = legalActions(s, uid, ctx).map(({ action }) => action);
    const action = next(s, uid, mayAct, rand);
    const r = applyAction(s, uid, action, ctx);
    if (!r.ok) return { found: [...found, `move ${moves}: ${uid}'s ${show(action)} was refused: ${r.reason}`], moves, over: false };
    const twin = applyAction(throughJson(s), uid, action, ctx);
    if (!twin.ok || digest(twin.state) !== digest(r.state)) found.push(`move ${moves}: ${show(action)} leads to another game on the other side`);
    // Only the player whom the game waits for has a say in an owed choice, whatever the other one tries.
    if (wait.kind === 'newAncient') {
      const foe = uid === A ? B : A;
      const others = legalActions(s, foe, ctx).map(x => x.action.t).filter(t => !ALWAYS.has(t));
      if (others.length > 0) found.push(`move ${moves}: while ${uid} chooses, ${foe} may ${others.join(', ')}`);
      const mine = [...new Set(mayAct.map(m => m.t))].filter(t => !ALWAYS.has(t));
      if (show(mine) !== show(['reselectAncient'])) found.push(`move ${moves}: ${uid} is to choose, and may ${mine.join(', ')}`);
    }
    for (const [what, detail] of [...watch.step(s, uid, action, r.state), ...(ctx.online ? [] : stateFindings(r.state, { online: false, limits: null }))]) {
      found.push(`move ${moves}: ${what}: ${detail}`);
    }
    if (r.state.stack.length > s.stack.length) cast = true;
    if (!cast && r.state.phase !== s.phase) return { found, moves, over: true };
    s = r.state;
  }
  return { found: [...found, `still going after 400 moves: ${show(getPending(s))}`], moves: 400, over: false };
}
