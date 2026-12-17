// Willow's driver: what a local game does by itself. It waits for the player where the
// game waits for them, and runs the local clocks: the 30 s windows, the countdown, the
// pause and the phase stops. (Phase 1 moves Willow's turns, the stack and her final
// blows here too: retention.md §7.1, D3 §3.4 S3d.)
//
// The code moved out of the game screen word for word. `this.ui` is the screen, through
// the few members the driver may use (WillowUi), and `this.ctl` the controller. Two states
// follow from that, and the difference matters:
//  - `ui.gameState`: the state the screen last took in, what the player sees;
//  - `ctl.state`: the live one, ahead of it while quiet moves run.
//
// The driver never touches the DOM: the screen paints what the driver holds (the open
// wait, the countdown). Online there is no Willow and no local clock, so no driver.
import type { GameState } from '../../types';
import type { GameAction } from '../../game/actions/types';
import { finalBlowStriker } from '../../game/pending';
import type { LocalBotController } from '../LocalBotController';
import type { GameClock } from './clock';

// ── Timing ───────────────────────────────────────────────────────────────────
/** How long the player gets to act while holding priority. */
export const PLAYER_PRIORITY_MS = 30000;
/** Auto-advance delay for the mechanical replenish / draw steps. */
export const EARLY_PHASE_AUTO_MS = 1000;

/** What ended a wait for the player during a priority window. */
type PlayerWaitOutcome = 'passed' | 'acted' | 'timeout';
/**
 * Which kind of wait is in progress — drives the label on the countdown.
 * 'finalBlow': the player's own final-blow window on its empty stack (the
 * owner's 0 WP rules); its popup holds the choices, and the 30 s clock claims
 * the player's own timeout, which declines.
 */
export type PlayerWaitKind = 'stack' | 'predamage' | 'blocks' | 'finalBlow';

/**
 * How the screen takes the notification of one of its own moves (master's two
 * ways of storing a state, plus none):
 *  - 'set': like master's setState: render, then re-schedule the bot and the clocks;
 *  - 'commit': like master's commit: render only (the caller is already inside a
 *    bot or priority flow);
 *  - 'quiet': nothing; the caller renders once its chain of moves is done, as
 *    master's bot paths did with a local `gs` and one commit at the end.
 */
export type ApplyMode = 'set' | 'commit' | 'quiet';

/** What the driver may see and ask of the screen that shows its game. */
export interface WillowUi {
  /** The state the screen last took in (rendered and scheduled against). */
  readonly gameState: GameState;
  /** The player paused the game. */
  readonly gamePaused: boolean;
  /** The phase stop the game has reached; null while it runs on. */
  readonly breakpointHitPhase: string | null;
  /** Willow's turn or her blocks are running (the screen still drives them). */
  readonly botRunning: boolean;
  /** The stack loop is running (the screen still drives it). */
  readonly stackLoopRunning: boolean;
  /** The player's own move: a clock that ran out moves for them. True when it was accepted. */
  act(action: GameAction, mode?: ApplyMode): boolean;
  render(): void;
  /** Paint the countdown now, from `priorityTimerEndMs` and `priorityTimerOwner`. */
  updateTimerDisplay(): void;
  /** The player passes priority in the window they are in. */
  handlePassPriority(): void;
}

export class WillowDriver {
  private readonly ctl: LocalBotController;
  private readonly ui: WillowUi;
  private readonly clock: GameClock;
  // Set by dispose(); halts every loop so an abandoned screen stops acting.
  private destroyed = false;

  // ── Priority state ────────────────────────────────────────────────────────
  // Exactly one wait for the player can be outstanding at a time. `playerWait`
  // holds its resolver; `settlePlayerWait` is the only way it completes, so a pass,
  // a response and a timeout can never all fire against the same window.
  playerWait: {
    kind: PlayerWaitKind;
    resolve: (o: PlayerWaitOutcome) => void;
    /** Absolute deadline while the clock is running. */
    deadlineMs: number;
    /** Time banked by a pause; null while the clock is running. */
    frozenMs: number | null;
  } | null = null;
  private playerWaitTimeoutId: ReturnType<typeof setTimeout> | null = null;
  waitingOnPlayer = false;  // bot is waiting for player to pass priority

