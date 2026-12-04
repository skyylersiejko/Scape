import type { GameState } from '../../types';
import { ANCIENTS } from '../constants';
import { getOpponentState, getPlayerState, mayUseFifthImagination, selectAncient, useAncient } from '../engine';
import type { ActionHandler, HandlerTable, Uid } from './types';
import { baseGate, illegal, isDamageTarget, withPlayer } from './plays';

// Owner during Phase 0: `reduce-b`. Registers: selectAncient, reselectAncient, useAncient.

/** The refusal of the fifth Field of Imagination use below 1 WP (zero-WP plan E8). */
export const FIFTH_IMAGINATION_NEEDS_WP = 'you need at least 1 WP for the fifth Field of Imagination';

// One player's opening pick. Today one click makes both picks and starts the
// first turn (BotGameScreen 1185-1194: human pick, random bot pick, then
// advancePhase twice for the human); that sequence is now the controller's job.
// Gate: the game has not started, the actor has no Ancient yet, and the id is
// one of the five Ancients. Relies on the reducer setting `started` once both
// Ancients are chosen, so a player who later sacrifices theirs cannot pick again.
const selectAncientHandler: ActionHandler<'selectAncient'> = (state, actor, action) => {
  const gate = baseGate(state, actor);
  if (gate) return illegal(gate);
  if (state.started) return illegal('the game has already started');
  if (getPlayerState(state, actor).ancient) return illegal('you have already chosen your Ancient');
  if (!ANCIENTS.includes(action.defId)) return illegal('that is not an Ancient');
  return selectAncient(state, actor, action.defId);
};

// The new pick after Grow (BotGameScreen 2469-2481): any time the actor's
// needsNewAncient is set, with no priority needed. A fresh, untapped Ancient
// replaces the old one and the flag is cleared.
const reselectAncientHandler: ActionHandler<'reselectAncient'> = (state, actor, action) => {
  const gate = baseGate(state, actor);
  if (gate) return illegal(gate);
  if (!getPlayerState(state, actor).needsNewAncient) return illegal('you have no new Ancient to choose');
  if (!ANCIENTS.includes(action.defId)) return illegal('that is not an Ancient');
  const picked = selectAncient(state, actor, action.defId);
  return withPlayer(picked, actor, { ...getPlayerState(picked, actor), needsNewAncient: false });
};

// Online only: the targets today's pickers offer (BotGameScreen 2553-2564,
// 3071-3162). Smoldering Volcano hits the opponent or one of their beings;
// Cavern of the See takes a card from the opponent's hand, or nothing when that
// hand is empty; the other Ancients take no target.
function ancientTargetError(state: GameState, actor: Uid, defId: string, target: unknown): string | null {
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

// Gate: the engine's (an untapped Ancient, priority, a main phase), on either
// player's turn, as the screen allows "whenever the player has priority"
// (BotGameScreen 2552-2553). The fifth Field of Imagination use, which completes
// Imagination, needs at least 1 WP (owner, 3 Dec 2026). Online play also checks the target.
const useAncientHandler: ActionHandler<'useAncient'> = (state, actor, action, ctx) => {
  const gate = baseGate(state, actor);
  if (gate) return illegal(gate);
  const ancient = getPlayerState(state, actor).ancient;
  if (!ancient) return illegal('you have no Ancient');
  if (ancient.exhausted) return illegal('your Ancient is already used');
  if (state.priorityPlayer !== actor) return illegal('you do not hold priority');
  if (state.phase !== 'play1' && state.phase !== 'play2') return illegal('Ancients are used in a main phase');
  if (ancient.defId === 'field_of_imagination' && !mayUseFifthImagination(state, actor)) {
    return illegal(FIFTH_IMAGINATION_NEEDS_WP);
  }
  const target = action.target ?? undefined;
  if (ctx.online) {
    const err = ancientTargetError(state, actor, ancient.defId, target);
    if (err) return illegal(err);
  }
  const next = useAncient(state, actor, target);
  return next === state ? illegal('the Ancient cannot be used now') : next;
};

export const ancientsHandlers: HandlerTable = {
  selectAncient: selectAncientHandler,
  reselectAncient: reselectAncientHandler,
  useAncient: useAncientHandler,
};
