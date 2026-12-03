// Who must act next, by when, and what a claimed timeout does (design D3 §2.7).
// Owner during Phase 0: `reduce-a`. Pure functions of the state (and the clock
// passed in), so both peers compute the same deadlines.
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
 * Per-kind rules from D3 §2.7. The default each kind applies when its timeout is
 * claimed lives in `actions/turn.ts` (claimTimeout).
 *
 * | kind         | actors                       | default on timeout            | AFK     |
 * |--------------|------------------------------|-------------------------------|---------|
 * | pregame      | players without an Ancient   | abort, no contest             | no      |
 * | discard      | the pending-discard owner    | discard the last card in hand | yes     |
 * | finalBlow    | the striker (empty stack)    | pass: decline the final blow  | yes     |
 * | stack        | priority holder              | log + pass                    | yes     |
 * | damageChoice | turn player                  | additive                      | yes     |
 * | blocks       | defender                     | finishBlocks                  | yes     |
 * | predamage    | priority holder              | pass                          | yes     |
 * | respond      | non-turn priority holder     | hand priority back            | yes     |
 * | early        | turn player                  | advance                       | neutral |
 * | main         | turn player                  | advancePhase                  | yes     |
 */
export const PENDING_RULES: Readonly<Record<PendingKind, PendingRule>> = {
  pregame: { timer: 'pregame', countsTowardAfk: false },
  discard: { timer: 'priority', countsTowardAfk: true },
  // Its default ends the game, so the AFK count never decides anything.
  finalBlow: { timer: 'priority', countsTowardAfk: true },
  stack: { timer: 'priority', countsTowardAfk: true },
  damageChoice: { timer: 'priority', countsTowardAfk: true },
  blocks: { timer: 'blocks', countsTowardAfk: true },
  predamage: { timer: 'priority', countsTowardAfk: true },
  respond: { timer: 'priority', countsTowardAfk: true },
  early: { timer: 'early', countsTowardAfk: false },
  main: { timer: 'priority', countsTowardAfk: true },
};

/** Today's local timings (BotGameScreen.ts:20-28), plus the online-only limits. */
export const DEFAULT_TIMERS: Readonly<GameConfig['timers']> = {
  priority: 30_000,
  blocks: 30_000,
  early: 10_000,
  pregame: 60_000,
};
export const DEFAULT_AFK_LIMIT = 3;
export const DEFAULT_ABANDON_MS = 90_000;

/**
 * The rules configuration a new game should carry. Online games forfeit after
 * `afkLimit` consecutive timeouts and enforce Wasp's payment; local Willow games
 * keep master's behaviour (no AFK forfeit, the bot's free Wasp).
 */
export function defaultGameConfig(online: boolean): GameConfig {
  return {
    afkLimit: online ? DEFAULT_AFK_LIMIT : 0,
    strictWasp: online,
    timers: { ...DEFAULT_TIMERS },
    abandonMs: DEFAULT_ABANDON_MS,
  };
}

/** The state's config, with any missing field filled from the defaults. */
export function gameConfig(state: GameState, online: boolean): GameConfig {
  const base = defaultGameConfig(online);
  const cfg = state.cfg;
  if (!cfg || typeof cfg !== 'object') return base;
  const timers = { ...base.timers };
  if (cfg.timers && typeof cfg.timers === 'object') {
    for (const name of Object.keys(timers) as TimerName[]) {
      const ms = cfg.timers[name];
      if (typeof ms === 'number' && Number.isFinite(ms) && ms >= 0) timers[name] = ms;
    }
  }
  return {
    afkLimit: typeof cfg.afkLimit === 'number' && Number.isFinite(cfg.afkLimit) ? cfg.afkLimit : base.afkLimit,
    strictWasp: typeof cfg.strictWasp === 'boolean' ? cfg.strictWasp : base.strictWasp,
    timers,
    abandonMs: typeof cfg.abandonMs === 'number' && Number.isFinite(cfg.abandonMs) ? cfg.abandonMs : base.abandonMs,
  };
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
 * The player who owes a forced discard, if any. The discard family removes
 * `pendingDiscard` once the last card is discarded, so only a positive count
 * owed by one of the players counts.
 */
export function discardOwedBy(state: GameState): Uid | null {
  const owed = state.pendingDiscard;
  if (!owed || !(owed.n > 0)) return null;
  return owed.uid === state.player1 || owed.uid === state.player2 ? owed.uid : null;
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
 * Precedence: pregame, then a pending discard, then an open final-blow window on
 * an empty stack (its striker decides), then the stack (it must resolve before
 * anything else; with a window open it names the priority holder too), then the
 * damage choice, the blocks step, the pre-damage window, a non-turn player holding
 * priority on an empty stack, the mechanical replenish/draw steps, and otherwise
 * the turn player's main window.
 */
export function getPending(state: GameState): Pending | null {
  if (state.winner || state.aborted) return null;
  if (!isStarted(state)) {
    const actors = [state.player1, state.player2].filter(
      uid => !(uid === state.player1 ? state.p1State : state.p2State)?.ancient,
    );
    return actors.length > 0 ? { kind: 'pregame', actors } : null;
  }
  const owing = discardOwedBy(state);
  if (owing) return { kind: 'discard', actors: [owing] };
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
  if (state.phase === 'replenish' || state.phase === 'draw') return { kind: 'early', actors: [state.currentTurn] };
  return { kind: 'main', actors: [state.currentTurn] };
}

/** How long a wait of this kind lasts under the state's config. */
export function timerFor(state: GameState, kind: PendingKind, online: boolean): number {
  return gameConfig(state, online).timers[PENDING_RULES[kind].timer];
}

/** A fresh deadline for whoever is pending now, measured from `ctx.now`. Null when nothing is pending. */
export function computeDeadline(state: GameState, ctx: Pick<ApplyCtx, 'now' | 'online'>): GameDeadline | null {
  const pending = getPending(state);
  if (!pending) return null;
  return {
    actors: [...pending.actors],
    kind: pending.kind,
    at: ctx.now + timerFor(state, pending.kind, ctx.online),
  };
}

/** True when `deadline` was set for exactly this pending kind and set of actors. */
export function deadlineMatches(deadline: GameDeadline | null | undefined, pending: Pending | null): boolean {
  if (!deadline || !pending) return false;
  if (deadline.kind !== pending.kind) return false;
  const a = deadline.actors;
  if (!Array.isArray(a) || a.length !== pending.actors.length) return false;
  return a.every((uid, i) => uid === pending.actors[i]);
}
