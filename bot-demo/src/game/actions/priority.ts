// passPriority, per the D3 §2.6 rules table. Owner during Phase 0: `reduce-a`.
//
// | situation                                  | effect                                         | today's code (BotGameScreen.ts) |
// |--------------------------------------------|------------------------------------------------|---------------------------------|
// | stack not empty                            | record the pass; once both passed, resolve the | 598, 609, 638, 2894-2895        |
// |                                            | stack, then at pre-damage open a new window    |                                 |
// |                                            | for the turn player; at blocks see below       |                                 |
// | empty stack at pre-damage                  | record the pass; once both passed, advance     | 650, 663, 805, 2909             |
// | empty stack at blocks, actor is defender   | finishBlocks                                   | 2883-2885 then 989              |
// | empty stack, actor is the turn player      | advancePhase                                   | 2917-2918                       |
// | empty stack, actor is not the turn player  | priority back to the turn player               | 813                             |
//
// A stack that resolves during the blocks step: online, blocks continue and the
// defender gets priority back (D3 R1). Locally a spell cast during blocks ends the
// step, as today (BotGameScreen.ts:988-990 then 638): the window reopens at
// pre-damage for the turn player.
//
// An open final-blow window (zero-WP plan R2) comes before every row above:
//
// | situation                                  | effect                                         |
// |--------------------------------------------|------------------------------------------------|
// | empty stack, actor is the striker          | decline: decideFinalBlow ends the game         |
// | stack not empty                            | record the pass; once both passed, resolve the |
// |                                            | stack in full, then decide the window          |
import type { GameState } from '../../types';
import {
  advancePhase, beginPriorityWindow, decideFinalBlow, recordPriorityPass, resetPriority, resolveEntireStack,
} from '../engine';
import { finalBlowStriker, opponentOf } from '../pending';
import { finishBlocksOp } from './combat';
import type { ActionHandler, ApplyCtx, HandlerResult, HandlerTable, Uid } from './types';

const illegal = (reason: string) => ({ illegal: reason });

const inStep = (state: GameState, step: GameState['combatStep']) =>
  state.phase === 'combat' && state.combatStep === step;

/**
 * After the stack resolved: reopen the combat window the stack interrupted. A
 * final-blow window the resolution opened keeps its striker's priority (zero-WP plan E4).
 */
function afterResolution(state: GameState, ctx: ApplyCtx): GameState {
  if (finalBlowStriker(state)) return state;
  if (inStep(state, 'pre-damage')) return beginPriorityWindow(state, state.currentTurn);
  if (inStep(state, 'blocks')) {
    if (ctx.online) return resetPriority(state, opponentOf(state, state.currentTurn));
    return beginPriorityWindow({ ...state, combatStep: 'pre-damage' }, state.currentTurn);
  }
  return state;
}

/**
 * passPriority in an open final-blow window, checked before the damage-choice refusal
 * and the pre-damage and blocks branches. On the window's empty stack only the striker
 * may pass, and that pass declines the final blow in any step: it is not a combat pass.
 * With blows on the stack it is an ordinary pass by the priority holder; once both
 * players have passed, the stack resolves in full and the window is decided.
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
    if (!bothPassed) return passed;
    return afterResolution(resolveEntireStack(passed), ctx);
  }

  if (inStep(state, 'pre-damage')) {
    const { state: passed, bothPassed } = recordPriorityPass(state, actor);
    if (!bothPassed) return passed;
    return advancePhase(passed, passed.currentTurn);
  }

  if (inStep(state, 'blocks')) {
    if (actor === defender) return finishBlocksOp(state);
    // The turn player holding priority on an empty stack at blocks (only reachable
    // from a hand-built state). Online the step stays the defender's.
    if (ctx.online) return resetPriority(state, defender);
  }

  if (actor === state.currentTurn) {
    const next = advancePhase(state, actor);
    return next === state ? illegal('the phase cannot advance') : next;
  }
  return resetPriority(state, state.currentTurn);
};

// Owner during Phase 0: `reduce-a`. Registers: passPriority.
export const priorityHandlers: HandlerTable = { passPriority };
