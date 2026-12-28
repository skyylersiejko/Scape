// Passing priority, as in Magic. What a pass does:
//
// | situation                                    | effect                                             |
// |----------------------------------------------|----------------------------------------------------|
// | cards on the stack                           | the pass is written down; once both have passed,   |
// |                                              | the top card resolves, and both may act again, the |
// |                                              | turn player first (resolveStack)                   |
// | no card on the stack, in a step where both   | the same, and once both have passed the next step  |
// | may act: draw, play 1, before the attackers, | begins (nextStep)                                  |
// | after the attackers, before and after the    |                                                    |
// | damage, play 2, end                          |                                                    |
// | a step that is one player's: replenish, the  | that player is done with it, and the next step     |
// | attackers, the blocks (isOnePlayers)         | begins. Nobody casts anything in it (castError)    |
//
// Whoever does anything but pass keeps priority, and a new round of passes begins (reducer.ts).
//
// An open final-blow window comes before all of these: on its empty stack the striker's pass
// declines the blow, and the game ends; with blows on the stack, once both have passed, the stack
// resolves in full and then the window is decided.
import type { GameState } from '../../types';
import { advancePhase, decideFinalBlow, recordPriorityPass, resolveStack } from '../engine';
import { finalBlowStriker } from '../pending';
import { isOnePlayers } from '../rules';
import { illegal, type ActionHandler, type ApplyCtx, type HandlerResult, type HandlerTable, type Uid } from './types';

/**
 * On the window's empty stack only the striker may pass, and that pass declines the final blow in
 * any step: it is not a combat pass. With blows on the stack it is an ordinary pass by whoever
 * holds priority.
 */
function passInFinalBlow(state: GameState, actor: Uid, striker: Uid, ctx: ApplyCtx): HandlerResult {
  if (state.stack.length === 0) {
    return actor === striker ? decideFinalBlow(state) : illegal('only the player at 0 WP can decline a final blow');
  }
  return state.priorityPlayer === actor ? passed(state, actor, ctx) : illegal('you do not hold priority');
}

/**
 * The next phase or step. Online that takes a new turn through replenish at once, since nobody
 * decides anything there; against Willow the screen stops in it.
 */
export function nextStep(state: GameState, { online }: ApplyCtx): GameState {
  const next = advancePhase(state);
  return online && !next.winner && next.phase === 'replenish' ? advancePhase(next) : next;
}

/** `state` after the pass of `actor`, who holds priority. */
export function passed(state: GameState, actor: Uid, ctx: ApplyCtx): GameState {
  if (state.stack.length === 0 && isOnePlayers(state)) return nextStep(state, ctx);
  const { state: next, bothPassed } = recordPriorityPass(state, actor);
  if (!bothPassed) return next;
  return next.stack.length > 0 ? resolveStack(next) : nextStep(next, ctx);
}

const passPriority: ActionHandler<'passPriority'> = (state, actor, _action, ctx) => {
  const striker = finalBlowStriker(state);
  if (striker) return passInFinalBlow(state, actor, striker, ctx);
  if (state.pendingDamageChoice) return illegal('choose the combat damage mode first');
  return state.priorityPlayer === actor ? passed(state, actor, ctx) : illegal('you do not hold priority');
};

export const priorityHandlers: HandlerTable = { passPriority };
