import { getPlayerState, sacAncientAndLandscapes, sacrificeAncient, sacrificeLandscape } from '../engine';
import type { ActionHandler, HandlerTable } from './types';
import { mainActionError } from './abilities';
import { baseGate, illegal, isIdList } from './plays';

// Owner during Phase 0: `reduce-b`. Registers: sacrificeAncient, sacrificeLandscape, sacAncientAndLandscapes.

// Your own Ancient, any time, no priority needed (R5; the right-click at
// BotGameScreen 2566-2575).
const sacrificeAncientHandler: ActionHandler<'sacrificeAncient'> = (state, actor) => {
  const gate = baseGate(state, actor);
  if (gate) return illegal(gate);
  const next = sacrificeAncient(state, actor);
  return next === state ? illegal('you have no Ancient') : next;
};

// One of your own landscapes for 1 WP, any time, no priority needed (R5; the
// right-click at BotGameScreen 2522-2532).
const sacrificeLandscapeHandler: ActionHandler<'sacrificeLandscape'> = (state, actor, action) => {
  const gate = baseGate(state, actor);
  if (gate) return illegal(gate);
  const next = sacrificeLandscape(state, actor, action.cardId);
  return next === state ? illegal('that is not one of your landscapes') : next;
};

// Your Ancient and exactly two distinct landscapes of yours: draw 3, then a
// forced discard of 1 (BotGameScreen 3485-3528). Offered from the Rituals menu,
// so it takes the same gate as the abilities (own turn, priority, a main phase,
// empty stack); the engine alone checks only priority and the phase. The
// discard modal becomes `pendingDiscard`, set only when there is a card to
// discard, and the action is refused while any discard is still owed (the state
// holds one).
const sacAncientAndLandscapesHandler: ActionHandler<'sacAncientAndLandscapes'> = (state, actor, action) => {
  const err = mainActionError(state, actor);
  if (err) return illegal(err);
  if ((state.pendingDiscard?.n ?? 0) > 0) return illegal('a discard is still pending');
  const landscapeIds: unknown = action.landscapeIds;
  if (!isIdList(landscapeIds) || landscapeIds.length !== 2) return illegal('choose exactly two different landscapes');
  const next = sacAncientAndLandscapes(state, actor, landscapeIds);
  if (next === state) return illegal('you need your Ancient and two of your landscapes');
  return getPlayerState(next, actor).hand.length > 0 ? { ...next, pendingDiscard: { uid: actor, n: 1 } } : next;
};

export const sacrificeHandlers: HandlerTable = {
  sacrificeAncient: sacrificeAncientHandler,
  sacrificeLandscape: sacrificeLandscapeHandler,
  sacAncientAndLandscapes: sacAncientAndLandscapesHandler,
};
