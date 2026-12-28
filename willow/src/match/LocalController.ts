// A local game on this device: the viewer against Willow.
//
// Every move, the viewer's and Willow's, goes through the reducer
// (`applyAction(state, actor, action, {now, online: false})`). Moves apply at
// once: `actNow` updates the state and notifies every listener before it
// returns. Willow and the clock are local/WillowDriver.ts: she sits down when a
// screen shows the game (startWillow), hears of every move, and leaves with
// this controller.
import type { GameState } from '../types';
import type { GameAction, Uid } from '../game/actions/types';
import { applyAction } from '../game/reducer';
import type { ActResult, MatchController, MatchListener, MatchUpdate } from './MatchController';
import type { GameClock } from './local/clock';
import { Thinker } from './local/thinker';
import { WillowDriver, type WillowLessons, type WillowOptions } from './local/WillowDriver';
import type { WillowLevel } from './local/willowLevel';

export interface LocalControllerOptions {
  /** Clock for `ApplyCtx.now` and `now()`. Default: Date.now. */
  now?: () => number;
  /** What Willow has learned from the player, while learning is on: her driver plays it (local/learning.ts). */
  willow?: WillowLessons;
  /** How strong she plays (local/willowLevel.ts). Without it as she always has, and the player isn't asked. */
  level?: WillowLevel;
}

export class LocalController implements MatchController {
  readonly kind = 'local' as const;
  readonly viewerUid: Uid;
  private current: GameState;
  private readonly clock: () => number;
  private readonly listeners = new Set<MatchListener>();
  /** Willow's side of the game and its clock, once a screen shows it (startWillow). */
  private driver: WillowDriver | null = null;
  private readonly lessons: WillowLessons | undefined;
  /** How strong Willow plays; the player may change it while they choose their Ancient. Null: normal, with no choice (a placement game). */
  level: WillowLevel | null;
  private readonly thinker = new Thinker();
  private disposed = false;

  /**
   * `initial` is the game to play (a fresh `createInitialGameState` for a
   * Willow game); `viewerUid` is the human's seat. Willow plays the other seat
   * through `actNow(action, willowUid)`.
   */
  constructor(initial: GameState, viewerUid: Uid, opts: LocalControllerOptions = {}) {
    if (viewerUid !== initial.player1 && viewerUid !== initial.player2) {
      throw new Error(`LocalController: ${viewerUid} is not a player of this game`);
    }
    this.current = initial;
    this.viewerUid = viewerUid;
    this.clock = opts.now ?? (() => Date.now());
    this.lessons = opts.willow;
    this.level = opts.level ?? null;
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
    this.driver?.next(); // before anybody draws: the countdown is hers
    this.notify({ state: result.state, events: result.events, move: { by, action } });
    return result;
  }

  /** Willow takes the other seat, on the clock of the screen that shows the game. A game has one driver: the one before leaves. */
  startWillow(clock: GameClock, onAutoPass?: WillowOptions['onAutoPass']): WillowDriver {
    this.driver?.dispose();
    this.driver = new WillowDriver(this, clock, { lessons: this.lessons, onAutoPass, thinker: () => (this.level === 'strong' ? this.thinker : null) });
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
