// What a player gives up: their Ancient, a landscape for 1 WP, or both kinds together for cards.
import { getPlayerState, sacAncientAndLandscapes, sacrificeAncient, sacrificeLandscape } from '../engine';
import { mainActionError } from './abilities';
import { illegal, type ActionHandler, type HandlerTable } from './types';

/** At any time, without priority. */
const sacrificeAncientHandler: ActionHandler<'sacrificeAncient'> = (state, actor) => {
  const next = sacrificeAncient(state, actor);
  return next === state ? illegal('you have no Ancient') : next;
};

/** At any time, without priority. */
const sacrificeLandscapeHandler: ActionHandler<'sacrificeLandscape'> = (state, actor, { cardId }) => {
  const next = sacrificeLandscape(state, actor, cardId);
  return next === state ? illegal('that is not one of your landscapes') : next;
};

/** The Ancient and two landscapes for three cards. Then one card of the hand is owed (`pendingDiscard`), if there is any. */
const sacAncientAndLandscapesHandler: ActionHandler<'sacAncientAndLandscapes'> = (state, actor, { landscapeIds }) => {
  const err = mainActionError(state, actor);
  if (err) return illegal(err);
  if ((state.pendingDiscard?.n ?? 0) > 0) return illegal('a discard is still pending'); // the state holds one
  const next = sacAncientAndLandscapes(state, actor, landscapeIds);
  if (next === state) return illegal('you need your Ancient and two of your landscapes');
  return getPlayerState(next, actor).hand.length > 0 ? { ...next, pendingDiscard: { uid: actor, n: 1 } } : next;
};

export const sacrificeHandlers: HandlerTable = {
  sacrificeAncient: sacrificeAncientHandler,
  sacrificeLandscape: sacrificeLandscapeHandler,
  sacAncientAndLandscapes: sacAncientAndLandscapesHandler,
};
