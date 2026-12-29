// The Ancients: chosen before the game, chosen anew after a Grow or for a Cancel, and used.
import type { GameState } from '../../types';
import { CARD_DEFS } from '../constants';
import { addLog, exileCancel, getPlayerState, mayUseFifthImagination, recycle, selectAncient, setPlayerState, useAncient } from '../engine';
import { NO_DAMAGE_TARGET, castError, isDamageTarget } from './plays';
import { illegal, type ActionHandler, type HandlerTable, type Target, type Uid } from './types';

/** The refusal of the fifth Field of Imagination use below 1 WP. */
export const FIFTH_IMAGINATION_NEEDS_WP = 'you need at least 1 WP for the fifth Field of Imagination';

/**
 * One player's choice before the game. The reducer sets `started` once both have chosen, so a
 * player who has used their Ancient can't choose again.
 */
const selectAncientHandler: ActionHandler<'selectAncient'> = (state, actor, { defId }) => {
  if (state.started) return illegal('the game has already started');
  if (getPlayerState(state, actor).ancient) return illegal('you have already chosen your Ancient');
  return selectAncient(state, actor, defId);
};

/** The new one after a Grow or for a Cancel, before anything else happens (pending.ts, owedChoice): it takes the place of the old one. */
const reselectAncientHandler: ActionHandler<'reselectAncient'> = (state, actor, { defId }) => {
  if (!getPlayerState(state, actor).needsNewAncient) return illegal('you have no new Ancient to choose');
  const picked = selectAncient(state, actor, defId);
  const next = setPlayerState(picked, actor, { ...getPlayerState(picked, actor), needsNewAncient: false });
  return addLog(next, `${actor} chose a new Ancient: ${CARD_DEFS[defId].name}.`);
};

/** Smoldering Volcano hits what damage can be aimed at; the other Ancients take no target. */
function ancientTargetError(state: GameState, actor: Uid, defId: string, target: Target | undefined): string | null {
  if (defId !== 'smoldering_volcano') return target === undefined ? null : 'this Ancient takes no target';
  if (target === undefined) return 'Smoldering Volcano needs a target';
  return isDamageTarget(state, actor, target) ? null : NO_DAMAGE_TARGET;
}

/** By whoever holds priority, wherever a card could be cast: with cards on the stack too. */
const useAncientHandler: ActionHandler<'useAncient'> = (state, actor, { target }) => {
  const ancient = getPlayerState(state, actor).ancient;
  if (!ancient) return illegal('you have no Ancient');
  const notNow = castError(state, actor);
  if (notNow) return illegal(notNow);
  if (ancient.defId === 'field_of_imagination' && !mayUseFifthImagination(state, actor)) {
    return illegal(FIFTH_IMAGINATION_NEEDS_WP);
  }
  const wrongTarget = ancientTargetError(state, actor, ancient.defId, target);
  return wrongTarget ? illegal(wrongTarget) : useAncient(state, actor, target);
};

/** The card that the player of a used Cavern of the See still has to choose. */
const recycleHandler: ActionHandler<'recycle'> = (state, actor, { cardId }) => {
  if (state.pendingRecycle?.uid !== actor) return illegal('you have no card to choose');
  const next = recycle(state, actor, cardId);
  return next === state ? illegal("that card is not in the opponent's hand") : next;
};

/** A Cancel of the hand for a new Ancient. It costs what casting it would, and needs priority as that does. */
const exileCancelHandler: ActionHandler<'exileCancel'> = (state, actor, { cardId }) => {
  const notNow = castError(state, actor);
  if (notNow) return illegal(notNow);
  const next = exileCancel(state, actor, cardId);
  return next === state ? illegal('that is no Cancel you can pay for') : next;
};

export const ancientsHandlers: HandlerTable = {
  selectAncient: selectAncientHandler,
  reselectAncient: reselectAncientHandler,
  useAncient: useAncientHandler,
  recycle: recycleHandler,
  exileCancel: exileCancelHandler,
};
