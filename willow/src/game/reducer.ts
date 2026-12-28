// The one entry point for changing a game: applyAction(state, actor, raw, ctx).
// Both peers of an online match run it on every action, so it is pure: it never
// throws, never mutates its inputs, and reads nothing but its arguments.
import type { GameState } from '../types';
import type { GameEvent } from './events';
import { freshRound, ritualMessages } from './engine';
import { finalBlowRefusal } from './finalBlow';
import {
  computeDeadline, deadlineMatches, finalBlowStriker, gameConfig, getPending, isStarted, opponentOf, owedChoice,
  PENDING_RULES, type Pending,
} from './pending';
import { HANDLERS } from './actions/registry';
import { parseAction } from './actions/parse';
import {
  illegal, isIllegal, type ActionHandler, type ActionType, type ApplyCtx, type ApplyResult, type Dispatch, type HandlerTable, type Uid,
} from './actions/types';

export type Reducer = (state: GameState, actor: Uid, raw: unknown, ctx: ApplyCtx) => ApplyResult;

/** Before both Ancients are chosen. */
const BEFORE_START: ReadonlySet<ActionType> = new Set<ActionType>(['selectAncient', 'concede', 'claimTimeout']);
/**
 * What a player may do whoever's turn it is, each with its own gate. Online, once both
 * Ancients are chosen, every other move is the pending player's (CONTRACT.md §8.1, the rules'
 * exceptions of §4.7). And a player who owes the choice of a card may do only that and these
 * (CONTRACT.md §7).
 */
const ANY_TIME: ReadonlySet<ActionType> = new Set<ActionType>(['concede', 'claimTimeout', 'claimAbandon']);
/** The refusal of anything else, while a choice is owed. */
const OWED_FIRST = { discard: 'discard a card first', recycle: 'choose a card of the opponent\'s hand first' } as const;
/** And of anything by the player whose hand that is: it stays as it is until the card is chosen. */
const HAND_SHOWN = 'the other player chooses a card of your hand first';
/** Every other action is voluntary and resets the actor's consecutive-timeout count. */
const NOT_VOLUNTARY: ReadonlySet<ActionType> = new Set<ActionType>(['claimTimeout', 'claimAbandon']);
/** The moves that pass priority or are over with a step (actions/priority.ts), and the timeout that does it for a player. */
const PASSES: ReadonlySet<ActionType> = new Set<ActionType>(['passPriority', 'advancePhase', 'endTurn', 'finishBlocks', 'claimTimeout']);

const fail = (reason: string): ApplyResult => ({ ok: false, reason });

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

/** Makes moves with the handlers of `table`. */
function dispatchOver(table: HandlerTable, ctx: ApplyCtx): Dispatch {
  const dispatch: Dispatch = (state, actor, action) => {
    const handler = table[action.t] as ActionHandler<ActionType> | undefined;
    return handler ? handler(state, actor, action, ctx, dispatch) : illegal(`no handler for ${action.t}`);
  };
  return dispatch;
}

/** A reducer over any handler table built with `buildRegistry` (tests use fake families). */
export function createReducer(table: HandlerTable): Reducer {
  return (state, actor, raw, ctx) => {
    try {
      return reduce(table, state, actor, raw, ctx);
    } catch (e) {
      return fail(`internal error: ${e instanceof Error ? e.message : String(e)}`);
    }
  };
}

/**
 * Apply one action. `{ok:true}` carries the new state (seq + 1) and the events
 * this action produced; `{ok:false}` carries a reason and means nothing changed.
 */
export const applyAction: Reducer = createReducer(HANDLERS);

function reduce(table: HandlerTable, state: GameState, actor: Uid, raw: unknown, ctx: ApplyCtx): ApplyResult {
  if (!isObject(ctx) || typeof ctx.now !== 'number' || !Number.isFinite(ctx.now) || typeof ctx.online !== 'boolean') {
    return fail('bad context');
  }
  if (!isPlayableState(state)) return fail('bad state');

  // 1. Parse.
  const parsed = parseAction(raw);
  if (!parsed.ok) return fail(parsed.reason);
  const action = parsed.action;

  // 2. Common gates.
  if (typeof actor !== 'string' || (actor !== state.player1 && actor !== state.player2)) {
    return fail('not a player in this game');
  }
  if (state.winner) return fail('the game is over');
  if (state.aborted) return fail('the game was aborted');
  if (!isStarted(state) && !BEFORE_START.has(action.t)) return fail('both Ancients must be chosen first');
  const owed = owedChoice(state);
  if (owed && !ANY_TIME.has(action.t)) {
    if (owed.uid === actor && action.t !== owed.kind) return fail(OWED_FIRST[owed.kind]);
    if (owed.uid !== actor && owed.kind === 'recycle') return fail(HAND_SHOWN);
  }
  // A final-blow window: the striker may only strike or pass, and the opponent only
  // race once the striker has passed it priority.
  const windowRefusal = finalBlowRefusal(state, actor, action);
  if (windowRefusal) return fail(windowRefusal);

  // 3. The move itself: whether it is allowed now, and what it does.
  const pendingBefore = getPending(state);
  // Clear the old popup first, so a popup present afterwards was raised by this action.
  const input: GameState = state.pendingRitualPopup !== undefined
    ? { ...state, pendingRitualPopup: undefined }
    : state;
  const out = dispatchOver(table, ctx)(input, actor, action);
  if (isIllegal(out)) return fail(out.illegal);
  if (!isObject(out)) return fail(`${action.t} produced no state`);
  if (out === input || out === state) return fail(`${action.t} changed nothing`);
  // Online turn ownership: the pending player is head.toAct, the only player the
  // rules let move. Checked after the family's gate, so a move that is illegal
  // anyway keeps its family's reason; what it refuses are the actions local play
  // allows at any time (sacrifices, the ritual zone, Grow's reselect).
  if (ctx.online && isStarted(state) && !ANY_TIME.has(action.t) && pendingBefore?.actors[0] !== actor) {
    return fail('it is not your turn');
  }

  // 4. What every move brings with it.
  let next: GameState = { ...out, seq: seqOf(state) + 1 };
  if (next.started !== true && isStarted(next)) next = { ...next, started: true };
  if (!NOT_VOLUNTARY.has(action.t) && (next.timeouts?.[actor] ?? 0) !== 0) {
    next = { ...next, timeouts: { ...next.timeouts, [actor]: 0 } };
  }
  if (action.t === 'claimTimeout') next = afkForfeit(next, pendingBefore, ctx);
  // Whoever does anything but pass begins a new round of passes. Priority stays where the move left it.
  if (!PASSES.has(action.t)) next = freshRound(next, next.priorityPlayer);

  const ended = (!!next.winner && !state.winner) || (!!next.aborted && !state.aborted);
  // An ended game has no open final-blow window (a concede or an abandon claim in one).
  if (ended && next.finalBlow) next = { ...next, finalBlow: undefined };

  next = withDeadline(state, next, actor, action.t, pendingBefore, ctx);
  return { ok: true, state: next, events: eventsFor(state, next, action.t, pendingBefore, ended) };
}

