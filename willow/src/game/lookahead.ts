// The strong Willow: before a move she plays her best options on, and leaves the move she would make by herself
// (ai.ts) only for one that is clearly better.
//
// She plays fair. What she can't know is dealt anew on every deal (lineage/redeal.ts): the player's hand and deck mixed
// together, her own deck in another order, another chance. Before that it is put in order, so that not even how the real
// cards lie moves her. On each deal both moves are played on by Willow as she is, on both sides, until the next turn,
// and scored by her own measure.
//
// "Clearly" is what makes her stronger: with few deals chance picks the move, and she plays worse than without looking
// ahead. So a switch needs SETTINGS.gain on average, and as much as SETTINGS.sure standard errors.
//
// A generator that stops after every look and every play-on, so that it can run in a worker or on the page in slices, and be cut short:
// it yields the best move that has been proved so far. The same position gives the same move.
import type { CardInstance, GameState, PlayerGameState } from '../types';
import type { GameAction, Uid } from './actions/types';
import { plans, positionValue, willowsQuickMoves } from './ai';
import { attackersInPlay, getPlayerState } from './engine';
import { isQuiet } from './legal';
import { redeal } from './lineage/redeal';
import { playOn } from './lineage/study';
import { finalBlowStriker, getPending } from './pending';
import { applyAction } from './reducer';
import { canAttack, canBlock, isLandscape, landscapesOf } from './rules';

export type Moves = readonly GameAction[];

export interface Settings {
  /** On how many deals an option is compared with her own move. */
  readonly deals: number;
  /** How many options she compares, the best by her first look. */
  readonly options: number;
  /** How many turns are played on. */
  readonly turns: number;
  /** What an option has to bring on average, in Will-Power, and in standard errors of that average. */
  readonly gain: number;
  readonly sure: number;
}

/** Chosen in the arena (tools/willow). */
export const SETTINGS: Settings = { deals: 16, options: 5, turns: 1, gain: 2, sure: 2.5 };

/** A won or a lost game counts as much as so many Will-Power, so that one deal in many doesn't decide alone. */
const MOST = 60;
const CTX = { now: 0, online: false };
const PASS: GameAction = { t: 'passPriority' };
const ADVANCE: GameAction = { t: 'advancePhase' };

/** `state` after `uid`'s moves, as far as the game waits for them and allows them; null when the first one is refused. */
function after(state: GameState, uid: Uid, moves: Moves): GameState | null {
  let at = state;
  for (const [i, move] of moves.entries()) {
    if (at.winner || (i > 0 && !getPending(at)?.actors.includes(uid))) break;
    const r = applyAction(at, uid, move, CTX);
    if (!r.ok) return i === 0 ? null : at;
    at = r.state;
  }
  return at;
}

/** Every attack with few beings; with many all, none, all but one, and each alone. */
function attacks(state: GameState, uid: Uid): Moves[] {
  const can = getPlayerState(state, uid).battlefield.filter(canAttack).map(c => c.id);
  if (can.length === 0) return [];
  const sets = can.length <= 4
    ? Array.from({ length: 1 << can.length }, (_, set) => can.filter((_id, i) => (set >> i) & 1))
    : [[], can, ...can.map(home => can.filter(id => id !== home)), ...can.map(id => [id])];
  return sets.map(cardIds => (cardIds.length > 0 ? [{ t: 'declareAttackers', cardIds, on: true }, ADVANCE] : [ADVANCE]));
}

/** No block, each block, and each two blocks of two attackers. */
function blocks(state: GameState, uid: Uid): Moves[] {
  const pairs = attackersInPlay(state).flatMap(a => getPlayerState(state, uid).battlefield.filter(c => canBlock(c, a)).map(c => [c.id, a.id] as const));
  if (pairs.length === 0) return [];
  const two = pairs.flatMap((p, i) => pairs.slice(i + 1).filter(q => q[0] !== p[0] && q[1] !== p[1]).map(q => [p, q]));
  return [[], ...pairs.map(p => [p]), ...two]
    .map(set => [...set.map(([blocker, attacker]): GameAction => ({ t: 'declareBlockers', pairs: [[blocker, attacker]] })), { t: 'finishBlocks' }]);
}

