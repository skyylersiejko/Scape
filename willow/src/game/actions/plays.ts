// Playing a card from the hand, and the questions about cards and targets that the other families ask too.
import type { GameState, PlayerGameState } from '../../types';
import { CARD_DEFS } from '../constants';
import { getOpponentState, getPlayerState, playCard, setPlayerState } from '../engine';
import { finalBlowStriker, opponentOf } from '../pending';
import { inPlay, isOnePlayers } from '../rules';
import { illegal, type ActionHandler, type HandlerTable, type Target, type Uid } from './types';

/**
 * Why `actor` can't cast or use anything now, or null when they can: they need priority, and nobody acts while the
 * cards stand up, the attackers or the blockers are chosen (rules.ts isOnePlayers), or the damage choice is open. In a final-blow
 * window its own gate decides (finalBlow.ts).
 */
export function castError(state: GameState, actor: Uid): string | null {
  if (state.priorityPlayer !== actor) return 'you do not hold priority';
  if (finalBlowStriker(state)) return null;
  if (state.pendingDamageChoice) return 'choose the combat damage mode first';
  if (!isOnePlayers(state)) return null;
  return state.phase === 'combat' ? `not while the ${state.combatStep === 'blocks' ? 'blockers' : 'attackers'} are chosen` : 'not in the replenish phase';
}

/**
 * Why `actor` can't do now what only their own play phase is for, with nothing on the stack, as in Magic: play a landscape
 * or a being, use an ability of the Rituals window (abilities.ts), or give up their Ancient and two landscapes (sacrifice.ts).
 */
export function mainActionError(state: GameState, actor: Uid): string | null {
  if (state.currentTurn !== actor) return 'only on your own turn';
  if (state.priorityPlayer !== actor) return 'you do not hold priority';
  if (state.phase !== 'play1' && state.phase !== 'play2') return 'only in a main phase';
  return state.stack.length > 0 ? 'not while cards are on the stack' : null;
}

/** Moves one card from a player's hand to the end of their yard, with no line in the log. `state` itself when it isn't in that hand. */
export function discardFromHand(state: GameState, uid: Uid, cardId: string): GameState {
  const ps = getPlayerState(state, uid);
  const card = ps.hand.find(c => c.id === cardId);
  if (!card) return state;
  return setPlayerState(state, uid, { ...ps, hand: ps.hand.filter(c => c !== card), yard: [...ps.yard, card] });
}

const hasBeing = (ps: PlayerGameState, cardId: Target | undefined): boolean =>
  inPlay(ps).some(c => c.id === cardId && CARD_DEFS[c.defId]?.type === 'being');

export function isOpponentBeing(state: GameState, actor: Uid, cardId: Target | undefined): boolean {
  return hasBeing(getOpponentState(state, actor), cardId);
}

/** What damage can be aimed at: the opponent, or a being of either player. */
export function isDamageTarget(state: GameState, actor: Uid, target: Target | undefined): boolean {
  return target === 'opponent' || target === opponentOf(state, actor)
    || isOpponentBeing(state, actor, target) || hasBeing(getPlayerState(state, actor), target);
}
/** The refusal of any other target. */
export const NO_DAMAGE_TARGET = 'target the opponent or a being';

/** Why a Cancel can't be cast: there is nothing on the stack for it to take. */
export const CANCEL_NEEDS_A_CARD = 'there is no card on the stack to cancel';

/**
 * Why `target` doesn't fit a card that is cast from the hand or the yard, or null when it does. An
 * Ignite or a Spike takes what damage can be aimed at, a Cancel a card on the stack, any other none.
 */
export function spellTargetError(state: GameState, actor: Uid, defId: string, target: Target | undefined): string | null {
  const spellType = CARD_DEFS[defId]?.spellType;
  if (spellType === 'cancel') {
    if (state.stack.length === 0) return CANCEL_NEEDS_A_CARD;
    if (target === undefined) return 'choose a card on the stack';
    return state.stack.some(e => e.id === target) ? null : 'that card is not on the stack';
  }
  if (spellType !== 'ignite' && spellType !== 'spike') return target === undefined ? null : 'this card takes no target';
  if (target === undefined) return 'choose a target';
  return isDamageTarget(state, actor, target) ? null : NO_DAMAGE_TARGET;
}

/**
 * One landscape of `uid`'s goes to the yard for the Wasp that two others have just been exhausted for:
 * an exhausted one, and it may be one of those two. Nobody gets WP for it.
 */
function sacrificeForWasp(state: GameState, uid: Uid): GameState {
  const ps = getPlayerState(state, uid);
  const given = ps.battlefield.find(c => c.exhausted && CARD_DEFS[c.defId]?.type === 'landscape')!;
  return setPlayerState(state, uid, { ...ps, battlefield: ps.battlefield.filter(c => c !== given), yard: [...ps.yard, given] });
}

/** A Wasp's second price and the play are one move: both happen, or neither does. */
const playCardHandler: ActionHandler<'playCard'> = (state, actor, { cardId, target, pay }) => {
  const card = getPlayerState(state, actor).hand.find(c => c.id === cardId);
  if (!card) return illegal('that card is not in your hand');
  const isSpell = CARD_DEFS[card.defId]?.type === 'spell';
  const notNow = castError(state, actor) ?? (isSpell ? null : mainActionError(state, actor));
  if (notNow) return illegal(notNow);
  if (card.defId !== 'wasp' && pay) return illegal('only Wasp has an alternate cost');
  if (card.defId === 'wasp' && !pay) return illegal('Wasp needs its alternate cost: a card to discard, a third landscape to exhaust, or one to give up');
  const wrongTarget = spellTargetError(state, actor, card.defId, target);
  if (wrongTarget) return illegal(wrongTarget);

  const paid = pay?.k === 'discard' ? discardFromHand(state, actor, pay.cardId) : state;
  if (pay?.k === 'discard' && paid === state) return illegal('the card to discard is not in your hand');
  const next = playCard(paid, actor, cardId, target, pay?.k === 'extraLandscape' ? 1 : 0);
  if (next === paid) return illegal('that card cannot be played now');
  return pay?.k === 'sacrificeLandscape' ? sacrificeForWasp(next, actor) : next;
};

export const playsHandlers: HandlerTable = {
  playCard: playCardHandler,
};
