// Whom the game waits for, and for what. Pure functions of the state: both peers of an online
// match, and a replay, get the same. By when they have to answer: game/clock.ts.
import type { GameDeadline, GameState, PendingKind } from '../types';
import type { Uid } from './actions/types';

/** The players the game is waiting on, and what kind of wait it is. */
export interface Pending {
  kind: PendingKind;
  actors: Uid[];
}

/**
 * What the game does for a player who lets a wait run out lives in `actions/turn.ts` (claimTimeout).
 *
 * | kind         | actors                       | default on timeout            |
 * |--------------|------------------------------|-------------------------------|
 * | pregame      | players without an Ancient   | abort, no contest             |
 * | discard      | the pending-discard owner    | discard the last card in hand |
 * | recycle      | the Cavern's player          | the last card of that hand    |
 * | newAncient   | whoever chooses a new Ancient| keep the one they have, if any|
 * | finalBlow    | the striker (empty stack)    | pass: decline the final blow  |
 * | stack        | priority holder              | log + pass                    |
 * | damageChoice | turn player                  | additive                      |
 * | blocks       | defender                     | finishBlocks                  |
 * | predamage    | priority holder              | pass                          |
 * | respond      | priority holder              | pass                          |
 * | early        | turn player (only Willow's)  | advance                       |
 * | main         | turn player (their plays     | advancePhase                  |
 * |              | and attackers)               |                               |
 *
 * Each counts as a deadline that the player missed (`state.timeouts`), but for the choice of the Ancients and
 * for a step that nobody decides.
 */
export const isMissed = (kind: PendingKind): boolean => kind !== 'pregame' && kind !== 'early';

/** How long a game against Willow waits: for an answer, and for the choice of an Ancient. Online there are clocks (game/clock.ts). */
export const WILLOW_TIMERS = { answer: 30_000, pregame: 60_000 } as const;
/** How long replenish, in which nobody decides anything, and a draw step that passes by itself stay on the screen against Willow. Online a turn begins with the draw. */
export const EARLY_AUTO_MS = 1_000;

/** How long a wait of this kind lasts where no clock runs: against Willow, and before both Ancients are chosen. */
export const timerFor = (state: GameState, kind: PendingKind): number =>
  kind === 'pregame' ? state.cfg?.pregameMs ?? WILLOW_TIMERS.pregame : WILLOW_TIMERS.answer;

/** The other player. */
export function opponentOf(state: GameState, uid: Uid): Uid {
  return state.player1 === uid ? state.player2 : state.player1;
}

/** True once both Ancients have been chosen (the flag stays set if one is later sacrificed). */
export function isStarted(state: GameState): boolean {
  return state.started === true || (!!state.p1State?.ancient && !!state.p2State?.ancient);
}

/**
 * The choice that a player owes before they may do anything else, wherever the game stands: a card of their
 * hand to discard (an Ancient and two landscapes were given up for three cards), one of the opponent's hand to
 * recycle (Cavern of the See), or a new Ancient (a Grow resolved, or a Cancel was exiled for it). Where both players
 * have a new Ancient to choose, the turn player is first. Only one that names a player counts, and no new Ancient in
 * a final-blow window: that ends the game.
 */
export function owedChoice(state: GameState): { kind: 'discard' | 'recycle' | 'newAncient'; uid: Uid } | null {
  const { pendingDiscard, pendingRecycle, player1, player2, p1State, p2State, currentTurn } = state;
  const owed = pendingDiscard && pendingDiscard.n > 0 ? { kind: 'discard', uid: pendingDiscard.uid } as const
    : pendingRecycle ? { kind: 'recycle', uid: pendingRecycle.uid } as const : null;
  if (owed && (owed.uid === player1 || owed.uid === player2)) return owed;
  if (finalBlowStriker(state) !== null) return null;
  const choosing = [player1, player2].filter(uid => (uid === player1 ? p1State : p2State)?.needsNewAncient);
  if (choosing.length === 0) return null;
  return { kind: 'newAncient', uid: choosing.includes(currentTurn) ? currentTurn : choosing[0] };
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

/** True when `deadline` was set for exactly this pending kind and set of actors. */
export function deadlineMatches(deadline: GameDeadline | null | undefined, pending: Pending | null): boolean {
  if (!deadline || !pending) return false;
  if (deadline.kind !== pending.kind) return false;
  const a = deadline.actors;
  if (!Array.isArray(a) || a.length !== pending.actors.length) return false;
  return a.every((uid, i) => uid === pending.actors[i]);
}
