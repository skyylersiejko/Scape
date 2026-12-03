import type { GameState } from '../../types';
import type { ActionHandler, HandlerTable } from './types';
import { baseGate, discardFromHand, illegal } from './plays';

// Owner during Phase 0: `reduce-b`. Registers: discard.

// The forced discard after sacAncientAndLandscapes (today the modal at
// BotGameScreen 3530-3570). Gate: the pending discard is the actor's and the card
// is in their hand. The card goes to the end of the yard with no log line, as
// today. The last discard removes `pendingDiscard` from the state altogether, so
// a finished discard looks like one that never happened; test it by truthiness.
const discardHandler: ActionHandler<'discard'> = (state, actor, action) => {
  const gate = baseGate(state, actor);
  if (gate) return illegal(gate);
  const pending = state.pendingDiscard;
  if (!pending || !(pending.n > 0)) return illegal('no discard is pending');
  if (pending.uid !== actor) return illegal('the pending discard is not yours');
  const next = discardFromHand(state, actor, action.cardId);
  if (next === state) return illegal('that card is not in your hand');
  if (pending.n > 1) return { ...next, pendingDiscard: { uid: actor, n: pending.n - 1 } };
  const done: GameState = { ...next };
  delete done.pendingDiscard;
  return done;
};

export const discardHandlers: HandlerTable = {
  discard: discardHandler,
};
