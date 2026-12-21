// Seeded whole games for the legal.ts tests (not a test file): real mid-game and
// late-game states, by the production reducer, online.
//
// Unlike the online match driver's games (test/match/online/driver.ts), these use every
// move there is, sacrifices and the ritual zone included. `natural` leans on the moves a
// player would make, `wild` tries everything about equally. Deterministic for a seed.
import type { GameState, PendingKind } from '../../src/types';
import type { ActionType, GameAction } from '../../src/game/actions/types';
import { ANCIENTS } from '../../src/game/constants';
import { getPlayerState } from '../../src/game/engine';
import { enumerateActions, type LegalCtx } from '../../src/game/legal';
import { getPending } from '../../src/game/pending';
import { applyAction } from '../../src/game/reducer';
import type { MatchUpdate } from '../../src/match/MatchController';
import { buildStartState } from '../../src/match/online/replay';
import { seededRandom } from '../match/online/driver';
import { isLandscape } from './positions';

export type Style = 'natural' | 'wild';

const AT = 1_764_770_000_000;
/** The clock of every move: before any deadline, so nobody's timeout can be claimed. */
export const NOW: LegalCtx = { now: AT + 60_000, online: true };

/** How likely a kind of move is, among the kinds that are legal. The claims and concede are never made. */
const WEIGHTS: Record<Style, Partial<Record<ActionType, number>>> = {
  natural: {
    playCard: 30, declareAttackers: 12, declareBlockers: 10, passPriority: 10, finishBlocks: 8, advancePhase: 5, endTurn: 1.5,
    chooseDamageMode: 10, discard: 10, reselectAncient: 20, resolveRitualTarget: 20, cancelRitualTarget: 1, useAncient: 0.3,
    cultivate: 1, ritualRemove: 0.5, ritualAdd: 0.3, ritualDraw: 2, ritualForm: 20, study: 0.3, evolve: 0.3, nourish: 0.3,
    sacrificeLandscape: 0.15, lastBreath: 0.1, sacAncientAndLandscapes: 0.1, recycle: 10, exileCancel: 0.1, discardThree: 0.1,
  },
  wild: {
    playCard: 10, declareAttackers: 10, declareBlockers: 6, passPriority: 8, finishBlocks: 4, advancePhase: 6, endTurn: 1.5,
    chooseDamageMode: 10, discard: 10, reselectAncient: 8, resolveRitualTarget: 10, cancelRitualTarget: 2, useAncient: 0.5,
    cultivate: 4, ritualRemove: 2, ritualAdd: 4, ritualDraw: 2, ritualForm: 10, study: 4, evolve: 3, nourish: 3,
    sacrificeLandscape: 2, lastBreath: 1, sacAncientAndLandscapes: 1, recycle: 10, exileCancel: 1, discardThree: 1,
  },
};

/** Inside a final-blow window: harvest, strike, or give up. */
const IN_A_FINAL_BLOW: Partial<Record<ActionType, number>> = { playCard: 10, sacrificeLandscape: 10, passPriority: 3 };

function startOf(seed: number): GameState {
  const rand = seededRandom(seed * 7919);
  const pick = (after: number) => ({ d: ANCIENTS[Math.floor(rand() * ANCIENTS.length)], at: AT + after });
  const start = buildStartState({
    mid: '-MlegalLegalLegal001',
    meta: { a: 'alice1', b: 'bob2', at: AT },
    seed: seed.toString(16).padStart(8, '0').repeat(4),
    picks: { alice1: pick(5_000), bob2: pick(6_000) },
  });
  if (!start.ok) throw new Error(start.reason);
  return start.state;
}

interface GameOptions {
  /** Told every move, as a match controller tells it. */
  hear?: (update: MatchUpdate) => void;
  /** Changes the start, such as the cards in the decks. */
  deal?: (start: GameState) => GameState;
}

/** One game from start to finish, or its first `max` moves: every state in order. */
export function playGame(seed: number, style: Style, max = 600, { hear, deal }: GameOptions = {}): GameState[] {
  const rand = seededRandom(seed * 31 + 17);
  const states = [deal ? deal(startOf(seed)) : startOf(seed)];
  for (let s = states[0]; !s.winner && states.length <= max;) {
    const uid = getPending(s)!.actors[0];
    const weights = s.finalBlow ? IN_A_FINAL_BLOW : WEIGHTS[style];
    // A move at random among those of a kind picked by weight; a refused one is dropped and the draw repeated.
    const left = new Map<ActionType, GameAction[]>();
    for (const a of enumerateActions(s, uid)) if (weights[a.t]) left.set(a.t, [...(left.get(a.t) ?? []), a]);
    let next: MatchUpdate | null = null;
    let ending: MatchUpdate | null = null;
    while (!next && left.size > 0) {
      const t = weighted([...left.keys()], k => weights[k]!, rand);
      const moves = left.get(t)!;
      const [move] = moves.splice(landscapeFirst(s, moves, style, rand) ?? Math.floor(rand() * moves.length), 1);
      if (moves.length === 0) left.delete(t);
      const r = applyAction(s, uid, move, NOW);
      if (!r.ok) continue;
      const update = { state: r.state, events: r.events, move: { by: uid, action: move } };
      // Most games would end early: in the first half of the moves, turn down most moves that end it.
      if (r.state.winner && states.length < max / 2 && rand() < 0.6) ending = update;
      else next = update;
    }
    next ??= ending;
    if (!next) throw new Error(`seed ${seed}: no move in ${getPending(s)!.kind}`);
    hear?.(next);
    states.push(next.state);
    s = next.state;
  }
  return states;
}

function weighted<T>(xs: T[], weight: (x: T) => number, rand: () => number): T {
  let r = rand() * xs.reduce((sum, x) => sum + weight(x), 0);
  return xs.find(x => (r -= weight(x)) < 0) ?? xs[xs.length - 1];
}

/** In a natural game, mostly the landscape when one can be played. */
function landscapeFirst(s: GameState, moves: GameAction[], style: Style, rand: () => number): number | null {
  if (style !== 'natural' || moves[0].t !== 'playCard' || rand() >= 0.7) return null;
  const lands = new Set([...s.p1State.hand, ...s.p2State.hand].filter(isLandscape).map(c => c.id));
  const i = moves.findIndex(a => a.t === 'playCard' && lands.has(a.cardId));
  return i < 0 ? null : i;
}

/** The waits a pass answers. */
export const WINDOW_KINDS: readonly PendingKind[] = ['stack', 'predamage', 'respond', 'blocks'];
export const isWindow = (s: GameState): boolean => WINDOW_KINDS.includes(getPending(s)?.kind as PendingKind);

/** Cards on both sides: hands, battlefields, yards and ritual zones. */
export const size = (s: GameState): number => [s.player1, s.player2]
  .map(uid => getPlayerState(s, uid)).reduce((n, p) => n + p.hand.length + p.battlefield.length + p.yard.length + p.ritualZone.length, 0);