  // Player inactivity auto-pass timer
  private playerInactivityTimerId: ReturnType<typeof setTimeout> | null = null;

  // Priority countdown timer. `priorityTimerOwner` is what the clock is waiting on,
  // so the player can see whose clock is running instead of an unlabelled number.
  priorityTimerEndMs: number | null = null;
  priorityTimerOwner: 'you' | 'bot' | 'blocks' | null = null;
  private priorityCountdownInterval: ReturnType<typeof setInterval> | null = null;

  constructor(ctl: LocalBotController, ui: WillowUi, clock: GameClock) {
    this.ctl = ctl;
    this.ui = ui;
    this.clock = clock;
  }

  /** The game is closed (the screen was left): nothing acts any more, and a wait for the player is released. */
  dispose(): void {
    this.destroyed = true;
    this.settlePlayerWait('acted');
    this.clearPlayerInactivityTimer();
    this.clearPriorityCountdown();
  }

  // ── Halting (pause / phase breakpoint) ─────────────────────────────────────

  /** True while the game is deliberately stopped and nothing should act. */
  isHalted(): boolean {
    return this.destroyed || this.ui.gamePaused || this.ui.breakpointHitPhase !== null;
  }

  /**
   * Park until the game is un-halted. Pause and phase breakpoints previously stopped
   * only the player's inactivity timer, so the bot kept playing through them.
   * Returns immediately once the screen is destroyed so loops can unwind.
   */
  async awaitUnhalted(): Promise<void> {
    while (this.isHalted() && !this.destroyed && !this.ui.gameState.winner) {
      await this.clock.delay(250);
    }
  }

  // ── Waiting on the player ──────────────────────────────────────────────────

  /**
   * Hand the player a priority window and wait for them to close it. Resolves with
   * 'passed' when they pass, 'acted' when they instead respond (which opens a new
   * window for the bot), or 'timeout' when the clock runs out.
   */
  awaitPlayerWait(kind: PlayerWaitKind, timeoutMs: number): Promise<PlayerWaitOutcome> {
    // Never leave an earlier wait dangling.
    this.settlePlayerWait('acted');
    return new Promise<PlayerWaitOutcome>((resolve) => {
      this.waitingOnPlayer = true;
      this.playerWait = { kind, resolve, deadlineMs: this.clock.now() + timeoutMs, frozenMs: null };
      this.startPriorityCountdown(timeoutMs, kind === 'blocks' ? 'blocks' : 'you');
      this.playerWaitTimeoutId = this.clock.later(() => this.settlePlayerWait('timeout'), timeoutMs);
      this.ui.render();
    });
  }

  /** The single exit for a player wait — idempotent, so a late timer is harmless. */
  settlePlayerWait(outcome: PlayerWaitOutcome): void {
    const wait = this.playerWait;
    if (!wait) return;
    this.playerWait = null;
    this.clock.clearLater(this.playerWaitTimeoutId);
    this.playerWaitTimeoutId = null;
    this.clearPriorityCountdown();
    this.waitingOnPlayer = false;
    wait.resolve(outcome);
  }

  /** True when a wait of this kind is currently outstanding. */
  isWaitingFor(kind: PlayerWaitKind): boolean {
    return this.playerWait?.kind === kind;
  }

  /**
   * Freeze an open player wait. Pause used to clear only the visible countdown, so a
   * 30s window still timed out — and auto-passed — while the game sat paused.
   */
  haltPlayerWaitClock(): void {
    const wait = this.playerWait;
    if (!wait || this.playerWaitTimeoutId === null) return;
    // Bank what is left; resume re-arms with exactly that.
    wait.frozenMs = Math.max(0, wait.deadlineMs - this.clock.now());
    this.clock.clearLater(this.playerWaitTimeoutId);
    this.playerWaitTimeoutId = null;
    this.clearPriorityCountdown();
  }

