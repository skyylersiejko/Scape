// The card that is owed after the Ancient and two landscapes were given up for three cards.
import type { GameState } from '../../types';
import { discardFromHand } from './plays';
import { illegal, type ActionHandler, type HandlerTable } from './types';

/** It goes to the end of the yard, with no line in the log. The last one owed takes `pendingDiscard` out of the state. */
const discardHandler: ActionHandler<'discard'> = (state, actor, { cardId }) => {
  const pending = state.pendingDiscard;
  if (!pending || !(pending.n > 0)) return illegal('no discard is pending');
  if (pending.uid !== actor) return illegal('the pending discard is not yours');
  const next = discardFromHand(state, actor, cardId);
  if (next === state) return illegal('that card is not in your hand');
  if (pending.n > 1) return { ...next, pendingDiscard: { uid: actor, n: pending.n - 1 } };
  const done: GameState = { ...next };
  delete done.pendingDiscard;
  return done;
};

export const discardHandlers: HandlerTable = {
  discard: discardHandler,
};
