// A seeded legal-move driver for the online match tests (not a test file).
//
// candidateActions() lists actions a player might send in a state, built from the
// cards in play; legalActions() keeps those the reducer accepts online. The
// policy is deterministic given its seed, so a scripted game is reproducible:
// `rush` plays and attacks as much as it can and never blocks, which ends games
// quickly; `random` picks uniformly among legal actions.
import type { GameState } from '../../../src/types';
import type { GameAction, Uid } from '../../../src/game/actions/types';
import { applyAction } from '../../../src/game/reducer';
import { getOpponentState, getPlayerState } from '../../../src/game/engine';
import { CARD_DEFS, ANCIENTS } from '../../../src/game/constants';

// Every legal action and the reasons to stop are the game's own (src/game/legal.ts), given
// here for tests that want them. The driver keeps its shorter list in its own order: seeded
// games replay the choices it makes from it. So the game's legalActions has another name here.
export {
  enumerateActions, hasNonPassAction, legalActions as everyLegalAction, legalActionsForCard, projectWindow, responseReasons,
} from '../../../src/game/legal';
export type { LegalCtx, ResponseReason } from '../../../src/game/legal';

/** A small seeded generator (mulberry32) for the driver's own choices. */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const typeOf = (defId: string) => CARD_DEFS[defId]?.type;

/** Actions worth trying for `actor` (most are illegal at any given moment). */
export function candidateActions(state: GameState, actor: Uid): GameAction[] {
  const me = getPlayerState(state, actor);
  const opp = getOpponentState(state, actor);
  const out: GameAction[] = [
    { t: 'advancePhase' },
    { t: 'endTurn' },
    { t: 'passPriority' },
    { t: 'finishBlocks' },
    { t: 'chooseDamageMode', mode: 'additive' },
    { t: 'chooseDamageMode', mode: 'multiplicative' },
    { t: 'cancelRitualTarget' },
  ];
  const oppBeings = opp.battlefield.filter((c) => typeOf(c.defId) === 'being').map((c) => c.id);
  for (const card of me.hand) {
    out.push({ t: 'playCard', cardId: card.id });
    out.push({ t: 'playCard', cardId: card.id, target: 'opponent' });
    for (const b of oppBeings.slice(0, 2)) out.push({ t: 'playCard', cardId: card.id, target: b });
    if (card.defId === 'wasp') {
      out.push({ t: 'playCard', cardId: card.id, pay: { k: 'extraLandscape' } });
      out.push({ t: 'playCard', cardId: card.id, pay: { k: 'sacrificeLandscape' } });
      const other = me.hand.find((c) => c.id !== card.id);
      if (other) out.push({ t: 'playCard', cardId: card.id, pay: { k: 'discard', cardId: other.id } });
    }
    out.push({ t: 'discard', cardId: card.id });
  }
  const myBeings = me.battlefield.filter((c) => typeOf(c.defId) === 'being');
  const ready = myBeings.filter((c) => !c.exhausted).map((c) => c.id);
  if (ready.length > 0) out.push({ t: 'declareAttackers', cardIds: ready, on: true });
  for (const id of ready.slice(0, 2)) out.push({ t: 'declareAttackers', cardIds: [id], on: true });
  for (const a of opp.attackers.slice(0, 2)) {
    for (const b of myBeings.slice(0, 2)) out.push({ t: 'declareBlockers', pairs: [[b.id, a]] });
  }
  out.push({ t: 'useAncient' }, { t: 'useAncient', target: 'opponent' });
  for (const b of oppBeings.slice(0, 1)) out.push({ t: 'useAncient', target: b });
  for (const c of opp.hand.slice(0, 3)) out.push({ t: 'recycle', cardId: c.id });
  out.push({ t: 'resolveRitualTarget', target: 'opponent' });
  if (me.needsNewAncient) for (const d of ANCIENTS) out.push({ t: 'reselectAncient', defId: d });
  return out;
}

/** The candidates the reducer accepts for `actor` (online), with their results. */
export function legalActions(state: GameState, actor: Uid, now: number): Array<{ action: GameAction; next: GameState }> {
  const out: Array<{ action: GameAction; next: GameState }> = [];
  for (const action of candidateActions(state, actor)) {
    const r = applyAction(state, actor, action, { now, online: true });
    if (r.ok) out.push({ action, next: r.state });
  }
  return out;
}

/**
 * `rush`: play and attack as much as possible, never block (two rushing players
 * end by life in 60-185 moves). `passive`: end every turn at once and never
 * block. `slow`: do nothing either, but go through every phase, for more moves
 * before a deck is empty. `random`: uniform among legal actions.
 */
export type Policy = 'rush' | 'passive' | 'slow' | 'random';

const wp = (s: GameState, uid: Uid) => getPlayerState(s, uid).willPower;

/**
 * One action for `actor`, or null when nothing in candidateActions() is legal.
 * `rush`: win now if possible, then the most damage, then attack, then play
 * cards (landscapes first), then anything that is not a discard or a
 * sacrifice, choosing at random among equals.
 */
export function chooseAction(state: GameState, actor: Uid, now: number, rand: () => number, policy: Policy = 'rush'): GameAction | null {
  const legal = legalActions(state, actor, now);
  if (legal.length === 0) return null;
  const pickOne = <T>(xs: T[]): T => xs[Math.floor(rand() * xs.length)];
  if (policy === 'random') return pickOne(legal).action;
  if (policy === 'passive' || policy === 'slow') {
    const order: GameAction['t'][] = ['discard', 'endTurn', 'passPriority', 'finishBlocks', 'advancePhase', 'chooseDamageMode'];
    if (policy === 'slow') order.splice(1, 1);
    for (const t of order) {
      const ok = legal.filter((l) => l.action.t === t);
      if (ok.length > 0) return pickOne(ok).action;
    }
    return pickOne(legal.filter((l) => l.action.t !== 'concede')).action;
  }
  const opp = state.player1 === actor ? state.player2 : state.player1;
  const wins = legal.filter((l) => l.next.winner === actor);
  if (wins.length > 0) return pickOne(wins).action;
  const notLosing = legal.filter((l) => l.next.winner !== opp && l.action.t !== 'concede');
  const pool = notLosing.length > 0 ? notLosing : legal;
  const before = wp(state, opp);
  const damaging = pool.filter((l) => wp(l.next, opp) < before);
  if (damaging.length > 0) {
    const best = Math.min(...damaging.map((l) => wp(l.next, opp)));
    return pickOne(damaging.filter((l) => wp(l.next, opp) === best)).action;
  }
  const rank = (a: GameAction): number => {
    switch (a.t) {
      case 'declareAttackers':
        return a.cardIds.length > 1 ? 0 : 1;
      case 'chooseDamageMode':
        return 2;
      case 'playCard': {
        const card = getPlayerState(state, actor).hand.find((c) => c.id === a.cardId);
        const t = card ? typeOf(card.defId) : undefined;
        return t === 'landscape' ? 3 : t === 'being' ? 4 : 5;
      }
      case 'useAncient':
        return 6;
      case 'finishBlocks':
        return 7;
      case 'passPriority':
      case 'advancePhase':
      case 'endTurn':
      case 'resolveRitualTarget':
      case 'reselectAncient':
        return 8;
      default:
        return 9;
    }
  };
  const best = Math.min(...pool.map((l) => rank(l.action)));
  return pickOne(pool.filter((l) => rank(l.action) === best)).action;
}
