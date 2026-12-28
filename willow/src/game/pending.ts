// Who must act next, by when, and what a claimed timeout does. Pure functions of the
// state (and the clock passed in), so both peers compute the same deadlines.
import type { GameConfig, GameDeadline, GameState, PendingKind } from '../types';
import type { ApplyCtx, Uid } from './actions/types';

/** The players the game is waiting on, and what kind of wait it is. */
export interface Pending {
  kind: PendingKind;
  actors: Uid[];
}

export type TimerName = keyof GameConfig['timers'];

export interface PendingRule {
  /** The `cfg.timers` entry that bounds this wait. */
  timer: TimerName;
  /** Whether a claimed timeout of this kind adds to the idle player's AFK count. */
  countsTowardAfk: boolean;
}

/**
 * The default each kind applies when its timeout is
 * claimed lives in `actions/turn.ts` (claimTimeout). For a kind that counts toward AFK,
 * `timeoutCountsTowardAfk` decides each timeout: the turn window makes one exception.
 *
 * | kind         | actors                       | default on timeout            | AFK     |
 * |--------------|------------------------------|-------------------------------|---------|
 * | pregame      | players without an Ancient   | abort, no contest             | no      |
 * | discard      | the pending-discard owner    | discard the last card in hand | yes     |
 * | recycle      | the Cavern's player          | the last card of that hand    | yes     |
 * | finalBlow    | the striker (empty stack)    | pass: decline the final blow  | yes     |
 * | stack        | priority holder              | log + pass                    | yes     |
 * | damageChoice | turn player                  | additive                      | yes     |
 * | blocks       | defender                     | finishBlocks                  | yes     |
 * | predamage    | priority holder              | pass                          | yes     |
 * | respond      | priority holder              | pass                          | yes     |
 * | early        | turn player (only Willow's)  | advance                       | neutral |
 * | main         | turn player (their plays     | advancePhase                  | yes     |
 * |              | and attackers)               |                               |         |
 */
export const PENDING_RULES: Readonly<Record<PendingKind, PendingRule>> = {
  pregame: { timer: 'pregame', countsTowardAfk: false },
  discard: { timer: 'priority', countsTowardAfk: true },
  recycle: { timer: 'priority', countsTowardAfk: true },
  // Its default ends the game, so the AFK count never decides anything.
  finalBlow: { timer: 'priority', countsTowardAfk: true },
  stack: { timer: 'priority', countsTowardAfk: true },
  damageChoice: { timer: 'priority', countsTowardAfk: true },
  blocks: { timer: 'blocks', countsTowardAfk: true },
  predamage: { timer: 'priority', countsTowardAfk: true },
  respond: { timer: 'priority', countsTowardAfk: true },
  early: { timer: 'priority', countsTowardAfk: false },
  main: { timer: 'priority', countsTowardAfk: true },
};

/** The clocks of a game against Willow. An online game names its own (`state.cfg`, from the limits of the database's rules). */
export const WILLOW_TIMERS: Readonly<GameConfig['timers']> = {
  priority: 30_000,
  blocks: 30_000,
  pregame: 60_000,
};
/** How long replenish, in which nobody decides anything, and a draw step that passes by itself stay on the screen against Willow. Online a turn begins with the draw. */
export const EARLY_AUTO_MS = 1_000;

/** What a game goes by: its config. A game against Willow has none: no limit on timeouts, no turn window. */
export function gameConfig(state: GameState): Pick<GameConfig, 'afkLimit' | 'timers' | 'windowMs' | 'windowShownMs'> {
  return state.cfg ?? { afkLimit: 0, timers: WILLOW_TIMERS };
}

/** The two lengths of the turn window. */
export interface TurnWindow {
  /** When the waiting player may claim a timeout by it: the rules' length. */
  readonly ms: number;
  /** As the players see it, and when the pending player's own client claims. */
  readonly shownMs: number;
}

/**
 * The turn window of a game, or null when it has none: local games, and any game
 * whose config does not name both lengths. The window starts when the game starts
 * to wait for a player and ends when it waits for the other one (CONTRACT.md §6.8);
 * the deadline carries its start (`windowAt`).
 */
