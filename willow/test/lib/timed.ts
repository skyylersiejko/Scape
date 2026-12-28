// An online game whose clocks stand as a test wants them (not a test file itself).
import { computeDeadline } from '../../src/game/clock';
import type { Uid } from '../../src/game/actions/types';
import { LIMITS, onlineGameConfig, type Limits } from '../../src/net/contract';
import type { GameState, PlayerClock } from '../../src/types';

/** Where a player's clocks stand, in seconds: what is left of the turn clock (below 0: that much into an extra time) and of the
 *  game clock, the extra times, and how long the game has asked them without an answer. */
export interface Stand {
  readonly turn: number;
  readonly game: number;
  readonly extra?: number;
  readonly idle?: number;
}

/** `state`, a game that has begun, as an online one with the clocks of `stands`, which asks its player from `now` on. The turn clock runs after the delay. */
export function timed(state: GameState, now: number, stands: Readonly<Record<Uid, Stand>>, limits: Limits = LIMITS): GameState {
  const cfg = onlineGameConfig(limits);
  const clock = (uid: Uid): PlayerClock => {
    const { turn, game, extra = 0, idle = 0 } = stands[uid];
    const length = uid === state.currentTurn ? cfg.clock.turnMs : cfg.clock.answerMs;
    return { used: length - turn * 1000, length, rope: false, quick: 0, extra, game: cfg.clock.gameMs - game * 1000, idle: idle * 1000 };
  };
  const next: GameState = { ...state, cfg, clocks: { [state.player1]: clock(state.player1), [state.player2]: clock(state.player2) }, deadline: null };
  return { ...next, deadline: computeDeadline(next, { now, online: true }) };
}
