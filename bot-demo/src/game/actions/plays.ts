// Playing a card from the hand, and the questions about cards and targets that the other families ask too.
import type { GameState, PlayerGameState } from '../../types';
import { CARD_DEFS } from '../constants';
import { getOpponentState, getPlayerState, playCard, setPlayerState } from '../engine';
import { opponentOf } from '../pending';
import { illegal, type ActionHandler, type HandlerTable, type Target, type Uid } from './types';

/** Moves one card from a player's hand to the end of their yard, with no line in the log. `state` itself when it isn't in that hand. */
export function discardFromHand(state: GameState, uid: Uid, cardId: string): GameState {
  const ps = getPlayerState(state, uid);
  const card = ps.hand.find(c => c.id === cardId);
  if (!card) return state;
  return setPlayerState(state, uid, { ...ps, hand: ps.hand.filter(c => c !== card), yard: [...ps.yard, card] });
}

const hasBeing = (ps: PlayerGameState, cardId: Target | undefined): boolean =>
  ps.battlefield.some(c => c.id === cardId && CARD_DEFS[c.defId]?.type === 'being');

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

/** A Wasp's second price and the play are one move: both happen, or neither does. */
const playCardHandler: ActionHandler<'playCard'> = (state, actor, { cardId, target, pay }) => {
  const card = getPlayerState(state, actor).hand.find(c => c.id === cardId);
  if (!card) return illegal('that card is not in your hand');
  if (state.priorityPlayer !== actor) return illegal('you do not hold priority');
  if (card.defId !== 'wasp' && pay) return illegal('only Wasp has an alternate cost');
  if (card.defId === 'wasp' && !pay) return illegal('Wasp needs its alternate cost: discard a card or exhaust a third landscape');
  const wrongTarget = spellTargetError(state, actor, card.defId, target);
  if (wrongTarget) return illegal(wrongTarget);

  const paid = pay?.k === 'discard' ? discardFromHand(state, actor, pay.cardId) : state;
  if (pay?.k === 'discard' && paid === state) return illegal('the card to discard is not in your hand');
  const next = playCard(paid, actor, cardId, target, pay?.k === 'extraLandscape' ? 1 : 0);
  return next === paid ? illegal('that card cannot be played now') : next;
};

export const playsHandlers: HandlerTable = {
  playCard: playCardHandler,
};
