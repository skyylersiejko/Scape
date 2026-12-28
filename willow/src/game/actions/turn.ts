// The course of a turn: the next phase, the end of the turn, a timeout that ran out, a win
// against a player who went away.
import type { GameState, PendingKind } from '../../types';
import { addLog, advancePhase as engineAdvance, getOpponentState, getPlayerState, recordPriorityPass, resetPriority } from '../engine';
import { deadlineMatches, getPending, timedOut, timeoutCountsTowardAfk } from '../pending';
import { illegal, type ActionHandler, type ApplyCtx, type Dispatch, type HandlerResult, type HandlerTable, type Uid } from './types';

const isIllegal = (r: HandlerResult): r is { illegal: string } =>
  typeof (r as { illegal?: unknown }).illegal === 'string';

/**
 * The turn player goes on to the next phase or step. Online that takes a new turn through replenish
 * and draw at once, since nobody decides anything there; against Willow the screen stops in them.
 */
export function nextStep(state: GameState, { online }: ApplyCtx): GameState {
  let next = engineAdvance(state, state.currentTurn);
  while (online && !next.winner && (next.phase === 'replenish' || next.phase === 'draw')) next = engineAdvance(next, next.currentTurn);
  return next;
}

/** The log's line for a player whose time ran out with cards on the stack. */
export const STACK_TIMEOUT_LOG = 'Priority timed out — auto-passed.';
/** `aborted.why` and `endReason` when nobody picked an Ancient in time. */
export const PREGAME_ABORT_REASON = 'noancient';

/**
 * The blocks and the last answers before the damage end in other ways: finishBlocks and passPriority.
 * Before the attackers the step on is the turn player's pass: the other player may answer first (priority.ts).
 */
const advancePhase: ActionHandler<'advancePhase'> = (state, actor, _action, ctx) => {
  if (state.currentTurn !== actor) return illegal('not your turn');
  if (state.priorityPlayer !== actor) return illegal('you do not hold priority');
  if (state.stack.length > 0) return illegal('the stack is not empty');
  if (state.phase === 'combat' && (state.combatStep === 'blocks' || state.combatStep === 'pre-damage')) {
    return illegal('this step ends by passing priority');
  }
  if (state.phase === 'combat' && state.combatStep === 'pre') {
    // The same as passPriority there: the other player may answer, and once both have passed the attackers step begins.
    const { state: passed, bothPassed } = recordPriorityPass(state, actor);
    return bothPassed ? engineAdvance(passed, passed.currentTurn) : passed;
  }
  return nextStep(state, ctx);
};

/** Jumps to the end step and goes on from there, outside combat only. */
const endTurn: ActionHandler<'endTurn'> = (state, actor, _action, ctx) => {
  if (state.currentTurn !== actor) return illegal('not your turn');
  if (state.stack.length > 0) return illegal('the stack is not empty');
  if (state.priorityPlayer !== actor) return illegal('you do not hold priority');
  if (state.phase === 'combat') return illegal('cannot end the turn during combat');
  return nextStep(resetPriority({ ...state, phase: 'end', combatStep: 'none' }, actor), ctx);
};

/** Add one to each listed player's consecutive-timeout count. */
function countTimeouts(state: GameState, uids: Uid[]): GameState {
  const timeouts = { ...(state.timeouts ?? {}) };
  for (const uid of uids) timeouts[uid] = (timeouts[uid] ?? 0) + 1;
  return { ...state, timeouts };
}

/** What happens for a player whose time ran out. */
function applyDefault(state: GameState, kind: PendingKind, idle: Uid, dispatch: Dispatch): HandlerResult {
  switch (kind) {
    case 'pregame':
      return { ...state, aborted: { why: PREGAME_ABORT_REASON }, endReason: PREGAME_ABORT_REASON };
    case 'discard': {
      const hand = getPlayerState(state, idle).hand;
      if (hand.length > 0) return dispatch(state, idle, { t: 'discard', cardId: hand[hand.length - 1].id });
      // Nothing left to discard: the obligation lapses, removed the way the
      // discard family removes a finished one.
      const lapsed: GameState = { ...state };
      delete lapsed.pendingDiscard;
      return lapsed;
    }
    case 'recycle': {
      const { hand } = getOpponentState(state, idle);
      return dispatch(state, idle, { t: 'recycle', cardId: hand[hand.length - 1].id });
    }
    case 'stack':
      return dispatch(addLog(state, STACK_TIMEOUT_LOG), idle, { t: 'passPriority' });
    case 'damageChoice':
      return dispatch(state, idle, { t: 'chooseDamageMode', mode: 'additive' });
    case 'blocks':
      return dispatch(state, idle, { t: 'finishBlocks' });
    case 'predamage':
    case 'respond':
    // The striker's pass on the window's empty stack: it declines the final blow.
    case 'finalBlow':
      return dispatch(state, idle, { t: 'passPriority' });
    case 'early':
    case 'main':
      return dispatch(state, idle, { t: 'advancePhase' });
  }
}

/**
 * A player whom the game waits for may claim their own timeout at any time (their own clock ran
 * out); anyone else once `ctx.now` reaches the stored deadline. What their default is happens as
 * if they had done it, and it may count toward losing by absence (timeoutCountsTowardAfk). That
 * loss itself, and the deadline that follows, are the reducer's.
 */
const claimTimeout: ActionHandler<'claimTimeout'> = (state, actor, _action, ctx, dispatch) => {
  const pending = getPending(state);
  if (!pending) return illegal('nothing is pending');
  if (!pending.actors.includes(actor)) {
    const deadline = state.deadline;
    if (!deadline) return illegal('no deadline is running');
    if (!deadlineMatches(deadline, pending)) return illegal('the deadline does not match who is pending');
    if (!(ctx.now >= deadline.at)) return illegal('the deadline has not passed');
  }
  // Every kind but pregame has exactly one idle player.
  const result = applyDefault(state, pending.kind, pending.actors[0], dispatch);
  if (isIllegal(result)) return illegal(`timeout default refused: ${result.illegal}`);
  if (result === state) return illegal('the timeout default changed nothing');
  return timedOut(timeoutCountsTowardAfk(state, pending, ctx.online) ? countTimeouts(result, pending.actors) : result);
};

/** Online only: the player who is there claims the win. That the other one is away, the database's rules check. */
const claimAbandon: ActionHandler<'claimAbandon'> = (state, actor, _action, ctx) =>
  ctx.online ? { ...state, winner: actor, endReason: 'abandon' } : illegal('abandon claims are online only');

export const turnHandlers: HandlerTable = {
  advancePhase,
  endTurn,
  claimTimeout,
  claimAbandon,
};
