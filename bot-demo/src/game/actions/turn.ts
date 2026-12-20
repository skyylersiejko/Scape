// Turn actions: advancePhase, endTurn, claimTimeout, claimAbandon.
// Owner during Phase 0: `reduce-a`. Local games (ctx.online false) keep master's
// checks; online games add the D3 §2.5 priority, stack and step gates.
import type { GameState, PendingKind } from '../../types';
import { advancePhase as engineAdvance, getPlayerState, resetPriority } from '../engine';
import { deadlineMatches, getPending, timedOut, timeoutCountsTowardAfk } from '../pending';
import { combatHandlers } from './combat';
import { priorityHandlers } from './priority';
import type {
  ActionHandler, ApplyCtx, GameAction, HandlerResult, HandlerTable, Uid,
} from './types';

const illegal = (reason: string) => ({ illegal: reason });

const isIllegal = (r: HandlerResult): r is { illegal: string } =>
  typeof r === 'object' && r !== null && typeof (r as { illegal?: unknown }).illegal === 'string';

/** The log line today's stack timeout writes (BotGameScreen.ts:606). */
export const STACK_TIMEOUT_LOG = 'Priority timed out — auto-passed.';
/** `aborted.why` and `endReason` when nobody picked an Ancient in time. */
export const PREGAME_ABORT_REASON = 'noancient';

/** Same cap as the engine's private addLog and the screen's addScreenLog. */
function appendLog(state: GameState, line: string): GameState {
  return { ...state, log: [...(state.log || []).slice(-49), line] };
}

/**
 * Online: the turn player who holds priority, on an empty stack, outside the
 * blocks and pre-damage steps (those end through finishBlocks and passPriority).
 * Locally: the engine's own check, the turn player (engine.ts:302); the bot
 * driver advances blocks → pre-damage itself (BotGameScreen.ts:989).
 */
const advancePhase: ActionHandler<'advancePhase'> = (state, actor, _action, ctx) => {
  if (state.currentTurn !== actor) return illegal('not your turn');
  if (ctx.online) {
    if (state.priorityPlayer !== actor) return illegal('you do not hold priority');
    if (state.stack.length > 0) return illegal('the stack is not empty');
    if (state.phase === 'combat' && (state.combatStep === 'blocks' || state.combatStep === 'pre-damage')) {
      return illegal('this step ends by passing priority');
    }
    if (state.pendingDamageChoice) return illegal('choose the combat damage mode first');
  }
  const next = engineAdvance(state, actor);
  return next === state ? illegal('the phase cannot advance') : next;
};

/**
 * Jump to the end step and run the normal end-of-turn path (BotGameScreen.ts:2405-2408).
 * Never with a live stack: the screen passes priority instead (2399-2402).
 * Online also: with priority, outside combat (End Turn is only offered there, 1537-1546).
 */
const endTurn: ActionHandler<'endTurn'> = (state, actor, _action, ctx) => {
  if (state.currentTurn !== actor) return illegal('not your turn');
  if (state.stack.length > 0) return illegal('the stack is not empty');
  if (ctx.online) {
    if (state.priorityPlayer !== actor) return illegal('you do not hold priority');
    if (state.phase === 'combat') return illegal('cannot end the turn during combat');
    if (state.pendingDamageChoice) return illegal('choose the combat damage mode first');
  }
  return engineAdvance(
    resetPriority({ ...state, phase: 'end', combatStep: 'none', pendingDamageChoice: undefined }, actor),
    actor,
  );
};

/** Applies one action through a handler table without the reducer's gates. */
export type Dispatch = (state: GameState, actor: Uid, action: GameAction, ctx: ApplyCtx) => HandlerResult;

/** Add one to each listed player's consecutive-timeout count. */
function countTimeouts(state: GameState, uids: Uid[]): GameState {
  const timeouts = { ...(state.timeouts ?? {}) };
  for (const uid of uids) timeouts[uid] = (timeouts[uid] ?? 0) + 1;
  return { ...state, timeouts };
}