/** What she could do instead, where looking ahead is for: her plays, answers, attacks and blocks. The rest she does by her rules. */
function options(state: GameState, uid: Uid): Moves[] {
  const me = getPlayerState(state, uid);
  if (finalBlowStriker(state) !== null || me.needsNewAncient || state.pendingRitualTarget) return [];
  const kind = getPending(state)?.kind;
  switch (kind) {
    case 'blocks': return blocks(state, uid);
    case 'main':
      if (state.phase === 'combat') return attacks(state, uid);
      if (landscapesOf(state, uid).left > 0 && me.hand.some(isLandscape)) return [];
      break;
    case 'stack': case 'respond': case 'predamage':
      if (isQuiet(state, uid)) return [];
      break;
    default: return [];
  }
  const all = plans(state, uid);
  return all.length === 0 ? [] : [[kind === 'main' ? ADVANCE : PASS], ...all.map(({ moves }) => moves)];
}

/** `state` with the cards that `uid` can't know in an order that says nothing, and without the log, which nobody reads here. The places keep their ids. */
function unknown(state: GameState, uid: Uid): GameState {
  const inOrder = (places: readonly CardInstance[]): CardInstance[] => {
    const faces = places.map(({ defId, exhausted, counters }) => ({ defId, exhausted, counters }))
      .sort((a, b) => (a.defId < b.defId ? -1 : a.defId > b.defId ? 1 : a.counters - b.counters || Number(a.exhausted) - Number(b.exhausted)));
    return places.map((place, i) => ({ ...place, ...faces[i] }));
  };
  const side = (ps: PlayerGameState, own: boolean): PlayerGameState => {
    if (own) return { ...ps, deck: inOrder(ps.deck) };
    const cards = inOrder([...ps.hand, ...ps.deck]);
    return { ...ps, hand: cards.slice(0, ps.hand.length), deck: cards.slice(ps.hand.length) };
  };
  return { ...state, log: [], p1State: side(state.p1State, state.player1 === uid), p2State: side(state.p2State, state.player2 === uid) };
}

const mean = (xs: readonly number[]): number => xs.reduce((a, b) => a + b, 0) / xs.length;

/** Whether an option was better than her own move by so much that it isn't chance. */
export function clearly(diffs: readonly number[], { gain, sure }: Pick<Settings, 'gain' | 'sure'>): boolean {
  if (diffs.length < 2) return false;
  const most = mean(diffs);
  const error = Math.sqrt(diffs.reduce((sum, d) => sum + (d - most) ** 2, 0) / (diffs.length - 1) / diffs.length);
  return most >= gain && most >= sure * error;
}

/** Her moves in `state`, where by herself she would make `own`. Yields the best one that is proved so far. */
export function* lookAhead(state: GameState, uid: Uid, own: Moves, settings: Settings = SETTINGS): Generator<Moves, Moves> {
  const { deals, options: many, turns } = settings;
  const base = unknown(state, uid);
  const name = `${state.turnNumber}/${state.phase}/${state.combatStep}/${state.stack.length}/${state.log.length}`;
  const dealt = Array.from({ length: deals }, (_, i) => redeal(base, uid, `${name}#${i}`));
  const same = JSON.stringify(own);
  const worth = (at: GameState | null): number => (at ? Math.max(-MOST, Math.min(MOST, positionValue(at, uid))) : -MOST);
  yield own;
  const looked: Array<{ moves: Moves; first: number }> = [];
  for (const moves of options(dealt[0], uid)) {
    if (JSON.stringify(moves) === same) continue;
    looked.push({ moves, first: worth(after(dealt[0], uid, moves)) });
    yield own;
  }
  const others = looked.sort((a, b) => b.first - a.first).slice(0, many);

  const on = (moves: Moves, deal: GameState): number => {
    const at = after(deal, uid, moves);
    return worth(at && playOn(at, turns, willowsQuickMoves));
  };
  const mine: number[] = [];
  let choice = own;
  let most = -Infinity;
  for (const { moves } of others) {
    const diffs: number[] = [];
    for (const [i, deal] of dealt.entries()) {
      // After a third of the deals only what still looks better is worth the time.
      if (i === Math.ceil(deals / 3) && mean(diffs) <= 0) break;
      if (mine.length === i) {
        mine.push(on(own, deal));
        yield choice;
      }
      diffs.push(on(moves, deal) - mine[i]);
      yield choice;
    }
    if (diffs.length === deals && clearly(diffs, settings) && mean(diffs) > most) [choice, most] = [moves, mean(diffs)];
  }
  return choice;
}

/** The same at once. */
export function lookAheadNow(state: GameState, uid: Uid, own: Moves, settings: Settings = SETTINGS): Moves {
  const run = lookAhead(state, uid, own, settings);
  for (;;) {
    const step = run.next();
    if (step.done) return step.value;
  }
}
