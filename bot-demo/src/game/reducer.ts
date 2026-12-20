// The one entry point for changing a game: applyAction(state, actor, raw, ctx).
// Both peers of an online match run it on every action, so it is pure: it never
// throws, never mutates its inputs, and reads nothing but its arguments.
// Design D3 §2.5. Owner during Phase 0: `reduce-a`.
import type { GameState } from '../types';
import { CARD_DEFS, WIN_CONDITION_FOI_SAC, WIN_CONDITION_LANDSCAPES } from './constants';
import type { GameEvent } from './events';
import { finalBlowRefusal } from './finalBlow';
import {
  computeDeadline, deadlineMatches, discardOwedBy, finalBlowStriker, gameConfig, getPending, isStarted, opponentOf,
  PENDING_RULES, type Pending,
} from './pending';
import { claimTimeoutVia, turnHandlers, type Dispatch } from './actions/turn';
import { HANDLERS } from './actions/registry';
import { parseAction } from './actions/parse';
import {
  ACTION_FAMILIES,
  type ActionType, type ApplyCtx, type ApplyResult, type HandlerResult, type HandlerTable, type Uid,
} from './actions/types';

export type Reducer = (state: GameState, actor: Uid, raw: unknown, ctx: ApplyCtx) => ApplyResult;

const KNOWN_ACTIONS: ReadonlySet<string> = new Set(Object.values(ACTION_FAMILIES).flat());
/** Before both Ancients are chosen (D3 §2.5 step 2). */
const BEFORE_START: ReadonlySet<ActionType> = new Set<ActionType>(['selectAncient', 'concede', 'claimTimeout']);
/**
 * A player who owes a discard may do only these. claimAbandon goes wherever
 * concede does: the rules let a present player claim an abandoned match while
 * it owes a discard too (CONTRACT.md §7).
 */
const WHILE_DISCARDING: ReadonlySet<ActionType> = new Set<ActionType>(['discard', 'concede', 'claimTimeout', 'claimAbandon']);
/**
 * Online, once both Ancients are chosen, only the pending player acts, except
 * with these (CONTRACT.md §8.1, the rules' exceptions of §4.7). Each keeps its
 * own gate.
 */
const ANY_TURN_ONLINE: ReadonlySet<ActionType> = new Set<ActionType>(['concede', 'claimTimeout', 'claimAbandon']);
/** Every other action is voluntary and resets the actor's consecutive-timeout count. */
const NOT_VOLUNTARY: ReadonlySet<ActionType> = new Set<ActionType>(['claimTimeout', 'claimAbandon']);

const fail = (reason: string): ApplyResult => ({ ok: false, reason });

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

const isIllegal = (r: unknown): r is { illegal: string } =>
  isObject(r) && typeof r.illegal === 'string';

function handlerFor(table: HandlerTable, t: string): Dispatch | undefined {
  if (!Object.prototype.hasOwnProperty.call(table, t)) return undefined;
  const handler = (table as Record<string, unknown>)[t];
  return typeof handler === 'function' ? (handler as Dispatch) : undefined;
}

/**
 * claimTimeout applies another action as the idle player's default. When the
 * table carries the standard claimTimeout, bind it to this same table so the
 * default runs through the handlers this reducer runs on (all families in
 * production; the fakes in a test registry).
 */
function bindTimeoutDispatch(table: HandlerTable): HandlerTable {
  if (table.claimTimeout !== turnHandlers.claimTimeout) return table;
  const bound: HandlerTable = { ...table };
  bound.claimTimeout = claimTimeoutVia((state, actor, action, ctx) => {
    const handler = handlerFor(bound, action.t);
    return handler ? handler(state, actor, action, ctx) : { illegal: `no handler for ${action.t}` };
  });
  return bound;
}