/** The default an idle player gets when their timeout is claimed (D3 §2.7). */
function applyDefault(state: GameState, kind: PendingKind, idle: Uid, dispatch: Dispatch, ctx: ApplyCtx): HandlerResult {
  switch (kind) {
    case 'pregame':
      return { ...state, aborted: { why: PREGAME_ABORT_REASON }, endReason: PREGAME_ABORT_REASON };
    case 'discard': {
      const hand = getPlayerState(state, idle).hand;
      if (hand.length > 0) return dispatch(state, idle, { t: 'discard', cardId: hand[hand.length - 1].id }, ctx);
      // Nothing left to discard: the obligation lapses, removed the way the
      // discard family removes a finished one.
      const lapsed: GameState = { ...state };
      delete lapsed.pendingDiscard;
      return lapsed;
    }
    case 'stack':
      return dispatch(appendLog(state, STACK_TIMEOUT_LOG), idle, { t: 'passPriority' }, ctx);
    case 'damageChoice':
      return dispatch(state, idle, { t: 'chooseDamageMode', mode: 'additive' }, ctx);
    case 'blocks':
      return dispatch(state, idle, { t: 'finishBlocks' }, ctx);
    case 'predamage':
    case 'respond':
    // The striker's pass on the window's empty stack: it declines the final blow.
    case 'finalBlow':
      return dispatch(state, idle, { t: 'passPriority' }, ctx);
    case 'early':
    case 'main':
      return dispatch(state, idle, { t: 'advancePhase' }, ctx);
  }
}

/**
 * claimTimeout: a pending actor may claim their own timeout at any time (their
 * client's clock ran out); anyone else once `ctx.now` reaches the stored deadline.
 * The idle player then gets the kind's default, applied through `dispatch` as if
 * they had acted, and adds one to their AFK count if it counts toward it
 * (timeoutCountsTowardAfk: the kind, and whether only the turn window ended the wait
 * of a player who has acted in it).
 * The AFK forfeit itself, and the deadline that follows, are the reducer's.
 */
export function claimTimeoutVia(dispatch: Dispatch): ActionHandler<'claimTimeout'> {
  return (state, actor, _action, ctx) => {
    const pending = getPending(state);
    if (!pending) return illegal('nothing is pending');
    if (!pending.actors.includes(actor)) {
      const deadline = state.deadline;
      if (!deadline) return illegal('no deadline is running');
      if (!deadlineMatches(deadline, pending)) return illegal('the deadline does not match who is pending');
      if (!(ctx.now >= deadline.at)) return illegal('the deadline has not passed');
    }
    // Every kind but pregame has exactly one idle player.
    const result = applyDefault(state, pending.kind, pending.actors[0], dispatch, ctx);
    if (isIllegal(result)) return illegal(`timeout default refused: ${result.illegal}`);
    if (result === state) return illegal('the timeout default changed nothing');
    return timedOut(timeoutCountsTowardAfk(state, pending, ctx.online) ? countTimeouts(result, pending.actors) : result);
  };
}

/** Online only. The present player claims the win; presence is checked by the database rules. */
const claimAbandon: ActionHandler<'claimAbandon'> = (state, actor, _action, ctx) => {
  if (!ctx.online) return illegal('abandon claims are online only');
  return { ...state, winner: actor, endReason: 'abandon' };
};

/**
 * Standalone dispatch for the registered claimTimeout: the families this file
 * reaches without an import cycle. The reducer rebinds claimTimeout to its own
 * table (see createReducer), which is how the discard default reaches the
 * discard family.
 */
const localDispatch: Dispatch = (state, actor, action, ctx) => {
  const handler = Object.prototype.hasOwnProperty.call(LOCAL_TABLE, action.t)
    ? (LOCAL_TABLE as Record<string, unknown>)[action.t]
    : undefined;
  if (typeof handler !== 'function') return illegal(`no handler for ${action.t} outside the reducer`);
  return (handler as Dispatch)(state, actor, action, ctx);
};

// Owner during Phase 0: `reduce-a`. Registers: advancePhase, endTurn, claimTimeout, claimAbandon.
export const turnHandlers: HandlerTable = {
  advancePhase,
  endTurn,
  claimTimeout: claimTimeoutVia(localDispatch),
  claimAbandon,
};

const LOCAL_TABLE: HandlerTable = { ...turnHandlers, ...priorityHandlers, ...combatHandlers };
