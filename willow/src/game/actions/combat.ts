// Combat: who attacks, who blocks, the end of the blocks, and how the damage counts.
import type { GameState } from '../../types';
import {
  advancePhase, chooseCombatDamageMode, declareAttacker, declareBlocker, getPlayerState, withdrawBlocker,
} from '../engine';
import { opponentOf } from '../pending';
import { illegal, type ActionHandler, type HandlerTable } from './types';

const inStep = (state: GameState, step: GameState['combatStep']): boolean =>
  state.phase === 'combat' && state.combatStep === step;

/** Each listed being attacks (`on`) or not. One that can't attack, or is so already, is passed over; at least one must change. */
const declareAttackers: ActionHandler<'declareAttackers'> = (state, actor, action) => {
  if (state.currentTurn !== actor) return illegal('only the turn player declares attackers');
  if (!inStep(state, 'attackers')) return illegal('not the attackers step');
  if (state.priorityPlayer !== actor) return illegal('you do not hold priority');
  let next = state;
  for (const cardId of action.cardIds) {
    const attacking = getPlayerState(next, actor).attackers.includes(cardId);
    if (attacking !== action.on) next = declareAttacker(next, actor, cardId);
  }
  return next === state ? illegal('no attacker changed') : next;
};

/** `[blocker, attacker]` for each block. One that can't be, or stands already, is passed over; at least one must change. */
const declareBlockers: ActionHandler<'declareBlockers'> = (state, actor, action) => {
  if (state.currentTurn === actor) return illegal('only the defender declares blockers');
  if (!inStep(state, 'blocks')) return illegal('not the blocks step');
  if (state.priorityPlayer !== actor) return illegal('you do not hold priority');
  let next = state;
  for (const [blockerId, attackerId] of action.pairs) {
    if (getPlayerState(next, actor).blockers[blockerId] !== attackerId) next = declareBlocker(next, actor, blockerId, attackerId);
  }
  return next === state ? illegal('no blocker changed') : next;
};

/** The defender takes back the blocks of these beings, until they are done blocking. One that doesn't block is passed over; at least one must change. */
const withdrawBlockers: ActionHandler<'withdrawBlockers'> = (state, actor, action) => {
  if (state.currentTurn === actor) return illegal('only the defender takes blocks back');
  if (!inStep(state, 'blocks')) return illegal('not the blocks step');
  if (state.priorityPlayer !== actor) return illegal('you do not hold priority');
  const next = action.cardIds.reduce((at, blockerId) => withdrawBlocker(at, actor, blockerId), state);
  return next === state ? illegal('no blocker changed') : next;
};

/** The defender is done blocking. */
const finishBlocks: ActionHandler<'finishBlocks'> = (state, actor) => {
  if (!inStep(state, 'blocks')) return illegal('not the blocks step');
  if (actor !== opponentOf(state, state.currentTurn)) return illegal('only the defender ends the blocks step');
  return advancePhase(state);
};

/** The attacker chooses how the damage counts that nobody blocks. Then both may act before it is dealt. */
const chooseDamageMode: ActionHandler<'chooseDamageMode'> = (state, actor, action) => {
  if (!state.pendingDamageChoice) return illegal('no damage choice is pending');
  if (state.currentTurn !== actor) return illegal('only the attacker chooses the damage mode');
  return chooseCombatDamageMode(state, actor, action.mode);
};

export const combatHandlers: HandlerTable = {
  declareAttackers,
  declareBlockers,
  withdrawBlockers,
  finishBlocks,
  chooseDamageMode,
};
