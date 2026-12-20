// The Ancients: chosen before the game, chosen anew after a Grow, and used.
import type { GameState } from '../../types';
import { getOpponentState, getPlayerState, mayUseFifthImagination, selectAncient, setPlayerState, useAncient } from '../engine';
import { isDamageTarget } from './plays';
import { illegal, type ActionHandler, type HandlerTable, type Target, type Uid } from './types';

/** The refusal of the fifth Field of Imagination use below 1 WP. */
export const FIFTH_IMAGINATION_NEEDS_WP = 'you need at least 1 WP for the fifth Field of Imagination';

/**
 * One player's choice before the game. The reducer sets `started` once both have chosen, so a
 * player who gives their Ancient up later can't choose again.
 */
const selectAncientHandler: ActionHandler<'selectAncient'> = (state, actor, { defId }) => {
  if (state.started) return illegal('the game has already started');
  if (getPlayerState(state, actor).ancient) return illegal('you have already chosen your Ancient');
  return selectAncient(state, actor, defId);
};

/** The new one after a Grow, at any time: it stands, and takes the place of the old one. */
const reselectAncientHandler: ActionHandler<'reselectAncient'> = (state, actor, { defId }) => {
  if (!getPlayerState(state, actor).needsNewAncient) return illegal('you have no new Ancient to choose');
  const picked = selectAncient(state, actor, defId);
  return setPlayerState(picked, actor, { ...getPlayerState(picked, actor), needsNewAncient: false });
};

/**
 * Smoldering Volcano hits what damage can be aimed at; Cavern of the See takes a card of the
 * opponent's hand, or nothing when that is empty; the other Ancients take no target.
 */
function ancientTargetError(state: GameState, actor: Uid, defId: string, target: Target | undefined): string | null {
  if (defId === 'smoldering_volcano') {
    if (target === undefined) return 'Smoldering Volcano needs a target';
    return isDamageTarget(state, actor, target) ? null : 'target the opponent or one of their beings';
  }
  if (defId === 'cavern_of_the_see') {
    const oppHand = getOpponentState(state, actor).hand;
    if (oppHand.length === 0) return target === undefined ? null : "the opponent's hand is empty";
    if (target === undefined) return "choose a card from the opponent's hand";
    return oppHand.some(c => c.id === target) ? null : "that card is not in the opponent's hand";
  }
  return target === undefined ? null : 'this Ancient takes no target';
}

/** In either player's play phases, by whoever holds priority. */
const useAncientHandler: ActionHandler<'useAncient'> = (state, actor, { target }) => {
  const ancient = getPlayerState(state, actor).ancient;
  if (!ancient) return illegal('you have no Ancient');
  if (ancient.exhausted) return illegal('your Ancient is already used');
  if (state.priorityPlayer !== actor) return illegal('you do not hold priority');
  if (state.phase !== 'play1' && state.phase !== 'play2') return illegal('Ancients are used in a main phase');
  if (ancient.defId === 'field_of_imagination' && !mayUseFifthImagination(state, actor)) {
    return illegal(FIFTH_IMAGINATION_NEEDS_WP);
  }
  const wrongTarget = ancientTargetError(state, actor, ancient.defId, target);
  return wrongTarget ? illegal(wrongTarget) : useAncient(state, actor, target);
};

export const ancientsHandlers: HandlerTable = {
  selectAncient: selectAncientHandler,
  reselectAncient: reselectAncientHandler,
  useAncient: useAncientHandler,
};
