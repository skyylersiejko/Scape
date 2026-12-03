import type { GameState } from '../../types';
import { CARD_DEFS } from '../constants';
import {
  addSpellToRitualZone, addToRitualZone, getPlayerState, isCardValidForRitualZone,
  removeFromRitualZone, resolveRitualTarget,
} from '../engine';
import type { ActionHandler, HandlerTable, Uid } from './types';
import { baseGate, illegal, isDamageTarget, isOpponentBeing } from './plays';

// Owner during Phase 0: `reduce-b`. Registers: ritualAdd, ritualRemove, resolveRitualTarget, cancelRitualTarget.

// Ritual-zone moves stay usable at any time without priority (R5), as the
// drag-and-drop and right-click handlers allow today.

// A landscape or being from your battlefield, or a spell from your hand, that
// fits the next slot of some ritual (BotGameScreen 2799-2817). A completed
// ritual fires inside the engine call.
const ritualAddHandler: ActionHandler<'ritualAdd'> = (state, actor, action) => {
  const gate = baseGate(state, actor);
  if (gate) return illegal(gate);
  const ps = getPlayerState(state, actor);
  const fromBattlefield = ps.battlefield.find(c => c.id === action.cardId);
  const bfType = fromBattlefield ? CARD_DEFS[fromBattlefield.defId]?.type : undefined;
  if (fromBattlefield && (bfType === 'landscape' || bfType === 'being')) {
    if (!isCardValidForRitualZone(state, actor, fromBattlefield)) return illegal('that card fits no ritual here');
    const next = addToRitualZone(state, actor, fromBattlefield.id);
    return next === state ? illegal('that card cannot go to the ritual zone') : next;
  }
  const fromHand = ps.hand.find(c => c.id === action.cardId);
  if (fromHand && CARD_DEFS[fromHand.defId]?.type === 'spell') {
    if (!isCardValidForRitualZone(state, actor, fromHand)) return illegal('that card fits no ritual here');
    const next = addSpellToRitualZone(state, actor, fromHand.id);
    return next === state ? illegal('that card cannot go to the ritual zone') : next;
  }
  return illegal('only your battlefield landscapes and beings, or spells in your hand, go to the ritual zone');
};

// Any card in your ritual zone back to the battlefield, untapped, as the engine
// does today (BotGameScreen 2581-2589).
const ritualRemoveHandler: ActionHandler<'ritualRemove'> = (state, actor, action) => {
  const gate = baseGate(state, actor);
  if (gate) return illegal(gate);
  const next = removeFromRitualZone(state, actor, action.cardId);
  return next === state ? illegal('that card is not in your ritual zone') : next;
};

// Online only: the targets the ritual popup offers (BotGameScreen 1826-1868).
// A ritual Ignite hits the opponent or one of their beings; Flock Control takes
// one of the opponent's beings.
function ritualTargetError(state: GameState, actor: Uid, ritualName: string, target: unknown): string | null {
  if (ritualName === 'Ignite Surge' || ritualName === 'Primal Ignite') {
    return isDamageTarget(state, actor, target) ? null : 'target the opponent or one of their beings';
  }
  if (ritualName === 'Flock Control') {
    return isOpponentBeing(state, actor, target) ? null : "choose one of the opponent's beings";
  }
  return 'this ritual takes no target';
}

// Gate: a ritual target is pending and it is the actor's (engine 1321-1323; the
// popup is shown only to its owner, BotGameScreen 1436). Any time, no priority.
const resolveRitualTargetHandler: ActionHandler<'resolveRitualTarget'> = (state, actor, action, ctx) => {
  const gate = baseGate(state, actor);
  if (gate) return illegal(gate);
  const pending = state.pendingRitualTarget;
  if (!pending) return illegal('no ritual target is pending');
  if (pending.uid !== actor) return illegal('the pending ritual is not yours');
  if (ctx.online) {
    const err = ritualTargetError(state, actor, pending.ritualName, action.target);
    if (err) return illegal(err);
  }
  const next = resolveRitualTarget(state, actor, action.target);
  return next === state ? illegal('the ritual target cannot be resolved') : next;
};

// The popup's Cancel: drops the pending target and leaves the ritual's cards in
// the yard (BotGameScreen 2616-2621). Only the ritual's owner sees the popup.
const cancelRitualTargetHandler: ActionHandler<'cancelRitualTarget'> = (state, actor) => {
  const gate = baseGate(state, actor);
  if (gate) return illegal(gate);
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
