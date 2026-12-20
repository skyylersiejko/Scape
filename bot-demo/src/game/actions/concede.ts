import type { ActionHandler, HandlerTable } from './types';
import { baseGate, illegal, opponentOf } from './plays';

// Owner during Phase 0: `reduce-b`. Registers: concede.

// Either player, at any time while the game is active (before the Ancient picks
// too). Today's Concede (BotGameScreen 2231-2238) sets the winner directly with
// no log line; the action does the same and records why the game ended.
const concedeHandler: ActionHandler<'concede'> = (state, actor) => {
  const gate = baseGate(state, actor);
  if (gate) return illegal(gate);
  return { ...state, winner: opponentOf(state, actor), endReason: 'concede' };
};

export const concedeHandlers: HandlerTable = {
  concede: concedeHandler,
};
