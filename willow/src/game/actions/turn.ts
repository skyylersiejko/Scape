// The course of a turn: the next phase, the end of the turn, a timeout that ran out, a win
// against a player who went away.
import type { GameState, PendingKind } from '../../types';
import { addLog, freshRound, getOpponentState, getPlayerState, setPlayerState } from '../engine';
import { timeUp } from '../clock';
import { deadlineMatches, getPending, isMissed, opponentOf } from '../pending';
import { nextStep, passed } from './priority';
import { illegal, isIllegal, type ActionHandler, type Dispatch, type HandlerResult, type HandlerTable, type Uid } from './types';

/** The log's line for a player whose time ran out with cards on the stack. */
export const STACK_TIMEOUT_LOG = 'Priority timed out — auto-passed.';
/** `aborted.why` and `endReason` when nobody picked an Ancient in time. */
export const PREGAME_ABORT_REASON = 'noancient';

/**
 * The turn player goes on: their pass on an empty stack, after which the other player may still act (priority.ts).
 * The blocks and the last answers before the damage end in other ways: finishBlocks and passPriority.
 */
const advancePhase: ActionHandler<'advancePhase'> = (state, actor, _action, ctx) => {
  if (state.currentTurn !== actor) return illegal('not your turn');
  if (state.priorityPlayer !== actor) return illegal('you do not hold priority');
  if (state.stack.length > 0) return illegal('the stack is not empty');
  if (state.phase === 'combat' && (state.combatStep === 'blocks' || state.combatStep === 'pre-damage')) {
    return illegal('this step ends by passing priority');
  }
  return passed(state, actor, ctx);
};

/** Jumps to the end step and passes there, outside combat only: the other player may still act before the turn ends. */
const endTurn: ActionHandler<'endTurn'> = (state, actor, _action, ctx) => {
  if (state.currentTurn !== actor) return illegal('not your turn');
  if (state.stack.length > 0) return illegal('the stack is not empty');
  if (state.priorityPlayer !== actor) return illegal('you do not hold priority');
  if (state.phase === 'combat') return illegal('cannot end the turn during combat');
  // Already there, it is that pass alone: the other player's pass from before still counts.
  if (state.phase === 'end') return passed(state, actor, ctx);
  // Nobody goes without the draw of the turn.
  const drawn = state.phase === 'replenish' ? nextStep(state, ctx) : state;
  return passed(freshRound({ ...drawn, phase: 'end' }, actor), actor, ctx);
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
    // Nobody chooses an Ancient for them: they keep the one they have, or have none.
    case 'newAncient':
      return addLog(setPlayerState(state, idle, { ...getPlayerState(state, idle), needsNewAncient: false }), `${idle} chose no new Ancient in time.`);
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
 * out); anyone else once `ctx.now` reaches the stored deadline. They lose on time (clock.ts, timeUp),
 * or what their default is happens as if they had done it. The deadline that follows is the reducer's.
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
  const up = timeUp(state, ctx.online);
  if (up !== 'answer') return { ...state, winner: opponentOf(state, pending.actors[0]), endReason: up };
  const result = applyDefault(state, pending.kind, pending.actors[0], dispatch);
  if (isIllegal(result)) return illegal(`timeout default refused: ${result.illegal}`);
  if (result === state) return illegal('the timeout default changed nothing');
  return isMissed(pending.kind) ? countTimeouts(result, pending.actors) : result;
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
