// The seam between the game screen and whoever owns the match (design D3 §3.1).
// Owner during Phase 0: `seam`.
//
// The controller owns the GameState; the screen only renders it and submits
// actions. Two implementations:
//  - LocalBotController (match/LocalBotController.ts): a local game against
//    Willow. Both seats are on this device; moves apply at once, through the
//    same reducer as online play (`applyAction` with `online: false`).
//  - the online controller (Wave 3, `match-core`, match/online/*): `act()`
//    writes the move to the database, and the state advances only when the move
//    comes back, the same way the opponent's moves arrive.
//
// What a screen may rely on, and so what every implementation must do:
//  1. `state` is the latest state the controller has notified (or the initial
//     state before the first notification). Never edit it, and never act on an
//     older copy: the state carries the RNG and the card-id counter forward.
//  2. Every change, the viewer's own moves included, arrives through
//     `subscribe`, once per applied action, in seq order. `act()` never changes
//     the state by itself; a screen renders from the notifications.
//  3. `act()` resolves `{ok: false, reason}` when the move is refused (illegal,
//     stale, lost a race, network error) and nothing changed because of it. It
//     should not reject; a screen treats a rejected promise as a refusal anyway.
//  4. Notifications may arrive at any time: the opponent's moves, a catch-up
//     after a reload, a timeout the opponent claimed.
import type { GameState } from '../types';
import type { GameAction, Uid } from '../game/actions/types';
import type { GameEvent } from '../game/events';

/** What became of one submitted action. */
export type ActResult =
  | { ok: true; state: GameState; events: readonly GameEvent[] }
  | { ok: false; reason: string };

/** One change of the match, as a screen sees it. */
export interface MatchUpdate {
  /** The state after the change (also readable as `controller.state`). */
  readonly state: GameState;
  /**
   * The reducer's events for the applied action, in its order: log, popup,
   * timeout, gameOver (game/events.ts). Each seq is notified once, so a screen
   * shows each event once. Empty for a snapshot.
   */
  readonly events: readonly GameEvent[];
  /**
   * The applied move: who made it and what it was. Null when the state is a
   * snapshot rather than one move (online: the state rebuilt after a reload or
   * a catch-up; the screen redraws it without replaying per-move effects).
   */
  readonly move: { readonly by: Uid; readonly action: GameAction } | null;
  /**
   * Set when the match ended with no result (online: a void or a dispute ends a
   * casual match as "no contest", CONTRACT.md §6.6). Nothing is accepted
   * afterwards. It may arrive after a state with a winner (a dispute of the
   * claim, or a false claim, after the ending move): it overrides that result,
   * so a screen shows no contest, not Victory or Defeat.
   */
  readonly noContest?: { readonly why: string };
}

export type MatchListener = (update: MatchUpdate) => void;

export interface MatchController {
  /**
   * 'local': both seats on this device. Willow plays the other one: her driver
   * and the local clocks start with the controller's startWillow() when a screen
   * shows the game (LocalBotController.ts). 'online': the opponent is another
   * client, and nothing of Willow runs.
   */
  readonly kind: 'local' | 'online';
  /**
   * true: the controller claims every timeout itself (online: match-resilience's
   * deadline watcher); the screen never sends claimTimeout and only paints the
   * countdown.
   */
  readonly claimsTimeouts?: boolean;
  /** The player this client renders for and moves as. Online it may be player2. */
  readonly viewerUid: Uid;
  /** The current state (see 1 above). */
  readonly state: GameState;
  /**
   * The match clock in ms. Local: Date.now(). Online: server time
   * (Date.now() + .info/serverTimeOffset). `state.deadline.at` is on this
   * clock, so countdowns are `deadline.at - now()`.
   */
  now(): number;
  /**
   * Submit a move for the viewer. Local: applied at once. Online: written to the
   * database; resolves once the move has come back and been applied (it is
   * notified first), or with `{ok: false}` when it was refused. Calls may
   * overlap; the controller applies them in order (online: one in flight).
   * Online, a move that advances the step (passPriority, advancePhase,
   * endTurn, finishBlocks, chooseDamageMode, claimTimeout) applies only to the
   * state it was made for: one queued behind an earlier move resolves
   * `{ok: false}` ('the match moved on'), so a double press never acts on the
   * next step. Moves that name their cards (declareAttackers with its `on`,
   * declareBlockers, ritualAdd, ritualRemove, ...) and concede apply in order.
   */
  act(action: GameAction): Promise<ActResult>;
  /**
   * Listen to every change (2 above). Returns the unsubscribe function. The
   * current state is not replayed: read `state` first.
   */
  subscribe(listener: MatchListener): () => void;
  /** Stop: no more notifications; later `act()` calls resolve `{ok: false}`. */
  dispose(): void;
}
