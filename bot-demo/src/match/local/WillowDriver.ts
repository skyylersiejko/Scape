// Willow's driver: what a local game does by itself. It moves Willow (her turns, her
// blocks, her answers, her final blows), drives priority over the stack and at
// pre-damage, waits for the player where the game waits for them, and runs the local
// clocks: the 30 s windows, the countdown, the pause and the phase stops.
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
import { ANCIENTS, CARD_DEFS } from '../../game/constants';
import { getOpponentState, getPlayerState, recordPriorityPass } from '../../game/engine';
import { WillowAI, answerFinalBlow, chooseFinalBlow, willPay } from '../../game/ai';
import type { GameAction } from '../../game/actions/types';
import type { FinalBlowPlan } from '../../game/finalBlow';
import { finalBlowStriker } from '../../game/pending';
import type { LocalBotController } from '../LocalBotController';
import type { GameClock } from './clock';

// ── Timing ───────────────────────────────────────────────────────────────────
/** How long the player gets to act while holding priority. */
const PLAYER_PRIORITY_MS = 30000;
/** How long the player gets to declare blockers. */
const PLAYER_BLOCK_MS = 30000;
/** How long the bot "thinks" before responding to or passing on a priority window. */
const BOT_RESPONSE_MS = 1200;
/** How long the bot holds priority before auto-passing it back on an empty stack. */
const BOT_AUTO_PASS_MS = 1500;
/** Auto-advance delay for the mechanical replenish / draw steps. */
export const EARLY_PHASE_AUTO_MS = 1000;
/** Watchdog interval for the "bot is stuck holding priority" safety net. */
const SANITY_CHECK_MS = 3000;

/** Willow's seat in a local game. */
export const BOT_UID = 'bot_opponent';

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
  /** 'playing' once the Ancients are chosen. */
  readonly gamePhase: 'ancient-selection' | 'playing';
  /** The player paused the game. */
  readonly gamePaused: boolean;
  /** The phase stop the game has reached; null while it runs on. */
  readonly breakpointHitPhase: string | null;
  /** The match is over: a winner, or an abort. */
  matchOver(gs: GameState): boolean;
  /** The player's own final-blow window is open on its empty stack: the popup's moment. */
  isOwnWindowOnEmptyStack(gs: GameState): boolean;
  /** One move by `uid` (the player, or Willow), taken in as `mode` says. True when it was accepted. */
  actAs(uid: string, action: GameAction, mode: ApplyMode): boolean;
  /** The player's own move: a clock that ran out moves for them. True when it was accepted. */
  act(action: GameAction, mode?: ApplyMode): boolean;
  /** Take in the live state and show it, without scheduling anything. */
  commit(): void;
  render(): void;
  /** Paint the countdown now, from `priorityTimerEndMs` and `priorityTimerOwner`. */
  updateTimerDisplay(): void;
  /** The popup that says whose turn it is. */
  showTurnPopupFor(gs: GameState): void;
  /** The ritual popup that quiet moves raised, if any, once. */
  showUnshownPopup(): void;
  /** The player passes priority in the window they are in. */
  handlePassPriority(): void;
}

export class WillowDriver {
  private readonly ctl: LocalBotController;
  private readonly ui: WillowUi;
  private readonly clock: GameClock;
  // Set by dispose(); halts every loop so an abandoned screen stops acting.
  private destroyed = false;

  // Willow AI
  readonly willow: WillowAI;
  botRunning = false;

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
  // Guard so only one stack-priority loop drives the stack at a time.
  private stackLoopRunning = false;

  // Player inactivity auto-pass timer
  private playerInactivityTimerId: ReturnType<typeof setTimeout> | null = null;
  private botAutoPassScheduled = false;
  /** Willow's final-blow driver (W2) is waiting out its think delay or playing its plan. */
  private botStrikeRunning = false;

  // Bot priority sanity-check watchdog: periodically ensures the bot isn't stuck
  private botSanityTimerId: ReturnType<typeof setInterval> | null = null;

  // Priority countdown timer. `priorityTimerOwner` is what the clock is waiting on,
  // so the player can see whose clock is running instead of an unlabelled number.
  priorityTimerEndMs: number | null = null;
  priorityTimerOwner: 'you' | 'bot' | 'blocks' | null = null;
  private priorityCountdownInterval: ReturnType<typeof setInterval> | null = null;

  constructor(ctl: LocalBotController, ui: WillowUi, clock: GameClock) {
    this.ctl = ctl;
    this.ui = ui;
    this.clock = clock;

    // Initialize Willow AI (it learns from local games only)
    this.willow = new WillowAI();
    this.willow.startGame(BOT_UID, this.ctl.viewerUid);
    this.prevPlayerHand = new Set(getPlayerState(this.ui.gameState, this.ctl.viewerUid).hand.map(c => c.id));
  }

  // ── With the game: the controller starts, stops and disposes the driver ────

  /** Starts the watchdog. Not for a match already over (opened after its end, e.g. a reload): nothing runs on. */
  start(): void {
    if (!this.ui.matchOver(this.ui.gameState)) {
      // Bot priority sanity-check watchdog: periodically verify that if the bot holds
      // priority something is actually driving it. If not, kick-start the right flow.
      this.botSanityTimerId = this.clock.every(() => this.botPrioritySanityCheck(), SANITY_CHECK_MS);
    }
  }

  /**
   * The match is over: the clocks stop, and a wait for the player ends. Willow's
   * delay() timers run on: her loops await them, and cancelling them would leave those
   * loops waiting for ever.
   */
  stop(): void {
    this.clearPlayerInactivityTimer();
    this.settlePlayerWait('acted');
    this.clearPriorityCountdown();
    if (this.botSanityTimerId !== null) {
      this.clock.clearEvery(this.botSanityTimerId);
      this.botSanityTimerId = null;
    }
  }

