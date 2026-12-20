// The ritual zone: cards put in and taken back, and the target of a ritual that asks for one.
// Nobody needs priority for these.
import type { CardInstance, GameState } from '../../types';
import { CARD_DEFS } from '../constants';
import {
  addToRitualZone, getPlayerState, isCardValidForRitualZone, removeFromRitualZone, resolveRitualTarget,
} from '../engine';
import { isDamageTarget, isOpponentBeing } from './plays';
import { illegal, type ActionHandler, type HandlerTable, type Target, type Uid } from './types';

/** A landscape or a being of the battlefield, or a spell of the hand, that fits the next place of some ritual. */
const ritualAddHandler: ActionHandler<'ritualAdd'> = (state, actor, { cardId }) => {
  const ps = getPlayerState(state, actor);
  const isSpell = (c: CardInstance) => CARD_DEFS[c.defId]?.type === 'spell';
  const inPlay = ps.battlefield.find(c => c.id === cardId && !isSpell(c));
  const card = inPlay ?? ps.hand.find(c => c.id === cardId && isSpell(c));
  if (!card) return illegal('only your battlefield landscapes and beings, or spells in your hand, go to the ritual zone');
  if (!isCardValidForRitualZone(state, actor, card)) return illegal('that card fits no ritual here');
  return addToRitualZone(state, actor, card, inPlay ? 'battlefield' : 'hand');
};

const ritualRemoveHandler: ActionHandler<'ritualRemove'> = (state, actor, { cardId }) => {
  const next = removeFromRitualZone(state, actor, cardId);
  return next === state ? illegal('that card is not in your ritual zone') : next;
};

/** A ritual Ignite hits what damage can be aimed at; Flock Control takes one of the opponent's beings. */
function ritualTargetError(state: GameState, actor: Uid, ritualName: string, target: Target): string | null {
  if (ritualName === 'Flock Control') {
    return isOpponentBeing(state, actor, target) ? null : "choose one of the opponent's beings";
  }
  return isDamageTarget(state, actor, target) ? null : 'target the opponent or one of their beings';
}

const resolveRitualTargetHandler: ActionHandler<'resolveRitualTarget'> = (state, actor, { target }) => {
  const pending = state.pendingRitualTarget;
  if (!pending) return illegal('no ritual target is pending');
  if (pending.uid !== actor) return illegal('the pending ritual is not yours');
  const wrongTarget = ritualTargetError(state, actor, pending.ritualName, target);
  return wrongTarget ? illegal(wrongTarget) : resolveRitualTarget(state, actor, target);
};

/** The ritual's player chooses no target: its cards stay in the yard. */
const cancelRitualTargetHandler: ActionHandler<'cancelRitualTarget'> = (state, actor) => {
  const pending = state.pendingRitualTarget;
  if (!pending) return illegal('no ritual target is pending');
  if (pending.uid !== actor) return illegal('the pending ritual is not yours');
  return { ...state, pendingRitualTarget: undefined };
};

export const ritualsHandlers: HandlerTable = {
  ritualAdd: ritualAddHandler,
  ritualRemove: ritualRemoveHandler,
  resolveRitualTarget: resolveRitualTargetHandler,
  cancelRitualTarget: cancelRitualTargetHandler,
};