export function turnWindow(state: GameState, online: boolean): TurnWindow | null {
  if (!online) return null;
  const { windowMs, windowShownMs } = gameConfig(state);
  return windowMs === undefined || windowShownMs === undefined ? null : { ms: windowMs, shownMs: windowShownMs };
}

/** The other player. */
export function opponentOf(state: GameState, uid: Uid): Uid {
  return state.player1 === uid ? state.player2 : state.player1;
}

/** True once both Ancients have been chosen (the flag stays set if one is later sacrificed). */
export function isStarted(state: GameState): boolean {
  return state.started === true || (!!state.p1State?.ancient && !!state.p2State?.ancient);
}

/**
 * The choice of a card that a player owes before they may do anything else: one of their hand to
 * discard (an Ancient and two landscapes were given up for three cards), or one of the opponent's
 * hand to recycle (Cavern of the See). Only one that names a player counts.
 */
export function owedChoice(state: GameState): { kind: 'discard' | 'recycle'; uid: Uid } | null {
  const { pendingDiscard, pendingRecycle } = state;
  const owed = pendingDiscard && pendingDiscard.n > 0 ? { kind: 'discard', uid: pendingDiscard.uid } as const
    : pendingRecycle ? { kind: 'recycle', uid: pendingRecycle.uid } as const : null;
  return owed && (owed.uid === state.player1 || owed.uid === state.player2) ? owed : null;
}

/**
 * The striker of an open final-blow window (`state.finalBlow`, see game/finalBlow.ts),
 * if any. Only a window that names one of the players counts.
 */
export function finalBlowStriker(state: GameState): Uid | null {
  const uid = state.finalBlow?.uid;
  return uid === state.player1 || uid === state.player2 ? uid : null;
}

/**
 * Who the game is waiting on. Null once the game is over or aborted.
 *
 * Precedence: pregame, then a choice that is owed, then an open final-blow window on
 * an empty stack (its striker decides), then the stack (it must resolve before
 * anything else; with a window open it names the priority holder too), then the
 * damage choice, the blocks step, the pre-damage window, a non-turn player holding
 * priority on an empty stack, the mechanical replenish step, a step in which the turn
 * player too only answers (the draw, the end, and those of a combat), and otherwise what
 * they decide: their plays and their attackers.
 */
export function getPending(state: GameState): Pending | null {
  if (state.winner || state.aborted) return null;
  if (!isStarted(state)) {
    const actors = [state.player1, state.player2].filter(
      uid => !(uid === state.player1 ? state.p1State : state.p2State)?.ancient,
    );
    return actors.length > 0 ? { kind: 'pregame', actors } : null;
  }
  const owed = owedChoice(state);
  if (owed) return { kind: owed.kind, actors: [owed.uid] };
  const striker = finalBlowStriker(state);
  if (striker && (state.stack?.length ?? 0) === 0) return { kind: 'finalBlow', actors: [striker] };
  if ((state.stack?.length ?? 0) > 0) return { kind: 'stack', actors: [state.priorityPlayer] };
  if (state.pendingDamageChoice) return { kind: 'damageChoice', actors: [state.currentTurn] };
  if (state.phase === 'combat' && state.combatStep === 'blocks') {
    return { kind: 'blocks', actors: [opponentOf(state, state.currentTurn)] };
  }
  if (state.phase === 'combat' && state.combatStep === 'pre-damage') {
    return { kind: 'predamage', actors: [state.priorityPlayer] };
  }
  if (state.priorityPlayer !== state.currentTurn) return { kind: 'respond', actors: [state.priorityPlayer] };
  if (state.phase === 'replenish') return { kind: 'early', actors: [state.currentTurn] };
  const answers = state.phase === 'draw' || state.phase === 'end' || (state.phase === 'combat' && state.combatStep !== 'attackers');
  return { kind: answers ? 'respond' : 'main', actors: [state.currentTurn] };
}

