// Passing priority. What a pass does:
//
// | situation                                  | effect                                         |
// |--------------------------------------------|------------------------------------------------|
// | cards on the stack                         | the pass is written down; once both have       |
// |                                            | passed, the stack resolves, and the window     |
// |                                            | before the damage opens again if it was open;  |
// |                                            | for the blocks step see below                  |
// | before the damage, no card on the stack    | the same, and once both have passed the damage |
// |                                            | is dealt                                       |
// | before the attackers, no card on the stack | the same, the turn player first; once both     |
// |                                            | have passed the attackers step begins          |
// | the blocks step, by the defender           | the blocks are done (finishBlocks)             |
// | otherwise, by the turn player              | the next phase                                 |
// | otherwise, by the other player             | priority goes back to the turn player          |
//
// Before the attackers the other player may cast a spell too: the turn player's step on there
// (advancePhase, turn.ts) is their pass, and priority goes to the other player first.
//
// A stack that resolves during the blocks step: the blocks go on, and the defender gets priority
// back and ends the step. When the stack has left nothing that can be blocked (it killed the only
// attacker, or the only being that could block), the step is over with it.
//
// An open final-blow window comes before all of these: on its empty stack the striker's pass
// declines the blow, and the game ends; with blows on the stack, once both have passed, the stack
// resolves in full and then the window is decided.
import type { GameState } from '../../types';
import {
  advancePhase, anyBlockPossible, beginPriorityWindow, decideFinalBlow, recordPriorityPass, resetPriority, resolveEntireStack,
} from '../engine';
import { finalBlowStriker, opponentOf } from '../pending';
import { finishBlocksOp, inStep } from './combat';
import { nextStep } from './turn';
import { illegal, type ActionHandler, type HandlerResult, type HandlerTable, type Uid } from './types';

/**
 * After the stack resolved: reopen the combat window the stack interrupted. A
 * final-blow window the resolution opened keeps its striker's priority.
 */
function afterResolution(state: GameState): GameState {
  if (finalBlowStriker(state)) return state;
  if (inStep(state, 'pre-damage') || inStep(state, 'pre')) return beginPriorityWindow(state, state.currentTurn);
  if (inStep(state, 'blocks')) {
    return anyBlockPossible(state) ? resetPriority(state, opponentOf(state, state.currentTurn)) : finishBlocksOp(state);
  }
  return state;
}

/**
 * On the window's empty stack only the striker may pass, and that pass declines the final blow in
 * any step: it is not a combat pass. With blows on the stack it is an ordinary pass by whoever
 * holds priority.
 */
function passInFinalBlow(state: GameState, actor: Uid, striker: Uid): HandlerResult {
  if (state.stack.length === 0) {
    return actor === striker ? decideFinalBlow(state) : illegal('only the player at 0 WP can decline a final blow');
  }
  if (state.priorityPlayer !== actor) return illegal('you do not hold priority');
  const { state: passed, bothPassed } = recordPriorityPass(state, actor);
  return bothPassed ? resolveEntireStack(passed) : passed;
}

const passPriority: ActionHandler<'passPriority'> = (state, actor, _action, ctx) => {
  const striker = finalBlowStriker(state);
  if (striker) return passInFinalBlow(state, actor, striker);

  const stackEmpty = state.stack.length === 0;
  const defender = opponentOf(state, state.currentTurn);
  if (stackEmpty && state.pendingDamageChoice) return illegal('choose the combat damage mode first');
  const defenderAtBlocks = stackEmpty && inStep(state, 'blocks') && actor === defender;
  if (state.priorityPlayer !== actor && !defenderAtBlocks) return illegal('you do not hold priority');

  if (!stackEmpty) {
    const { state: passed, bothPassed } = recordPriorityPass(state, actor);
    return bothPassed ? afterResolution(resolveEntireStack(passed)) : passed;
  }
  // Before the attackers and before the damage both players pass in succession, as over a stack.
  if (inStep(state, 'pre') || inStep(state, 'pre-damage')) {
    const { state: passed, bothPassed } = recordPriorityPass(state, actor);
    return bothPassed ? advancePhase(passed, passed.currentTurn) : passed;
  }
  // The step is the defender's: a turn player who holds priority in it can only hand it over.
  if (inStep(state, 'blocks')) return actor === defender ? finishBlocksOp(state) : resetPriority(state, defender);
  return actor === state.currentTurn ? nextStep(state, ctx) : resetPriority(state, state.currentTurn);
};

export const priorityHandlers: HandlerTable = { passPriority };
