// The ritual zone: cards put in and taken back, the ritual they make up formed, two of one name given up
// for a card, and the target of a ritual that asks for one. Nobody needs priority for these.
import type { CardInstance, GameState } from '../../types';
import { CARD_DEFS } from '../constants';
import {
  addToRitualZone, formRitual, getPlayerState, isCardValidForRitualZone, readyRitual, removeFromRitualZone, resolveRitualTarget, ritualDraw,
  ritualPrice,
} from '../engine';
import { NO_DAMAGE_TARGET, isDamageTarget, isOpponentBeing } from './plays';
import { illegal, type ActionHandler, type HandlerTable, type Target, type Uid } from './types';

/** Why a ritual with a spell can't happen: the spell costs its WP there too. */
export const RITUAL_SPELL_NEEDS_WP = 'you cannot pay for the spell of this ritual';

/**
 * A landscape or a being of the battlefield, or a spell of the hand, that fits the next place of
 * some ritual. In the other player's turn that is only the second of two permanents of one name, or
 * the first: they are given up for a card at any time, every other ritual is for one's own turn.
 */
const ritualAddHandler: ActionHandler<'ritualAdd'> = (state, actor, { cardId }) => {
  const ps = getPlayerState(state, actor);
  const isSpell = (c: CardInstance) => CARD_DEFS[c.defId]?.type === 'spell';
  const card = ps.battlefield.find(c => c.id === cardId) ?? ps.hand.find(c => c.id === cardId && isSpell(c));
  if (!card) return illegal('only your battlefield landscapes and beings, or spells in your hand, go to the ritual zone');
  if (!isCardValidForRitualZone(state, actor, card)) {
    return illegal(state.currentTurn === actor ? 'that card fits no ritual here' : 'in the other turn only two permanents of one name go there');
  }
  if (ps.willPower < ritualPrice(state, actor, card)) return illegal(RITUAL_SPELL_NEEDS_WP);
  return addToRitualZone(state, actor, card);
};

const ritualRemoveHandler: ActionHandler<'ritualRemove'> = (state, actor, { cardId }) => {
  const next = removeFromRitualZone(state, actor, cardId);
  return next === state ? illegal('that card is not in your ritual zone') : next;
};

/**
 * The ritual that the cards of the zone make up happens: it waits there until its player forms it. Its spells cost
 * their WP now; a ritual's Ignite is paid when its target is chosen. An action ritual only in one's own turn.
 */
const ritualFormHandler: ActionHandler<'ritualForm'> = (state, actor) => {
  if (state.pendingRitualTarget) return illegal('a ritual is waiting for its target');
  const ready = readyRitual(state, actor);
  if (!ready) return illegal('the cards of your ritual zone make up no ritual yet');
  if (getPlayerState(state, actor).willPower < ready.cost) return illegal(RITUAL_SPELL_NEEDS_WP);
  return formRitual(state, actor);
};

const ritualDrawHandler: ActionHandler<'ritualDraw'> = (state, actor) => {
  const next = ritualDraw(state, actor);
  return next === state ? illegal('your ritual zone does not hold two cards of one name') : next;
};

/** A ritual Ignite hits what damage can be aimed at; Flock Control takes one of the opponent's beings. */
function ritualTargetError(state: GameState, actor: Uid, ritualName: string, target: Target): string | null {
  if (ritualName === 'Flock Control') {
    return isOpponentBeing(state, actor, target) ? null : "choose one of the opponent's beings";
  }
  return isDamageTarget(state, actor, target) ? null : NO_DAMAGE_TARGET;
}

const resolveRitualTargetHandler: ActionHandler<'resolveRitualTarget'> = (state, actor, { target }) => {
  const pending = state.pendingRitualTarget;
  if (!pending) return illegal('no ritual target is pending');
  if (pending.uid !== actor) return illegal('the pending ritual is not yours');
  const wrongTarget = ritualTargetError(state, actor, pending.ritualName, target);
  if (wrongTarget) return illegal(wrongTarget);
  const next = resolveRitualTarget(state, actor, target);
  return next === state ? illegal(RITUAL_SPELL_NEEDS_WP) : next;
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
  ritualDraw: ritualDrawHandler,
  ritualForm: ritualFormHandler,
  resolveRitualTarget: resolveRitualTargetHandler,
  cancelRitualTarget: cancelRitualTargetHandler,
};
