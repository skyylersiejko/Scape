// Combat actions: declareAttackers, declareBlockers, finishBlocks, chooseDamageMode.
// Owner during Phase 0: `reduce-a`. Gates per D3 §2.5: local games (ctx.online
// false) keep master's checks, which live in the engine; online games also
// require priority and an empty stack, and only the defender ends the blocks step.
import type { GameState } from '../../types';
import {
  chooseCombatDamageMode, declareAttacker, declareBlocker, getPlayerState, resetPriority,
} from '../engine';
import { opponentOf } from '../pending';
import type { ActionHandler, HandlerTable } from './types';

const illegal = (reason: string) => ({ illegal: reason });

const inStep = (state: GameState, step: GameState['combatStep']) =>
  state.phase === 'combat' && state.combatStep === step;

/**
 * End the blocks step: pre-damage, with priority to the turn player. The same
 * result as engine.ts:338, which only the turn player can reach through
 * `advancePhase` (engine.ts:302).
 */
export function finishBlocksOp(state: GameState): GameState {
  return resetPriority({ ...state, combatStep: 'pre-damage' }, state.currentTurn);
}

/**
 * Set each listed being attacking (`on`) or not. Items already in the requested
 * state, or that the engine refuses (engine.ts:760-779), are skipped, as the
 * screen's Attack-with-All does (BotGameScreen.ts:2429-2440); at least one must change.
 */
const declareAttackers: ActionHandler<'declareAttackers'> = (state, actor, action, ctx) => {
  if (!Array.isArray(action.cardIds) || typeof action.on !== 'boolean') return illegal('malformed declareAttackers');
  if (state.currentTurn !== actor) return illegal('only the turn player declares attackers');
  if (!inStep(state, 'attackers')) return illegal('not the attackers step');
  if (ctx.online) {
    if (state.priorityPlayer !== actor) return illegal('you do not hold priority');
    if (state.stack.length > 0) return illegal('the stack is not empty');
  }
  let next = state;
  for (const cardId of action.cardIds) {
    if (typeof cardId !== 'string') return illegal('malformed card id');
    const attacking = getPlayerState(next, actor).attackers.includes(cardId);
    if (attacking === action.on) continue;
    next = declareAttacker(next, actor, cardId);
  }
  return next === state ? illegal('no attacker changed') : next;
};

/**
 * Assign blockers, `[blocker, attacker]` per pair (engine.ts:781-802). Pairs that
 * are already assigned or that the engine refuses are skipped, as the bot's
 * blocking loop does (BotGameScreen.ts:906-908); at least one must change.
 */
const declareBlockers: ActionHandler<'declareBlockers'> = (state, actor, action, ctx) => {
  if (!Array.isArray(action.pairs)) return illegal('malformed declareBlockers');
  if (state.currentTurn === actor) return illegal('only the defender declares blockers');
  if (!inStep(state, 'blocks')) return illegal('not the blocks step');
  if (ctx.online) {
    if (state.priorityPlayer !== actor) return illegal('you do not hold priority');
    if (state.stack.length > 0) return illegal('the stack is not empty');
  }
  let next = state;
  for (const pair of action.pairs) {
    if (!Array.isArray(pair) || pair.length !== 2) return illegal('malformed blocker pair');
    const [blockerId, attackerId] = pair;
    if (typeof blockerId !== 'string' || typeof attackerId !== 'string') return illegal('malformed blocker pair');
    const blockers = getPlayerState(next, actor).blockers;
    if (Object.prototype.hasOwnProperty.call(blockers, blockerId) && blockers[blockerId] === attackerId) continue;
    next = declareBlocker(next, actor, blockerId, attackerId);
  }
  return next === state ? illegal('no blocker changed') : next;
};

/**
 * The defender is done blocking. Locally either player may end the step at any
 * stack size, as the bot driver does today (BotGameScreen.ts:919, 989); online
 * only the defender, on an empty stack.
 */
const finishBlocks: ActionHandler<'finishBlocks'> = (state, actor, _action, ctx) => {
  if (!inStep(state, 'blocks')) return illegal('not the blocks step');
  if (ctx.online) {
    if (actor !== opponentOf(state, state.currentTurn)) return illegal('only the defender ends the blocks step');
    if (state.stack.length > 0) return illegal('the stack is not empty');
  }
  return finishBlocksOp(state);
};

/** The attacker picks how unblocked damage combines (engine.ts:906-916). */
const chooseDamageMode: ActionHandler<'chooseDamageMode'> = (state, actor, action) => {
  if (action.mode !== 'additive' && action.mode !== 'multiplicative') return illegal('unknown damage mode');
  if (!state.pendingDamageChoice) return illegal('no damage choice is pending');
  if (state.currentTurn !== actor) return illegal('only the attacker chooses the damage mode');
  const next = chooseCombatDamageMode(state, actor, action.mode);
  return next === state ? illegal('damage choice refused') : next;
};

// Owner during Phase 0: `reduce-a`. Registers: declareAttackers, declareBlockers, finishBlocks, chooseDamageMode.
export const combatHandlers: HandlerTable = {
  declareAttackers,
  declareBlockers,
  finishBlocks,
  chooseDamageMode,
};