  /** Restore a frozen player wait with the time it had left. */
  resumePlayerWaitClock(): void {
    const wait = this.playerWait;
    if (!wait || this.playerWaitTimeoutId !== null) return;
    // Always give at least a second back, so resuming never instantly times out.
    const remaining = Math.max(1000, wait.frozenMs ?? (wait.deadlineMs - this.clock.now()));
    wait.frozenMs = null;
    wait.deadlineMs = this.clock.now() + remaining;
    this.startPriorityCountdown(remaining, wait.kind === 'blocks' ? 'blocks' : 'you');
    this.playerWaitTimeoutId = this.clock.later(() => this.settlePlayerWait('timeout'), remaining);
  }

  // ── Player turn timer ──────────────────────────────────────────────────────

  /**
   * Start the player's own clock: a short auto-advance through the mechanical
   * replenish / draw steps, otherwise the 30s inactivity window.
   *
   * Safe to call unconditionally — it clears any previous clock and returns without
   * arming one when it is not the player's window to hold.
   */
  startPlayerInactivityTimer(): void {
    this.clearPlayerInactivityTimer();
    const gs = this.ui.gameState;
    const myUid = this.ctl.viewerUid;
    if (gs.winner) return;
    // U3: never in a final-blow window. Its own wait is the player's clock there,
    // and the advancePhase this timer sends would be refused.
    if (finalBlowStriker(gs) !== null) return;
    if (this.isHalted()) return;
    if (this.waitingOnPlayer || this.ui.botRunning || this.ui.stackLoopRunning) return;
    if (gs.currentTurn !== myUid || gs.priorityPlayer !== myUid) return;

    const isEarlyPhase = gs.phase === 'replenish' || gs.phase === 'draw';

    if (isEarlyPhase) {
      // Auto-advance the mechanical steps.
      this.playerInactivityTimerId = this.clock.later(() => {
        this.playerInactivityTimerId = null;
        const curGs = this.ui.gameState;
        if (curGs.currentTurn !== myUid || curGs.winner || finalBlowStriker(curGs) !== null) return;
        if (this.isHalted()) return;
        this.ui.act({ t: 'advancePhase' });
      }, EARLY_PHASE_AUTO_MS);
      return;
    }

    this.startPriorityCountdown(PLAYER_PRIORITY_MS, 'you');
    this.playerInactivityTimerId = this.clock.later(() => {
      this.playerInactivityTimerId = null;
      this.clearPriorityCountdown();
      const curGs = this.ui.gameState;
      if (curGs.currentTurn !== myUid || curGs.winner || finalBlowStriker(curGs) !== null) return;
      if (curGs.priorityPlayer !== myUid || this.waitingOnPlayer || this.ui.botRunning) return;
      if (this.isHalted()) return;

      // A pending damage choice is a decision, not a phase — resolve it, don't skip it.
      if (curGs.pendingDamageChoice) {
        this.ui.act({ t: 'chooseDamageMode', mode: 'additive' });
        return;
      }

      // With cards on the stack, timing out means passing priority — not skipping the
      // phase, which would resolve the stack without giving the bot its window.
      if (curGs.stack.length > 0) {
        this.ui.handlePassPriority();
        return;
      }

      this.ui.act({ t: 'advancePhase' });
    }, PLAYER_PRIORITY_MS);
  }

  clearPlayerInactivityTimer(): void {
    this.clock.clearLater(this.playerInactivityTimerId);
    this.playerInactivityTimerId = null;
  }

  // ── Priority countdown ─────────────────────────────────────────────────────

  startPriorityCountdown(durationMs: number, owner: 'you' | 'bot' | 'blocks'): void {
    this.clearPriorityCountdown();
    this.priorityTimerEndMs = this.clock.now() + durationMs;
    this.priorityTimerOwner = owner;
    // Paint immediately: the clock used to be started by paths that run after the
    // last render, leaving it running but hidden.
    this.ui.updateTimerDisplay();
    this.priorityCountdownInterval = this.clock.every(() => this.ui.updateTimerDisplay(), 250);
  }

  clearPriorityCountdown(): void {
    if (this.priorityCountdownInterval !== null) {
      this.clock.clearEvery(this.priorityCountdownInterval);
      this.priorityCountdownInterval = null;
    }
    this.priorityTimerEndMs = null;
    this.priorityTimerOwner = null;
    this.ui.updateTimerDisplay();
  }
}