/** How long a wait of this kind lasts under the state's config. */
export function timerFor(state: GameState, kind: PendingKind): number {
  return gameConfig(state).timers[PENDING_RULES[kind].timer];
}

/**
 * The deadline of a wait that begins at `ctx.now`, for whoever is pending now. Null
 * when nothing is pending.
 *
 * In a game with a turn window it ends at the shown end of the pending player's
 * window when that comes first. `state.deadline`, the deadline that ran until now,
 * says when that window started: it goes on while the game waits for the same
 * player, and a new one starts at `ctx.now` when the wait passes to the other.
 * Nobody has a window before both Ancients are chosen.
 *
 * `acted` goes on with the window. What ended the last wait was an action of the
 * player, unless `timedOut` has marked it as a claimed timeout.
 */
export function computeDeadline(state: GameState, ctx: Pick<ApplyCtx, 'now' | 'online'>): GameDeadline | null {
  const pending = getPending(state);
  if (!pending) return null;
  const { kind } = pending;
  const actors = [...pending.actors];
  const turnEnd = ctx.now + timerFor(state, kind);
  const window = kind === 'pregame' ? null : turnWindow(state, ctx.online);
  if (!window) return { actors, kind, at: turnEnd };
  const running = runningWindow(state.deadline, actors[0]);
  const windowAt = running?.windowAt ?? ctx.now;
  return {
    actors, kind, at: Math.min(turnEnd, windowAt + window.shownMs), since: ctx.now, windowAt,
    ...(running?.acted ? { acted: true } : {}),
  };
}

/** `uid`'s window that goes on after `deadline`, if that was a wait for `uid` alone. */
function runningWindow(deadline: GameDeadline | null | undefined, uid: Uid): { windowAt: number; acted: boolean } | null {
  if (!deadline || !Array.isArray(deadline.actors) || deadline.actors.length !== 1 || deadline.actors[0] !== uid) return null;
  if (typeof deadline.windowAt !== 'number' || !Number.isFinite(deadline.windowAt)) return null;
  return { windowAt: deadline.windowAt, acted: deadline.acted ?? true };
}

/**
 * `state` after a claimed timeout, for the deadline that follows: the idle player did not
 * act, so a window that goes on is acted in only if it was before.
 */
export function timedOut(state: GameState): GameState {
  const d = state.deadline;
  return !d || d.windowAt === undefined ? state : { ...state, deadline: { ...d, acted: d.acted ?? false } };
}

/**
 * Whether the turn window cuts the running wait short: `state.deadline` ends with
 * the window, before the player has had the kind's whole turn time.
 */
export function endsByWindow(state: GameState, online: boolean): boolean {
  const d = state.deadline;
  if (!online || !d || typeof d.since !== 'number') return false;
  return d.at < d.since + timerFor(state, d.kind);
}

/**
 * Whether a timeout claimed on the running wait counts toward AFK: the kind
 * counts, and the player had the kind's whole turn time or has done nothing since
 * their window began. Only a player who has acted in it is slow and not away: for
 * them a timeout that only the window allows is free (CONTRACT.md §6.8).
 *
 * Who claims, and when, takes no part. The window and the turn time have the same
 * grace for the waiting player, so whichever ends first does so for both claims.
 * And a claim's writer signs the new state before the server stamps the claim's
 * time: a count that hung on that time would differ between the two clients
 * whenever their clocks disagree near the line.
 */
export function timeoutCountsTowardAfk(state: GameState, pending: Pending, online: boolean): boolean {
  if (!PENDING_RULES[pending.kind].countsTowardAfk) return false;
  return !deadlineMatches(state.deadline, pending) || !endsByWindow(state, online) || state.deadline?.acted !== true;
}

/** True when `deadline` was set for exactly this pending kind and set of actors. */
export function deadlineMatches(deadline: GameDeadline | null | undefined, pending: Pending | null): boolean {
  if (!deadline || !pending) return false;
  if (deadline.kind !== pending.kind) return false;
  const a = deadline.actors;
  if (!Array.isArray(a) || a.length !== pending.actors.length) return false;
  return a.every((uid, i) => uid === pending.actors[i]);
}