/** A reducer over any handler table built with `buildRegistry` (tests use fake families). */
export function createReducer(table: HandlerTable): Reducer {
  const bound = bindTimeoutDispatch(table);
  return (state, actor, raw, ctx) => {
    try {
      return reduce(bound, state, actor, raw, ctx);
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
  if (!KNOWN_ACTIONS.has(action.t)) return fail('unknown action');

  // 2. Common gates.
  if (typeof actor !== 'string' || (actor !== state.player1 && actor !== state.player2)) {
    return fail('not a player in this game');
  }
  if (state.winner) return fail('the game is over');
  if (state.aborted) return fail('the game was aborted');
  if (!isStarted(state) && !BEFORE_START.has(action.t)) return fail('both Ancients must be chosen first');
  if (discardOwedBy(state) === actor && !WHILE_DISCARDING.has(action.t)) return fail('discard a card first');
  // A final-blow window, in both modes (zero-WP plan R1): the striker may only strike
  // or pass, and the opponent only race once the striker has passed it priority.
  const windowRefusal = finalBlowRefusal(state, actor, action);
  if (windowRefusal) return fail(windowRefusal);

  // 3 + 4. The family's gate and the engine operation.
  const handler = handlerFor(table, action.t);
  if (!handler) return fail(`no handler for ${action.t}`);
  const pendingBefore = getPending(state);
  // Clear the old popup first, so a popup present afterwards was raised by this action.
  const input: GameState = state.pendingRitualPopup !== undefined
    ? { ...state, pendingRitualPopup: undefined }
    : state;
  const out: HandlerResult = handler(input, actor, action, ctx);
  if (isIllegal(out)) return fail(out.illegal);
  if (!isObject(out)) return fail(`${action.t} produced no state`);
  if (out === input || out === state) return fail(`${action.t} changed nothing`);
  // Online turn ownership: the pending player is head.toAct, the only player the
  // rules let move. Checked after the family's gate, so a move that is illegal
  // anyway keeps its family's reason; what it refuses are the actions local play
  // allows at any time (sacrifices, the ritual zone, Grow's reselect).
  if (ctx.online && isStarted(state) && !ANY_TURN_ONLINE.has(action.t) && pendingBefore?.actors[0] !== actor) {
    return fail('it is not your turn');
  }

  // 5. Post-processing.
  let next: GameState = { ...out, seq: seqOf(state) + 1 };
  if (next.started !== true && isStarted(next)) next = { ...next, started: true };
  if (!NOT_VOLUNTARY.has(action.t) && (next.timeouts?.[actor] ?? 0) !== 0) {
    next = { ...next, timeouts: { ...next.timeouts, [actor]: 0 } };
  }
  if (action.t === 'claimTimeout') next = afkForfeit(next, pendingBefore, ctx);

  const ended = (!!next.winner && !state.winner) || (!!next.aborted && !state.aborted);
  if (ended && !next.endReason) next = { ...next, endReason: endReasonFor(next, action.t) };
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
 * other player the winner. Not while a final-blow window is open (zero-WP plan R4): the
 * window decides, also one that the claimed timeout's default just opened.
 */
function afkForfeit(state: GameState, pendingBefore: Pending | null, ctx: ApplyCtx): GameState {
  if (!ctx.online || !pendingBefore || state.winner || state.aborted || finalBlowStriker(state)) return state;
  if (!PENDING_RULES[pendingBefore.kind].countsTowardAfk) return state;
  const limit = gameConfig(state, true).afkLimit;
  if (!(limit > 0)) return state;
  const idle = pendingBefore.actors.find(uid => (state.timeouts?.[uid] ?? 0) >= limit);
  return idle === undefined ? state : { ...state, winner: opponentOf(state, idle), endReason: 'afk' };
}

/** Why the game just ended, when the handler did not say. */
function endReasonFor(state: GameState, t: ActionType): string {
  if (state.aborted) return state.aborted.why || 'aborted';
  if (t === 'concede') return 'concede';
  if (t === 'claimAbandon') return 'abandon';
  return engineEndReason(state);
}

/**
 * Which of the engine's win conditions (engine.ts, the win check) the winner met:
 * 'finalBlow' (both at 0 WP), 'landscapes', 'life' (the loser's WP ran out) or
 * 'imagination' (five Field of Imagination uses). 'win' if none matches. The
 * engine's own decisions set their reason with the winner (engine.ts judge and
 * decideFinalBlow), so this guess from the final state is only the fallback for a
 * winner set without one: a completed win may leave a payer at 0 WP over the cards it
 * left on the stack, and the striker of a final-blow window may have harvested back
 * above 0.
 */
export function engineEndReason(state: GameState): string {
  const winner = state.winner;
  if (!winner) return 'win';
  if (state.p1State.willPower <= 0 && state.p2State.willPower <= 0) return 'finalBlow';
  const winnerIsP1 = winner === state.player1;
  const winnerPs = winnerIsP1 ? state.p1State : state.p2State;
  const loserPs = winnerIsP1 ? state.p2State : state.p1State;
  const landscapes = winnerPs.battlefield.filter(c => CARD_DEFS[c.defId]?.type === 'landscape').length;
  if (landscapes >= WIN_CONDITION_LANDSCAPES) return 'landscapes';
  if (loserPs.willPower <= 0) return 'life';
  const foiUses = winnerIsP1 ? state.p1FieldOfImaginationSacCount : state.p2FieldOfImaginationSacCount;
  if (foiUses >= WIN_CONDITION_FOI_SAC) return 'imagination';
  return 'win';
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
  if (next.pendingRitualPopup) events.push({ k: 'popup', message: next.pendingRitualPopup });
  if (t === 'claimTimeout' && pendingBefore) {
    for (const uid of pendingBefore.actors) events.push({ k: 'timeout', uid, kind: pendingBefore.kind });
  }
  if (ended) events.push({ k: 'gameOver', winner: next.winner ?? null, why: next.endReason ?? '' });
  return events;
}