function isPlayableState(state: unknown): state is GameState {
  if (!isObject(state)) return false;
  const s = state as Partial<GameState>;
  return typeof s.player1 === 'string' && typeof s.player2 === 'string' && s.player1 !== s.player2
    && isObject(s.p1State) && isObject(s.p2State) && Array.isArray(s.stack) && Array.isArray(s.log);
}

const seqOf = (state: GameState) => (typeof state.seq === 'number' && Number.isFinite(state.seq) ? state.seq : 0);

/**
 * Online only: the claim that brings an idle player to `cfg.afkLimit` timeouts makes the
 * other player the winner. Not while a final-blow window is open: the window decides,
 * also one that the claimed timeout's default just opened.
 */
function afkForfeit(state: GameState, pendingBefore: Pending | null, ctx: ApplyCtx): GameState {
  if (!ctx.online || !pendingBefore || state.winner || state.aborted || finalBlowStriker(state)) return state;
  if (!PENDING_RULES[pendingBefore.kind].countsTowardAfk) return state;
  const limit = gameConfig(state).afkLimit;
  if (!(limit > 0)) return state;
  const idle = pendingBefore.actors.find(uid => (state.timeouts?.[uid] ?? 0) >= limit);
  return idle === undefined ? state : { ...state, winner: opponentOf(state, idle), endReason: 'afk' };
}

/**
 * Recompute the deadline only when the pending kind or actors changed, or the
 * pending actor acted (a claimed timeout counts: the default acted for them).
 * Otherwise the running deadline stands, so the other player's any-time actions
 * cannot extend it. Null once the game is over.
 */
function withDeadline(
  prev: GameState, next: GameState, actor: Uid, t: ActionType, pendingBefore: Pending | null, ctx: ApplyCtx,
): GameState {
  const pendingAfter = getPending(next);
  if (!pendingAfter) return next.deadline == null ? next : { ...next, deadline: null };
  const pendingActed = t === 'claimTimeout' || (pendingBefore?.actors.includes(actor) ?? false);
  if (!pendingActed && deadlineMatches(prev.deadline, pendingAfter)) {
    return next.deadline === prev.deadline ? next : { ...next, deadline: prev.deadline };
  }
  return { ...next, deadline: computeDeadline(next, ctx) };
}

/**
 * The lines appended to a log capped at 50 (old lines drop off the front): the
 * shortest tail of the new log after the longest suffix of the old log that
 * starts it.
 */
export function appendedLogLines(before: readonly string[], after: readonly string[]): string[] {
  for (let dropped = 0; dropped <= before.length; dropped++) {
    const kept = before.length - dropped;
    if (kept > after.length) continue;
    let match = true;
    for (let i = 0; i < kept && match; i++) match = before[dropped + i] === after[i];
    if (match) return after.slice(kept);
  }
  return [...after];
}

/** Events in a fixed order: log, popup, timeout, gameOver. */
function eventsFor(
  prev: GameState, next: GameState, t: ActionType, pendingBefore: Pending | null, ended: boolean,
): GameEvent[] {
  const events: GameEvent[] = [];
  const lines = appendedLogLines(prev.log ?? [], next.log ?? []);
  if (lines.length > 0) events.push({ k: 'log', lines });
  for (const message of ritualMessages(next)) events.push({ k: 'popup', message });
  if (t === 'claimTimeout' && pendingBefore) {
    for (const uid of pendingBefore.actors) events.push({ k: 'timeout', uid, kind: pendingBefore.kind });
  }
  if (ended) events.push({ k: 'gameOver', winner: next.winner ?? null, why: next.endReason ?? '' });
  return events;
}