  /** The game is closed (the screen was left): nothing acts any more, and a wait for the player is released. */
  dispose(): void {
    // Stop every loop before tearing timers down: `isHalted()` parks the bot and
    // stack loops, and settling the wait releases anything awaiting the player.
    this.destroyed = true;
    this.stop();
  }

  // ── What the game waits on ──────────────────────────────────────────────────

  /**
   * The screen took in `newState` the way master's setState took a new one: start
   * whatever the game waits on now (a final-blow window, Willow's turn or blocks, the
   * stack, the player's own clock). Safe to call again: each flow runs once.
   */
  schedule(newState: GameState): void {
    const myUid = this.ctl.viewerUid;
    if (newState.winner) {
      this.settlePlayerWait('acted');
      this.clearPriorityCountdown();
      return;
    }

    // FINAL BLOW (the owner's 0 WP rules): while a window is open the turn stands
    // still. Only the window's own flows run: the striker's choice on its empty
    // stack (the player's popup and wait, U3; Willow's strike, W2), then the one
    // stack loop for both players (W1).
    if (finalBlowStriker(newState) !== null) {
      this.armFinalBlowWindow();
      return;
    }

    if (!this.botRunning && !this.waitingOnPlayer && !this.stackLoopRunning) {
      this.maybeBotTurn();
    }

    // Anything on the stack is driven by the one stack-priority loop, on either
    // turn. The loop is idempotent, so calling it here is the only entry point
    // needed — this replaces the two separate schedulers that used to race.
    if (newState.stack.length > 0 && !this.stackLoopRunning &&
        !this.botRunning && !this.waitingOnPlayer) {
      void this.driveStackPriority();
      return;
    }

    // If player's combat blocks step: trigger bot blocking
    if (!this.botRunning && !this.waitingOnPlayer && !this.stackLoopRunning &&
        newState.currentTurn === myUid &&
        newState.phase === 'combat' && newState.combatStep === 'blocks') {
      void this.botDeclareBlockersAndAdvance();
      return;
    }

    // The bot holds priority during the player's turn with nothing on the stack (it
    // answers the player's pass before damage) — it passes after a beat.
    if (!this.botRunning && !this.waitingOnPlayer && !this.stackLoopRunning &&
        newState.currentTurn === myUid &&
        newState.priorityPlayer !== myUid &&
        newState.combatStep !== 'blocks' &&
        newState.stack.length === 0) {
      this.botAutoPassPriority();
      return;
    }

    // Start turn timer when player has priority on their own turn
    // (handles both auto-advance for replenish/draw and 30s inactivity for other phases)
    this.startPlayerInactivityTimer();
  }

  // ── Bot AI ──────────────────────────────────────────────────────────────────

  private maybeBotTurn(): void {
    if (this.ui.gameState.currentTurn !== BOT_UID) return;
    // W1: no turn moves while a final-blow window is open (its own flows run).
    if (this.ui.gameState.winner || finalBlowStriker(this.ui.gameState) !== null) return;
    if (this.botRunning) return;
    this.botRunning = true;
    this.clock.later(() => this.runBotTurnAsync(), 600);
  }

