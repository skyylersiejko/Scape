// Giving up: either player, at any time, also before the Ancients are chosen.
import { opponentOf } from '../pending';
import type { ActionHandler, HandlerTable } from './types';

const concedeHandler: ActionHandler<'concede'> = (state, actor) =>
  ({ ...state, winner: opponentOf(state, actor), endReason: 'concede' });

export const concedeHandlers: HandlerTable = {
  concede: concedeHandler,
};
