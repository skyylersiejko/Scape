// A local game on this device: the viewer against Willow. Owner during Phase 0: `seam`.
//
// Every move, the viewer's and Willow's, goes through the reducer
// (`applyAction(state, actor, action, {now, online: false})`), whose local
// gates mirror master's screen paths, bot paths included. Moves apply
// synchronously: `actNow` updates the state and notifies every listener before
// it returns, which is what keeps Willow's timing and decisions exactly as
// before the seam. Willow's driver and the local clocks are in
// local/WillowDriver.ts: this controller starts them when a screen shows the game
// (startWillow), stops them with the move that ends it, and disposes them with
// itself (D3 §3.4 S3d).
import type { GameState } from '../types';
import type { GameAction, Uid } from '../game/actions/types';
import { applyAction } from '../game/reducer';
import type { ActResult, MatchController, MatchListener, MatchUpdate } from './MatchController';
import type { GameClock } from './local/clock';
import { WillowDriver } from './local/WillowDriver';
import type { WillowUi } from './local/WillowDriver';

export interface LocalBotControllerOptions {
  /** Clock for `ApplyCtx.now` and `now()`. Default: Date.now. */
  now?: () => number;
}

export class LocalBotController implements MatchController {
  readonly kind = 'local' as const;
  readonly viewerUid: Uid;
  private current: GameState;
  private readonly clock: () => number;
  private readonly listeners = new Set<MatchListener>();
  /** Willow's side of the game and its clocks, once a screen shows it (startWillow). */
  private driver: WillowDriver | null = null;
  private disposed = false;

  /**
   * `initial` is the game to play (a fresh `createInitialGameState` for a
   * Willow game); `viewerUid` is the human's seat. Willow plays the other seat
   * through `actNow(action, willowUid)`.
   */
  constructor(initial: GameState, viewerUid: Uid, opts: LocalBotControllerOptions = {}) {
    if (viewerUid !== initial.player1 && viewerUid !== initial.player2) {
      throw new Error(`LocalBotController: ${viewerUid} is not a player of this game`);
    }
    this.current = initial;
    this.viewerUid = viewerUid;
    this.clock = opts.now ?? (() => Date.now());
  }

  get state(): GameState {
    return this.current;
  }

  now(): number {
    return this.clock();
  }

  act(action: GameAction): Promise<ActResult> {
    return Promise.resolve(this.actNow(action, this.viewerUid));
  }

  /**
   * Apply one move synchronously, for either seat: the viewer, or Willow moving
   * as its own player. On success the new state is stored and every listener is
   * notified before this returns; a refusal changes nothing and notifies no one.
   */
  actNow(action: GameAction, by: Uid = this.viewerUid): ActResult {
    if (this.disposed) return { ok: false, reason: 'the match is closed' };
    const result = applyAction(this.current, by, action, { now: this.clock(), online: false });
    if (!result.ok) return result;
    this.current = result.state;
    if (result.state.winner || result.state.aborted) this.driver?.stop();
    this.notify({ state: result.state, events: result.events, move: { by, action } });
    return result;
  }

  /**
   * Willow takes the other seat of the game that the screen behind `ui` shows, on that
   * screen's clock. Her driver starts here, stops with the move that ends the game, and
   * ends with this controller. A game has one driver: starting again disposes the one
   * before.
   */
  startWillow(ui: WillowUi, clock: GameClock): WillowDriver {
    this.driver?.dispose();
    this.driver = new WillowDriver(this, ui, clock);
    this.driver.start();
    return this.driver;
  }

  subscribe(listener: MatchListener): () => void {
    if (this.disposed) return () => {};
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  dispose(): void {
    this.disposed = true;
    this.listeners.clear();
    this.driver?.dispose();
  }

  /** Every listener hears every update; the first error is rethrown afterwards. */
  private notify(update: MatchUpdate): void {
    let failure: { error: unknown } | null = null;
    for (const listener of [...this.listeners]) {
      try {
        listener(update);
      } catch (error) {
        failure ??= { error };
      }
    }
    if (failure) throw failure.error;
  }
}