  /** Willow chooses her Ancient once the player has chosen theirs. */
  pickAncient(): void {
    // Auto-select a random ancient for the bot
    const botAncientId = ANCIENTS[Math.floor(Math.random() * ANCIENTS.length)];
    this.ui.actAs(BOT_UID, { t: 'selectAncient', defId: botAncientId }, 'quiet');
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
  private async awaitUnhalted(): Promise<void> {
    while (this.isHalted() && !this.destroyed && !this.ui.gameState.winner) {
      await this.clock.delay(250);
    }
  }

  /**
   * Re-arm whichever priority window was live after a pause or breakpoint ends.
   * The bot and stack loops resume on their own (they park on `isHalted()`); this
   * only has to restore the player-side clock and restart the loop if nothing is
   * driving a stack that is still sitting there.
   */
  resumeAfterHalt(): void {
    if (this.isHalted() || this.ui.gameState.winner) return;

    // A window that was open when we halted just picks up where it left off.
    if (this.playerWait) {
      this.resumePlayerWaitClock();
      this.ui.render();
      return;
    }
    // An open final-blow window re-arms its own flow (U3, W2), or its stack loop.
    if (finalBlowStriker(this.ui.gameState) !== null) {
      this.armFinalBlowWindow();
      return;
    }
    if (this.ui.gameState.stack.length > 0 && !this.stackLoopRunning
        && !this.botRunning && !this.waitingOnPlayer) {
      void this.driveStackPriority();
      return;
    }
    // Bot was left holding priority on an empty stack during the player's turn.
    const gs = this.ui.gameState;
    if (!this.botRunning && !this.stackLoopRunning
        && gs.currentTurn === this.ctl.viewerUid && gs.priorityPlayer !== this.ctl.viewerUid) {
      this.botAutoPassPriority();
      return;
    }
    this.startPlayerInactivityTimer();
  }

  // ── Willow's moves, and passes ─────────────────────────────────────────────

  /**
   * One of Willow's moves on a bot path, taken in quietly: master's bot paths
   * chained engine calls on a local state and rendered only at their commit
   * points, which stay as they were. Returns the state after the move (the same
   * state when it was refused, as the engine returned its input).
   */
  private botAct(action: GameAction): GameState {
    this.ui.actAs(BOT_UID, action, 'quiet');
    return this.ctl.state;
  }

  /** Willow toggles one attacker, as the engine's declareAttacker toggles. */
  private botToggleAttacker(cardId: string): GameState {
    const attacking = getPlayerState(this.ctl.state, BOT_UID).attackers.includes(cardId);
    return this.botAct({ t: 'declareAttackers', cardIds: [cardId], on: !attacking });
  }

  /**
   * `uid` passes priority in the current window (one passPriority move). Returns
   * true when the pass closed the window (both players have now passed): the
   * stack resolved or, at pre-damage, combat damage resolved or the damage choice
   * opened. Master recorded the pass with commit and applied the closing step
   * itself; the reducer does both in one move, taken like `onClose` when the pass
   * closes the window and like commit when it does not.
   */
  passPriorityFor(uid: string, onClose: 'set' | 'commit'): boolean {
    const closes = recordPriorityPass(this.ctl.state, uid).bothPassed;
    if (this.ui.actAs(uid, { t: 'passPriority' }, closes ? onClose : 'commit')) return closes;
    this.ui.commit();
    return false;
  }

  /**
   * The player's priority clock ran out on the stack: claim their own timeout.
   * The reducer logs "Priority timed out — auto-passed." and passes for them,
   * which is master's log line plus passPriorityFor (606-609).
   */
  private claimOwnStackTimeout(): void {
    const myUid = this.ctl.viewerUid;
    const closes = recordPriorityPass(this.ctl.state, myUid).bothPassed;
    if (!this.ui.act({ t: 'claimTimeout' }, closes ? 'set' : 'commit')) this.ui.commit();
  }

  // ── Waiting on the player ──────────────────────────────────────────────────

  /**
   * Hand the player a priority window and wait for them to close it. Resolves with
   * 'passed' when they pass, 'acted' when they instead respond (which opens a new
   * window for the bot), or 'timeout' when the clock runs out.
   */
  private awaitPlayerWait(kind: PlayerWaitKind, timeoutMs: number): Promise<PlayerWaitOutcome> {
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
  private resumePlayerWaitClock(): void {
    const wait = this.playerWait;
    if (!wait || this.playerWaitTimeoutId !== null) return;
    // Always give at least a second back, so resuming never instantly times out.
    const remaining = Math.max(1000, wait.frozenMs ?? (wait.deadlineMs - this.clock.now()));
    wait.frozenMs = null;
    wait.deadlineMs = this.clock.now() + remaining;
    this.startPriorityCountdown(remaining, wait.kind === 'blocks' ? 'blocks' : 'you');
    this.playerWaitTimeoutId = this.clock.later(() => this.settlePlayerWait('timeout'), remaining);
  }

  // ── Stack priority ─────────────────────────────────────────────────────────

  /**
   * Drive priority over a non-empty stack until it resolves.
   *
   * This is the single implementation for both turns. Previously the player's turn
   * used an event-driven tracker while the bot's turn awaited one player pass and
   * then resolved the whole stack unconditionally — so the bot never got a response
   * window on its own turn, and two different code paths could record passes for
   * the same window.
   *
   * Whoever holds priority acts or passes; a response opens a fresh window for the
   * opponent; the stack resolves only once both players have passed in succession.
   */
  async driveStackPriority(): Promise<void> {
    if (this.stackLoopRunning) return;
    this.stackLoopRunning = true;
    this.ui.render();
    try {
      // Bounded so a logic error degrades into "stack resolves" rather than a hang.
      for (let guard = 0; guard < 64; guard++) {
        await this.awaitUnhalted();
        if (this.destroyed) break;
        const gs = this.ui.gameState;
        if (gs.winner || gs.stack.length === 0) break;

        if (gs.priorityPlayer === BOT_UID) {
          this.startPriorityCountdown(BOT_RESPONSE_MS, 'bot');
          await this.clock.delay(BOT_RESPONSE_MS);
          this.clearPriorityCountdown();
          // The game may have been paused during the think delay.
          if (this.isHalted()) continue;
          if (this.ui.gameState.winner) break;
          if (this.ui.gameState.priorityPlayer !== BOT_UID || this.ui.gameState.stack.length === 0) continue;
          // A response puts a card on the stack, which opens a new window for the
          // player — so loop rather than recording a pass.
          if (this.answers()) continue;
          this.passPriorityFor(BOT_UID, 'set');
          continue;
        }

        const outcome = await this.awaitPlayerWait('stack', PLAYER_PRIORITY_MS);
        if (this.ui.gameState.winner) break;
        if (outcome === 'acted') continue;   // player responded; bot now holds priority
        if (this.ui.gameState.priorityPlayer !== this.ctl.viewerUid) continue;
        if (outcome === 'timeout') this.claimOwnStackTimeout();
        else this.passPriorityFor(this.ctl.viewerUid, 'set');
      }
    } catch (e) {
      console.warn('Stack priority error:', e);
    } finally {
      this.stackLoopRunning = false;
      // The stack resolved into a final-blow window: the wait that setState opened
      // for the player's own window is not this loop's to end, nor is its clock (W1),
      // nor the clock of Willow's strike, which setState started for Willow's window.
      if (!this.isWaitingFor('finalBlow')) {
        this.settlePlayerWait('acted');
        if (!this.botStrikeRunning) this.clearPriorityCountdown();
      }
      this.ui.render();
      this.startPlayerInactivityTimer();
    }
  }

  /**
   * Run the player's blocks step, until they are done or their clock runs out. Blocking is
   * the defender's step and `advancePhase` already handed them priority, so the banner and
   * the action bar agree while we wait. A spell they cast meanwhile is played out first,
   * also one cast before this wait began; then they go on blocking with a new clock, as
   * online. Returns the state where it left off: at pre-damage, or where the spell ended
   * the game or opened a final-blow window.
   */
  private async runPlayerBlocks(): Promise<GameState> {
    for (let guard = 0; guard < 64; guard++) {
      await this.awaitUnhalted();
      const gs = this.ui.gameState;
      if (this.destroyed || gs.winner || finalBlowStriker(gs) !== null || gs.combatStep !== 'blocks') return gs;
      if (gs.stack.length > 0) {
        await this.driveStackPriority();
        this.ui.commit();
        continue;
      }
      if (await this.awaitPlayerWait('blocks', PLAYER_BLOCK_MS) !== 'acted') break;
    }
    return this.botAct({ t: 'finishBlocks' });
  }

  /**
   * Run the pre-damage priority window: the active player passes, then the defender,
   * and only then does combat damage resolve. A spell cast during the window opens a
   * stack window first and the gate restarts, because the board may have changed.
   */
  private async runPreDamageGate(): Promise<GameState> {
    const myUid = this.ctl.viewerUid;
    for (let guard = 0; guard < 16; guard++) {
      await this.awaitUnhalted();
      if (this.destroyed) return this.ui.gameState;
      let gs = this.ui.gameState;
      // W1: a final-blow window stops the gate too (a pass here would be Willow's decline).
      if (gs.winner || finalBlowStriker(gs) !== null || gs.combatStep !== 'pre-damage' || gs.pendingDamageChoice) return gs;

      if (gs.stack.length > 0) {
        await this.driveStackPriority();
        // The stack window reset priority, so the gate starts over: the pass that
        // resolved the stack at pre-damage reopened the window for the turn player
        // (master did that here with beginPriorityWindow).
        this.ui.commit();
        continue;
      }

      if (gs.priorityPlayer === BOT_UID) {
        this.startPriorityCountdown(BOT_RESPONSE_MS, 'bot');
        await this.clock.delay(BOT_RESPONSE_MS);
        this.clearPriorityCountdown();
        if (this.isHalted()) continue;
        gs = this.ui.gameState;
        if (gs.winner || gs.combatStep !== 'pre-damage' || gs.stack.length > 0) continue;
        if (this.passPriorityFor(BOT_UID, 'commit')) return this.ui.gameState;
        continue;
      }

      const outcome = await this.awaitPlayerWait('predamage', PLAYER_PRIORITY_MS);
      gs = this.ui.gameState;
      if (gs.winner || finalBlowStriker(gs) !== null) return gs;
      if (outcome === 'acted') continue;
      if (gs.combatStep !== 'pre-damage' || gs.stack.length > 0) continue;
      if (gs.priorityPlayer !== myUid) continue;
      if (this.passPriorityFor(myUid, 'commit')) return this.ui.gameState;
    }
    return this.ui.gameState;
  }

  // ── Player turn timer ──────────────────────────────────────────────────────

  /**
   * Start the player's own clock: a short auto-advance through the mechanical
   * replenish / draw steps, otherwise the 30s inactivity window.
   *
   * Safe to call unconditionally — it clears any previous clock and returns without
   * arming one when it is not the player's window to hold.
   */
  private startPlayerInactivityTimer(): void {
    this.clearPlayerInactivityTimer();
    const gs = this.ui.gameState;
    const myUid = this.ctl.viewerUid;
    if (gs.winner) return;
    // U3: never in a final-blow window. Its own wait is the player's clock there,
    // and the advancePhase this timer sends would be refused.
    if (finalBlowStriker(gs) !== null) return;
    if (this.isHalted()) return;
    if (this.waitingOnPlayer || this.botRunning || this.stackLoopRunning) return;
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
      if (curGs.priorityPlayer !== myUid || this.waitingOnPlayer || this.botRunning) return;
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

  private startPriorityCountdown(durationMs: number, owner: 'you' | 'bot' | 'blocks'): void {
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

  // ── Bot auto-pass on an empty stack ────────────────────────────────────────

  /**
   * The bot holds priority on an empty stack during the player's turn and passes after a
   * beat: at pre-damage, where its pass resolves the damage. Nothing else gives it priority
   * there (an Ancient's player keeps it); if it had it all the same, it would hand it back.
   */
  botAutoPassPriority(): void {
    if (this.botAutoPassScheduled) return;
    if (this.isHalted()) return;
    this.botAutoPassScheduled = true;
    this.startPriorityCountdown(BOT_AUTO_PASS_MS, 'bot');
    this.clock.later(() => {
      this.botAutoPassScheduled = false;
      const gs = this.ui.gameState;
      // W1: never on a final-blow window's empty stack, where Willow holds priority
      // only as the striker and its pass would decline (its strike driver decides).
      // The clock on show is the window's own then, so it stays too.
      if (finalBlowStriker(gs) !== null && gs.stack.length === 0) return;
      this.clearPriorityCountdown();
      if (this.isHalted()) return;
      const myUid = this.ctl.viewerUid;
      if (gs.currentTurn !== myUid || gs.priorityPlayer === myUid || gs.winner) return;
      if (this.botRunning || this.waitingOnPlayer || this.stackLoopRunning) return;

      if (gs.combatStep === 'pre-damage') {
        // Bot passing here may close the pre-damage window and resolve damage.
        if (!this.passPriorityFor(BOT_UID, 'set')) this.startPlayerInactivityTimer();
        return;
      }

      // Empty-stack window outside combat: nothing to respond to, hand it straight back
      // (a pass by the non-turn player on an empty stack returns priority).
      if (!this.ui.actAs(BOT_UID, { t: 'passPriority' }, 'commit')) this.ui.commit();
      this.startPlayerInactivityTimer();
    }, BOT_AUTO_PASS_MS);
  }

  /**
   * Safety net: when the game waits for Willow, or for the player in her turn, with nothing
   * driving it, start the right flow again. Halted games are left alone.
   */
  private botPrioritySanityCheck(): void {
    const gs = this.ui.gameState;
    if (gs.winner || this.ui.gamePhase !== 'playing') return;
    if (this.isHalted()) return;
    const myUid = this.ctl.viewerUid;

    // W1: in a final-blow window, on either turn, the watchdog never passes for
    // Willow (on the empty stack that would decline its window). With nothing
    // driving Willow's part, it restarts the window's own flow instead: Willow's
    // strike driver on the empty stack, the stack loop over the blows.
    const striker = finalBlowStriker(gs);
    if (striker !== null) {
      if (this.botRunning || this.waitingOnPlayer || this.stackLoopRunning || this.botStrikeRunning) return;
      const willowToMove = gs.stack.length > 0 ? gs.priorityPlayer === BOT_UID : striker === BOT_UID;
      if (!willowToMove) return;
      console.warn('[SanityCheck] Final-blow window with nothing driving Willow — restarting its flow');
      this.armFinalBlowWindow();
      return;
    }

    if (this.botRunning || this.waitingOnPlayer) return;  // already in progress
    if (this.stackLoopRunning) return;                    // stack loop owns it
    if (this.botAutoPassScheduled) return;                // auto-pass already scheduled
    if (gs.currentTurn !== myUid) {
      console.warn("[SanityCheck] Willow's turn with nothing driving it — her time runs out");
      void this.runOutTurn();
      return;
    }
    if (gs.priorityPlayer === myUid) return;              // player has priority

    if (gs.stack.length > 0) {
      console.warn('[SanityCheck] Bot has priority with stack items — driving stack priority');
      void this.driveStackPriority();
    } else {
      console.warn('[SanityCheck] Bot has priority with empty stack — triggering auto-pass');
      this.botAutoPassPriority();
    }
  }

  /**
   * Willow's turn broke off in an error: what is left of it passes as when a player's time
   * runs out, each step by the rules' own default (claimTimeout). The player's answers,
   * blocks and window before damage are asked for as in any turn of hers.
   */
  private async runOutTurn(): Promise<void> {
    if (this.botRunning) return;
    this.botRunning = true;
    try {
      for (let guard = 0; guard < 32 && this.ctl.state.currentTurn === BOT_UID; guard++) {
        this.ui.commit();
        await this.clock.delay(400);
        await this.awaitUnhalted();
        if (this.destroyed || this.turnStopped()) return;
        const gs = this.ctl.state;
        if (gs.stack.length > 0) await this.driveStackPriority();
        else if (gs.combatStep === 'blocks') await this.runPlayerBlocks();
        else if (gs.combatStep === 'pre-damage' && !gs.pendingDamageChoice) await this.runPreDamageGate();
        else this.botAct({ t: 'claimTimeout' });
      }
    } finally {
      this.endBotTurn();
    }
  }

  // ── FINAL BLOW (the owner's 0 WP rules, 3 Dec 2026) ──────────────────────
  //
  // A player who hits zero may get a final-blow window (`state.finalBlow`, see
  // game/finalBlow.ts): on its empty stack only the striker acts, and it keeps
  // priority after each blow until it passes. The engine opens, gates and
  // decides windows; the screen draws the striker's popup and plays its choice
  // (U1); this driver runs the local clocks (U3) and drives Willow's part (W1-W3).

  /** Willow's own final-blow window is open on its empty stack (the live state: Willow's moves are quiet). */
  private isBotWindowOnEmptyStack(): boolean {
    const gs = this.ctl.state;
    return finalBlowStriker(gs) === BOT_UID && gs.stack.length === 0 && !this.ui.matchOver(gs);
  }

  /**
   * Locally, an open final-blow window: start whatever it waits on. On its empty
   * stack the striker decides: the player through the popup and its 30 s wait
   * (U3), Willow through its strike driver (W2). With blows on the stack, the
   * one stack loop drives priority for both players (W1). Safe to call again:
   * each flow runs once.
   */
  private armFinalBlowWindow(): void {
    if (this.isHalted()) return;
    const gs = this.ui.gameState;
    const striker = finalBlowStriker(gs);
    if (striker === null || this.ui.matchOver(gs)) return;
    if (gs.stack.length > 0) {
      if (!this.stackLoopRunning) void this.driveStackPriority();
      return;
    }
    if (striker === this.ctl.viewerUid) void this.awaitOwnFinalBlow();
    else void this.botFinalBlow();
  }

  /**
   * U3: the player's own window on its empty stack. The popup holds the choices
   * and the action bar is empty; this wait is the 30 s clock. When it runs out,
   * the player's own timeout is claimed, whose default (the striker's pass)
   * declines. A pass declines too, though nothing on screen offers one here.
   */
  private async awaitOwnFinalBlow(): Promise<void> {
    if (this.isWaitingFor('finalBlow')) return;
    const outcome = await this.awaitPlayerWait('finalBlow', PLAYER_PRIORITY_MS);
    if (outcome === 'acted' || this.isHalted() || !this.ui.isOwnWindowOnEmptyStack(this.ui.gameState)) return;
    this.ui.act(outcome === 'timeout' ? { t: 'claimTimeout' } : { t: 'passPriority' });
  }

  /**
   * W2: Willow hit zero and its own window is open on an empty stack. After its
   * usual think delay it plays chooseFinalBlow's plan whole (harvests, then
   * casts: quiet moves, one commit), and the stack loop takes over, which
   * passes for it. No plan, or no blow made it onto the stack: Willow passes,
   * which declines. Fixed rules, so nothing is recorded (W5).
   */
  private async botFinalBlow(): Promise<void> {
    if (this.botStrikeRunning) return;
    this.botStrikeRunning = true;
    try {
      this.startPriorityCountdown(BOT_RESPONSE_MS, 'bot');
      await this.clock.delay(BOT_RESPONSE_MS);
      this.clearPriorityCountdown();
      // Halted meanwhile: resumeAfterHalt starts the driver again.
      if (this.isHalted() || !this.isBotWindowOnEmptyStack()) return;
      const plan = chooseFinalBlow(this.ctl.state, BOT_UID);
      if (!plan || !this.botPlayBlows(plan)) {
        if (this.isBotWindowOnEmptyStack() && !this.ui.actAs(BOT_UID, { t: 'passPriority' }, 'set')) this.ui.commit();
        return;
      }
    } finally {
      this.botStrikeRunning = false;
    }
    void this.driveStackPriority();
  }

  /** Willow plays a final-blow plan's moves in order (quiet moves, one commit). True when a blow went onto the stack. */
  private botPlayBlows(plan: FinalBlowPlan): boolean {
    const before = this.ctl.state.stack.length;
    for (const action of plan.actions) {
      if (!this.ui.actAs(BOT_UID, action, 'quiet')) break;
    }
    this.ui.commit();
    return this.ctl.state.stack.length > before;
  }

  // ── Willow AI: detect player actions from state diffs ─────────────────────
  private prevPlayerHand: Set<string> = new Set();
  willowDetectPlayerActions(playerUid: string, gs: GameState): void {
    const ps = getPlayerState(gs, playerUid);
    const newHand = new Set(ps.hand.map(c => c.id));
    // Cards that left the hand = player played them
    for (const id of this.prevPlayerHand) {
      if (!newHand.has(id)) {
        // Try to find what the card was from the old game state
        const oldPs = getPlayerState(this.ui.gameState, playerUid);
        const card = oldPs?.hand?.find(c => c.id === id);
        if (card) {
          const def = CARD_DEFS[card.defId];
          const action = def ? `play_${def.type}_${def.spellType ?? def.id}` : 'play_unknown';
          this.willow.recordPlayerAction(gs, BOT_UID, action);
        }
      }
    }
    this.prevPlayerHand = newHand;
  }

  private botChooseDamageMode(gs: GameState): 'additive' | 'multiplicative' {
    const atkPs = getPlayerState(gs, BOT_UID);
    const defPs = getOpponentState(gs, BOT_UID);
    const unblockedPowers: number[] = atkPs.attackers
      .filter(atkId => !Object.values(defPs.blockers).includes(atkId))
      .map(atkId => {
        const card = atkPs.battlefield.find(c => c.id === atkId);
        return card ? (CARD_DEFS[card.defId]?.power ?? 0) : 0;
      })
      .filter(p => p > 0);

    const mode = this.willow.recommendDamageMode(gs, BOT_UID, unblockedPowers);
    this.willow.recordBotAction(gs, BOT_UID, mode === 'additive' ? 'damage_additive' : 'damage_multiplicative');
    return mode;
  }

  // During player's attack, bot declares blockers then advances combat
  private async botDeclareBlockersAndAdvance(): Promise<void> {
    if (this.botRunning) return;
    this.botRunning = true;
    try {
      await this.clock.delay(1000);
      await this.awaitUnhalted();
      let gs = this.ui.gameState;
      const myUid = this.ctl.viewerUid;
      if (gs.currentTurn !== myUid || gs.combatStep !== 'blocks' || gs.winner || finalBlowStriker(gs) !== null) {
        return;
      }

      const botPs = getPlayerState(gs, BOT_UID);
      const playerPs = getPlayerState(gs, myUid);

      // Ask Willow for intelligent block assignments
      const availableBlockers = botPs.battlefield.filter(c => {
        const def = CARD_DEFS[c.defId];
        return def?.type === 'being' && !c.exhausted;
      });

      const willowAssignments = this.willow.recommendBlockers(
        gs, BOT_UID, [...playerPs.attackers], [...availableBlockers],
      );

      for (const [atkId, blkId] of Object.entries(willowAssignments)) {
        gs = this.botAct({ t: 'declareBlockers', pairs: [[blkId, atkId]] });
      }
      this.willow.recordBotAction(gs, BOT_UID,
        Object.keys(willowAssignments).length === playerPs.attackers.length ? 'block_all' :
        Object.keys(willowAssignments).length > 0 ? 'block_selective' : 'no_block',
      );

      this.ui.commit();
      await this.clock.delay(600);

      // Willow is done blocking: blocks → pre-damage. The player (active player)
      // holds priority there and must pass before damage resolves; the bot then
      // passes too.
      gs = this.botAct({ t: 'finishBlocks' });
      // Release the bot BEFORE rendering: `buildActionBar` suppresses every button
      // while the bot is running, so rendering first left the player at pre-damage
      // with no Pass Priority button and no clock.
      this.botRunning = false;
      this.ui.commit();
    } catch (e) {
      console.warn('Bot blocking error:', e);
    } finally {
      this.botRunning = false;
      this.ui.render();
      this.startPlayerInactivityTimer();
    }
  }

  private async runBotTurnAsync(): Promise<void> {
    let gs = this.ui.gameState;
    try {
      await this.awaitUnhalted();
      // replenish → draw
      if (gs.phase === 'replenish') gs = this.botAct({ t: 'advancePhase' });
      if (gs.phase === 'draw') gs = this.botAct({ t: 'advancePhase' });
      this.ui.commit();
      await this.clock.delay(400);

      // play1
      if (gs.phase === 'play1') {
        gs = await this.botPlayPhase(gs);
        if (this.turnStopped()) return;
        gs = this.botAct({ t: 'advancePhase' }); // → combat
        this.ui.commit();
        await this.clock.delay(400);
      }

      // combat
      if (gs.phase === 'combat') {
        await this.awaitUnhalted();
        gs = this.botAct({ t: 'advancePhase' }); // none → pre
        gs = this.botAct({ t: 'advancePhase' }); // pre → attackers

        // Ask Willow for attack strategy
        const strategy = this.willow.recommendAttackStrategy(gs, BOT_UID);
        const botPs = getPlayerState(gs, BOT_UID);
        const eligible = botPs.battlefield.filter(c => {
          const def = CARD_DEFS[c.defId];
          return def?.type === 'being' && (!c.exhausted || def.isFlyer) && !(def.id === 'wasp' && c.summonedThisTurn);
        });

        if (strategy === 'all') {
          for (const c of eligible) gs = this.botToggleAttacker(c.id);
          this.willow.recordBotAction(gs, BOT_UID, 'attack_all', 0.1);
        } else if (strategy === 'selective') {
          const toAttack = this.willow.evaluateAttackers(gs, BOT_UID, eligible);
          for (const id of toAttack) gs = this.botToggleAttacker(id);
          this.willow.recordBotAction(gs, BOT_UID, 'attack_selective', 0.05);
        } else {
          this.willow.recordBotAction(gs, BOT_UID, 'no_attack');
        }
        this.ui.commit();
        await this.clock.delay(400);

        // advancePhase auto-skips blocking if player has no unexhausted beings
        gs = this.botAct({ t: 'advancePhase' }); // attackers → blocks (or pre-damage if no player blockers)
        this.ui.commit();
        await this.clock.delay(400);

        if (gs.combatStep === 'blocks') {
          gs = await this.runPlayerBlocks(); // blocks → pre-damage
          if (this.turnStopped()) return;
          this.ui.commit();
          await this.clock.delay(400);
        }

        // Pre-damage: a real two-pass priority window. The bot passes, the player
        // passes (or responds, which opens a stack window first), and only then does
        // combat damage resolve.
        if (gs.combatStep === 'pre-damage') {
          gs = await this.runPreDamageGate();
          if (this.turnStopped()) return;
        }

        // Bot auto-chooses best damage mode if unblocked attackers are present
        if (gs.pendingDamageChoice && gs.currentTurn === BOT_UID) {
          const mode = this.botChooseDamageMode(gs);
          gs = this.botAct({ t: 'chooseDamageMode', mode });
          if (this.turnStopped()) return;
        }
        this.ui.commit();
        await this.clock.delay(400);
      }

      // play2
      if (gs.phase === 'play2') {
        await this.awaitUnhalted();
        gs = await this.botPlayPhase(gs);
        if (this.turnStopped()) return;
        gs = this.botAct({ t: 'advancePhase' }); // → end
        this.ui.commit();
        await this.clock.delay(300);
      }

      if (gs.phase === 'end') {
        gs = this.botAct({ t: 'advancePhase' });
        this.ui.commit();
      }
    } catch (e) {
      console.warn('Bot turn error:', e);
    } finally {
      this.endBotTurn();
    }
  }

  /** Willow is done, or broke off: the player's turn begins, or whatever stopped hers goes on. */
  private endBotTurn(): void {
    this.botRunning = false;
    // Her last moves may have been quiet: the screen takes in where the game stands.
    this.ui.commit();
    if (this.turnStopped()) {
      // The turn did not end: no turn popup. An open window has flows of its own (U3, W2).
      this.armFinalBlowWindow();
    } else if (this.ui.gameState.currentTurn === this.ctl.viewerUid) {
      this.ui.showTurnPopupFor(this.ui.gameState);
      this.startPlayerInactivityTimer();
    }
  }

  /**
   * Willow's turn goes no further: somebody has won, or a final-blow window is open, whose
   * own flows take over (W1). Either comes where something resolves or deals damage. Read
   * from the controller: her moves are quiet.
   */
  private turnStopped(): boolean {
    return this.ui.matchOver(this.ctl.state) || finalBlowStriker(this.ctl.state) !== null;
  }

  private async botPlayPhase(gs: GameState): Promise<GameState> {
    const botPs = getPlayerState(gs, BOT_UID);

    // Play landscape (if allowed, no priority)
    const isP1Bot = gs.player1 === BOT_UID;
    const landThisTurn = isP1Bot ? gs.p1LandscapesThisTurn : gs.p2LandscapesThisTurn;
    const botTurnCount = isP1Bot ? gs.p1TurnCount : gs.p2TurnCount;
    const maxLand = Math.min(botTurnCount, 3);

    let landPlayed = landThisTurn;
    for (const c of [...botPs.hand]) {
      if (landPlayed >= maxLand || this.turnStopped()) break;
      if (CARD_DEFS[c.defId]?.type === 'landscape') {
        if (this.ui.actAs(BOT_UID, { t: 'playCard', cardId: c.id }, 'quiet')) {
          gs = this.ctl.state;
          landPlayed++;
          this.willow.recordBotAction(gs, BOT_UID, 'play_landscape', 0.1);
          this.ui.commit();
          await this.clock.delay(500);
        }
      }
    }

    // Play beings — Willow recommends play order
    const refreshedPs = getPlayerState(gs, BOT_UID);
    const beings = this.willow.recommendPlayOrder(
      gs, BOT_UID,
      refreshedPs.hand.filter(c => CARD_DEFS[c.defId]?.type === 'being'),
    );

    for (const c of beings) {
      if (this.turnStopped()) return this.ctl.state;
      const def = CARD_DEFS[c.defId];
      if (this.ui.actAs(BOT_UID, { t: 'playCard', cardId: c.id }, 'quiet')) {
        gs = this.ctl.state;
        const cost = def?.cost ?? 1;
        const action = def?.isFlyer ? 'play_flyer' : (`play_being_${Math.min(5, Math.max(1, cost))}` as any);
        this.willow.recordBotAction(gs, BOT_UID, action, 0.05 * cost);
        this.ui.commit();
        await this.clock.delay(400);

        if (gs.stack.length > 0) {
          // Hand priority to the player and run the shared priority loop, which
          // resolves the stack only once both sides have passed — and gives the bot
          // its own response window if the player answers.
          await this.driveStackPriority();
          if (this.turnStopped()) return this.ctl.state;
          this.ui.showUnshownPopup();
          gs = this.ctl.state;
          this.ui.commit();
          await this.clock.delay(400);
        }
      }
    }

    // Cast spells — Willow advises on targeting
    const currentPs = getPlayerState(gs, BOT_UID);
    const spells = currentPs.hand
      .filter(c => CARD_DEFS[c.defId]?.type === 'spell')
      .sort((a, b) => (CARD_DEFS[a.defId]?.cost ?? 0) - (CARD_DEFS[b.defId]?.cost ?? 0));

    for (const c of spells) {
      if (this.turnStopped()) return this.ctl.state;
      const def = CARD_DEFS[c.defId];
      if (!def || !def.cost) continue;
      let target: string | undefined;
      let actionLabel: string = 'skip';
      if (def.spellType === 'ignite' || def.spellType === 'spike') {
        const recommendation = this.willow.recommendSpellTarget(gs, BOT_UID, def.spellType);
        const playerPs = getPlayerState(gs, this.ctl.viewerUid);
        const playerBeings = playerPs.battlefield.filter(b => CARD_DEFS[b.defId]?.type === 'being');

        if (recommendation === 'best_being' && playerBeings.length > 0) {
          const best = playerBeings.sort((a, b) => (CARD_DEFS[b.defId]?.power ?? 0) - (CARD_DEFS[a.defId]?.power ?? 0))[0];
          target = best.id;
          actionLabel = def.spellType === 'ignite' ? 'cast_ignite_being' : 'cast_spike_being';
        } else {
          target = 'opponent';
          actionLabel = def.spellType === 'ignite' ? 'cast_ignite_opponent' : 'cast_spike_opponent';
        }
      } else if (def.spellType === 'grow') {
        target = undefined;
        actionLabel = 'cast_grow';
      } else if (def.spellType === 'cancel') {
        // Don't cast cancel proactively (save for response)
        continue;
      }

      if (!willPay(gs, BOT_UID, c, target)) continue;
      const play: GameAction = target ? { t: 'playCard', cardId: c.id, target } : { t: 'playCard', cardId: c.id };
      if (this.ui.actAs(BOT_UID, play, 'quiet')) {
        gs = this.ctl.state;
        this.willow.recordBotAction(gs, BOT_UID, actionLabel as any, 0.1);
        this.ui.commit();
        await this.clock.delay(400);

        if (gs.stack.length > 0) {
          await this.driveStackPriority();
          if (this.turnStopped()) return this.ctl.state;
          this.ui.showUnshownPopup();
          gs = this.ctl.state;
          this.ui.commit();
          await this.clock.delay(400);
        }
      }
    }

    return gs;
  }

  /** Willow's answer to the stack, if she has one. An error while she thinks is none: she passes, and the game goes on. */
  private answers(): boolean {
    try {
      return this.botTryRespond();
    } catch (e) {
      console.warn('Bot answer error:', e);
      return false;
    }
  }

  private botTryRespond(): boolean {
    const gs = this.ui.gameState;
    const myUid = this.ctl.viewerUid;
    const botPs = getPlayerState(gs, BOT_UID);

    // Staleness check: only respond if the bot actually has priority right now
    // and there is something on the stack from the player
    if (gs.priorityPlayer !== BOT_UID || gs.stack.length === 0) return false;

    const topEntry = gs.stack[gs.stack.length - 1];
    const topDef = CARD_DEFS[topEntry.cardDefId];
    // Only respond to the player's spells (not the bot's own)
    if (topEntry.playerId !== myUid) return false;

    // FINAL BLOW: inside a window Willow answers by its fixed rules, never with
    // Cancel, and nothing is recorded (W5). In its own window, over the player's
    // answer, it adds another blow so that its card is last again (W2); facing
    // the player's blows it races only when they would bring it below 1 (W3).
    // No plan: it passes.
    const striker = finalBlowStriker(gs);
    if (striker !== null) {
      const plan = striker === BOT_UID ? chooseFinalBlow(gs, BOT_UID) : answerFinalBlow(gs, BOT_UID);
      return plan !== null && this.botPlayBlows(plan);
    }

    // Ask Willow whether to counter
    const { action } = this.willow.shouldCounter(gs, BOT_UID);
    if (action === 'respond_cancel' && topDef?.type !== 'being') {
      const cancelCard = botPs.hand.find(c => CARD_DEFS[c.defId]?.spellType === 'cancel');
      if (cancelCard && willPay(gs, BOT_UID, cancelCard)) {
        if (this.ui.actAs(BOT_UID, { t: 'playCard', cardId: cancelCard.id, target: topEntry.id }, 'quiet')) {
          this.willow.recordBotAction(gs, BOT_UID, 'respond_cancel', 0.2);
          // The bot's response opened a fresh window (playCard resets the pass order)
          // and `playCard` already handed priority to the player, so the stack loop
          // picks straight up with the player's response window. No extra timer.
          this.ui.commit();
          return true;
        }
      }
    }
    this.willow.recordBotAction(gs, BOT_UID, 'respond_pass');
    return false;
  }
}
