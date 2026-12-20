import type { User, GameState, CardInstance, PlayerGameState, GamePhase } from '../types';
import { CARD_DEFS, ANCIENTS, MAX_LANDSCAPES_PER_TURN_HARD_CAP, WIN_CONDITION_FOI_SAC } from '../game/constants';
import {
  createInitialGameState, getPlayerState, getOpponentState,
  getPartialRitualMatches, isCardValidForRitualZone, priorityWindowMatches
} from '../game/engine';
import type { GameAction } from '../game/actions/types';
import { finalBlowPlan, type FinalBlowPlan } from '../game/finalBlow';
import { legalActionsForCard } from '../game/legal';
import { finalBlowStriker, isStarted } from '../game/pending';
import { LocalBotController } from '../match/LocalBotController';
import type { ActResult, MatchController, MatchUpdate } from '../match/MatchController';
import { GameClock } from '../match/local/clock';
import { BOT_UID, EARLY_PHASE_AUTO_MS } from '../match/local/WillowDriver';
import type { ApplyMode, PlayerWaitKind, WillowDriver, WillowUi } from '../match/local/WillowDriver';
import { esc } from '../ui/escape';
import { logText } from '../ui/logText';
import { refusalText, whyNotPlay } from '../ui/refusals';
import {
  CardGestures, attachQuestion, attachSheet, questionHtml, sheetHtml, sheetItems,
  type GameQuestion, type SheetItemId, type SheetView,
} from '../ui/CardActionSheet';
import { RotateHint, lockZoom } from '../ui/RotateHint';
import { skinUrl } from '../ui/skin';
import '../styles/board.css';
const BOT_SP_REWARD = 10;
const BOT_WIN_LIMIT = 3;

// ── Timing ───────────────────────────────────────────────────────────────────
/** Online: how often the countdown repaints and the viewer's own deadline is checked. */
const ONLINE_TICK_MS = 250;
/** Online: a timeout claim that changed nothing (lost, or refused) is sent again after this. */
const CLAIM_RETRY_MS = 5000;

/** A window with room for the whole board at once (styles/board.css). Any other has the phones' board. */
const WIDE = '(min-width: 901px) and (min-height: 501px)';
/** The wide board shows the log's last lines; the ones before them scroll. */
const WIDE_LOG_LINES = 30;
const PHASES: readonly GamePhase[] = ['replenish', 'draw', 'play1', 'combat', 'play2', 'end'];
const PHASE_NAMES: Readonly<Record<GamePhase, string>> = {
  replenish: 'Replenish', draw: 'Draw', play1: 'Play 1', combat: 'Combat', play2: 'Play 2', end: 'End',
};

/** A second click this near the first one is in the same spot (guardDoubleClick). */
const SAME_SPOT_PX = 24;

/** The striker's line in the final-blow popup, and over its blows in the stack popup. */
const FINAL_BLOW_LINE = 'You are at 0 WP. Nobody can respond until you pass.';
/** Why the screen does not send a fifth Field of Imagination use below 1 WP (the engine's reason too). */
const FIFTH_IMAGINATION_NEEDS_WP = 'You need at least 1 WP for the fifth Field of Imagination.';

const BOT_USER: User = {
  uid: BOT_UID,
  username: 'Willow',
  rank: 100,
  wins: 0,
  losses: 0,
  online: true,
  lastSeen: Date.now(),
  friends: [],
  avatarColor: '#ff2d55'
};

type NavCallback = (screen: string, data?: Record<string, unknown>) => void;
type BoardView = ReturnType<GameScreen['boardView']>;

/** The player's main pointer is a finger (a phone or a tablet): no hover, no double-click. */
function coarsePointer(): boolean {
  return typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
}

/** Which of a row's cards lie on their side, in their order: board.css overlaps them when they don't all fit. */
const fan = (cards: readonly boolean[]): string => {
  const lying = cards.filter(Boolean).length;
  return `--up:${cards.length - lying};--tap:${lying};--last:var(--${cards.at(-1) ? 'lying' : 'standing'})`;
};
/** The same for `n` cards that all stand. */
const upright = (n: number): string => fan(Array<boolean>(n).fill(false));
/** How the cards in the ritual zone stand there: one under the other, from three cards on in two columns. */
const stacked = (cards: number): string => `--cols:${cards > 2 ? 2 : 1};--rows:${Math.max(2, Math.ceil(cards / (cards > 2 ? 2 : 1)))}`;
/** A card lies on its side when it is tapped, and an attacker from the pick on, unless it flies. */
const lies = (c: CardInstance, attacking: boolean): boolean => c.exhausted || (attacking && !CARD_DEFS[c.defId]?.isFlyer);

/** The optional third constructor argument. */
export interface GameScreenOptions {
  /**
   * The match to show. Default: a new local game against Willow. A local game
   * needs a LocalBotController, through which Willow moves as its own player.
   */
  controller?: MatchController;
  /**
   * Online mode: the opponent is another client. Willow, the local timers,
   * pause and phase stops are off; the countdown runs from `state.deadline` on
   * the controller's clock, and the viewer's own timeouts (the 1 s auto-advance
   * of replenish and draw included) are sent as claimTimeout. Default: true when
   * the controller's kind is 'online'.
   */
  online?: boolean;
  /** The opponent's display name online (their presence name). Shown as text only. */
  opponentName?: string;
  /** The card backs (contract.ts SKIN_RE) of the viewer's deck and of the opponent's hand. None: the game's own. */
  cardBacks?: { readonly mine: string | null; readonly theirs: string | null };
}

/**
 * The game's screen, for a local game against Willow and for an online one: the board,
 * the input, the popups and panels, the countdown. It decides nothing: every move goes
 * to the controller (`act`), and every state comes back from it.
 *
 * In a local game Willow's driver (match/local/WillowDriver.ts) moves Willow, waits for
 * the player and runs the clocks. The screen paints what the driver holds and tells it
 * what the player did. Online `driver` is null.
 */
export class GameScreen {
  private container: HTMLElement;
  private currentUser: User;
  private readonly onNav: NavCallback;
  // The controller owns the game state. `gameState` is the state this screen
  // last took in (rendered and scheduled against), as master's field was.
  private readonly ctl: MatchController;
  /** The local controller (both seats move through it at once); null online. */
  private readonly local: LocalBotController | null;
  private readonly online: boolean;
  /** The player this screen renders for and moves as: the controller's viewer. */
  private readonly viewerUid: string;
  /** What the other player is called: Willow, or online their display name. Not escaped. */
  private readonly opponentName: string;
  /** The pictures for the viewer's deck and for the opponent's hand. */
  private readonly cardBacks: { readonly mine: string; readonly theirs: string };
  private readonly unsubscribe: () => void;
  /** Online: repaints the countdown and claims the viewer's own timeouts. */
  private onlineTickId: ReturnType<typeof setInterval> | null = null;
  /** Online: the last timeout claim, by state seq and match-clock time (one per state, retried). */
  private lastClaim: { seq: number; at: number } | null = null;
  /** Online: when this screen first saw the viewer's current replenish/draw step. */
  private earlySeen: { seq: number; at: number } | null = null;
  /** Online: why the match ended as no contest, once it has. */
  private noContest: string | null = null;
  /** Why the local game refused a move last. */
  private refusal = '';
  /** How the notification of the move in flight is taken; null: not our move ('set'). */
  private applyMode: ApplyMode | null = null;
  /** A discard modal is scheduled (scheduleDiscardModal). */
  private discardModalScheduled = false;
  /** The newest ritual popup not shown yet (showUnshownPopup). */
  private unshownPopup: string | null = null;
  private gameState: GameState;
  private selectedCard: string | null = null;
  /** The last click that counted: the button it pressed (null: none) and where (guardDoubleClick). */
  private lastClick: { button: string | null; x: number; y: number } = { button: null, x: 0, y: 0 };
  private blockDragPos: { x: number; y: number } | null = null;
  private mouseMoveHandler: ((e: MouseEvent) => void) | null = null;

  // SP award tracking (bot wins)
  private spAwarded = false;

  /** Willow's side of a local game, with its waits and clocks; null online, where there is neither. */
  private readonly driver: WillowDriver | null;
  /** Willow's turn or her blocks are running. */
  private get botRunning(): boolean { return this.driver?.botRunning ?? false; }
  /** The driver waits for the player, who may act although Willow's turn or a stack is running. */
  private get waitingOnPlayer(): boolean { return this.driver?.waitingOnPlayer ?? false; }

  // Set by destroy(); halts every loop so an abandoned screen stops acting.
  private destroyed = false;

  /** Online: the viewer's final blow is being sent, one move after another. */
  private strikeInFlight = false;
  /** The toasts' fade timers: stopped when a local game ends (the online end stops every timer). */
  private toastTimers = new Set<ReturnType<typeof setTimeout>>();
  /** The scheduled discard check (scheduleDiscardModal), stopped when a local game ends. */
  private discardCheckId: ReturnType<typeof setTimeout> | null = null;

  // Every setTimeout this screen schedules is registered with its clock so `destroy()`
  // can cancel all of them.
  private readonly clock = new GameClock();

  // UI state
  private gamePhase: 'ancient-selection' | 'playing' = 'ancient-selection';
  private showGraveyard: 'mine' | 'opp' | null = null;
  private showNewAncient = false;
  private showRitualModal = false;
  private showSettings = false;
  private dragCardId: string | null = null;
  private handOrder: string[] = [];
  private phaseBreakpoint: GamePhase | null = null;
  private showBreakpointPicker = false;
  private breakpointHitPhase: string | null = null;
  private gamePaused = false;
  /** The in-app question on screen (ui/CardActionSheet.ts), or null. */
  private question: GameQuestion | null = null;
  /** The card action sheet on screen: its card, whether its details are open, when it opened. */
  private sheet: { cardId: string; details: boolean; openedAt: number } | null = null;
  /** Whether the scrolling field (a phone's board) has been shown at its foot once. */
  private fieldPlaced = false;
  /** Touch and hold, and a finger's taps on the cards (ui/CardActionSheet.ts). */
  private readonly gestures: CardGestures;
  /** "Turn your phone sideways" over the board of a phone held upright (ui/RotateHint.ts). */
  private readonly rotateHint = new RotateHint();
  /** Gives the page its zoom back (taken while the board is on screen). */
  private readonly releaseZoom: () => void;
  /** Whether the window has room for the wide board; null where nothing can say (the phones' board then). */
  private readonly wide = typeof matchMedia === 'function' ? matchMedia(WIDE) : null;
  /** The window has got room for the other board. Not under a dialog, which a render would close: the next one draws it. */
  private readonly onWide = () => {
    if (!this.container.querySelector('.overlay')) this.render();
  };

  // Ritual popup dismiss timer
  private ritualPopupTimerId: ReturnType<typeof setTimeout> | null = null;

  // Turn popup state
  private turnPopupVisible = false;
  private turnPopupIsMyTurn = false;
  private turnPopupTimerId: ReturnType<typeof setTimeout> | null = null;

  // Spacebar listener
  private spacebarHandler: ((e: KeyboardEvent) => void) | null = null;

  constructor(currentUser: User, onNav: NavCallback, opts: GameScreenOptions = {}) {
    this.currentUser = currentUser;
    this.onNav = onNav;
    this.container = document.createElement('div');
    this.container.className = 'game-screen';
    // A finger's way to the card actions: the listeners stay on the root through every render.
    this.gestures = new CardGestures(this.container, this.clock, {
      longPress: (cardId) => this.openSheet(cardId),
      tap: (cardId) => this.tapCard(cardId),
    });
    this.container.addEventListener('click', (e) => this.guardDoubleClick(e), true);
    // A pinch fights the long press and the board's own gestures (retention §6.3).
    this.releaseZoom = lockZoom();

    const injected = opts.controller;
    this.online = opts.online ?? injected?.kind === 'online';
    if (this.online) {
      if (!injected) throw new Error('GameScreen: an online game needs its controller');
      this.local = null;
      this.ctl = injected;
    } else {
      const local = injected ?? new LocalBotController(
        createInitialGameState('local_bot_game', currentUser.uid, BOT_UID), currentUser.uid,
      );
      if (!(local instanceof LocalBotController)) {
        throw new Error('GameScreen: a local game needs a LocalBotController');
      }
      this.local = local;
      this.ctl = local;
    }
    this.viewerUid = this.ctl.viewerUid;
    this.cardBacks = { mine: skinUrl(opts.cardBacks?.mine ?? null), theirs: skinUrl(opts.cardBacks?.theirs ?? null) };
    this.opponentName = this.online ? opts.opponentName ?? 'Opponent' : BOT_USER.username;
    this.gameState = this.ctl.state;
    // A game handed over with both Ancients chosen (online: a rejoin) skips the picker.
    if (isStarted(this.gameState) || this.gameState.winner || this.gameState.aborted || this.noContest !== null) this.gamePhase = 'playing';
    this.unsubscribe = this.ctl.subscribe((u) => this.onUpdate(u));
    // Initialize hand order
    this.handOrder = getPlayerState(this.gameState, this.viewerUid).hand.map(c => c.id);

    // Track mouse position for block drag-line
    this.mouseMoveHandler = (e: MouseEvent) => {
      this.blockDragPos = { x: e.clientX, y: e.clientY };
      this.updateBlockLinesSVG();
    };
    document.addEventListener('mousemove', this.mouseMoveHandler);

    // Spacebar passes priority (or dismisses turn popup)
    this.spacebarHandler = (e: KeyboardEvent) => {
      if (e.code !== 'Space' || e.repeat) return;
      e.preventDefault();
      if (this.turnPopupVisible) {
        this.dismissTurnPopup();
        return;
      }
      // A paused game and an open modal both mean the player is not looking at the
      // board; passing priority from under them was how the target picker ended up
      // confirming into a state that had already moved on.
      if (this.isHalted()) return;
      if (this.hasOpenModal()) return;
      if (!this.botRunning || this.waitingOnPlayer) {
        this.handlePassPriority();
      }
    };
    document.addEventListener('keydown', this.spacebarHandler);

    // Not for a match already over (opened after its end, e.g. a reload): nothing runs on.
    if (this.online && !this.matchOver(this.gameState)) {
      this.onlineTickId = setInterval(() => this.onlineTick(), ONLINE_TICK_MS);
    }

    // Willow takes the other seat of a local game. Online there is no Willow.
    this.driver = this.local ? this.local.startWillow(this.willowUi(), this.clock) : null;

    this.wide?.addEventListener('change', this.onWide);
    this.render();
  }

  getElement(): HTMLElement {
    return this.container;
  }

  /** What Willow's driver may see and ask of this screen. */
  private willowUi(): WillowUi {
    const screen = this;
    return {
      get gameState() { return screen.gameState; },
      get gamePhase() { return screen.gamePhase; },
      get gamePaused() { return screen.gamePaused; },
      get breakpointHitPhase() { return screen.breakpointHitPhase; },
      matchOver: (gs) => this.matchOver(gs),
      isOwnWindowOnEmptyStack: (gs) => this.isOwnWindowOnEmptyStack(gs),
      actAs: (uid, action, mode) => this.actAs(uid, action, mode),
      act: (action, mode) => this.act(action, mode),
      commit: () => this.commit(),
      render: () => this.render(),
      updateTimerDisplay: () => this.updateTimerDisplay(),
      showTurnPopupFor: (gs) => this.showTurnPopupFor(gs),
      showUnshownPopup: () => this.showUnshownPopup(),
      handlePassPriority: () => this.handlePassPriority(),
    };
  }

  /**
   * Take in the controller's latest state the way master's setState took a new
   * one: hand order, Willow's notifications, popups, and the bot and priority
   * scheduling. The screen never makes a state of its own.
   */
  private setState(): void {
    const newState = this.ctl.state;
    const myUid = this.viewerUid;
    // Online the picker closes once both Ancients are in, or the match ended (a
    // no contest included, e.g. a void because an Ancient was never picked), so
    // renderGame draws the result with its Return to Lobby.
    if (this.online && this.gamePhase === 'ancient-selection'
        && (isStarted(newState) || newState.winner || newState.aborted || this.noContest !== null)) {
      this.gamePhase = 'playing';
    }
    const oldHand = getPlayerState(this.gameState, myUid).hand.map(c => c.id);
    const newHand = getPlayerState(newState, myUid).hand.map(c => c.id);

    // Add new cards to handOrder
    for (const id of newHand) {
      if (!this.handOrder.includes(id)) this.handOrder.push(id);
    }
    // Remove played cards
    this.handOrder = this.handOrder.filter(id => newHand.includes(id));

    // Keep old order for preserved cards
    const preserved = this.handOrder.filter(id => oldHand.includes(id) && newHand.includes(id));
    const newCards = this.handOrder.filter(id => !preserved.includes(id));
    this.handOrder = [...preserved, ...newCards];

    // Clear player inactivity timer on every state change (action resets it)
    this.driver?.clearPlayerInactivityTimer();

    // If a priority window was open for the player and their action handed priority
    // away (they responded on the stack), the window is over: report it as 'acted' so the
    // driving loop gives the *bot* its response window rather than resolving immediately.
    const playerReleasedPriority = this.waitingOnPlayer
      && this.gameState.priorityPlayer === myUid
      && newState.priorityPlayer !== myUid;
    // The player's final-blow wait is over once their window's empty stack is behind
    // them: a blow is on the stack (the striker keeps priority, so the check above
    // does not see it), or the window was decided.
    const finalBlowMovedOn = this.driver?.isWaitingFor('finalBlow') && !this.isOwnWindowOnEmptyStack(newState);

    // Detect turn change — show popup
    const turnChanged = this.gameState.currentTurn !== newState.currentTurn;
    // Detect phase breakpoint hit
    const phaseChanged = this.gameState.phase !== newState.phase;
    const wasNotOver = !this.gameState.winner;

    this.gameState = newState;
    // Settle BEFORE rendering: settling clears `waitingOnPlayer`, and rendering first
    // would paint the player's "Pass Priority" button for a window they have already
    // given up. The awaiting loop resumes on a microtask, i.e. after this render.
    if (playerReleasedPriority || finalBlowMovedOn) this.driver?.settlePlayerWait('acted');
    this.render();
    this.updateTimerDisplay();

    if (this.driver) {
      // Notify Willow of player actions (detect cards leaving player's hand)
      this.driver.willowDetectPlayerActions(myUid, newState);

      // Notify Willow when game ends
      if (newState.winner && wasNotOver) {
        this.driver.willow.onGameEnd(newState.winner, BOT_UID);
      }
    }

    // Phase breakpoint notification
    if (phaseChanged && this.phaseBreakpoint && newState.phase === this.phaseBreakpoint &&
        newState.currentTurn === myUid && !newState.winner) {
      this.breakpointHitPhase = newState.phase;
      this.driver?.clearPlayerInactivityTimer();
      this.driver?.haltPlayerWaitClock();
      this.driver?.clearPriorityCountdown();
      this.render();
    }

    // Show the ritual popup raised since the last one shown, once.
    this.showUnshownPopup();

    // Show turn popup on turn switch
    if (turnChanged && !newState.winner) {
      this.showTurnPopupFor(newState);
    }

    // Locally, start whatever the game waits on now. Online there is no bot to schedule
    // and no local clock to start.
    this.driver?.schedule(newState);
  }

  /** True when any blocking modal/overlay is currently on screen. */
  private hasOpenModal(): boolean {
    return !!this.container.querySelector('.overlay')
      || this.showBreakpointPicker
      || this.breakpointHitPhase !== null
      || this.showRitualModal
      || this.showSettings
      || this.question !== null
      || this.sheet !== null;
  }

  private showRitualPopupToast(msg: string): void {
    // Remove any existing popup
    this.container.querySelector('#ritual-toast')?.remove();
    if (this.ritualPopupTimerId !== null) clearTimeout(this.ritualPopupTimerId);

    const popup = document.createElement('div');
    popup.id = 'ritual-toast';
    popup.className = 'ritual-toast';
    popup.innerHTML = `
      <div class="ritual-toast-icon">🔮</div>
      <div class="ritual-toast-msg">${esc(msg)}</div>
      <div class="ritual-toast-sub">RITUAL ACTIVATED</div>
    `;
    this.container.appendChild(popup);

    this.ritualPopupTimerId = this.toastLater(() => {
      popup.classList.add('ritual-toast-fade');
      this.toastLater(() => popup.remove(), 600);
      this.ritualPopupTimerId = null;
    }, 3500);
  }

  /** `later` for a toast's fade: tracked so the end of a local game can stop it (stopForMatchEnd). */
  private toastLater(fn: () => void, ms: number): ReturnType<typeof setTimeout> {
    const id = this.clock.later(() => {
      this.toastTimers.delete(id);
      fn();
    }, ms);
    this.toastTimers.add(id);
    return id;
  }

  /**
   * A short message for this player only, e.g. a move the game refused (D3 R4).
   * Never part of the shared game log. Like the ritual toast it lives until the
   * next render: show it after rendering. On the wide board it stands in the line
   * in the middle, which covers no card; on a phone it looks like the ritual toast.
   */
  private showNoticeToast(msg: string): void {
    this.container.querySelector('#notice-toast')?.remove();
    const toast = document.createElement('div');
    toast.id = 'notice-toast';
    toast.className = 'ritual-toast';
    const icon = document.createElement('div');
    icon.className = 'ritual-toast-icon';
    icon.textContent = '⚠';
    const text = document.createElement('div');
    text.className = 'ritual-toast-msg';
    text.textContent = msg;
    toast.append(icon, text);
    const band = this.container.classList.contains('wide') ? this.container.querySelector('.center-phase-banner') : null;
    (band ?? this.container).appendChild(toast);
    this.toastLater(() => {
      toast.classList.add('ritual-toast-fade');
      this.toastLater(() => toast.remove(), 600);
    }, 2500);
  }

  /**
   * Show the ritual popup raised since the last one shown, if any. Each popup is
   * one reducer event (D3: shown once per seq). A popup raised on a quiet or
   * commit path waits here for the next setState or bot-path check, where
   * master's state-held popup showed. Not once the match is over (the ending
   * move can raise one), in either mode: nothing shows over the result, no
   * fade runs on.
   */
  private showUnshownPopup(): void {
    const msg = this.unshownPopup;
    if (msg === null) return;
    this.unshownPopup = null;
    if (this.matchOver(this.gameState)) return;
    this.showRitualPopupToast(msg);
  }

  /** The other player's name for a template: escaped. */
  private get them(): string {
    return esc(this.opponentName);
  }

  /** A card that a log line names by its id, where it is now: "your Insect", "Willow's Pondus". */
  private loggedCard(gs: GameState, id: string): string | null {
    for (const ps of [getPlayerState(gs, this.viewerUid), getOpponentState(gs, this.viewerUid)]) {
      const card = [ps.battlefield, ps.yard, ps.exile, ps.hand, ps.limbo, ps.ritualZone, ps.deck].flat().find(c => c.id === id);
      if (card) return this.ownedCard(ps.uid, card.defId);
    }
    return null;
  }

  /** The last `n` lines of the log, in words; `data-line` keeps each as the game wrote it. */
  private buildLog(gs: GameState, n: number): string {
    const me = this.viewerUid;
    const reader = {
      me, them: gs.player1 === me ? gs.player2 : gs.player1, name: this.opponentName, card: (id: string) => this.loggedCard(gs, id),
    };
    return (gs.log || []).slice(-n)
      .map(l => `<div class="game-log-entry" data-line="${esc(l)}">&gt; ${esc(logText(l, reader))}</div>`).join('');
  }

  /** The viewer is the defender in a blocks step. Cards on the stack are played out first. */
  private isDefendingBlocks(gs: GameState): boolean {
    return gs.phase === 'combat' && gs.combatStep === 'blocks' && gs.currentTurn !== this.viewerUid && gs.stack.length === 0;
  }

  /**
   * Online, every 250 ms: repaint the countdown, and when the viewer's own
   * deadline has passed, claim it (the reducer applies the wait's default, as
   * master's local timers did). Replenish and draw are claimed after a beat
   * (master's 1 s auto-advance). Only the viewer's own waits: claiming for an
   * idle opponent is left to the match layer.
   *
   * A controller that claims timeouts itself (`claimsTimeouts`, match-resilience's
   * deadline watcher) owns all of this: the screen then only paints, so no
   * timeout is ever claimed twice. The claims here are the fallback for
   * controllers without one (the test fakes and the loopback pair).
   */
  private onlineTick(): void {
    if (this.destroyed) return;
    this.updateTimerDisplay();
    if (this.ctl.claimsTimeouts === true) return;
    const gs = this.ctl.state;
    const d = gs.deadline;
    if (this.noContest !== null || gs.winner || gs.aborted || !d || !d.actors.includes(this.viewerUid)) return;
    const now = this.ctl.now();
    if (d.kind === 'early') {
      if (this.earlySeen?.seq !== gs.seq) this.earlySeen = { seq: gs.seq, at: now };
      if (now - this.earlySeen.at < EARLY_PHASE_AUTO_MS && now < d.at) return;
    } else if (now < d.at) {
      return;
    }
    if (this.lastClaim?.seq === gs.seq && now - this.lastClaim.at < CLAIM_RETRY_MS) return;
    this.lastClaim = { seq: gs.seq, at: now };
    this.act({ t: 'claimTimeout' });
  }

  /** Online: the countdown of whoever the game waits on, from `state.deadline`. */
  private paintOnlineTimer(el: HTMLElement): void {
    const gs = this.gameState;
    const d = gs.deadline;
    if (!d || gs.winner || gs.aborted || this.noContest !== null) {
      el.style.display = 'none';
      el.textContent = '';
      return;
    }
    const remaining = Math.max(0, d.at - this.ctl.now());
    const secs = Math.ceil(remaining / 1000);
    const mine = d.actors.includes(this.viewerUid);
    // A final-blow window on its empty stack: the striker's clock, whose timeout declines.
    const label = d.kind === 'finalBlow' ? (mine ? 'your final blow' : `${this.opponentName}'s final blow`)
      : !mine ? this.opponentName : d.kind === 'blocks' ? 'blocks' : 'you';
    el.style.display = '';
    el.textContent = `⏱ ${secs}s · ${label}`;
    el.style.color = remaining <= 5000 ? 'var(--red)' : 'var(--gold)';
  }

  private showTurnPopupFor(gs: GameState): void {
    const myUid = this.viewerUid;
    if (this.turnPopupTimerId !== null) clearTimeout(this.turnPopupTimerId);
    this.turnPopupVisible = true;
    this.turnPopupIsMyTurn = gs.currentTurn === myUid;
    this.render();
    this.turnPopupTimerId = this.clock.later(() => {
      this.dismissTurnPopup();
    }, 3000);
  }

  private dismissTurnPopup(): void {
    if (this.turnPopupTimerId !== null) {
      clearTimeout(this.turnPopupTimerId);
      this.turnPopupTimerId = null;
    }
    this.turnPopupVisible = false;
    this.render();
  }

  private buildTurnPopup(): string {
    const titleClass = this.turnPopupIsMyTurn ? 'yours' : 'bots';
    const titleText = this.turnPopupIsMyTurn ? '⚔ YOUR TURN' : `${this.online ? '👤' : '🤖'} ${this.them}'s turn`;
    // Phase stops halt a local game only.
    const yieldBtn = this.turnPopupIsMyTurn && !this.online
      ? `<button id="btn-turn-popup-yield" class="btn-gold" style="font-size:8px;padding:5px 10px">🔴 Stop at Play 1</button>`
      : '';
    return `
      <div class="turn-popup-overlay" id="turn-popup-overlay">
        <div class="turn-popup">
          <div class="turn-popup-title ${titleClass}">${titleText}</div>
          <div class="turn-popup-hint">SPACE or click Okay to continue</div>
          <div class="turn-popup-buttons">
            <button id="btn-turn-popup-okay" class="btn-green" style="font-size:9px;padding:6px 14px">Okay</button>
            ${yieldBtn}
          </div>
        </div>
      </div>
    `;
  }

  /**
   * True while the game is deliberately stopped and nothing should act: the driver's
   * word. Online there is no pause and no phase stop, only a screen that was left.
   */
  private isHalted(): boolean {
    return this.driver ? this.driver.isHalted() : this.destroyed;
  }

  // ── State commit ───────────────────────────────────────────────────────────

  /**
   * Take in the controller's latest state from a priority/bot path and refresh
   * the view.
   *
   * Unlike `setState` this does not re-enter the bot/priority scheduling — the
   * caller is already inside that flow. It exists so no priority path can leave a
   * stale action bar or a stale clock behind, which is what happened when these
   * paths did `this.gameState = …; this.render();` by hand.
   */
  private commit(): void {
    this.gameState = this.ctl.state;
    this.render();
    this.updateTimerDisplay();
  }

  // ── Moves through the controller ──────────────────────────────────────────

  /**
   * Every change of the game arrives here, our own moves included. A move made
   * by this screen is taken as its call site asked (`applyMode`); anything else
   * is taken like master's setState.
   */
  private onUpdate(u: MatchUpdate): void {
    if (this.destroyed) return;
    for (const e of u.events) if (e.k === 'popup') this.unshownPopup = e.message;
    if (u.noContest) this.noContest = u.noContest.why || 'No contest';
    if (this.matchOver(u.state)) this.stopForMatchEnd();
    const mode = this.applyMode ?? 'set';
    if (mode === 'set') this.setState();
    else if (mode === 'commit') this.commit();
  }

  /**
   * The match is over: the state has a winner or was aborted, or (online) the
   * match ended as no contest. The same in a local game against Willow and
   * online (the owner's rule, 3 Dec: panels close when a game ends).
   */
  private matchOver(gs: GameState): boolean {
    return !!gs.winner || !!gs.aborted || this.noContest !== null;
  }

  /**
   * The match is over (a winner, an abort, or no contest): nothing scheduled
   * before it acts or draws afterwards, and every panel the player had open
   * closes. The render that follows draws the board and the result's overlay
   * only (the win overlay, or the no-contest overlay).
   *
   * Online the tick stops (the countdown is hidden and no timeout is claimed
   * any more), and every pending timer is cancelled: the turn popup's (the
   * popup closes), a discard check, the toasts' fades. Locally the same timer
   * set also holds Willow's delay() timers, which its loops await: cancelling
   * them would leave those loops waiting for ever. So only the screen's own
   * timers stop here: the turn popup's, the toasts' fades and the discard check.
   * The controller has stopped the driver's (the inactivity clock, a wait's clock
   * and the countdown, and the watchdog) with the move that ended the game.
   */
  private stopForMatchEnd(): void {
    if (this.onlineTickId !== null) {
      clearInterval(this.onlineTickId);
      this.onlineTickId = null;
    }
    if (this.online) {
      this.clock.clearAllTimeouts();
    } else {
      this.clock.clearLater(this.turnPopupTimerId);
      for (const id of this.toastTimers) this.clock.clearLater(id);
      this.clock.clearLater(this.discardCheckId);
    }
    this.toastTimers.clear();
    this.discardCheckId = null;
    this.turnPopupTimerId = null;
    this.turnPopupVisible = false;
    this.ritualPopupTimerId = null;
    this.discardModalScheduled = false;
    // Every panel closes; renderGame draws none of the state's prompts either.
    this.showGraveyard = null;
    this.showNewAncient = false;
    this.showRitualModal = false;
    this.showSettings = false;
    this.showBreakpointPicker = false;
    this.breakpointHitPhase = null;
    this.gamePaused = false;
    this.question = null;
    this.sheet = null;
    this.gestures.cancel();
  }

  /**
   * One move by `uid` (the player, or Willow as its own player). Applied at once;
   * its notification is taken as `mode` says. Returns true when it was accepted.
   */
  private actAs(uid: string, action: GameAction, mode: ApplyMode): boolean {
    if (!this.local) {
      // Online: only the viewer moves, and the move comes back as a notification.
      if (uid !== this.viewerUid) return false;
      void this.submit(action);
      return true;
    }
    const outer = this.applyMode;
    this.applyMode = mode;
    try {
      const r = this.local.actNow(action, uid);
      if (!r.ok) this.refusal = r.reason;
      return r.ok;
    } finally {
      this.applyMode = outer;
    }
  }

  /**
   * Online: send the viewer's move. The state changes only when the move comes
   * back (onUpdate); a refusal is a toast for this player only (D3 R4) and a
   * redraw of the state as it is. Resolves true when the move was accepted.
   */
  private async submit(action: GameAction): Promise<boolean> {
    let result: ActResult;
    try {
      result = await this.ctl.act(action);
    } catch (e) {
      result = { ok: false, reason: e instanceof Error ? e.message : String(e) };
    }
    if (result.ok) return true;
    if (this.destroyed) return false;
    // Redraw first: a render clears whatever is appended to the screen. A timeout
    // claim can lose a race to the opponent's move; nothing to tell then. Nor
    // once the match is over: its result is the answer.
    this.render();
    if (action.t !== 'claimTimeout' && !this.matchOver(this.gameState)) {
      this.showNoticeToast(refusalText(result.reason, this.opponentName));
    }
    return false;
  }

  /** A move by the player's own hand: one that the game refuses says why. Online `submit` says it, when the answer comes. */
  private tryMove(action: GameAction): void {
    if (!this.act(action)) this.showNoticeToast(refusalText(this.refusal, this.opponentName));
  }

  /** Online: send `actions` one after another; stop at the first one refused (submit says why). */
  private async submitInOrder(actions: readonly GameAction[]): Promise<void> {
    for (const action of actions) {
      if (!(await this.submit(action))) return;
    }
  }

  /** The player's move, taken like master's setState unless `mode` says otherwise. */
  private act(action: GameAction, mode: ApplyMode = 'set'): boolean {
    return this.actAs(this.viewerUid, action, mode);
  }

  // ── Priority countdown ─────────────────────────────────────────────────────

  /**
   * The only writer for the countdown element. Owns text, colour *and* visibility,
   * so the clock is never left hidden by a render that happened before it started.
   */
  private updateTimerDisplay(): void {
    const el = this.container.querySelector<HTMLElement>('#priority-timer');
    if (!el) return;
    if (!this.driver) {
      this.paintOnlineTimer(el);
      return;
    }
    const { priorityTimerEndMs, priorityTimerOwner } = this.driver;
    if (priorityTimerEndMs === null) {
      el.style.display = 'none';
      el.textContent = '';
      return;
    }
    const remaining = Math.max(0, priorityTimerEndMs - this.clock.now());
    const secs = Math.ceil(remaining / 1000);
    const label = priorityTimerOwner === 'bot' ? this.opponentName
      : priorityTimerOwner === 'blocks' ? 'blocks'
      : 'you';
    el.style.display = '';
    el.textContent = `⏱ ${secs}s · ${label}`;
    el.style.color = remaining <= 5000 ? 'var(--red)' : 'var(--gold)';
  }

  // ── FINAL BLOW (the owner's 0 WP rules, 3 Dec 2026) ──────────────────────
  //
  // A player who hits zero may get a final-blow window (`state.finalBlow`, see
  // game/finalBlow.ts): on its empty stack only the striker acts, and it keeps
  // priority after each blow until it passes. The engine opens, gates and
  // decides windows; the screen draws the striker's popup and plays its choice
  // (U1). Locally Willow's driver runs the clocks (U3) and Willow's part (W1-W3).

  /** The viewer's own final-blow window is open on its empty stack: the popup's moment. */
  private isOwnWindowOnEmptyStack(gs: GameState): boolean {
    return finalBlowStriker(gs) === this.viewerUid && gs.stack.length === 0 && !this.matchOver(gs);
  }

  /**
   * U1 "Final blow": the player plays finalBlowPlan's moves in order, the
   * harvests and then each cast at the opponent. Locally one chain of moves,
   * taken in once at the end; online one move after another, stopping at the
   * first one refused (its toast says why).
   */
  private strikeFinalBlow(): void {
    const gs = this.ctl.state;
    if (this.isHalted() || this.strikeInFlight || !this.isOwnWindowOnEmptyStack(gs)) return;
    const plan = finalBlowPlan(gs, this.viewerUid);
    if (!plan) return;
    if (this.online) {
      this.strikeInFlight = true;
      void this.submitInOrder(plan.actions).finally(() => { this.strikeInFlight = false; });
      return;
    }
    let refused = false;
    for (const action of plan.actions) {
      if (!this.act(action, 'quiet')) {
        refused = true;
        break;
      }
    }
    this.setState();
    // After the render: a render clears whatever is appended to the screen.
    if (refused) this.showNoticeToast('That final blow is not possible any more.');
  }

  /** U1 "Accept defeat": the striker's pass on its window's empty stack, which declines. */
  private declineFinalBlow(): void {
    if (this.isHalted() || !this.isOwnWindowOnEmptyStack(this.ctl.state)) return;
    this.act({ t: 'passPriority' });
  }

  // ── Rendering ───────────────────────────────────────────────────────────────

  private render(): void {
    if (this.gamePhase === 'ancient-selection') {
      this.renderAncientSelection();
      return;
    }
    this.renderGame();
  }

  private renderAncientSelection(): void {
    const ancientCards = ANCIENTS.map(defId => {
      const def = CARD_DEFS[defId];
      if (!def) return '';
      const imgTag = def.imageUrl
        ? `<img src="${def.imageUrl}" alt="${def.name}" style="width:100%;height:100%;object-fit:cover" onerror="this.style.display='none'" />`
        : '';
      return `
        <div class="ancient-select-card" data-id="${defId}">
          <div class="ancient-select-img">${imgTag}<span class="ancient-select-emoji">⭐</span></div>
          <div class="ancient-select-name">${def.name}</div>
          <div class="ancient-select-desc">${def.description}</div>
        </div>
      `;
    }).join('');

    // A finger has no double-click: there the Ancient is used from its sheet (touch and hold).
    const howToUse = coarsePointer()
      ? 'Touch and hold your Ancient during the game to use its ability. Choose wisely.'
      : 'Double-click your Ancient during the game to use its ability. Choose wisely.';
    this.container.innerHTML = `
      <div class="ancient-selection-screen${this.online ? ' is-online' : ''}">
        <div class="ancient-selection-header">
          <h1 class="ancient-selection-title">⭐ CHOOSE YOUR ANCIENT ⭐</h1>
          <p class="ancient-selection-subtitle">${this.online && getPlayerState(this.gameState, this.viewerUid).ancient
            ? `Waiting for ${esc(this.opponentName)} to choose…`
            : howToUse}</p>
          <button type="button" id="btn-picker-back" class="ancient-selection-back">${this.online ? '← Leave match' : '← Back'}</button>
        </div>
        <div class="ancient-selection-grid">
          ${ancientCards}
        </div>
      </div>
      ${this.question?.picker ? questionHtml(this.question) : ''}
    `;
    this.container.querySelector('#btn-picker-back')?.addEventListener('click', () => this.leavePicker());
    this.attachQuestionListeners();

    this.container.querySelectorAll<HTMLElement>('.ancient-select-card').forEach(el => {
      el.addEventListener('click', () => {
        const defId = el.dataset.id!;
        const myUid = this.viewerUid;
        if (this.online) {
          // Only the viewer's own pick: the opponent picks on their client, and the
          // replenish and draw steps advance by the early timeout (onlineTick).
          if (!getPlayerState(this.ctl.state, myUid).ancient) this.act({ t: 'selectAncient', defId });
          return;
        }
        // One chain of moves, taken in once at the end (as master's local `gs`).
        this.act({ t: 'selectAncient', defId }, 'quiet');
        this.driver?.pickAncient();
        // Kick off replenish/draw for player's first turn (only the turn player can
        // advance: on Willow's turn master's two advances changed nothing)
        if (this.ctl.state.currentTurn === myUid) {
          this.act({ t: 'advancePhase' }, 'quiet'); // replenish → draw
          this.act({ t: 'advancePhase' }, 'quiet'); // draw → play1
        }
        this.handOrder = getPlayerState(this.ctl.state, myUid).hand.map(c => c.id);
        this.gamePhase = 'playing';
        this.setState();
      });
    });
  }

  /**
   * The picker's way back. Against Willow nothing is lost: straight back to where the game was
   * started from. Online it leaves a match that goes on without the player, so it asks first.
   */
  private leavePicker(): void {
    if (!this.online) {
      this.onNav('lobby');
      return;
    }
    const picked = !!getPlayerState(this.gameState, this.viewerUid).ancient;
    this.ask({
      title: 'Leave this match?',
      body: (picked
        ? 'Once both Ancients are in, staying away loses it.'
        : 'Without your Ancient it ends as no contest when the time to choose runs out.')
        + ' Return to match, in the lobby, brings you back.',
      confirm: 'Leave',
      cancel: 'Stay',
      picker: true,
      onConfirm: () => this.onNav('lobby'),
    });
  }

  // ── The in-app question (ui/CardActionSheet.ts) ────────────────────────────

  /** Ask before a move that cannot be undone; the move runs on yes. */
  private ask(question: GameQuestion): void {
    this.question = question;
    this.render();
  }

  /**
   * The question's answer. It closes first, without a render (the board under it is as it was
   * drawn); yes then runs its move inside this click, as a click on the board would.
   */
  private answerQuestion(yes: boolean): void {
    const question = this.question;
    this.question = null;
    this.container.querySelector('#game-question')?.remove();
    if (yes && question) question.onConfirm();
  }

  private attachQuestionListeners(): void {
    if (!this.question) return;
    attachQuestion(this.container, () => this.answerQuestion(true), () => this.answerQuestion(false));
  }

  /** Concede: the settings close and the game ends as the player's loss. */
  private askConcede(): void {
    this.ask({
      title: '🏳 Concede this game?',
      body: 'This will count as a loss.',
      confirm: 'Concede',
      onConfirm: () => {
        if (this.matchOver(this.gameState)) return;
        this.showSettings = false;
        this.driver?.willow.onGameEnd(BOT_UID, BOT_UID);
        // Master set the winner and rendered, without re-scheduling anything.
        if (!this.act({ t: 'concede' }, 'commit')) this.render();
      },
    });
  }

  /** Sacrifice the Ancient (any time; the reducer decides). */
  private askSacrificeAncient(): void {
    this.ask({
      title: 'Sacrifice your Ancient?',
      body: 'This cannot be undone.',
      confirm: 'Sacrifice',
      onConfirm: () => { this.act({ t: 'sacrificeAncient' }); },
    });
  }

  /** Last Breath may be asked for on the player's own turn, while Willow isn't moving. */
  private lastBreathOpen(): boolean {
    return this.gameState.currentTurn === this.viewerUid && !(this.botRunning && !this.waitingOnPlayer);
  }

  private askLastBreath(): void {
    if (!this.lastBreathOpen()) return;
    this.ask({
      title: '💀 Last Breath',
      body: 'Exile your entire yard and set WP to 1?',
      confirm: 'Last Breath',
      onConfirm: () => {
        if (this.lastBreathOpen()) this.act({ t: 'lastBreath' });
      },
    });
  }

  // ── The card action sheet (ui/CardActionSheet.ts) ──────────────────────────

  /**
   * A card the player sees on the board: their own in the hand, in play, in the ritual zone or as
   * the Ancient; the opponent's in play, in the ritual zone or as the Ancient. Null otherwise.
   */
  private boardCard(gs: GameState, cardId: string): { card: CardInstance; mine: boolean; zone: 'hand' | 'battlefield' | 'ritual' | 'ancient' } | null {
    const mine = getPlayerState(gs, this.viewerUid);
    const theirs = getOpponentState(gs, this.viewerUid);
    for (const [ps, isMine] of [[mine, true], [theirs, false]] as const) {
      if (ps.ancient?.id === cardId) return { card: ps.ancient, mine: isMine, zone: 'ancient' };
      const inPlay = ps.battlefield.find(c => c.id === cardId);
      if (inPlay) return { card: inPlay, mine: isMine, zone: 'battlefield' };
      const inRitual = ps.ritualZone.find(c => c.id === cardId);
      if (inRitual) return { card: inRitual, mine: isMine, zone: 'ritual' };
    }
    const inHand = mine.hand.find(c => c.id === cardId);
    return inHand ? { card: inHand, mine: true, zone: 'hand' } : null;
  }

  /** Open a card's sheet (a long press, or a tap on a card without a tap action). */
  private openSheet(cardId: string): void {
    const gs = this.gameState;
    if (this.destroyed || this.gamePhase !== 'playing' || this.matchOver(gs) || this.question) return;
    if (!this.boardCard(gs, cardId)) return;
    this.sheet = { cardId, details: false, openedAt: this.clock.now() };
    this.render();
  }

  /**
   * A finger's tap on a card. The player's own Ancient, landscapes and cards in the ritual zone
   * have no tap action (the mouse uses them with a double- or right-click): the tap opens their
   * sheet. Every other card keeps its tap.
   */
  private tapCard(cardId: string): boolean {
    const where = this.boardCard(this.gameState, cardId);
    if (!where?.mine) return false;
    const landscape = CARD_DEFS[where.card.defId]?.type === 'landscape';
    if (where.zone !== 'ancient' && where.zone !== 'ritual' && !(where.zone === 'battlefield' && landscape)) return false;
    this.openSheet(cardId);
    return true;
  }

  /** The open sheet as it is now, or null (and closed) when its card has left the board. */
  private sheetView(gs: GameState): SheetView | null {
    if (!this.sheet) return null;
    const where = this.boardCard(gs, this.sheet.cardId);
    if (!where) {
      this.sheet = null;
      return null;
    }
    const actions = where.mine
      ? legalActionsForCard(gs, this.viewerUid, where.card.id, { now: this.ctl.now(), online: this.online }).map(e => e.action)
      : [];
    const items = sheetItems(actions);
    // With nothing to do but read it (the opponent's card, or no move open), the details at once.
    return { card: where.card, mine: where.mine, items, details: this.sheet.details || items.length === 1 };
  }

  private attachSheetListeners(): void {
    const sheet = this.sheet;
    if (!sheet) return;
    attachSheet(this.container, () => this.clock.now(), sheet.openedAt,
      (item) => this.chooseSheetItem(item), () => this.closeSheet());
    this.container.querySelector<HTMLElement>('#card-sheet .card-sheet')?.focus();
  }

  private closeSheet(): void {
    this.sheet = null;
    this.container.querySelector('#card-sheet')?.remove();
  }

  /**
   * An item of the sheet runs the same code as the mouse's way to the same move: the double-click
   * on the Ancient, the right-clicks, the drop on the ritual zone, the click on a being. The sheet
   * closes first, without a render, so that a picker the move opens (Smoldering Volcano's targets,
   * Cavern of the See's modal) stays.
   */
  private chooseSheetItem(item: SheetItemId): void {
    const sheet = this.sheet;
    if (!sheet) return;
    if (item === 'details') {
      this.sheet = { ...sheet, details: true };
      this.render();
      return;
    }
    this.closeSheet();
    const gs = this.gameState;
    const ps = getPlayerState(gs, this.viewerUid);
    switch (item) {
      case 'use-ancient': this.useAncientFlow(gs); break;
      case 'sacrifice-landscape': this.sacrificeLandscapeFlow(ps, sheet.cardId); break;
      case 'ritual-add': this.handleCardDropToZone(sheet.cardId, 'ritual'); break;
      case 'ritual-remove': this.returnFromRitual(sheet.cardId); break;
      case 'attack':
      case 'no-attack': this.handleBattlefieldBeingClick(gs, ps, sheet.cardId, this.viewerUid, true); break;
      case 'sacrifice-ancient': this.askSacrificeAncient(); break;
    }
  }

  /**
   * Use the Ancient (the double-click's and the sheet's way): Smoldering Volcano opens its target
   * picker, Cavern of the See its modal of the opponent's hand; the fifth Field of Imagination below
   * 1 WP says why not; any other is used at once.
   */
  private useAncientFlow(gs: GameState): void {
    const myUid = this.viewerUid;
    const ancDef = CARD_DEFS[getPlayerState(gs, myUid).ancient?.defId ?? ''];
    if (ancDef?.id === 'smoldering_volcano') {
      this.showAncientTargetPicker(gs, myUid);
    } else if (ancDef?.id === 'cavern_of_the_see') {
      this.showCavernOfSeaModal(gs, myUid);
    } else if (ancDef?.id === 'field_of_imagination' && this.fifthImaginationBelow1()) {
      // U5: the fifth use (the win) needs at least 1 WP; the engine refuses it too.
      this.showNoticeToast(FIFTH_IMAGINATION_NEEDS_WP);
    } else {
      this.tryMove({ t: 'useAncient' });
    }
  }

  /** Sacrifice a landscape for 1 WP (the right-click's and the sheet's way). */
  private sacrificeLandscapeFlow(ps: PlayerGameState, cardId: string): void {
    const card = ps.battlefield.find(c => c.id === cardId);
    if (card && CARD_DEFS[card.defId]?.type === 'landscape') {
      this.act({ t: 'sacrificeLandscape', cardId });
    }
  }

  /** Take a card back from the ritual zone (the right-click's and the sheet's way). */
  private returnFromRitual(cardId: string): void {
    this.act({ t: 'ritualRemove', cardId });
  }

  /** What the board shows of `gs`, and the parts that both frames are made of. */
  private boardView(gs: GameState) {
    const myUid = this.viewerUid;
    const ps = getPlayerState(gs, myUid);
    const opp = getOpponentState(gs, myUid);
    const isMyTurn = gs.currentTurn === myUid;
    const myHasP = gs.priorityPlayer === myUid;

    // Separate battlefield into landscapes and beings
    const oppLandscapes = opp.battlefield.filter(c => CARD_DEFS[c.defId]?.type === 'landscape');
    const oppBeings = opp.battlefield.filter(c => CARD_DEFS[c.defId]?.type === 'being');
    const myLandscapes = ps.battlefield.filter(c => CARD_DEFS[c.defId]?.type === 'landscape');
    const myBeings = ps.battlefield.filter(c => CARD_DEFS[c.defId]?.type === 'being');

    // The player's attackers lie in the attack zone from the pick until combat damage, in the order
    // they were picked; their places in the row stay empty, so the other beings don't move under
    // the pointer. The zone itself is there from the attackers step on.
    const myAttackers = gs.phase === 'combat' && isMyTurn
      ? ps.attackers.map(id => myBeings.find(c => c.id === id)).filter((c): c is CardInstance => c !== undefined)
      : [];
    const pickingAttackers = gs.phase === 'combat' && gs.combatStep === 'attackers' && isMyTurn;

    // max landscapes this turn info
    const isP1 = gs.player1 === myUid;
    const playerTurnCount = isP1 ? gs.p1TurnCount : gs.p2TurnCount;
    const maxLand = Math.min(playerTurnCount, 3);
    const landThisTurn = isP1 ? gs.p1LandscapesThisTurn : gs.p2LandscapesThisTurn;

    const orderedHand = this.handOrder
      .filter(id => ps.hand.some(c => c.id === id))
      .map(id => ps.hand.find(c => c.id === id)!);

    const oppHandBacks = Array(opp.hand.length).fill(0).map(() =>
      `<div class="card-back"><div class="card-back-inner"><img src="${this.cardBacks.theirs}" alt="?" onerror="this.outerHTML='?'" /></div></div>`
    ).join('');

    // Ritual zone partial match hints
    const partialRitualNames = getPartialRitualMatches(ps.ritualZone);
    const ritualHintHtml = partialRitualNames.length > 0
      ? `<div class="ritual-hint-active">${partialRitualNames.map(n => `✨ ${n}`).join('<br>')}</div>`
      : '';
    const ritualZoneActive = partialRitualNames.length > 0;

    // Block step instruction
    const isBlockStep = gs.phase === 'combat' && gs.combatStep === 'blocks' && !isMyTurn;

    // Priority timer. The element is always emitted and `updateTimerDisplay()` is
    // the only thing that sets its text and visibility — previously render() baked
    // in `display:none`, so any clock started after the last render ran invisibly.
    const timerHtml = '<span id="priority-timer" class="priority-timer" style="display:none"></span>';

    // WP colors for circles
    const wpColor = opp.willPower <= 5 ? '#ff4466' : opp.willPower <= 10 ? '#ff7700' : 'var(--red)';
    const myWpColor = ps.willPower <= 5 ? 'var(--red)' : ps.willPower <= 10 ? '#ff7700' : 'var(--gold)';

    const cards = {
      oppLandscapes: oppLandscapes.map(c => this.buildCardEl(c, false, false)).join(''),
      oppBeings: oppBeings.map(c => {
        const isAtk = gs.p1State.attackers.includes(c.id) || gs.p2State.attackers.includes(c.id);
        let isValidTarget = isBlockStep && this.selectedCard && isAtk;
        // Non-flyer cannot block a flyer
        if (isValidTarget && this.selectedCard) {
          const selBlocker = ps.battlefield.find(b => b.id === this.selectedCard);
          const blkDef = selBlocker ? CARD_DEFS[selBlocker.defId] : null;
          const atkDef = CARD_DEFS[c.defId];
          if (atkDef?.isFlyer && !blkDef?.isFlyer) isValidTarget = false;
        }
        return this.buildCardEl(c, !!isValidTarget, false, isAtk);
      }).join('')
        + opp.limbo.filter(c => CARD_DEFS[c.defId]?.type === 'being').map(c => this.buildCardEl(c, false, false, false, true)).join(''),
      attackers: myAttackers.map(c => this.buildCardEl(c, pickingAttackers, false, true)).join(''),
      myBeings: myBeings.map(c => {
        if (myAttackers.includes(c)) return '<div class="being-slot"></div>';
        const isBlockerSelected = this.selectedCard === c.id && isBlockStep;
        const assignedAttackerId = ps.blockers[c.id];
        const isDraggableForRitual = isMyTurn && (gs.phase === 'play1' || gs.phase === 'play2');
        return this.buildCardEl(c, isMyTurn || isBlockStep, false, ps.attackers.includes(c.id), false, isBlockerSelected, !!assignedAttackerId, isDraggableForRitual);
      }).join('')
        + ps.limbo.filter(c => CARD_DEFS[c.defId]?.type === 'being').map(c => this.buildCardEl(c, false, false, false, true)).join(''),
      myLandscapes: myLandscapes.map(c => this.buildCardEl(c, isMyTurn, false, false, false, false, false, true)).join(''),
      hand: orderedHand.map((c, i) => {
        const def = CARD_DEFS[c.defId];
        // Spell cards are instant-speed: interactive for any priority holder, not just the turn player
        const interactive = isMyTurn || (myHasP && def?.type === 'spell');
        return this.buildHandCardEl(c, interactive, i);
      }).join(''),
    };
    return {
      gs, ps, opp, isMyTurn, myHasP, oppLandscapes, oppBeings, myLandscapes, myBeings, myAttackers, pickingAttackers, isBlockStep,
      maxLand, landThisTurn, orderedHand, oppHandBacks, partialRitualNames, ritualHintHtml, ritualZoneActive,
      timerHtml, wpColor, myWpColor, cards, actionBar: this.buildActionBar(gs, isMyTurn, myHasP),
    };
  }

  /** The board of a phone or a small window: as it was before the wide frame. */
  private phoneFrame(v: BoardView): string {
    const {
      gs, ps, opp, isMyTurn, myHasP, oppLandscapes, myLandscapes, myAttackers, pickingAttackers, isBlockStep, maxLand, landThisTurn,
      orderedHand, oppHandBacks, partialRitualNames, ritualHintHtml, ritualZoneActive, timerHtml, wpColor, cards,
    } = v;
    const ritualMaxLen = partialRitualNames.length > 0 ? '?' : '2';

    // Center phase label with description
    const phaseDescriptions: Record<string, string> = {
      replenish: 'untapping & refresh',
      draw: 'drawing a card',
      play1: 'play cards · summon beings',
      combat: 'combat',
      play2: 'play cards · summon beings',
      end: 'wrapping up',
    };
    const phaseLabel = gs.phase === 'combat'
      ? `COMBAT · ${gs.combatStep.toUpperCase()}`
      : gs.phase.toUpperCase().replace('PLAY1', 'PLAY 1').replace('PLAY2', 'PLAY 2');
    const phaseDesc = phaseDescriptions[gs.phase] ?? gs.phase;
    const phaseDescription = gs.phase === 'combat'
      ? `Combat · ${gs.combatStep}`
      : phaseDesc;

    return `
      ${this.buildInfoBar(gs, ps, opp, isMyTurn, myHasP, timerHtml)}

      <div class="game-area">
        <div class="game-area-bg" style="background-image:url('${this.getPhaseBackground(gs.phase)}')"></div>
        <!-- Opponent area -->
        <div class="opponent-area ${!myHasP ? 'priority-active' : ''}">
          ${!myHasP ? `<div class="priority-field-label priority-field-bot">⚡ ${this.them} has priority</div>` : ''}
          <!-- Opponent hand centered -->
          <div class="opp-hand-row opp-hand-center">
            <div class="opp-wp-circle" style="--wp-color:${wpColor}">
              <span class="wp-value" style="color:${wpColor}">${opp.willPower}</span>
            </div>
            <span class="zone-label">${this.online ? '👤' : '🤖'} HAND (${opp.hand.length})</span>
            <div class="opp-hand-cards">${oppHandBacks}</div>
          </div>
          <div class="area-row">
            <div class="ancient-col">
              ${opp.ancient ? this.buildCardEl(opp.ancient, false, true) : this.buildEmptyAncient()}
              <div class="zone-label">ANCIENT</div>
            </div>
            <div style="display:flex;flex-direction:column;flex:1;gap:3px;min-width:0;">
              <div class="landscape-col">
                <div class="zone-label">🌿 (${oppLandscapes.length})</div>
                <div class="landscape-zone opp-landscape-zone" id="opp-landscapes">
                  ${cards.oppLandscapes}
                </div>
              </div>
              <div class="opp-being-col">
                <div class="zone-label">${this.online ? '👤' : '🤖'} BEINGS</div>
                <div class="battlefield-zone opp-being-zone ${isBlockStep && this.selectedCard ? 'block-targets-active' : ''}" id="opp-being-zone">
                  ${cards.oppBeings}
                </div>
              </div>
            </div>
            <div class="yard-col">
              <button class="yard-btn" id="btn-opp-yard">🪦 ${opp.yard.length}</button>
              <div style="font-size:7px;color:var(--text-dim)">YARD</div>
            </div>
          </div>
        </div>

        <!-- Center phase banner -->
        <div class="center-phase-banner">
          <span class="center-phase-text">${phaseLabel}</span>
          ${isMyTurn
            ? `<span class="center-turn-label turn-yours">⚔ YOUR TURN</span>`
            : `<span class="center-turn-label turn-bot">${this.online ? '👤' : '🤖'} ${this.them}'s turn</span>`}
          <span class="center-phase-desc">${phaseDescription}</span>
        </div>

        <!-- Player area -->
        <div class="player-area ${myHasP ? 'priority-active' : ''}">
          ${myHasP ? '<div class="priority-field-label priority-field-player">⚡ YOUR PRIORITY</div>' : ''}
          <div class="player-main-row">
            <!-- Left: Ancient -->
            <div class="ancient-col">
              ${ps.ancient ? this.buildCardEl(ps.ancient, isMyTurn, true) : this.buildEmptyAncient()}
              <div class="zone-label">ANCIENT</div>
              ${isMyTurn && ps.ancient && !ps.ancient.exhausted ? '<span style="font-size:7px;color:var(--gold)">(dbl-click · right-click sac)</span>' : ''}
              ${!ps.ancient ? '<div style="font-size:7px;color:var(--text-dim)">SACRIFICED</div>' : ''}
            </div>

            <!-- Center: Beings + Landscape stacked -->
            <div class="player-zones-col">
              ${pickingAttackers || myAttackers.length > 0 ? `
              <div class="zone-label" style="color:var(--red)">⚔ ATTACK ZONE</div>
              <div class="attack-zone" id="attack-zone" data-drop="attack">
                ${cards.attackers}
                ${myAttackers.length === 0 ? '<div class="drop-hint">Pick your attackers</div>' : ''}
              </div>` : ''}
              ${isBlockStep ? `
              <div class="zone-label" style="color:var(--cyan)">🛡 Click your being → click attacker to block (multiple beings can block the same attacker)</div>` : ''}

              <div class="zone-label">🐉 BEINGS ${isMyTurn && (gs.phase === 'play1' || gs.phase === 'play2') ? `<span style="color:var(--green-dim);font-size:7px">(drag from hand · 🌿${myLandscapes.filter(c => !c.exhausted).length} free)</span>` : ''}</div>
              <div class="battlefield-zone my-being-zone" id="my-being-zone"
                   data-drop="being"
                   ondragover="event.preventDefault()" ondragleave="" ondrop="">
                ${cards.myBeings}
              </div>

              <div class="zone-label">🌿 LANDSCAPES (${myLandscapes.length}) · ${landThisTurn}/${maxLand} ${isMyTurn && (gs.phase === 'play1' || gs.phase === 'play2') ? '<span style="color:var(--green-dim);font-size:7px">(drag from hand · right-click sac)</span>' : ''}</div>
              <div class="landscape-zone my-landscape-zone" id="my-landscapes"
                   data-drop="landscape"
                   ondragover="event.preventDefault()" ondrop="">
                ${cards.myLandscapes}
              </div>
            </div>

            <!-- Right: Ritual + Yard -->
            <div class="player-side-col">
              <div class="ritual-col">
                <div class="zone-label ritual-zone-label">🔮 RITUAL</div>
                ${ritualHintHtml}
                <div class="ritual-zone ${ritualZoneActive ? 'ritual-zone-forming' : ''}" id="ritual-zone" data-drop="ritual">
                  ${ps.ritualZone.map((c, i) => `
                    <div class="ritual-card-slot" data-ritual-idx="${i}">
                      <span class="ritual-pos">${i + 1}</span>
                      ${this.buildCardEl(c, false, false)}
                    </div>
                  `).join('')}
                  ${ps.ritualZone.length === 0 ? '<div class="ritual-hint">Drag 🌿/🐉/✨<br>to form rituals</div>' : ''}
                </div>
                <div style="font-size:7px;color:var(--text-dim);text-align:center">${ps.ritualZone.length}/${ritualMaxLen}</div>
              </div>
              <div class="yard-col">
                <button class="yard-btn" id="btn-my-yard">🪦 ${ps.yard.length}</button>
                <div style="font-size:7px;color:var(--text-dim)">YARD</div>
                <div style="font-size:7px;color:var(--text-dim)">EXL: ${ps.exile.length}</div>
              </div>
            </div>
          </div>

          <!-- Action bar (inside player area) -->
          ${v.actionBar}
        </div>
      </div>

      <!-- Hand area -->
      <div class="hand-area" id="hand-area" data-drop="hand">
        <div class="deck-widget">
          <img class="deck-widget-img" src="${this.cardBacks.mine}" alt="Deck" />
          <span class="deck-widget-count">${ps.deck.length}</span>
        </div>
        <div class="hand-label">HAND (${orderedHand.length}) — drag to reorder · drag to zone to play · SPACE = pass priority</div>
        <div class="hand-cards" id="hand-cards">
          ${cards.hand}
        </div>
      </div>

      <!-- Log bar -->
      <div class="log-bar">
        <div class="game-log" id="game-log">
          ${this.buildLog(gs, 6)}
        </div>
      </div>

      ${this.botRunning && !this.waitingOnPlayer ? `<div class="bot-thinking">🤖 ${this.them} is thinking…</div>` : ''}
    `;
  }

  /**
   * The board of a window with room for it (WIDE; styles/board.css): every card in view at once,
   * and each thing said once. At the top the other player, the phases and the clock; a row for each
   * side; between them the line that says what goes on and what the viewer can do now, with the
   * buttons for it; at the foot the hand, between the deck and the log.
   */
  private wideFrame(v: BoardView): string {
    const { gs, ps, opp, isMyTurn, myHasP, oppLandscapes, oppBeings, myLandscapes, myBeings, myAttackers, pickingAttackers, cards } = v;
    const fight = gs.phase === 'combat';
    const attacking = (c: CardInstance) => gs.p1State.attackers.includes(c.id) || gs.p2State.attackers.includes(c.id);
    /** A side's beings that are still on the stack: they stand at the end of its row. */
    const onStack = (side: PlayerGameState) => side.limbo.filter(c => CARD_DEFS[c.defId]?.type === 'being').map(() => false);
    const yard = (side: PlayerGameState, id: string) => `
            <div class="yard-col">
              <div class="zone-label">Yard</div>
              <button class="yard-btn" id="${id}">🪦 ${side.yard.length}</button>
              ${side === ps && ps.exile.length > 0 ? `<div class="exile-count">Exiled: ${ps.exile.length}</div>` : ''}
            </div>`;
    const stop = this.phaseBreakpoint ? `🔴 Stop at ${PHASE_NAMES[this.phaseBreakpoint]}` : '⏸ Stop';
    return `
      <div class="game-info-bar">
        <div class="player-stats">
          <span class="wp-label-opp" title="${this.them}">${this.them}</span>
          <span class="opp-counts">${opp.hand.length} in hand, ${opp.deck.length} in the deck</span>
        </div>
        <div class="opp-hand-row">
          <div class="opp-wp-circle" style="--wp-color:${v.wpColor}" title="${this.them}'s WP">
            <span class="wp-value" style="color:${v.wpColor}">${opp.willPower}</span>
          </div>
          <div class="opp-hand-cards fan" style="${upright(opp.hand.length)}">${v.oppHandBacks}</div>
        </div>
        <div class="phase-col">
          <div class="phase-indicator">
            ${PHASES.map(p => `<span class="phase-step ${gs.phase === p ? 'active' : ''}" title="${PHASE_NAMES[p]}">${PHASE_NAMES[p].replace(/ \d$/, '')}</span>`).join('')}
          </div>
          ${v.timerHtml}
          ${this.online ? '' : `<button id="btn-stop-auto" class="${this.phaseBreakpoint ? 'btn-danger' : 'btn-gold'}" title="Pause the game when a phase of yours begins">${stop}</button>`}
          <button id="btn-settings" class="btn-settings" title="Settings">⚙</button>
        </div>
      </div>

      <div class="game-area">
        <div class="game-area-bg" style="background-image:url('${this.getPhaseBackground(gs.phase)}')"></div>
        <div class="opponent-area ${!myHasP ? 'priority-active' : ''}">
          <div class="area-row">
            <div class="ancient-col">
              <div class="zone-label">Ancient</div>
              ${opp.ancient ? this.buildCardEl(opp.ancient, false, true) : this.buildEmptyAncient()}
            </div>
            <div class="landscape-col">
              <div class="zone-label">Landscapes: ${oppLandscapes.length}</div>
              <div class="landscape-zone opp-landscape-zone fan" id="opp-landscapes" style="${fan(oppLandscapes.map(c => c.exhausted))}">${cards.oppLandscapes}</div>
            </div>
            <div class="opp-being-col">
              <div class="zone-label">Beings</div>
              <div class="battlefield-zone opp-being-zone fan ${v.isBlockStep && this.selectedCard ? 'block-targets-active' : ''}" id="opp-being-zone"
                   style="${fan([...oppBeings.map(c => lies(c, attacking(c))), ...onStack(opp)])}">${cards.oppBeings}</div>
            </div>
            ${yard(opp, 'btn-opp-yard')}
          </div>
        </div>

        <div class="center-phase-banner">
          <span class="center-phase-text">${fight ? 'COMBAT' : PHASE_NAMES[gs.phase].toUpperCase()}</span>
          <span class="center-turn-label ${isMyTurn ? 'turn-yours' : 'turn-bot'}">${isMyTurn ? 'Your turn' : `${this.them}'s turn`}</span>
          ${this.buildNow(v)}
          ${pickingAttackers || myAttackers.length > 0 ? `
          <div class="attack-zone fan" id="attack-zone" data-drop="attack" style="${fan(myAttackers.map(c => lies(c, true)))}">${
            cards.attackers || '<div class="drop-hint">Pick your attackers</div>'}</div>` : ''}
          ${v.actionBar}
        </div>

        <div class="player-area ${myHasP ? 'priority-active' : ''}">
          <div class="player-main-row">
            <div class="ancient-col">
              <div class="zone-label">Ancient</div>
              ${ps.ancient ? this.buildCardEl(ps.ancient, isMyTurn, true) : this.buildEmptyAncient()}
            </div>
            <div class="landscape-col">
              <div class="zone-label">Landscapes: ${myLandscapes.length}${isMyTurn ? ` (${v.landThisTurn} of ${v.maxLand}<span class="if-room"> played</span>)` : ''}</div>
              <div class="landscape-zone my-landscape-zone fan" id="my-landscapes" data-drop="landscape"
                   style="${fan(myLandscapes.map(c => c.exhausted))}">${cards.myLandscapes}</div>
            </div>
            <div class="my-being-col">
              <div class="zone-label">Beings</div>
              <div class="battlefield-zone my-being-zone fan" id="my-being-zone" data-drop="being"
                   style="${fan([...myBeings.map(c => !myAttackers.includes(c) && lies(c, attacking(c))), ...onStack(ps)])}">${cards.myBeings}</div>
            </div>
            <div class="player-side-col">
              <div class="ritual-col">
                <div class="zone-label">Ritual</div>
                <div class="ritual-zone ${v.ritualZoneActive ? 'ritual-zone-forming' : ''}" id="ritual-zone" data-drop="ritual" style="${stacked(ps.ritualZone.length)}">
                  ${ps.ritualZone.map((c, i) => `
                    <div class="ritual-card-slot" data-ritual-idx="${i}">
                      ${this.buildCardEl(c, false, false)}
                      <span class="ritual-pos">${i + 1}</span>
                    </div>
                  `).join('')}
                  ${ps.ritualZone.length === 0 ? '<div class="ritual-hint">Drag 🌿 🐉 ✨ here to form a ritual</div>' : ''}
                </div>
              </div>
              ${yard(ps, 'btn-my-yard')}
            </div>
          </div>
        </div>
      </div>

      <div class="hand-area" id="hand-area" data-drop="hand">
        <div class="deck-widget">
          <div class="deck-pile" title="Your deck">
            <img class="deck-widget-img" src="${this.cardBacks.mine}" alt="Deck" />
            <span class="deck-widget-count">${ps.deck.length}</span>
          </div>
          <div class="my-wp-circle" style="--wp-color:${v.myWpColor}" title="Your WP">
            <span class="wp-value" style="color:${v.myWpColor}">${ps.willPower}</span>
          </div>
        </div>
        <div class="hand-cards fan" id="hand-cards" style="${upright(v.orderedHand.length)}">${cards.hand}</div>
        <div class="log-bar">
          <div class="game-log" id="game-log">
            ${this.buildLog(gs, WIDE_LOG_LINES)}
          </div>
        </div>
      </div>
    `;
  }

  /** The wide frame's line between the two sides: what goes on, or what the viewer can do now. */
  private buildNow(v: BoardView): string {
    const { gs, isMyTurn, myHasP } = v;
    const them = this.them;
    const line = (text: string, attrs = '') => `<span class="center-phase-desc"${attrs}>${text}</span>`;
    if (this.matchOver(gs)) return line('');
    const striker = finalBlowStriker(gs);
    if (striker !== null && striker !== this.viewerUid) return line(`${them} is at 0 WP: final blow?`, ' id="final-blow-info"');
    if (this.botRunning && !this.waitingOnPlayer) return `<span class="center-phase-desc bot-thinking">${them} is thinking…</span>`;
    const top = gs.stack.at(-1);
    if (top) {
      if (striker !== null && myHasP) return line(FINAL_BLOW_LINE, ' id="final-blow-stack-line"');
      const card = esc(this.ownedCard(top.playerId, top.cardDefId));
      if (!myHasP) return line(this.hasPassed(gs, this.viewerUid) ? `You passed. If ${them} passes too, the stack resolves.` : `${them} may answer ${card}.`);
      return line(this.hasPassed(gs, v.opp.uid) ? `${them} passed. If you pass too, the stack resolves.` : `Answer ${card}, or pass.`);
    }
    if (gs.phase === 'combat') return line(this.fightLine(gs, isMyTurn));
    if (!isMyTurn) {
      return line(myHasP ? 'You can cast a spell now, or pass.'
        : gs.phase === 'replenish' ? `${them}'s cards stand up again.`
        : gs.phase === 'draw' ? `${them} draws a card.`
        : gs.phase === 'end' ? `${them}'s turn ends.` : `${them} plays cards.`);
    }
    if (!myHasP) return line(`${them} has priority.`);
    if (v.partialRitualNames.length > 0) {
      const rituals = esc(`These cards can form: ${v.partialRitualNames.join(', ')}.`);
      return line(rituals, ` title="${rituals}"`); // there may be more of them than fit
    }
    return line(gs.phase === 'replenish' ? 'Your cards stand up again.'
      : gs.phase === 'draw' ? 'You draw a card.'
      : gs.phase === 'end' ? 'Your turn ends.' : 'Play cards, summon beings.');
  }

  /** buildNow in combat. */
  private fightLine(gs: GameState, isMyTurn: boolean): string {
    switch (gs.combatStep) {
      case 'attackers': return isMyTurn ? 'Click the beings that attack.' : `${this.them} picks the attackers.`;
      case 'blocks': return isMyTurn ? `${this.them} picks the blockers.` : 'Click your being, then the attacker it blocks.';
      case 'pre-damage': return 'Last answers before the damage.';
      case 'damage': return 'The damage is dealt.';
      default: return isMyTurn ? 'Your beings can attack now.' : `${this.them} goes into combat.`;
    }
  }

  /** What is on the board, as data for the styles and the browser tests: numbers and words the wide board puts into sentences. */
  private sayState(gs: GameState): void {
    const me = this.viewerUid;
    const ps = getPlayerState(gs, me);
    const opp = getOpponentState(gs, me);
    Object.assign(this.container.dataset, {
      phase: gs.phase, step: gs.combatStep, turn: gs.currentTurn === me ? 'you' : 'them', priority: gs.priorityPlayer === me ? 'you' : 'them',
      hand: ps.hand.length, deck: ps.deck.length, exile: ps.exile.length, theirHand: opp.hand.length, theirDeck: opp.deck.length,
      lands: gs.player1 === me ? gs.p1LandscapesThisTurn : gs.p2LandscapesThisTurn,
      maxLands: Math.min(gs.player1 === me ? gs.p1TurnCount : gs.p2TurnCount, MAX_LANDSCAPES_PER_TURN_HARD_CAP),
    });
  }

  private renderGame(): void {
    // A question asked on the picker is about the picker: the board has replaced it.
    if (this.question?.picker) this.question = null;
    const gs = this.gameState;
    const myUid = this.viewerUid;
    // Once the match is over (a winner, an abort, or online a no contest), nothing
    // is drawn over its result's overlay, in a local game too: not the stack or the
    // ritual zone, no prompt the state still holds (a ritual target, the damage
    // choice, Grow's new Ancient, a final blow), no panel the player had open, no
    // pause or breakpoint popup.
    const prompts = !this.matchOver(gs);
    // The card action sheet, with what its card allows now (it is drawn afresh with the board).
    const sheetView = prompts ? this.sheetView(gs) : null;
    // Grow's new Ancient waits while a final-blow window is open: the engine refuses
    // the pick there (R1), and its chooser, which has no Close, would cover the
    // striker's Pass and a racing player's hand. The window ends the game.
    const ancientChoice = prompts && this.showNewAncient && finalBlowStriker(gs) === null;
    // On a phone the field may scroll (style.css): it keeps its place across renders, and the first
    // render that can scroll it shows its foot (your side and the action bar).
    const fieldTop = this.container.querySelector('.game-area')?.scrollTop ?? null;

    const wide = this.wide?.matches ?? false;
    this.container.classList.toggle('wide', wide);
    this.sayState(gs);
    const view = this.boardView(gs);
    this.container.innerHTML = `
      ${wide ? this.wideFrame(view) : this.phoneFrame(view)}

      ${gs.winner && this.noContest === null ? this.buildWinOverlay(gs.winner, myUid) : ''}
      ${this.noContest !== null || (!gs.winner && gs.aborted) ? this.buildNoContestOverlay() : ''}

      ${prompts ? this.buildStackPopup(gs, myUid, wide, view.actionBar.includes('btn-pass-priority')) : ''}
      ${prompts && !wide ? this.buildRitualZonePopup(gs, myUid) : ''}
      ${prompts && this.showGraveyard ? this.buildGraveyardPopup(gs) : ''}
      ${ancientChoice ? this.buildAncientChoicePopup() : ''}
      ${prompts && gs.pendingRitualTarget && gs.pendingRitualTarget.uid === myUid ? this.buildRitualTargetPopup(gs, myUid) : ''}
      ${prompts && gs.pendingDamageChoice && gs.currentTurn === myUid ? this.buildDamageChoiceModal(gs) : ''}
      ${prompts && this.isOwnWindowOnEmptyStack(gs) ? this.buildFinalBlowPopup(gs) : ''}
      ${prompts && this.showRitualModal ? this.buildRitualModal(gs, myUid) : ''}
      ${prompts && this.turnPopupVisible ? this.buildTurnPopup() : ''}
      ${prompts && this.showSettings ? this.buildSettingsModal() : ''}
      ${prompts && this.showBreakpointPicker ? this.buildBreakpointPickerPopup() : ''}
      ${prompts && this.breakpointHitPhase ? this.buildBreakpointHitPopup() : ''}
      ${prompts && this.gamePaused ? this.buildPauseOverlay() : ''}
      ${sheetView ? sheetHtml(sheetView) : ''}
      ${prompts && this.question ? questionHtml(this.question) : ''}

      ${wide ? '' : `<!-- Player WP circle floating over field bottom-center -->
      <div class="my-wp-circle" style="--wp-color:${view.myWpColor}">
        <span class="wp-value" style="color:${view.myWpColor}">${view.ps.willPower}</span>
      </div>`}
    `;

    const log = this.container.querySelector('#game-log');
    if (log) log.scrollTop = log.scrollHeight;
    const field = this.container.querySelector<HTMLElement>('.game-area');
    if (field && field.scrollHeight > field.clientHeight && getComputedStyle(field).overflowY === 'auto') {
      field.scrollTop = this.fieldPlaced && fieldTop !== null ? fieldTop : field.scrollHeight;
      this.fieldPlaced = true;
    }

    this.attachGameListeners();
    this.attachSheetListeners();
    this.attachQuestionListeners();
    // Over the board, never over the picker (which a phone held upright shows well).
    this.rotateHint.attachTo(this.container);
    this.updateBlockLinesSVG();
    // Repaint the clock into the freshly-built DOM.
    this.updateTimerDisplay();
    this.scheduleDiscardModal();
  }

  private buildInfoBar(gs: GameState, ps: PlayerGameState, opp: PlayerGameState, isMyTurn: boolean, myHasP: boolean, timerHtml: string): string {
    const phases = ['replenish', 'draw', 'play1', 'combat', 'play2', 'end'];
    const combatStepLabel = gs.phase === 'combat' ? ` [${gs.combatStep.toUpperCase()}]` : '';
    const priorityLabel = myHasP
      ? `<span class="priority-mine">⚡ YOUR PRIORITY</span>`
      : `<span class="priority-bot">⚡ ${this.them}'s priority</span>`;
    const stopBtnLabel = this.phaseBreakpoint ? `🔴 STOP @ ${this.phaseBreakpoint.toUpperCase()}` : '⏸ SET STOP';
    const stopBtnClass = this.phaseBreakpoint ? 'btn-danger' : 'btn-gold';
    const turnBanner = isMyTurn
      ? `<span style="font-family:'Press Start 2P',monospace;font-size:11px;color:var(--green);background:rgba(0,255,65,0.1);padding:4px 10px;border:1px solid var(--green);letter-spacing:1px">⚔ YOUR TURN</span>`
      : `<span style="font-family:'Press Start 2P',monospace;font-size:11px;color:var(--red);background:rgba(255,45,85,0.1);padding:4px 10px;border:1px solid var(--red);letter-spacing:1px">${this.online ? '👤' : '🤖'} ${this.them}'s turn</span>`;
    // U2: the opponent hit zero and its final-blow window is open.
    const striker = finalBlowStriker(gs);
    const finalBlowInfo = striker !== null && striker !== this.viewerUid && !this.matchOver(gs)
      ? `<span id="final-blow-info" class="final-blow-info">${this.them} is at 0 WP: final blow?</span>`
      : '';

    return `
      <div class="game-info-bar">
        <div class="player-stats">
          <span class="wp-label-opp">${this.them}</span>
          <span style="font-size:9px;color:var(--text-dim)">H:${opp.hand.length} D:${opp.deck.length}</span>
        </div>
        <div class="phase-col">
          <div class="phase-indicator">
            ${phases.map(p => `<span class="phase-step ${gs.phase === p ? 'active' : ''}">${p.slice(0, 4).toUpperCase()}</span>`).join('')}
            <span style="color:var(--text-dim);font-size:7px">${combatStepLabel}</span>
          </div>
          <div class="turn-info">
            ${turnBanner}
            ${priorityLabel}
            ${finalBlowInfo}
            ${timerHtml}
            ${this.online ? '' : `<button id="btn-stop-auto" class="${stopBtnClass}" style="font-size:7px;padding:2px 6px;margin-left:4px">${stopBtnLabel}</button>`}
          </div>
        </div>
        <div class="player-stats">
          <span style="font-size:9px;color:var(--text-dim)">H:${ps.hand.length} D:${ps.deck.length}</span>
          <span class="wp-label-player">YOU</span>
          <button id="btn-settings" class="btn-settings" title="Settings">⚙</button>
        </div>
      </div>
    `;
  }

  private buildActionBar(gs: GameState, isMyTurn: boolean, myHasP: boolean): string {
    // FINAL BLOW: on a window's empty stack the striker's popup holds its choices,
    // and nobody else may act (U1). A pass offered here would decline the blow.
    if (finalBlowStriker(gs) !== null && gs.stack.length === 0) return '';
    // Locally the bot driver's open wait says what the player may do; online the
    // state does (onlineWaitKind).
    const waitKind = this.online ? this.onlineWaitKind(gs, isMyTurn, myHasP) : this.driver?.playerWait?.kind;
    const waiting = this.online ? waitKind !== undefined : this.waitingOnPlayer;
    if (!isMyTurn && !waiting) return '';
    // While bot is processing (and not waiting on the player), hide action buttons
    if (this.botRunning && !waiting) return '';

    const myUid = this.viewerUid;
    const ps = getPlayerState(gs, myUid);
    const leftBtns: string[] = [];
    const rightBtns: string[] = [];
    const bySpace = this.wide?.matches ? ' title="Or press Space"' : '';

    if (waiting && waitKind !== 'blocks') {
      // Label the window the player is actually in, so "pass" is not ambiguous.
      // The blocks step is skipped here — it has its own Done Blocking button below.
      const label = waitKind === 'predamage'
        ? '⚡ Pass Priority (before damage)'
        : '⚡ Pass Priority';
      rightBtns.push(`<button id="btn-pass-priority" class="btn-gold pulse-anim"${bySpace}>${label}</button>`);
    } else if (isMyTurn && myHasP) {
      if (gs.phase === 'combat' && gs.combatStep === 'attackers') {
        // Attack with All (left) — only if there are eligible attackers not already declared
        const eligible = ps.battlefield.filter(c => {
          const def = CARD_DEFS[c.defId];
          return def?.type === 'being' && (!c.exhausted || def.isFlyer) && !ps.attackers.includes(c.id) && !(def.id === 'wasp' && c.summonedThisTurn);
        });
        if (eligible.length > 0) {
          leftBtns.push(`<button id="btn-attack-all" class="btn-danger" style="font-size:11px;padding:8px 16px">⚔ Attack with All (${eligible.length})</button>`);
        }
        rightBtns.push(`<button id="btn-done-attackers" class="btn-danger" style="font-size:11px;padding:8px 16px">✅ Done Declaring Attackers</button>`);
      } else if (gs.phase === 'combat' && gs.combatStep === 'blocks') {
        // blocks is opponent's priority — nothing for active player
      } else if (gs.phase === 'combat' && gs.combatStep === 'pre-damage') {
        // Pre-damage priority: player can use ancients or pass before damage resolves
        rightBtns.push(`<button id="btn-pass-priority" class="btn-gold pulse-anim"${bySpace}>⚡ Pass Priority (before damage)</button>`);
      } else if (gs.phase === 'combat' && gs.combatStep === 'pre') {
        rightBtns.push(`<button id="btn-next-phase" class="btn-green">▶ Enter Attackers Phase</button>`);
      } else if (gs.phase === 'combat' && gs.combatStep === 'none') {
        rightBtns.push(`<button id="btn-next-phase" class="btn-green">▶ Enter Combat</button>`);
      } else {
        // Pass Priority is always active when shown — every phase change gives each player
        // the opportunity to respond before the phase advances.
        // End Turn first on the left: never where Pass Priority stands while a window is open
        // (alone, at the right end), so a second quick press on Pass Priority can't end the turn.
        leftBtns.push(`<button id="btn-end-turn">⏩ End Turn</button>`);
        leftBtns.push(`<button id="btn-rituals" class="btn-gold">🔮 Rituals</button>`);
        if (ps.yard.length >= 10) {
          leftBtns.push(`<button id="btn-last-breath" class="btn-danger">💀 Last Breath</button>`);
        }
        rightBtns.push(`<button id="btn-pass-priority" class="btn-gold"${bySpace}>⚡ Pass Priority</button>`);
        rightBtns.push(`<button id="btn-next-phase" class="btn-green">▶ Next Phase</button>`);
      }
    }

    // Not while cards are on the stack, a final blow's included: those are passed on, or
    // answered, first.
    if (this.isDefendingBlocks(gs)) {
      const cls = waitKind === 'blocks' ? 'btn-green pulse-anim' : 'btn-green';
      rightBtns.push(`<button id="btn-done-blocks" class="${cls}">🛡 Done Blocking</button>`);
    }

    if (leftBtns.length === 0 && rightBtns.length === 0) return '';
    return `
      <div class="action-bar">
        <div class="action-bar-left">${leftBtns.join('')}</div>
        <div class="action-bar-right">${rightBtns.join('')}</div>
      </div>
    `;
  }

  /**
   * Online: the window the viewer is in, as the bot driver's waits named them
   * locally: their blocks step as defender, or priority they hold over a stack,
   * at pre-damage, or on the opponent's turn. Undefined: none of these.
   */
  private onlineWaitKind(gs: GameState, isMyTurn: boolean, myHasP: boolean): PlayerWaitKind | undefined {
    if (gs.winner || gs.aborted) return undefined;
    if (this.isDefendingBlocks(gs)) return 'blocks';
    if (!myHasP) return undefined;
    if (gs.stack.length > 0) return 'stack';
    if (gs.phase === 'combat' && gs.combatStep === 'pre-damage') return 'predamage';
    return isMyTurn ? undefined : 'stack';
  }

  /** Whose card, and which: "your Ignite", "Willow's Ignite". Not escaped. */
  private ownedCard(uid: string, defId: string): string {
    const name = CARD_DEFS[defId]?.name ?? 'card';
    return `${uid === this.viewerUid ? 'your' : `${this.opponentName}'s`} ${name}`;
  }

  /**
   * What a card on the stack is aimed at: a player ('opponent' is read from the caster's side),
   * a card in play or in a hand, or a card on the stack, with its number there. Not escaped.
   */
  private targetLabel(gs: GameState, target: string, caster: string): string {
    const player = target === 'opponent' ? (gs.player1 === caster ? gs.player2 : gs.player1) : target;
    if (player === this.viewerUid) return 'You';
    if (player === gs.player1 || player === gs.player2) return this.opponentName;
    for (const ps of [gs.p1State, gs.p2State]) {
      const card = ps.battlefield.find(c => c.id === target)
        ?? ps.hand.find(c => c.id === target);
      if (card) return this.ownedCard(ps.uid, card.defId);
    }
    const at = gs.stack.findIndex(e => e.id === target);
    return at === -1 ? 'target' : `${this.ownedCard(gs.stack[at].playerId, gs.stack[at].cardDefId)} (${at + 1})`;
  }

  /** That player has passed over the stack as it is: the other one's pass now resolves it. */
  private hasPassed(gs: GameState, uid: string): boolean {
    return priorityWindowMatches(gs) && gs.stackPassPriority?.passOrder[uid] !== undefined;
  }

  /** The cards on the stack. On the wide board the line in the middle says what to do and has the Pass button (`hasPass`). */
  private buildStackPopup(gs: GameState, myUid: string, wide: boolean, hasPass: boolean): string {
    // Only show the stack when there is one. It used to also appear whenever the bot
    // was waiting on the player, which during the blocking step rendered an "Empty"
    // stack with a Pass Priority button attached to it.
    if (gs.stack.length === 0) return '';

    const stackItems = [...gs.stack].reverse().map((entry, i) => {
      const def = CARD_DEFS[entry.cardDefId];
      const isTop = i === 0;
      const emoji = def ? ({being:'🐉',landscape:'🌿',spell:'✨',ancient:'⭐'}[def.type] ?? '?') : '?';
      const imgTag = def?.imageUrl
        ? `<img src="${def.imageUrl}" alt="${def.name}" class="stack-card-img" onerror="this.style.display='none'" />`
        : `<div class="stack-card-img-placeholder">${emoji}</div>`;
      return `
        <div class="stack-entry ${isTop ? 'stack-top' : ''}">
          <div class="stack-entry-row">
            <div class="stack-card-preview">${imgTag}</div>
            <div class="stack-entry-info">
              <span class="stack-badge">${gs.stack.length - i}</span>
              <span>${def?.name ?? '?'} (${entry.playerId === myUid ? 'YOU' : this.them})</span>
              ${entry.target ? `<span style="color:var(--text-dim);font-size:9px">→ ${esc(this.targetLabel(gs, entry.target, entry.playerId))}</span>` : ''}
            </div>
          </div>
        </div>
      `;
    }).join('');

    // FINAL BLOW: the striker holding priority over its blows (U1): more may be added
    // from the board, and nothing answers until it passes.
    const strikerHolds = finalBlowStriker(gs) === myUid && gs.priorityPlayer === myUid;
    const priorityInfo = wide ? '' : strikerHolds
      ? `<div class="priority-banner-player" id="final-blow-stack-line">${FINAL_BLOW_LINE}</div>`
      : gs.priorityPlayer === myUid
      ? `<div class="priority-banner-player">⚡ ${this.hasPassed(gs, getOpponentState(gs, myUid).uid)
        ? `${this.them} passed. If you pass too, the stack resolves.`
        : `Answer, or pass to ${this.them}.`}</div>`
      : `<div class="priority-banner-bot">⚡ ${this.them} has priority</div>`;

    return `
      <div class="stack-popup">
        <div class="stack-title">📚 STACK</div>
        ${priorityInfo}
        <div class="stack-list">${stackItems}</div>
        ${gs.priorityPlayer === myUid && !(wide && hasPass) ? `<button id="btn-pass-in-stack" class="btn-gold w-full mt-8">⚡ Pass Priority</button>` : ''}
      </div>
    `;
  }


  private buildRitualZonePopup(gs: GameState, myUid: string): string {
    const ps = getPlayerState(gs, myUid);
    if (ps.ritualZone.length === 0) return '';

    const partialRitualNames = getPartialRitualMatches(ps.ritualZone);
    const ritualForming = partialRitualNames.length > 0;

    const items = ps.ritualZone.map((c, i) => {
      const def = CARD_DEFS[c.defId];
      const emoji = { being: '🐉', landscape: '🌿', ancient: '⭐', spell: '✨' }[def?.type ?? ''] || '?';
      return `
        <div class="ritual-popup-entry">
          <span class="ritual-pos">${i + 1}</span>
          <span>${emoji} ${def?.name ?? '?'}</span>
        </div>
      `;
    }).join('');

    const hintHtml = ritualForming
      ? `<div style="font-size:8px;color:var(--gold);margin-top:4px;font-family:'Press Start 2P',monospace">${partialRitualNames.map(n => `✨ ${n}`).join('<br>')}</div>`
      : '';

    return `
      <div class="ritual-zone-popup ${ritualForming ? 'ritual-zone-popup-forming' : ''}">
        <div class="ritual-popup-title">🔮 RITUAL (${ps.ritualZone.length})</div>
        <div class="ritual-popup-list">${items}</div>
        ${hintHtml}
        <div style="font-size:7px;color:var(--text-dim);margin-top:4px">Right-click card to remove</div>
      </div>
    `;
  }

  private buildGraveyardPopup(gs: GameState): string {
    const isOpp = this.showGraveyard === 'opp';
    const ps = isOpp ? getOpponentState(gs, this.viewerUid) : getPlayerState(gs, this.viewerUid);
    const label = isOpp ? `${this.them}'s graveyard` : 'Your graveyard';

    return `
      <div class="overlay" id="graveyard-overlay">
        <div class="modal" style="max-width:560px;width:90vw">
          <div class="modal-title">🪦 ${label} (${ps.yard.length} cards)</div>
          <div class="graveyard-grid">
            ${ps.yard.length === 0
              ? '<div style="color:var(--text-dim);font-size:11px">Empty graveyard</div>'
              : ps.yard.map(c => this.buildCardEl(c, false, false)).join('')
            }
          </div>
          <button id="btn-close-yard" class="btn-green w-full mt-8">Close</button>
        </div>
      </div>
    `;
  }

  private buildAncientChoicePopup(): string {
    return `
      <div class="overlay" id="ancient-choice-overlay">
        <div class="modal">
          <div class="modal-title" style="color:var(--gold)">🌱 Grow: Choose New Ancient</div>
          <p style="font-size:10px;color:var(--text-dim);margin-bottom:12px">A Landscape entered play. Choose your new Ancient:</p>
          <div class="ancient-choice-grid">
            ${ANCIENTS.map(defId => {
              const def = CARD_DEFS[defId];
              return `<button class="btn-ancient-choice" data-defid="${defId}">${def?.name}<br><span style="font-size:8px;color:var(--text-dim)">${def?.description}</span></button>`;
            }).join('')}
          </div>
        </div>
      </div>
    `;
  }

  private buildEmptyAncient(): string {
    return `<div class="no-ancient" style="width:112px;height:158px;border:1px dashed var(--border);display:flex;align-items:center;justify-content:center;font-size:9px;color:var(--text-dim);text-align:center">NO<br>ANCIENT</div>`;
  }

  private buildCardEl(card: CardInstance, interactive: boolean, isAncient: boolean, isAttacker = false, isOnStack = false, isBlockerSelected = false, isAssignedBlocker = false, draggableForRitual = false): string {
    const def = CARD_DEFS[card.defId];
    if (!def) return '';
    const emoji = { being: '🐉', landscape: '🌿', ancient: '⭐', spell: '✨' }[def.type] || '?';
    const typeClass = `card-${def.type}`;
    const exhaustedClass = card.exhausted ? 'exhausted' : '';
    const selectedClass = (this.selectedCard === card.id || isBlockerSelected) ? 'selected' : '';
    // Attacking taps a being (at combat damage), but never a flyer. One that will tap lies on its
    // side from the moment it is picked.
    const attackerClass = isAttacker ? (def.isFlyer ? 'attacker' : 'attacker turned') : '';
    const stackClass = isOnStack ? 'on-stack' : '';
    // Only Wasp has summoning sickness (cannot attack the turn it enters)
    const sickClass = (card.summonedThisTurn && def.id === 'wasp') ? 'summoning-sick' : '';
    const blockerClass = isAssignedBlocker ? 'blocker' : '';
    const dots = def.dots ? Array(def.dots).fill('<span class="dot"></span>').join('') : '';
    const isDraggable = draggableForRitual || (def.type === 'landscape' && interactive);

    const imgTag = def.imageUrl
      ? `<img src="${def.imageUrl}" alt="${def.name}" onerror="this.style.display='none'" />`
      : `<div class="card-image-placeholder">${emoji}</div>`;

    const statsRow = def.type === 'being'
      ? `<div class="card-stats"><span class="card-power">${def.power}</span><span class="card-toughness">${def.toughness}</span>${card.counters > 0 ? `<span style="color:var(--red);font-size:8px">-${card.counters}</span>` : ''}${(card.summonedThisTurn && def.id === 'wasp') ? `<span title="Cannot attack this turn" style="font-size:8px">😴</span>` : ''}</div>`
      : def.type === 'spell'
      ? `<div class="card-stats"><span class="card-cost">${def.cost}WP</span></div>`
      : def.type === 'landscape'
      ? ''
      : '';

    const w = isAncient ? 'width:112px;height:158px' : '';

    return `
      <div class="card ${typeClass} ${exhaustedClass} ${selectedClass} ${attackerClass} ${blockerClass} ${stackClass} ${sickClass} tooltip-container"
           data-id="${card.id}" data-def="${card.defId}"
           draggable="${isDraggable ? 'true' : 'false'}"
           style="${!interactive && !isDraggable ? 'cursor:default;' : ''}${w}"
           >
        <div class="card-dots">${dots}</div>
        <div class="card-image">${imgTag}</div>
        <div class="card-name">${def.name}</div>
        ${statsRow}
        ${isOnStack ? `<div class="stack-badge-small">STACK</div>` : ''}
        ${isBlockerSelected ? `<div class="block-select-indicator">🛡→</div>` : ''}
        <div class="tooltip">${def.name}<br><span style="color:var(--text-dim)">${def.description}</span>${this.mouseHint(card)}</div>
      </div>
    `;
  }

  /**
   * On the wide board, what the mouse can do with a card of the player's beyond a click, for its
   * tooltip. (The phone's board says it in small print beside the cards, a finger has the action sheet.)
   */
  private mouseHint(card: CardInstance): string {
    if (!this.wide?.matches) return '';
    const ps = getPlayerState(this.gameState, this.viewerUid);
    const isIn = (zone: CardInstance[]) => zone.some(c => c.id === card.id);
    const how = ps.ancient?.id === card.id ? `${card.exhausted ? '' : 'Double click: use it. '}Right click: sacrifice it.`
      : isIn(ps.hand) ? 'Click it, or drag it onto the board, to play it.'
      : isIn(ps.ritualZone) ? 'Right click: take it back.'
      : isIn(ps.battlefield) && CARD_DEFS[card.defId]?.type === 'landscape' ? 'Right click: sacrifice it.'
      : '';
    return how && `<span class="tooltip-how">${how}</span>`;
  }

  private buildHandCardEl(card: CardInstance, interactive: boolean, index: number): string {
    const def = CARD_DEFS[card.defId];
    if (!def) return '';
    const emoji = { being: '🐉', landscape: '🌿', ancient: '⭐', spell: '✨' }[def.type] || '?';
    const typeClass = `card-${def.type}`;
    const selectedClass = this.selectedCard === card.id ? 'selected' : '';
    const dots = def.dots ? Array(def.dots).fill('<span class="dot"></span>').join('') : '';

    const imgTag = def.imageUrl
      ? `<img src="${def.imageUrl}" alt="${def.name}" onerror="this.style.display='none'" />`
      : `<div class="card-image-placeholder">${emoji}</div>`;

    const statsRow = def.type === 'being'
      ? `<div class="card-stats"><span class="card-power">${def.power}</span><span class="card-toughness">${def.toughness}</span><span style="color:var(--green-dim);font-size:7px">🌿${def.cost}</span></div>`
      : def.type === 'spell'
      ? `<div class="card-stats"><span class="card-cost">${def.cost}WP</span></div>`
      : '';

    return `
      <div class="card ${typeClass} ${selectedClass} hand-card tooltip-container"
           data-id="${card.id}" data-def="${card.defId}" data-hand-index="${index}"
           draggable="${interactive ? 'true' : 'false'}"
           style="${!interactive ? 'cursor:default;' : ''}">
        <div class="card-dots">${dots}</div>
        <div class="card-image">${imgTag}</div>
        <div class="card-name">${def.name}</div>
        ${statsRow}
        <div class="tooltip">${def.name}<br><span style="color:var(--text-dim)">${def.description}</span>${this.mouseHint(card)}</div>
      </div>
    `;
  }

  private getPhaseBackground(phase: GamePhase): string {
    const base = `${import.meta.env.BASE_URL}arena/`;
    const phaseColorMap: Record<string, string> = {
      replenish: 'Scape_Ground_lightblue.png',
      draw: 'Scape_Ground_blue.png',
      play1: 'Scape_Ground_green.png',
      combat: 'Scape_Ground_red.png',
      play2: 'Scape_Ground_green.png',
      end: 'Scape_Ground_yellow.png',
    };
    return base + (phaseColorMap[phase] || 'Scape_Ground_blue.png');
  }

  /**
   * Online: the match ended with no result (a void or dispute, CONTRACT.md §6.6,
   * or a game called off before both Ancients were chosen). Nothing is accepted
   * afterwards; the only way on is back to the lobby. A no contest that arrives
   * after the ending move overrides the state's winner: this overlay is drawn
   * instead of the win overlay.
   */
  private buildNoContestOverlay(): string {
    const why = this.noContest ?? 'The game ended before it started.';
    return `
      <div class="overlay" id="no-contest-overlay">
        <div class="modal" style="text-align:center">
          <div class="modal-title" style="color:var(--text-dim)">NO CONTEST</div>
          <p style="margin-bottom:8px;font-size:12px;color:var(--text-dim)">${esc(why)}</p>
          <button id="btn-back-lobby" class="btn-green" style="width:100%">Return to Lobby</button>
        </div>
      </div>
    `;
  }

  private buildWinOverlay(winnerUid: string, myUid: string): string {
    const won = winnerUid === myUid;
    let spMessage = '';

    // Willow's SP reward is for local games against the bot.
    if (won && !this.spAwarded && !this.online) {
      const uid = this.currentUser.uid;
      const isGuest = uid.startsWith('guest_');
      const botWins = this.currentUser.botWins ?? 0;
      if (!isGuest && botWins < BOT_WIN_LIMIT) {
        this.spAwarded = true;
        const newBotWins = botWins + 1;
        // Standalone demo: update local state only (no Firebase)
        this.currentUser = { ...this.currentUser, botWins: newBotWins, sp: (this.currentUser.sp ?? 0) + BOT_SP_REWARD };
        const remaining = BOT_WIN_LIMIT - newBotWins;
        const winsLabel = remaining === 1 ? '1 rewarded win remaining' : `${remaining} rewarded wins remaining`;
        spMessage = `<div style="margin-bottom:12px;color:var(--gold);font-size:11px">+${BOT_SP_REWARD} SP earned! ${remaining > 0 ? `(${winsLabel})` : '(Bot SP limit reached)'}</div>`;
      } else if (!isGuest && botWins >= BOT_WIN_LIMIT) {
        spMessage = `<div style="margin-bottom:12px;font-size:10px;color:var(--text-dim)">No SP reward — bot win limit reached (${BOT_WIN_LIMIT}/${BOT_WIN_LIMIT})</div>`;
      }
    }

    const arenaBase = `${import.meta.env.BASE_URL}arena/`;
    const resultImg = won ? `${arenaBase}Winner.png` : `${arenaBase}Defeat.png`;

    return `
      <div class="overlay" id="win-overlay">
        <div class="modal" style="text-align:center">
          <img src="${resultImg}" alt="${won ? 'Victory' : 'Defeat'}" class="win-overlay-image" />
          <div class="modal-title" style="${won ? 'color:var(--gold)' : 'color:var(--red)'}">
            ${won ? '🏆 VICTORY!' : '💀 DEFEAT!'}
          </div>
          <p style="margin-bottom:8px;font-size:12px;color:var(--text-dim)">${won
            ? `You defeated ${this.online ? this.them : 'the bot'}!`
            : `${this.online ? this.them : 'The bot'} won this time!`}</p>
          ${spMessage}
          <button id="btn-back-lobby" class="btn-green" style="width:100%">Return to Lobby</button>
        </div>
      </div>
    `;
  }

  private buildRitualTargetPopup(gs: GameState, myUid: string): string {
    const ritual = gs.pendingRitualTarget!;
    const opState = myUid === gs.player1 ? gs.p2State : gs.p1State;

    if (ritual.ritualName === 'Ignite Surge' || ritual.ritualName === 'Primal Ignite') {
      const boost = ritual.igniteBoost ?? 1;
      const dmg = 2 + boost;
      const opBeings = opState.battlefield
        .filter(c => CARD_DEFS[c.defId]?.type === 'being')
        .map(c => `<button class="btn-target" data-target="${c.id}">${CARD_DEFS[c.defId]?.name} (${CARD_DEFS[c.defId]?.power}/${CARD_DEFS[c.defId]?.toughness})</button>`)
        .join('');
      return `
        <div class="overlay" id="ritual-target-overlay">
          <div class="modal" style="text-align:center;max-width:320px">
            <div class="modal-title" style="color:var(--red)">🔥 ${esc(ritual.ritualName)}</div>
            <p style="font-size:10px;color:var(--text-dim);margin-bottom:12px">Ritual Ignite deals ${dmg} damage. Choose a target.</p>
            <button class="btn-target" data-target="opponent" style="background:var(--red);border-color:var(--red);width:100%;margin-bottom:4px">🎯 ${this.them}</button>
            ${opBeings}
            <button id="btn-cancel-ritual-target" class="btn-danger" style="width:100%;margin-top:8px">Cancel</button>
          </div>
        </div>
      `;
    }

    if (ritual.ritualName === 'Flock Control') {
      const opBeings = opState.battlefield
        .filter(c => CARD_DEFS[c.defId]?.type === 'being')
        .map(c => `<button class="btn-target" data-target="${c.id}">${CARD_DEFS[c.defId]?.name} (${CARD_DEFS[c.defId]?.power}/${CARD_DEFS[c.defId]?.toughness})</button>`)
        .join('');
      return `
        <div class="overlay" id="ritual-target-overlay">
          <div class="modal" style="text-align:center;max-width:320px">
            <div class="modal-title" style="color:var(--cyan)">🦅 Flock Control</div>
            <p style="font-size:10px;color:var(--text-dim);margin-bottom:12px">Choose an opponent being to gain control of. You also draw a card.</p>
            ${opBeings || '<div style="color:var(--text-dim);font-size:10px">No opponent beings</div>'}
            <button id="btn-cancel-ritual-target" class="btn-danger" style="width:100%;margin-top:8px">Cancel</button>
          </div>
        </div>
      `;
    }

    return '';
  }

  private buildDamageChoiceModal(gs: GameState): string {
    const attackerUid = gs.currentTurn;
    const atkPs = getPlayerState(gs, attackerUid);
    const defPs = getOpponentState(gs, attackerUid);

    const unblockedPowers: number[] = atkPs.attackers
      .filter(atkId => !Object.values(defPs.blockers).includes(atkId))
      .map(atkId => {
        const card = atkPs.battlefield.find(c => c.id === atkId);
        return card ? (CARD_DEFS[card.defId]?.power ?? 0) : 0;
      })
      .filter(p => p > 0);

    const additive = unblockedPowers.reduce((a, b) => a + b, 0);
    const multiplicative = unblockedPowers.reduce((a, b) => a * b, 1);

    return `
      <div class="overlay" id="damage-choice-overlay">
        <div class="modal" style="text-align:center;max-width:380px">
          <div class="modal-title" style="color:var(--red)">⚔ UNBLOCKED DAMAGE</div>
          <p style="font-size:10px;color:var(--text-dim);margin-bottom:4px">
            ${unblockedPowers.length} unblocked attacker(s). Choose how their damage is calculated:
          </p>
          <div style="font-size:9px;color:var(--text-dim);margin-bottom:12px">
            Powers: [${unblockedPowers.join(', ')}]
          </div>
          <div style="display:flex;gap:8px">
            <button id="btn-damage-additive" class="btn-green" style="flex:1;padding:10px">
              <div style="font-family:'Press Start 2P',monospace;font-size:8px">➕ ADDITIVE</div>
              <div style="font-size:14px;font-weight:bold;margin-top:6px;color:var(--green)">${additive} dmg</div>
              <div style="font-size:8px;color:var(--text-dim);margin-top:2px">${unblockedPowers.join(' + ')} = ${additive}</div>
            </button>
            <button id="btn-damage-multiplicative" class="btn-danger" style="flex:1;padding:10px">
              <div style="font-family:'Press Start 2P',monospace;font-size:8px">✖ MULTIPLICATIVE</div>
              <div style="font-size:14px;font-weight:bold;margin-top:6px;color:var(--red)">${multiplicative} dmg</div>
              <div style="font-size:8px;color:var(--text-dim);margin-top:2px">${unblockedPowers.join(' × ')} = ${multiplicative}</div>
            </button>
          </div>
          <div style="font-size:8px;color:var(--text-dim);margin-top:8px">Timer will auto-select additive if you don't choose.</div>
        </div>
      </div>
    `;
  }

  /**
   * U1: the striker's final-blow popup, drawn from the state while the viewer's
   * own window is open on its empty stack. Its first button plays finalBlowPlan
   * (the cheapest lethal blow: harvests, then casts at the opponent); its second
   * passes, which declines.
   */
  private buildFinalBlowPopup(gs: GameState): string {
    const plan = finalBlowPlan(gs, this.viewerUid);
    const strike = plan
      ? `<button id="final-blow-strike" class="btn-danger" style="width:100%;padding:10px;margin-bottom:8px">${esc(this.finalBlowLabel(plan))}</button>`
      : '';
    return `
      <div class="overlay" id="final-blow-overlay">
        <div class="modal final-blow-modal" style="text-align:center;max-width:360px">
          <div class="modal-title" style="color:var(--red)">⚡ FINAL BLOW</div>
          <p class="final-blow-line">${FINAL_BLOW_LINE}</p>
          ${strike}
          <button id="final-blow-decline" class="btn-green" style="width:100%;padding:10px">Accept defeat</button>
        </div>
      </div>
    `;
  }

  /** "Final blow: harvest N, cast Ignite + Spike": what the strike button plays. */
  private finalBlowLabel(plan: FinalBlowPlan): string {
    const cards = plan.castDefIds.map(defId => CARD_DEFS[defId]?.name ?? defId).join(' + ');
    return `Final blow: harvest ${plan.harvest.length}, cast ${cards}`;
  }


  private buildRitualModal(gs: GameState, myUid: string): string {
    const ps = getPlayerState(gs, myUid);
    const myBeingsInBf = ps.battlefield.filter(c => CARD_DEFS[c.defId]?.type === 'being');
    const myLandscapesInBf = ps.battlefield.filter(c => CARD_DEFS[c.defId]?.type === 'landscape');
    const yardBeings = ps.yard.filter(c => CARD_DEFS[c.defId]?.type === 'being');
    const yardSpells = ps.yard.filter(c => CARD_DEFS[c.defId]?.type === 'spell');
    const yardLandscapes = ps.yard.filter(c => CARD_DEFS[c.defId]?.type === 'landscape');

    const canCultivate = yardBeings.length > 0 && myBeingsInBf.length > 0;
    const canStudy = yardSpells.length > 0 && (myBeingsInBf.length > 0 || myLandscapesInBf.length > 0);
    const canEvolve = myLandscapesInBf.length > 0 && ps.willPower > 0;
    const canNourish = myBeingsInBf.length > 0 && yardLandscapes.length > 0;
    const canSacAncient = !!ps.ancient && myLandscapesInBf.length >= 2;

    const ritualDescriptions = [
      { name: 'CULTIVATE', desc: 'Sacrifice beings (equal total power) → summon a being from yard (exhausted)', can: canCultivate, id: 'btn-ritual-cultivate' },
      { name: 'STUDY', desc: 'Sacrifice beings/landscapes (= spell cost) → cast spell from yard (you take 2x damage)', can: canStudy, id: 'btn-ritual-study' },
      { name: 'EVOLVE', desc: 'Spend WP ≤ landscape count → transform a landscape into a WP/WP-2 being', can: canEvolve, id: 'btn-ritual-evolve' },
      { name: 'NOURISH', desc: 'Sacrifice a being → return a landscape from yard to hand', can: canNourish, id: 'btn-ritual-nourish' },
      { name: 'SAC ANCIENT + 2 LANDS', desc: 'Sacrifice ancient + 2 landscapes → draw 3 cards, discard 1', can: canSacAncient, id: 'btn-ritual-sac-ancient' },
    ];

    const ritualButtons = ritualDescriptions.map(r => `
      <button id="${r.id}" class="btn-gold" style="text-align:left;padding:6px 8px;opacity:${r.can ? '1' : '0.4'}" ${r.can ? '' : 'disabled'}>
        <div style="font-size:9px;font-family:'Press Start 2P',monospace;color:var(--gold)">${r.name}</div>
        <div style="font-size:8px;color:var(--text-dim);margin-top:2px">${r.desc}</div>
      </button>
    `).join('');

    const passiveRulesHtml = `
      <div style="margin-top:10px;border-top:1px solid var(--border);padding-top:8px">
        <div style="font-size:8px;font-family:'Press Start 2P',monospace;color:var(--purple-bright);margin-bottom:6px">PASSIVE RITUALS</div>
        <div style="font-size:8px;color:var(--text-dim);line-height:1.6">
          <b style="color:var(--text)">FINAL BLOW</b>: at 0 WP, one last strike if you can; both below 1 → last card on the stack wins<br>
          <b style="color:var(--text)">STACK WAR</b>: 5+ cards on stack → last player draws a card<br>
          <b style="color:var(--text)">LAST BREATH</b>: 10+ yard cards → exile yard, set WP to 1<br>
          <b style="color:var(--text)">STACK RITUALS</b>: cancel/cancel/spike, grow/cancel, ignite/ignite/grow, flyer/cancel/ignite, grow+grow (diff players), being5/spike/grow<br>
          <b style="color:var(--text)">ACTION RITUALS</b> (drag to ritual zone): 2 lands, 2 lands+merfolk+ignite, 2 lands+2 insect+ignite, 2 flyers, cancel (5+ yard)
        </div>
      </div>
    `;

    return `
      <div class="overlay" id="ritual-modal-overlay">
        <div class="modal" style="max-width:480px;width:90vw;overflow-y:auto;max-height:90vh">
          <div class="modal-title" style="color:var(--gold)">🔮 RITUALS</div>
          <p style="font-size:9px;color:var(--text-dim);margin-bottom:12px">Global rituals available during your play phase:</p>
          <div style="display:flex;flex-direction:column;gap:6px">
            ${ritualButtons}
          </div>
          ${passiveRulesHtml}
          <button id="btn-close-ritual-modal" class="btn-green w-full mt-8">Close</button>
        </div>
      </div>
    `;
  }

  private buildSettingsModal(): string {
    const pauseLabel = this.gamePaused ? '▶ Resume Game' : '⏸ Pause Game';
    const pauseBtnClass = this.gamePaused ? 'btn-green' : 'btn-gold';
    const stats = this.driver?.willow.getStats(); // local games only
    return `
      <div class="overlay" id="settings-overlay">
        <div class="modal" style="max-width:340px;text-align:center">
          <div class="modal-title" style="color:var(--cyan)">⚙ SETTINGS</div>
          <div style="display:flex;flex-direction:column;gap:10px;margin-bottom:12px">
            ${this.online ? '' : `<button id="btn-settings-pause" class="${pauseBtnClass}" style="width:100%;padding:10px;font-size:10px">${pauseLabel}</button>`}
            <button id="btn-settings-lobby" class="btn-green" style="width:100%;padding:10px;font-size:10px">🏠 Exit to Lobby<br><span style="font-size:8px;color:var(--text-dim)">(game stays active)</span></button>
            <button id="btn-settings-concede" class="btn-danger" style="width:100%;padding:10px;font-size:10px">🏳 Concede</button>
            <button id="btn-settings-bug" class="btn-gold" style="width:100%;padding:10px;font-size:10px">🐛 Report a Bug</button>
          </div>
          ${!stats ? '' : `<div style="border-top:1px solid var(--border);padding-top:10px;margin-bottom:10px">
            <div style="font-size:9px;color:var(--gold);font-family:'Press Start 2P',monospace;margin-bottom:8px">🌿 WILLOW AI</div>
            <div style="font-size:8px;color:var(--text-dim);line-height:1.8;text-align:left;padding:0 8px">
              Games: ${stats.gamesPlayed} &nbsp;|&nbsp; Win rate: ${stats.winRate}<br>
              Patterns: ${stats.patternsLearned} &nbsp;|&nbsp; Data: ${stats.modelSizeKB}KB<br>
              Exploration: ${stats.explorationRate}
            </div>
            <div style="display:flex;gap:6px;margin-top:8px">
              <button id="btn-willow-export" class="btn-gold" style="flex:1;padding:7px;font-size:8px">⬇ Export Model</button>
              <button id="btn-willow-import" class="btn-gold" style="flex:1;padding:7px;font-size:8px">⬆ Import Model</button>
            </div>
            <button id="btn-willow-reset" class="btn-danger" style="width:100%;padding:7px;font-size:8px;margin-top:6px">🗑 Reset Willow</button>
          </div>`}
          <button id="btn-settings-close" class="btn-green w-full">✕ Close</button>
        </div>
      </div>
    `;
  }

  private buildBreakpointPickerPopup(): string {
    const phases: Array<{ id: GamePhase; label: string; desc: string }> = [
      { id: 'replenish', label: 'REPLENISH', desc: 'Untap & refresh' },
      { id: 'draw', label: 'DRAW', desc: 'Draw a card' },
      { id: 'play1', label: 'PLAY 1', desc: 'Play cards before combat' },
      { id: 'combat', label: 'COMBAT', desc: 'Attack & block' },
      { id: 'play2', label: 'PLAY 2', desc: 'Play cards after combat' },
      { id: 'end', label: 'END', desc: 'End of turn' },
    ];
    const currentBp = this.phaseBreakpoint;
    return `
      <div class="overlay" id="breakpoint-picker-overlay">
        <div class="modal" style="max-width:340px;text-align:center">
          <div class="modal-title" style="color:var(--gold)">🔴 SET PHASE BREAKPOINT</div>
          <p style="font-size:9px;color:var(--text-dim);margin-bottom:12px;line-height:1.5">
            Choose a phase. When you reach it on your turn, the game will pause and notify you.
          </p>
          <div style="display:flex;flex-direction:column;gap:6px;margin-bottom:12px">
            ${phases.map(p => {
              const isActive = currentBp === p.id;
              const cls = isActive ? 'btn-danger' : 'btn-gold';
              const mark = isActive ? ' ✓ ACTIVE' : '';
              return `<button class="bp-phase-btn ${cls}" data-phase="${p.id}" style="text-align:left;padding:7px 10px;opacity:1">
                <div style="font-size:9px;font-family:'Press Start 2P',monospace">${p.label}${mark}</div>
                <div style="font-size:8px;color:var(--text-dim);margin-top:2px">${p.desc}</div>
              </button>`;
            }).join('')}
          </div>
          ${currentBp ? `<button id="btn-bp-clear" class="btn-danger w-full" style="margin-bottom:8px">✕ Clear Breakpoint</button>` : ''}
          <button id="btn-bp-close" class="btn-green w-full">Close</button>
        </div>
      </div>
    `;
  }

  private buildBreakpointHitPopup(): string {
    const phaseLabels: Record<string, string> = {
      replenish: 'REPLENISH', draw: 'DRAW', play1: 'PLAY 1',
      combat: 'COMBAT', play2: 'PLAY 2', end: 'END',
    };
    const label = phaseLabels[this.breakpointHitPhase ?? ''] ?? this.breakpointHitPhase ?? '';
    return `
      <div class="overlay breakpoint-hit-overlay" id="breakpoint-hit-overlay">
        <div class="modal" style="max-width:360px;text-align:center">
          <div style="font-size:36px;margin-bottom:8px">🔴</div>
          <div class="modal-title" style="color:var(--gold)">PHASE BREAKPOINT</div>
          <p style="font-size:12px;color:var(--text);margin:12px 0;font-family:'Press Start 2P',monospace;letter-spacing:1px">${label}</p>
          <p style="font-size:9px;color:var(--text-dim);margin-bottom:16px">The game has paused at your breakpoint. Take your time.</p>
          <div style="display:flex;gap:8px">
            <button id="btn-bp-hit-continue" class="btn-green" style="flex:1;padding:10px">▶ Continue</button>
            <button id="btn-bp-hit-clear" class="btn-gold" style="flex:1;padding:10px">✕ Clear & Continue</button>
          </div>
        </div>
      </div>
    `;
  }

  private buildPauseOverlay(): string {
    return `
      <div class="overlay pause-overlay" id="pause-overlay">
        <div class="modal" style="max-width:320px;text-align:center">
          <div style="font-size:40px;margin-bottom:8px">⏸</div>
          <div class="modal-title" style="color:var(--cyan)">GAME PAUSED</div>
          <p style="font-size:9px;color:var(--text-dim);margin:12px 0">Resume the game or open settings.</p>
          <button id="btn-pause-resume" class="btn-green" style="width:100%;padding:10px;margin-bottom:8px">▶ Resume Game</button>
          <button id="btn-pause-settings" class="btn-gold" style="width:100%;padding:10px;margin-bottom:8px">⚙ Open Settings</button>
        </div>
      </div>
    `;
  }


  // ── Block Lines SVG ──────────────────────────────────────────────────────────

  private updateBlockLinesSVG(): void {
    const gs = this.gameState;
    const myUid = this.viewerUid;

    // Remove existing SVG
    this.container.querySelector('#block-svg')?.remove();

    if (gs.phase !== 'combat') return;

    const ps = getPlayerState(gs, myUid);
    const opp = getOpponentState(gs, myUid);

    const isPlayerBlockStep = gs.combatStep === 'blocks' && gs.currentTurn !== myUid;
    const botHasBlockers = Object.keys(opp.blockers).length > 0;

    // For player block step: need selected card, assignments, or bot blockers to show
    let playerHasBlockLines = false;
    if (isPlayerBlockStep) {
      const hasSelected = !!this.selectedCard && ps.battlefield.some(c => c.id === this.selectedCard);
      const hasAssigned = Object.keys(ps.blockers).length > 0;
      playerHasBlockLines = hasSelected || hasAssigned;
    }

    if (!playerHasBlockLines && !botHasBlockers) return;

    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.id = 'block-svg';
    svg.setAttribute('style', 'position:fixed;top:0;left:0;width:100vw;height:100vh;pointer-events:none;z-index:150');
    svg.setAttribute('xmlns', 'http://www.w3.org/2000/svg');

    // Helper to get center of a card element
    const getCenter = (cardId: string): { x: number; y: number } | null => {
      const el = this.container.querySelector<HTMLElement>(`[data-id="${cardId}"]`);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    };

    const BLOCK_COLOR = '#00ffff';
    const LINE_STROKE_WIDTH = '3';
    const DRAG_CIRCLE_RADIUS = '6';
    const ASSIGNED_CIRCLE_RADIUS = '8';

    const makeLine = (x1: number, y1: number, x2: number, y2: number, dash = '8,4'): SVGLineElement => {
      const line = document.createElementNS('http://www.w3.org/2000/svg', 'line');
      line.setAttribute('x1', String(x1));
      line.setAttribute('y1', String(y1));
      line.setAttribute('x2', String(x2));
      line.setAttribute('y2', String(y2));
      line.setAttribute('stroke', BLOCK_COLOR);
      line.setAttribute('stroke-width', LINE_STROKE_WIDTH);
      line.setAttribute('stroke-linecap', 'round');
      if (dash) line.setAttribute('stroke-dasharray', dash);
      return line;
    };

    // Draw drag line from selected blocker to mouse cursor (player block step only)
    if (isPlayerBlockStep && this.selectedCard && ps.battlefield.some(c => c.id === this.selectedCard)) {
      const from = getCenter(this.selectedCard);
      if (from && this.blockDragPos) {
        svg.appendChild(makeLine(from.x, from.y, this.blockDragPos.x, this.blockDragPos.y, '6,4'));
        // Arrowhead circle at mouse
        const circle = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
        circle.setAttribute('cx', String(this.blockDragPos.x));
        circle.setAttribute('cy', String(this.blockDragPos.y));
        circle.setAttribute('r', DRAG_CIRCLE_RADIUS);
        circle.setAttribute('fill', BLOCK_COLOR);
        circle.setAttribute('opacity', '0.7');
        svg.appendChild(circle);
      }
    }

    // Draw committed block assignment lines (player)
    for (const [blockerId, attackerId] of Object.entries(ps.blockers)) {
      const from = getCenter(blockerId);
      const to = getCenter(attackerId);
      if (from && to) {
        svg.appendChild(makeLine(from.x, from.y, to.x, to.y, ''));
        // Target ring at attacker
        const circle = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
        circle.setAttribute('cx', String(to.x));
        circle.setAttribute('cy', String(to.y));
        circle.setAttribute('r', ASSIGNED_CIRCLE_RADIUS);
        circle.setAttribute('fill', 'none');
        circle.setAttribute('stroke', BLOCK_COLOR);
        circle.setAttribute('stroke-width', '2');
        svg.appendChild(circle);
      }
    }

    // Draw bot block assignment lines (solid orange)
    const BOT_BLOCK_COLOR = '#ff8c00';
    for (const [blockerId, attackerId] of Object.entries(opp.blockers)) {
      const from = getCenter(blockerId);
      const to = getCenter(attackerId);
      if (from && to) {
        const line = makeLine(from.x, from.y, to.x, to.y, '');
        line.setAttribute('stroke', BOT_BLOCK_COLOR);
        svg.appendChild(line);
        // Target ring at player's attacker
        const circle = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
        circle.setAttribute('cx', String(to.x));
        circle.setAttribute('cy', String(to.y));
        circle.setAttribute('r', ASSIGNED_CIRCLE_RADIUS);
        circle.setAttribute('fill', 'none');
        circle.setAttribute('stroke', BOT_BLOCK_COLOR);
        circle.setAttribute('stroke-width', '2');
        svg.appendChild(circle);
      }
    }

    this.container.appendChild(svg);
  }

  private attachGameListeners(): void {
    const gs = this.gameState;
    const myUid = this.viewerUid;
    const ps = getPlayerState(gs, myUid);
    const isMyTurn = gs.currentTurn === myUid;
    const myHasP = gs.priorityPlayer === myUid;

    if (gs.winner) {
      this.container.querySelector('#btn-back-lobby')?.addEventListener('click', () => {
        this.onNav('lobby');
      });
      return;
    }

    // Win overlay back
    this.container.querySelector('#btn-back-lobby')?.addEventListener('click', () => {
      this.onNav('lobby');
    });

    // Settings button
    this.container.querySelector('#btn-settings')?.addEventListener('click', () => {
      this.showSettings = true;
      this.render();
    });
    this.container.querySelector('#btn-settings-close')?.addEventListener('click', () => {
      this.showSettings = false;
      this.render();
    });
    this.container.querySelector('#settings-overlay')?.addEventListener('click', (e) => {
      if (e.target === this.container.querySelector('#settings-overlay')) {
        this.showSettings = false;
        this.render();
      }
    });
    this.container.querySelector('#btn-settings-lobby')?.addEventListener('click', () => {
      this.showSettings = false;
      this.onNav('lobby');
    });
    this.container.querySelector('#btn-settings-concede')?.addEventListener('click', () => this.askConcede());
    this.container.querySelector('#btn-settings-pause')?.addEventListener('click', () => {
      this.gamePaused = !this.gamePaused;
      this.showSettings = false;
      if (this.gamePaused) {
        // The bot and stack loops park on `isHalted()`; stop every clock, including
        // an open priority window's, so nothing auto-passes while paused.
        this.driver?.clearPlayerInactivityTimer();
        this.driver?.haltPlayerWaitClock();
        this.driver?.clearPriorityCountdown();
      } else {
        this.driver?.resumeAfterHalt();
      }
      this.render();
    });
    this.container.querySelector('#btn-settings-bug')?.addEventListener('click', () => {
      this.showSettings = false;
      this.render();
      setTimeout(() => {
        const bugOverlay = document.createElement('div');
        bugOverlay.className = 'overlay';
        bugOverlay.id = 'bug-report-overlay';
        bugOverlay.innerHTML = `
          <div class="modal" style="max-width:380px;text-align:center">
            <div class="modal-title" style="color:var(--gold)">🐛 Report a Bug</div>
            <p style="font-size:10px;color:var(--text-dim);margin-bottom:12px;line-height:1.6">To report a bug, please describe the issue and submit it via the GitHub Issues page or email the developer.</p>
            <p style="font-size:9px;color:var(--cyan);margin-bottom:16px">Include: what happened, what you expected, and any relevant game state details.</p>
            <button id="btn-bug-close" class="btn-green w-full">Close</button>
          </div>
        `;
        this.container.appendChild(bugOverlay);
        bugOverlay.querySelector('#btn-bug-close')?.addEventListener('click', () => bugOverlay.remove());
        bugOverlay.addEventListener('click', (e) => { if (e.target === bugOverlay) bugOverlay.remove(); });
      }, 0);
    });

    // Willow AI export
    this.container.querySelector('#btn-willow-export')?.addEventListener('click', () => {
      const json = this.driver!.willow.exportModel();
      const blob = new Blob([json], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `willow-model-${Date.now()}.json`;
      a.click();
      URL.revokeObjectURL(url);
    });

    // Willow AI import
    this.container.querySelector('#btn-willow-import')?.addEventListener('click', () => {
      const input = document.createElement('input');
      input.type = 'file';
      input.accept = '.json';
      input.onchange = () => {
        const file = input.files?.[0];
        if (!file) return;
        const reader = new FileReader();
        reader.onload = () => {
          const text = reader.result as string;
          const success = this.driver!.willow.importModel(text);
          this.showSettings = false;
          // The news in the in-app dialog with one button, not alert(): that stops the clocks.
          this.ask({
            ...(success
              ? { title: 'Willow model imported successfully!', body: 'Willow now plays with the model in the file.' }
              : { title: 'Failed to import model.', body: 'Invalid or incompatible file. Willow keeps the model she had.' }),
            confirm: 'OK',
            cancel: null,
            onConfirm: () => {},
          });
        };
        reader.readAsText(file);
      };
      input.click();
    });

    // Willow AI reset
    this.container.querySelector('#btn-willow-reset')?.addEventListener('click', () => {
      this.ask({
        title: 'Reset all Willow learning data?',
        body: 'This cannot be undone.',
        confirm: 'Reset',
        onConfirm: () => {
          this.driver!.willow.resetModel();
          this.showSettings = false;
          this.render();
        },
      });
    });

    // Stop/auto button — open breakpoint picker popup
    this.container.querySelector('#btn-stop-auto')?.addEventListener('click', () => {
      this.showBreakpointPicker = true;
      this.render();
    });

    // Breakpoint picker popup listeners
    this.container.querySelectorAll<HTMLButtonElement>('.bp-phase-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const phase = btn.dataset.phase as GamePhase;
        this.phaseBreakpoint = phase;
        this.showBreakpointPicker = false;
        this.render();
      });
    });
    this.container.querySelector('#btn-bp-clear')?.addEventListener('click', () => {
      this.phaseBreakpoint = null;
      this.showBreakpointPicker = false;
      this.render();
      this.driver?.resumeAfterHalt();
    });
    this.container.querySelector('#btn-bp-close')?.addEventListener('click', () => {
      this.showBreakpointPicker = false;
      this.render();
    });
    this.container.querySelector('#breakpoint-picker-overlay')?.addEventListener('click', (e) => {
      if (e.target === this.container.querySelector('#breakpoint-picker-overlay')) {
        this.showBreakpointPicker = false;
        this.render();
      }
    });

    // Breakpoint hit popup listeners
    this.container.querySelector('#btn-bp-hit-continue')?.addEventListener('click', () => {
      this.breakpointHitPhase = null;
      this.render();
      this.driver?.resumeAfterHalt();
    });
    this.container.querySelector('#btn-bp-hit-clear')?.addEventListener('click', () => {
      this.breakpointHitPhase = null;
      this.phaseBreakpoint = null;
      this.render();
      this.driver?.resumeAfterHalt();
    });

    // Pause overlay — open settings
    this.container.querySelector('#btn-pause-settings')?.addEventListener('click', () => {
      this.showSettings = true;
      this.render();
    });

    // Pause overlay — resume game, as the settings' Resume does: the player's clock runs again
    this.container.querySelector('#btn-pause-resume')?.addEventListener('click', () => {
      this.gamePaused = false;
      this.driver?.resumeAfterHalt();
      this.render();
    });

    // Phase/priority buttons
    this.container.querySelector('#btn-next-phase')?.addEventListener('click', () => {
      if (!isMyTurn || (this.botRunning && !this.waitingOnPlayer)) return;
      if (this.isHalted()) return;
      // With cards on the stack, advancing the phase used to call `advancePhase`,
      // which quietly resolves the whole stack — skipping the bot's response window.
      // Route it through the pass-priority flow instead.
      if (this.gameState.stack.length > 0) {
        this.handlePassPriority();
        return;
      }
      this.act({ t: 'advancePhase' });
    });

    this.container.querySelector('#btn-end-turn')?.addEventListener('click', () => {
      if (!isMyTurn || (this.botRunning && !this.waitingOnPlayer)) return;
      if (this.isHalted()) return;
      const cur = this.gameState;
      // A live stack has to be settled by both players first — ending the turn is not
      // a way to skip the bot's response window. Pass priority; the player can end the
      // turn once the stack is empty.
      if (cur.stack.length > 0) {
        this.handlePassPriority();
        return;
      }
      // Jump to the end step and run the normal end-of-turn path, which resets
      // priority to the incoming player (the endTurn move).
      this.act({ t: 'endTurn' });
    });

    this.container.querySelector('#btn-pass-priority')?.addEventListener('click', () => {
      if (this.botRunning && !this.waitingOnPlayer) return;
      this.handlePassPriority();
    });

    this.container.querySelector('#btn-pass-in-stack')?.addEventListener('click', () => {
      if (this.botRunning && !this.waitingOnPlayer) return;
      this.handlePassPriority();
    });

    this.container.querySelector('#btn-done-attackers')?.addEventListener('click', () => {
      if (!isMyTurn || (this.botRunning && !this.waitingOnPlayer)) return;
      this.act({ t: 'advancePhase' });
    });

    // Attack with All — declare all eligible beings as attackers
    this.container.querySelector('#btn-attack-all')?.addEventListener('click', () => {
      if (!isMyTurn || (this.botRunning && !this.waitingOnPlayer)) return;
      const myPs = getPlayerState(gs, myUid);
      const cardIds = myPs.battlefield
        .filter(c => {
          const def = CARD_DEFS[c.defId];
          return def?.type === 'being' && (!c.exhausted || def.isFlyer) && !myPs.attackers.includes(c.id);
        })
        .map(c => c.id);
      // The reducer skips the beings the engine refuses (a summoning-sick Wasp), as
      // master's loop did.
      if (cardIds.length > 0) this.act({ t: 'declareAttackers', cardIds, on: true });
    });

    this.container.querySelector('#btn-done-blocks')?.addEventListener('click', () => {
      if (isMyTurn) return; // defender blocks
      // Online the defender ends the step themselves.
      if (this.online) {
        this.act({ t: 'finishBlocks' });
        return;
      }
      // Signal the bot that the player is done declaring blockers
      if (this.driver?.isWaitingFor('blocks')) this.driver.settlePlayerWait('passed');
    });

    // Graveyard buttons
    this.container.querySelector('#btn-my-yard')?.addEventListener('click', () => {
      this.showGraveyard = 'mine';
      this.render();
    });
    this.container.querySelector('#btn-opp-yard')?.addEventListener('click', () => {
      this.showGraveyard = 'opp';
      this.render();
    });
    this.container.querySelector('#btn-close-yard')?.addEventListener('click', () => {
      this.showGraveyard = null;
      this.render();
    });
    this.container.querySelector('#graveyard-overlay')?.addEventListener('click', (e) => {
      if (e.target === this.container.querySelector('#graveyard-overlay')) {
        this.showGraveyard = null;
        this.render();
      }
    });

    // Ancient choice (from Grow)
    this.container.querySelectorAll<HTMLButtonElement>('.btn-ancient-choice').forEach(btn => {
      btn.addEventListener('click', () => {
        const defId = btn.dataset.defid!;
        this.showNewAncient = false;
        if (!this.act({ t: 'reselectAncient', defId })) this.render();
      });
    });

    // Hand drag-and-drop
    this.attachHandDragDrop();

    // Hand card clicks
    this.container.querySelector('#hand-cards')?.querySelectorAll<HTMLElement>('.hand-card').forEach(el => {
      el.addEventListener('click', () => this.handleHandCardClick(gs, ps, el.dataset.id!, myUid));
    });

    // Being zone drop (play being)
    this.attachDropZone('#my-being-zone', 'being');
    // Landscape zone drop (play landscape)
    this.attachDropZone('#my-landscapes', 'landscape');

    // My beings' clicks (for attacking / blocking), in their row and in the attack zone
    this.container.querySelectorAll<HTMLElement>('#my-being-zone .card, #attack-zone .card').forEach(el => {
      el.addEventListener('click', () => {
        const cardId = el.dataset.id!;
        this.handleBattlefieldBeingClick(gs, ps, cardId, myUid, true);
      });
    });

    // Opp being zone clicks (for blocking: click attacker after selecting blocker)
    this.container.querySelector('#opp-being-zone')?.querySelectorAll<HTMLElement>('.card').forEach(el => {
      el.addEventListener('click', () => {
        const cardId = el.dataset.id!;
        this.handleBattlefieldBeingClick(gs, ps, cardId, myUid, false);
      });
    });

    // Attack zone drop
    this.attachDropZone('#attack-zone', 'attack');

    // Landscape right-click to sacrifice, and dragstart for ritual zone
    this.container.querySelector('#my-landscapes')?.querySelectorAll<HTMLElement>('.card').forEach(el => {
      el.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        this.sacrificeLandscapeFlow(ps, el.dataset.id!);
      });
      el.addEventListener('dragstart', (e) => {
        this.dragCardId = el.dataset.id!;
        el.classList.add('dragging');
        if (e.dataTransfer) {
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('text/plain', el.dataset.id!);
        }
      });
      el.addEventListener('dragend', () => {
        el.classList.remove('dragging');
        this.container.querySelectorAll('.drag-over').forEach(z => z.classList.remove('drag-over'));
      });
    });

    // Ancient double-click (use) and right-click (sacrifice)
    this.container.querySelectorAll<HTMLElement>('.card[data-def]').forEach(el => {
      const defId = el.dataset.def!;
      const cardId = el.dataset.id!;
      const def = CARD_DEFS[defId];
      // Allow using the ancient whenever the player has priority (not just on their turn)
      if (def?.isAncient && ps.ancient?.id === cardId) {
        const why = !myHasP ? 'you do not hold priority' : ps.ancient.exhausted ? 'your Ancient is already used' : null;
        el.addEventListener('dblclick', () => {
          if (why === null) this.useAncientFlow(gs);
          else this.showNoticeToast(refusalText(why, this.opponentName));
        });
      }
      // Right-click any ancient to sacrifice it (at any time)
      if (def?.isAncient && ps.ancient?.id === cardId) {
        el.addEventListener('contextmenu', (e) => {
          e.preventDefault();
          this.askSacrificeAncient();
        });
      }
    });

    // Ritual zone drop
    this.attachDropZone('#ritual-zone', 'ritual');

    // Ritual zone card right-click to return to battlefield
    this.container.querySelector('#ritual-zone')?.querySelectorAll<HTMLElement>('.card').forEach(el => {
      el.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        this.returnFromRitual(el.dataset.id!);
      });
    });

    // Being zone: allow dragging beings to ritual zone
    this.container.querySelector('#my-being-zone')?.querySelectorAll<HTMLElement>('.card').forEach(el => {
      el.addEventListener('dragstart', (e) => {
        this.dragCardId = el.dataset.id!;
        el.classList.add('dragging');
        if (e.dataTransfer) {
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('text/plain', el.dataset.id!);
        }
      });
      el.addEventListener('dragend', () => {
        el.classList.remove('dragging');
        this.container.querySelectorAll('.drag-over').forEach(z => z.classList.remove('drag-over'));
      });
    });

    // Ritual target popup buttons
    this.container.querySelector('#ritual-target-overlay')?.querySelectorAll<HTMLButtonElement>('.btn-target').forEach(btn => {
      btn.addEventListener('click', () => {
        const target = btn.dataset.target!;
        if (!this.act({ t: 'resolveRitualTarget', target })) this.render();
      });
    });
    this.container.querySelector('#btn-cancel-ritual-target')?.addEventListener('click', () => {
      // Cancel the ritual target — just clear the pending and leave the cards in yard
      if (!this.act({ t: 'cancelRitualTarget' }, 'commit')) this.render();
    });

    // Unblocked damage choice modal buttons
    this.container.querySelector('#btn-damage-additive')?.addEventListener('click', () => {
      this.act({ t: 'chooseDamageMode', mode: 'additive' });
    });
    this.container.querySelector('#btn-damage-multiplicative')?.addEventListener('click', () => {
      this.act({ t: 'chooseDamageMode', mode: 'multiplicative' });
    });

    // Final-blow popup (U1)
    this.container.querySelector('#final-blow-strike')?.addEventListener('click', () => this.strikeFinalBlow());
    this.container.querySelector('#final-blow-decline')?.addEventListener('click', () => this.declineFinalBlow());

    // Ritual modal open
    this.container.querySelector('#btn-rituals')?.addEventListener('click', () => {
      this.showRitualModal = true;
      this.render();
    });
    this.container.querySelector('#btn-close-ritual-modal')?.addEventListener('click', () => {
      this.showRitualModal = false;
      this.render();
    });
    this.container.querySelector('#ritual-modal-overlay')?.addEventListener('click', (e) => {
      if (e.target === this.container.querySelector('#ritual-modal-overlay')) {
        this.showRitualModal = false;
        this.render();
      }
    });

    // Last Breath
    this.container.querySelector('#btn-last-breath')?.addEventListener('click', () => this.askLastBreath());

    // Cultivate ritual button
    this.container.querySelector('#btn-ritual-cultivate')?.addEventListener('click', () => {
      this.showRitualModal = false;
      this.showCultivateModal();
    });

    // Study ritual button
    this.container.querySelector('#btn-ritual-study')?.addEventListener('click', () => {
      this.showRitualModal = false;
      this.showStudyModal();
    });

    // Evolve ritual button
    this.container.querySelector('#btn-ritual-evolve')?.addEventListener('click', () => {
      this.showRitualModal = false;
      this.showEvolveModal();
    });

    // Nourish ritual button
    this.container.querySelector('#btn-ritual-nourish')?.addEventListener('click', () => {
      this.showRitualModal = false;
      this.showNourishModal();
    });

    // Sac ancient + 2 landscapes button
    this.container.querySelector('#btn-ritual-sac-ancient')?.addEventListener('click', () => {
      this.showRitualModal = false;
      this.showSacAncientModal();
    });

    // Turn popup buttons
    this.container.querySelector('#btn-turn-popup-okay')?.addEventListener('click', () => {
      this.dismissTurnPopup();
    });
    this.container.querySelector('#btn-turn-popup-yield')?.addEventListener('click', () => {
      // Set a breakpoint at play1 so the game pauses at first play phase
      this.phaseBreakpoint = 'play1';
      this.dismissTurnPopup();
    });

    // Check if needsNewAncient is set for player. Not in a final-blow window, where
    // the pick is refused and the chooser is not drawn (renderGame).
    if (ps.needsNewAncient && !this.showNewAncient && finalBlowStriker(gs) === null) {
      this.showNewAncient = true;
      this.render();
    }
  }

  /**
   * The second click of a double click counts only on the button that was pressed first, and
   * never on a card in the hand or in the attack zone. The first click has changed the board
   * by then, and something else may lie under the pointer: Next Phase where Pass Priority was,
   * the next card in the place of the one that was played. A finger's two quick taps count as
   * a double click when they are only near each other, so the spot decides too.
   */
  private guardDoubleClick(e: MouseEvent): void {
    const on = e.target as Element;
    const pressed = on.closest('button');
    const button = pressed && (pressed.id || pressed.outerHTML);
    const last = this.lastClick;
    const second = e.detail > 1 && Math.hypot(e.clientX - last.x, e.clientY - last.y) < SAME_SPOT_PX;
    if (second && (button !== last.button || on.closest('#hand-cards, #attack-zone'))) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    this.lastClick = { button, x: e.clientX, y: e.clientY };
  }

  /** U5: the viewer's next Field of Imagination use would be the fifth (the win), and they are below 1 WP. */
  private fifthImaginationBelow1(): boolean {
    const gs = this.gameState;
    const uses = gs.player1 === this.viewerUid ? gs.p1FieldOfImaginationSacCount : gs.p2FieldOfImaginationSacCount;
    return uses + 1 >= WIN_CONDITION_FOI_SAC && getPlayerState(gs, this.viewerUid).willPower < 1;
  }

  private attachHandDragDrop(): void {
    const handCards = this.container.querySelector('#hand-cards');
    if (!handCards) return;

    handCards.querySelectorAll<HTMLElement>('.hand-card').forEach(el => {
      el.addEventListener('dragstart', (e) => {
        this.dragCardId = el.dataset.id!;
        el.classList.add('dragging');
        if (e.dataTransfer) {
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('text/plain', el.dataset.id!);
        }
      });

      el.addEventListener('dragend', () => {
        el.classList.remove('dragging');
        this.dragCardId = null;
        // Clean up drag-over highlights
        this.container.querySelectorAll('.drag-over').forEach(z => z.classList.remove('drag-over'));
      });

      // Hand reordering
      el.addEventListener('dragover', (e) => {
        e.preventDefault();
        if (this.dragCardId && this.dragCardId !== el.dataset.id) {
          el.classList.add('drag-over-card');
        }
      });

      el.addEventListener('dragleave', () => {
        el.classList.remove('drag-over-card');
      });

      el.addEventListener('drop', (e) => {
        e.preventDefault();
        e.stopPropagation();
        el.classList.remove('drag-over-card');
        const draggedId = this.dragCardId;
        const targetId = el.dataset.id!;
        if (!draggedId || draggedId === targetId) return;

        // Reorder hand
        const fromIdx = this.handOrder.indexOf(draggedId);
        const toIdx = this.handOrder.indexOf(targetId);
        if (fromIdx !== -1 && toIdx !== -1) {
          const newOrder = [...this.handOrder];
          newOrder.splice(fromIdx, 1);
          newOrder.splice(toIdx, 0, draggedId);
          this.handOrder = newOrder;
          this.dragCardId = null;
          this.render();
        }
      });
    });
  }

  private attachDropZone(selector: string, dropType: string): void {
    const zone = this.container.querySelector<HTMLElement>(selector);
    if (!zone) return;

    zone.addEventListener('dragover', (e) => {
      e.preventDefault();
      zone.classList.add('drag-over');
    });

    zone.addEventListener('dragleave', () => {
      zone.classList.remove('drag-over');
    });

    zone.addEventListener('drop', (e) => {
      e.preventDefault();
      e.stopPropagation();
      zone.classList.remove('drag-over');
      const cardId = this.dragCardId ?? (e as DragEvent).dataTransfer?.getData('text/plain') ?? '';
      if (!cardId) return;
      this.handleCardDropToZone(cardId, dropType);
      this.dragCardId = null;
    });
  }

  private handleCardDropToZone(cardId: string, zone: string): void {
    const gs = this.gameState;
    const myUid = this.viewerUid;
    const ps = getPlayerState(gs, myUid);
    const isMyTurn = gs.currentTurn === myUid;
    const addToRitual = (c: CardInstance): void => {
      if (isCardValidForRitualZone(gs, myUid, c)) this.tryMove({ t: 'ritualAdd', cardId });
      else this.showNoticeToast(refusalText('that card fits no ritual here', this.opponentName));
    };

    // Ritual zone: accept landscapes/beings from battlefield AND spells from hand
    // Only accept cards that are valid for at least one ritual sequence
    if (zone === 'ritual') {
      const bfCard = ps.battlefield.find(c => c.id === cardId);
      if (bfCard) {
        const cardType = CARD_DEFS[bfCard.defId]?.type;
        if (cardType === 'landscape' || cardType === 'being') {
          addToRitual(bfCard);
          return;
        }
      }
      // Spell from hand → add spell to ritual zone (if valid)
      const handCard = ps.hand.find(c => c.id === cardId);
      if (handCard && CARD_DEFS[handCard.defId]?.type === 'spell') {
        addToRitual(handCard);
        return;
      }
    }

    // Attack zone: if a battlefield being is dragged here, declare it as attacker
    if (zone === 'attack' && gs.phase === 'combat' && gs.combatStep === 'attackers' && isMyTurn) {
      const bfCard = ps.battlefield.find(c => c.id === cardId);
      if (bfCard && CARD_DEFS[bfCard.defId]?.type === 'being') {
        // Toggles, as the engine's declareAttacker does: a declared attacker comes back.
        this.tryMove({ t: 'declareAttackers', cardIds: [cardId], on: !ps.attackers.includes(cardId) });
        return;
      }
    }

    const card = ps.hand.find(c => c.id === cardId);
    if (!card) return;
    const def = CARD_DEFS[card.defId];
    if (!def) return;

    const why = whyNotPlay(gs, myUid, card, this.opponentName);
    if (why !== null) {
      this.showNoticeToast(why);
      return;
    }

    if (zone === 'landscape' && def.type === 'landscape') {
      this.tryMove({ t: 'playCard', cardId });
    } else if (zone === 'being' && def.type === 'being') {
      if (card.defId === 'wasp') {
        this.showWaspPaymentModal(gs, myUid, cardId);
      } else {
        this.tryMove({ t: 'playCard', cardId });
      }
    } else if (zone === 'attack' && def.type === 'being' && gs.phase === 'combat' && gs.combatStep === 'attackers') {
      // Play being from hand to attack zone
      if (card.defId === 'wasp') {
        this.showWaspPaymentModal(gs, myUid, cardId);
      } else {
        this.tryMove({ t: 'playCard', cardId });
      }
    } else if (def.type === 'spell') {
      // Cast spell — show target picker if needed
      if (def.spellType === 'ignite' || def.spellType === 'spike') {
        this.showTargetPicker(gs, myUid, cardId);
      } else if (def.spellType === 'cancel') {
        this.castCancel(cardId);
      } else {
        this.tryMove({ t: 'playCard', cardId });
      }
    }
  }

  /**
   * The player passing priority. There is exactly one rule here: record the pass in
   * the current window and let whoever is driving that window decide what happens
   * next. This used to hand-roll the pass tracker and, for pre-damage, drive the
   * combat gate off the overloaded `stackPassedOnce` flag.
   */
  private handlePassPriority(): void {
    const gs = this.gameState;
    const myUid = this.viewerUid;
    if (gs.winner) return;
    if (this.isHalted()) return;

    // FINAL BLOW: on a window's empty stack only the striker passes, and its pass
    // declines (R2). The other player has no pass to make there; the reducer
    // refuses one, online with a toast. So whatever led here (Space, a Pass
    // button, a wait), nothing is sent for that player and no wait of theirs is
    // settled.
    const striker = finalBlowStriker(gs);
    if (striker !== null && striker !== myUid && gs.stack.length === 0) return;

    // Online the reducer decides what a pass does (D3 §2.6): the priority holder
    // passes, and outside a final-blow window the defender passing at blocks ends
    // the step. In a window only the priority holder passes: with blows on the
    // stack the reducer refuses anyone else's pass, with a toast (the defender's
    // while the striker holds priority over its blow, E6).
    if (!this.driver) {
      if (gs.priorityPlayer === myUid || (striker === null && this.isDefendingBlocks(gs))) this.act({ t: 'passPriority' });
      return;
    }

    // A window is open and being awaited (stack response, blocks, or pre-damage) —
    // the driving loop records the pass and decides the outcome.
    if (this.driver.playerWait) {
      this.driver.settlePlayerWait('passed');
      return;
    }

    // Only the priority holder can pass.
    if (gs.priorityPlayer !== myUid) return;

    if (gs.stack.length > 0) {
      // No loop is running (e.g. the player passed the instant the stack appeared) —
      // record the pass and start the loop, which picks up from the recorded state.
      if (!this.driver.passPriorityFor(myUid, 'set')) void this.driver.driveStackPriority();
      return;
    }

    if (gs.currentTurn !== myUid) return;

    // Pre-damage is a two-pass window like any other: pass, let the bot pass, then
    // damage resolves.
    if (gs.combatStep === 'pre-damage') {
      if (!this.driver.passPriorityFor(myUid, 'set')) this.driver.botAutoPassPriority();
      return;
    }

    // Empty stack outside combat: passing priority advances the phase.
    this.act({ t: 'passPriority' });
  }

  private handleHandCardClick(gs: GameState, ps: PlayerGameState, cardId: string, uid: string): void {
    const card = ps.hand.find(c => c.id === cardId);
    if (!card) return;
    const def = CARD_DEFS[card.defId];
    if (!def) return;

    if (this.selectedCard === cardId) {
      this.selectedCard = null;
      this.render();
      return;
    }

    const why = whyNotPlay(gs, uid, card, this.opponentName);
    if (why !== null) {
      this.showNoticeToast(why);
      return;
    }

    if (def.type === 'spell' && (def.spellType === 'ignite' || def.spellType === 'spike')) {
      this.selectedCard = cardId;
      this.render();
      this.showTargetPicker(gs, uid, cardId);
      return;
    }

    if (def.spellType === 'cancel') {
      this.castCancel(cardId);
      return;
    }

    // Wasp requires special payment popup
    if (def.type === 'being' && def.id === 'wasp') {
      this.selectedCard = null;
      this.showWaspPaymentModal(gs, uid, cardId);
      return;
    }

    this.selectedCard = null;
    // Taken like setState, which starts the shared stack-priority loop: it gives the
    // bot its response window and resolves only when both players have passed.
    this.tryMove({ t: 'playCard', cardId });
  }

  private handleBattlefieldBeingClick(gs: GameState, _ps: PlayerGameState, cardId: string, uid: string, isMyCard: boolean): void {
    if (gs.phase !== 'combat') return;
    const isMyTurn = gs.currentTurn === uid;

    if (isMyCard && gs.combatStep === 'attackers' && isMyTurn) {
      // Toggles, as the engine's declareAttacker does: a declared attacker comes back.
      const attacking = getPlayerState(gs, uid).attackers.includes(cardId);
      this.tryMove({ t: 'declareAttackers', cardIds: [cardId], on: !attacking });
    } else if (!isMyCard && gs.combatStep === 'blocks' && !isMyTurn) {
      // Player clicked an opponent attacker: assign selected blocker to it
      if (this.selectedCard) {
        const blocker = this.selectedCard;
        this.selectedCard = null;
        if (!this.act({ t: 'declareBlockers', pairs: [[blocker, cardId]] })) {
          // Assignment failed: deselect, and say why
          this.updateBlockLinesSVG();
          this.render();
          this.showNoticeToast(refusalText(this.refusal, this.opponentName));
        }
      }
    } else if (isMyCard && gs.combatStep === 'blocks' && !isMyTurn) {
      // Select / deselect a blocker — toggle if re-clicked
      this.selectedCard = this.selectedCard === cardId ? null : cardId;
      this.updateBlockLinesSVG();
      this.render();
    }
  }

  /**
   * Cast a Cancel, by a click or a drop. With one card of the opponent's on the stack it takes
   * that one at once. Otherwise the player picks from the stack, their own cards included. With
   * nothing on the stack it stays in the hand, and a note says why.
   */
  private castCancel(cardId: string): void {
    const gs = this.gameState;
    const theirs = gs.stack.filter(e => e.playerId !== this.viewerUid);
    this.selectedCard = null;
    if (theirs.length === 1) {
      this.act({ t: 'playCard', cardId, target: theirs[0].id });
      return;
    }
    if (gs.stack.length > 0) this.selectedCard = cardId;
    this.render();
    if (gs.stack.length === 0) {
      this.showNoticeToast('There is no card on the stack to cancel.');
      return;
    }
    const cards = gs.stack.map((e, i) => {
      const aim = e.target ? ` → ${this.targetLabel(gs, e.target, e.playerId)}` : '';
      return `<button class="btn-target" data-target="${e.id}">${esc(`${i + 1} · ${this.ownedCard(e.playerId, e.cardDefId)}${aim}`)}</button>`;
    });
    this.openTargetPicker(cardId, {
      title: '🚫 Cancel which card?', hint: 'From the top of the stack down.', close: 'Back',
    }, cards.reverse().join(''));
  }

  private showTargetPicker(gs: GameState, uid: string, cardId: string): void {
    const opState = uid === gs.player1 ? gs.p2State : gs.p1State;

    const opBeings = opState.battlefield
      .filter(c => CARD_DEFS[c.defId]?.type === 'being')
      .map(c => `<button class="btn-target" data-target="${c.id}">${CARD_DEFS[c.defId]?.name ?? c.defId} (${CARD_DEFS[c.defId]?.power}/${CARD_DEFS[c.defId]?.toughness})</button>`)
      .join('');

    this.openTargetPicker(cardId, { title: '⚡ Choose a Target', hint: 'Click a target or cancel.', close: 'Cancel' }, `
          <button class="btn-target" data-target="opponent" style="background:var(--red);border-color:var(--red);width:100%;margin-bottom:4px">🎯 ${this.them}</button>
          ${opBeings}`);
  }

  /** The picker of a card's target: `targets` is a button for each. A pick casts the card; `close` puts it back. */
  private openTargetPicker(cardId: string, words: { title: string; hint: string; close: string }, targets: string): void {
    const overlay = document.createElement('div');
    overlay.className = 'overlay';
    overlay.id = 'target-overlay';

    overlay.innerHTML = `
      <div class="modal" style="text-align:center;max-width:320px">
        <div class="modal-title" style="color:var(--green)">${words.title}</div>
        <p style="font-size:10px;color:var(--text-dim);margin-bottom:12px">${words.hint}</p>
        <div style="margin-bottom:8px">${targets}
        </div>
        <button id="btn-cancel-target" class="btn-danger" style="width:100%;margin-top:8px">${words.close}</button>
      </div>
    `;

    this.container.appendChild(overlay);

    overlay.querySelectorAll<HTMLButtonElement>('.btn-target').forEach(btn => {
      btn.addEventListener('click', () => {
        // No target attribute means no target: leave the field out rather than send ''.
        const target = btn.dataset.target;
        overlay.remove();
        this.selectedCard = null;
        // The move applies to the CURRENT state, not the snapshot captured when this
        // modal opened. Using the snapshot discarded anything that happened while the
        // modal was up (a bot response, a phase advance) and rolled the game back.
        // The reducer refuses the play outright if priority has moved on: say so in
        // a toast (master wrote it into the game log, D3 R4).
        if (!this.act(target ? { t: 'playCard', cardId, target } : { t: 'playCard', cardId })) {
          // Redraw first: a render clears whatever is appended to the screen.
          this.render();
          this.showNoticeToast('Too late: the game had already moved on.');
        }
      });
    });

    overlay.querySelector<HTMLButtonElement>('#btn-cancel-target')?.addEventListener('click', () => {
      overlay.remove();
      this.selectedCard = null;
      this.render();
    });
  }

  private showAncientTargetPicker(gs: GameState, uid: string): void {
    const opState = uid === gs.player1 ? gs.p2State : gs.p1State;

    const overlay = document.createElement('div');
    overlay.className = 'overlay';

    const opBeings = opState.battlefield
      .filter(c => CARD_DEFS[c.defId]?.type === 'being')
      .map(c => `<button class="btn-target" data-target="${c.id}">${CARD_DEFS[c.defId]?.name}</button>`)
      .join('');

    overlay.innerHTML = `
      <div class="modal" style="text-align:center;max-width:320px">
        <div class="modal-title" style="color:var(--red)">🌋 Smoldering Volcano</div>
        <p style="font-size:10px;color:var(--text-dim);margin-bottom:12px">Deal 3 damage to any target.</p>
        <button class="btn-target" data-target="opponent" style="background:var(--red);border-color:var(--red);width:100%;margin-bottom:4px">🎯 ${this.them}</button>
        ${opBeings}
        <button id="btn-cancel-anc" style="width:100%;margin-top:8px">Cancel</button>
      </div>
    `;

    this.container.appendChild(overlay);

    overlay.querySelectorAll<HTMLButtonElement>('.btn-target').forEach(btn => {
      btn.addEventListener('click', () => {
        const target = btn.dataset.target;
        overlay.remove();
        // The move applies to the live state — see showTargetPicker.
        this.act(target ? { t: 'useAncient', target } : { t: 'useAncient' });
      });
    });

    overlay.querySelector('#btn-cancel-anc')?.addEventListener('click', () => overlay.remove());
  }

  // ── Cavern of the Sea Modal ───────────────────────────────────────────────────

  private showCavernOfSeaModal(gs: GameState, uid: string): void {
    const oppPs = uid === gs.player1 ? gs.p2State : gs.p1State;

    const overlay = document.createElement('div');
    overlay.className = 'overlay';
    overlay.id = 'cavern-overlay';

    const cardOptions = oppPs.hand.map(c => {
      const d = CARD_DEFS[c.defId];
      if (!d) return '';
      const emoji = { being: '🐉', landscape: '🌿', ancient: '⭐', spell: '✨' }[d.type] || '?';
      const statsText = d.type === 'being' ? ` (${d.power}/${d.toughness})` : d.type === 'spell' ? ` (${d.cost}WP)` : '';
      return `<button class="btn-target cavern-card-btn" data-id="${c.id}" style="margin-bottom:5px;text-align:left;padding:7px 12px">
        <span style="font-size:12px">${emoji}</span>
        <span style="font-size:10px;margin-left:6px">${d.name}${statsText}</span>
        <span style="font-size:8px;color:var(--text-dim);display:block;margin-top:2px;padding-left:20px">${d.description}</span>
      </button>`;
    }).join('');

    overlay.innerHTML = `
      <div class="modal" style="max-width:380px;width:90vw">
        <div class="modal-title" style="color:var(--cyan)">🔮 Cavern of the See</div>
        <p style="font-size:9px;color:var(--text-dim);margin-bottom:12px">Opponent's hand (${oppPs.hand.length} cards). Select one card to recycle back into their deck.</p>
        <div style="display:flex;flex-direction:column;gap:2px;max-height:320px;overflow-y:auto;margin-bottom:10px">
          ${oppPs.hand.length === 0
            ? '<div style="color:var(--text-dim);font-size:10px;text-align:center;padding:12px">Opponent\'s hand is empty</div>'
            : cardOptions}
        </div>
        ${oppPs.hand.length === 0 ? `<button id="btn-cavern-use-empty" class="btn-green w-full">Use Without Effect</button>` : ''}
        <button id="btn-cavern-cancel" class="btn-danger w-full mt-8">Cancel</button>
      </div>
    `;

    this.container.appendChild(overlay);

    overlay.querySelectorAll<HTMLButtonElement>('.cavern-card-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const targetCardId = btn.dataset.id!;
        overlay.remove();
        this.act({ t: 'useAncient', target: targetCardId });
      });
    });

    overlay.querySelector('#btn-cavern-use-empty')?.addEventListener('click', () => {
      overlay.remove();
      this.act({ t: 'useAncient' });
    });

    overlay.querySelector('#btn-cavern-cancel')?.addEventListener('click', () => overlay.remove());
    overlay.addEventListener('click', (e) => { if (e.target === overlay) overlay.remove(); });
  }

  // ── Wasp Payment Modal ───────────────────────────────────────────────────────

  private showWaspPaymentModal(gs: GameState, uid: string, cardId: string): void {
    const ps = getPlayerState(gs, uid);
    const unexhaustedLandscapes = ps.battlefield.filter(c => CARD_DEFS[c.defId]?.type === 'landscape' && !c.exhausted);
    // ps.hand includes the wasp itself; player needs at least 1 other card to discard
    const canPayA = unexhaustedLandscapes.length >= 2 && ps.hand.length >= 2;
    const canPayB = unexhaustedLandscapes.length >= 3;

    const overlay = document.createElement('div');
    overlay.className = 'overlay';
    overlay.id = 'wasp-payment-overlay';

    overlay.innerHTML = `
      <div class="modal" style="text-align:center;max-width:340px;width:90vw">
        <div class="modal-title" style="color:var(--gold)">🐝 Play Wasp (2/3 Flyer)</div>
        <p style="font-size:10px;color:var(--text-dim);margin-bottom:14px">Choose how to summon the Wasp:</p>
        <div style="display:flex;flex-direction:column;gap:8px">
          <button id="btn-wasp-discard" class="btn-green" style="text-align:left;padding:8px;opacity:${canPayA ? '1' : '0.4'}" ${canPayA ? '' : 'disabled'}>
            <div style="font-size:9px;font-family:'Press Start 2P',monospace;color:var(--green)">OPTION A</div>
            <div style="font-size:8px;color:var(--text-dim);margin-top:2px">Exhaust 2 Landscapes + discard a card</div>
          </button>
          <button id="btn-wasp-extra" class="btn-gold" style="text-align:left;padding:8px;opacity:${canPayB ? '1' : '0.4'}" ${canPayB ? '' : 'disabled'}>
            <div style="font-size:9px;font-family:'Press Start 2P',monospace;color:var(--gold)">OPTION B</div>
            <div style="font-size:8px;color:var(--text-dim);margin-top:2px">Exhaust 3 Landscapes</div>
          </button>
          <button id="btn-wasp-cancel" class="btn-danger" style="width:100%;margin-top:4px">Cancel</button>
        </div>
      </div>
    `;
    this.container.appendChild(overlay);

    overlay.querySelector('#btn-wasp-discard')?.addEventListener('click', () => {
      if (!canPayA) return;
      overlay.remove();
      // Show discard selector FIRST; the wasp is only played after a card is chosen.
      // This prevents the discard modal from being removed by bot-response re-renders.
      this.showWaspDiscardThenPlay(gs, uid, cardId);
    });

    overlay.querySelector('#btn-wasp-extra')?.addEventListener('click', () => {
      if (!canPayB) return;
      overlay.remove();
      // Pay with 3 lands (1 extra)
      this.act({ t: 'playCard', cardId, pay: { k: 'extraLandscape' } });
    });

    overlay.querySelector('#btn-wasp-cancel')?.addEventListener('click', () => overlay.remove());
  }

  // Show discard selector; after a card is chosen, discard it and THEN play the wasp.
  private showWaspDiscardThenPlay(gs: GameState, uid: string, waspCardId: string): void {
    const ps = getPlayerState(gs, uid);
    // Show all hand cards except the wasp itself as discard candidates
    const discardableCards = ps.hand.filter(c => c.id !== waspCardId);

    const overlay = document.createElement('div');
    overlay.className = 'overlay';
    overlay.id = 'wasp-discard-overlay';

    const cardOptions = discardableCards
      .map(c => {
        const d = CARD_DEFS[c.defId];
        if (!d) return '';
        const emoji = { being: '🐉', landscape: '🌿', ancient: '⭐', spell: '✨' }[d.type] || '?';
        const statsText = d.type === 'being' ? ` (${d.power}/${d.toughness})` : d.type === 'spell' ? ` (${d.cost}WP)` : '';
        return `<button class="btn-target wasp-discard-btn" data-id="${c.id}" style="margin-bottom:4px;text-align:left;padding:7px 12px">
          <span style="font-size:12px">${emoji}</span>
          <span style="font-size:10px;margin-left:6px">${d.name}${statsText}</span>
        </button>`;
      })
      .filter(html => html)
      .join('');

    overlay.innerHTML = `
      <div class="modal" style="max-width:320px;width:90vw;text-align:center">
        <div class="modal-title" style="color:var(--gold)">🗑 DISCARD A CARD (Wasp Cost)</div>
        <p style="font-size:9px;color:var(--text-dim);margin-bottom:10px">Choose 1 card to discard as part of the Wasp's alternate cost.</p>
        <div style="display:flex;flex-direction:column;gap:2px;max-height:280px;overflow-y:auto;margin-bottom:8px">
          ${cardOptions || '<div style="color:var(--text-dim);font-size:10px">No cards to discard</div>'}
        </div>
        <button id="btn-wasp-discard-cancel" class="btn-danger w-full mt-8">Cancel</button>
      </div>
    `;
    this.container.appendChild(overlay);

    overlay.querySelectorAll<HTMLButtonElement>('.wasp-discard-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const discardId = btn.dataset.id!;
        overlay.remove();

        // One move on the CURRENT state: discard the card, then play the wasp at its
        // normal 2-land cost, both or neither (the reducer's Wasp payment). This used
        // to derive from the snapshot taken when the modal opened, which threw away
        // anything that happened in the meantime.
        this.act({ t: 'playCard', cardId: waspCardId, pay: { k: 'discard', cardId: discardId } });
      });
    });

    overlay.querySelector('#btn-wasp-discard-cancel')?.addEventListener('click', () => overlay.remove());
  }

  // ── Global Ritual Modals ─────────────────────────────────────────────────────

  private showCultivateModal(): void {
    const gs = this.gameState;
    const myUid = this.viewerUid;
    const ps = getPlayerState(gs, myUid);
    const yardBeings = ps.yard.filter(c => CARD_DEFS[c.defId]?.type === 'being');
    const bfBeings = ps.battlefield.filter(c => CARD_DEFS[c.defId]?.type === 'being');

    const overlay = document.createElement('div');
    overlay.className = 'overlay';
    overlay.id = 'cultivate-overlay';

    const yardOptions = yardBeings.map(c => {
      const d = CARD_DEFS[c.defId];
      return `<option value="${c.id}">${d?.name} (${d?.power}/${d?.toughness}) — costs ${d?.power} power to summon</option>`;
    }).join('');

    const bfOptions = bfBeings.map(c => {
      const d = CARD_DEFS[c.defId];
      return `<label style="display:flex;gap:6px;align-items:center;font-size:10px;margin-bottom:4px"><input type="checkbox" class="sac-being-cb" value="${c.id}"> ${d?.name} (${d?.power}/${d?.toughness})</label>`;
    }).join('');

    overlay.innerHTML = `
      <div class="modal" style="max-width:400px;width:90vw">
        <div class="modal-title" style="color:var(--green)">🌱 CULTIVATE</div>
        <p style="font-size:9px;color:var(--text-dim);margin-bottom:10px">Sacrifice beings with total power equal to a yard being's power to summon it exhausted.</p>
        <div style="margin-bottom:10px">
          <div style="font-size:9px;color:var(--text-dim);margin-bottom:4px">Choose yard being to summon:</div>
          <select id="cultivate-yard-select" style="width:100%;background:var(--bg3);color:var(--text);border:1px solid var(--border);padding:4px;font-size:10px">${yardOptions}</select>
        </div>
        <div style="margin-bottom:10px">
          <div style="font-size:9px;color:var(--text-dim);margin-bottom:4px">Check beings to sacrifice (total power must match):</div>
          <div>${bfOptions}</div>
        </div>
        <div style="display:flex;gap:8px">
          <button id="btn-cultivate-confirm" class="btn-green" style="flex:1">Summon</button>
          <button id="btn-cultivate-cancel" class="btn-danger" style="flex:1">Cancel</button>
        </div>
      </div>
    `;
    this.container.appendChild(overlay);

    overlay.querySelector('#btn-cultivate-confirm')?.addEventListener('click', () => {
      const yardId = (overlay.querySelector<HTMLSelectElement>('#cultivate-yard-select'))?.value ?? '';
      const sacIds = Array.from(overlay.querySelectorAll<HTMLInputElement>('.sac-being-cb:checked')).map(cb => cb.value);
      overlay.remove();
      this.act({ t: 'cultivate', yardBeingId: yardId, sacrificeIds: sacIds });
    });
    overlay.querySelector('#btn-cultivate-cancel')?.addEventListener('click', () => overlay.remove());
  }

  private showStudyModal(): void {
    const gs = this.gameState;
    const myUid = this.viewerUid;
    const ps = getPlayerState(gs, myUid);
    const yardSpells = ps.yard.filter(c => CARD_DEFS[c.defId]?.type === 'spell');
    const bfCards = ps.battlefield.filter(c => {
      const t = CARD_DEFS[c.defId]?.type;
      return t === 'being' || t === 'landscape';
    });

    const overlay = document.createElement('div');
    overlay.className = 'overlay';
    overlay.id = 'study-overlay';

    const spellOptions = yardSpells.map(c => {
      const d = CARD_DEFS[c.defId];
      return `<option value="${c.id}">${d?.name} (cost:${d?.cost}) — sacrifice ${d?.cost} beings/lands</option>`;
    }).join('');

    const bfOptions = bfCards.map(c => {
      const d = CARD_DEFS[c.defId];
      return `<label style="display:flex;gap:6px;align-items:center;font-size:10px;margin-bottom:4px"><input type="checkbox" class="sac-card-cb" value="${c.id}"> [${d?.type}] ${d?.name}</label>`;
    }).join('');

    overlay.innerHTML = `
      <div class="modal" style="max-width:420px;width:90vw">
        <div class="modal-title" style="color:var(--purple-bright)">📚 STUDY</div>
        <p style="font-size:9px;color:var(--text-dim);margin-bottom:10px">Cast a spell from your yard. Sacrifice beings/landscapes equal to its cost. You take 2x damage.</p>
        <div style="margin-bottom:10px">
          <div style="font-size:9px;color:var(--text-dim);margin-bottom:4px">Choose spell to cast:</div>
          <select id="study-spell-select" style="width:100%;background:var(--bg3);color:var(--text);border:1px solid var(--border);padding:4px;font-size:10px">${spellOptions}</select>
        </div>
        <div style="margin-bottom:10px">
          <div style="font-size:9px;color:var(--text-dim);margin-bottom:4px">Check to sacrifice (need: equal to spell cost):</div>
          <div>${bfOptions}</div>
        </div>
        <div style="display:flex;gap:8px">
          <button id="btn-study-confirm" class="btn-green" style="flex:1">Cast</button>
          <button id="btn-study-cancel" class="btn-danger" style="flex:1">Cancel</button>
        </div>
      </div>
    `;
    this.container.appendChild(overlay);

    overlay.querySelector('#btn-study-confirm')?.addEventListener('click', () => {
      const spellId = (overlay.querySelector<HTMLSelectElement>('#study-spell-select'))?.value ?? '';
      const sacIds = Array.from(overlay.querySelectorAll<HTMLInputElement>('.sac-card-cb:checked')).map(cb => cb.value);
      // For spells that need a target, we'll pass undefined and let user pick later
      overlay.remove();
      this.act({ t: 'study', yardSpellId: spellId, sacrificeIds: sacIds });
    });
    overlay.querySelector('#btn-study-cancel')?.addEventListener('click', () => overlay.remove());
  }

  private showEvolveModal(): void {
    const gs = this.gameState;
    const myUid = this.viewerUid;
    const ps = getPlayerState(gs, myUid);
    const landscapes = ps.battlefield.filter(c => CARD_DEFS[c.defId]?.type === 'landscape');
    const maxWP = Math.min(landscapes.length, ps.willPower);

    const overlay = document.createElement('div');
    overlay.className = 'overlay';
    overlay.id = 'evolve-overlay';

    const landOptions = landscapes.map(c => {
      const d = CARD_DEFS[c.defId];
      return `<option value="${c.id}">${d?.name}</option>`;
    }).join('');

    overlay.innerHTML = `
      <div class="modal" style="max-width:380px;width:90vw">
        <div class="modal-title" style="color:var(--cyan)">🌀 EVOLVE</div>
        <p style="font-size:9px;color:var(--text-dim);margin-bottom:10px">Spend WP (≤ landscape count: ${landscapes.length}) to transform a landscape into a WP/WP-2 being.</p>
        <div style="margin-bottom:8px">
          <div style="font-size:9px;color:var(--text-dim);margin-bottom:4px">WP to spend (1–${maxWP}):</div>
          <input id="evolve-wp-input" type="number" min="1" max="${maxWP}" value="1" style="width:80px;background:var(--bg3);color:var(--text);border:1px solid var(--border);padding:4px;font-size:12px">
        </div>
        <div style="margin-bottom:10px">
          <div style="font-size:9px;color:var(--text-dim);margin-bottom:4px">Choose landscape to transform:</div>
          <select id="evolve-land-select" style="width:100%;background:var(--bg3);color:var(--text);border:1px solid var(--border);padding:4px;font-size:10px">${landOptions}</select>
        </div>
        <div style="display:flex;gap:8px">
          <button id="btn-evolve-confirm" class="btn-green" style="flex:1">Evolve</button>
          <button id="btn-evolve-cancel" class="btn-danger" style="flex:1">Cancel</button>
        </div>
      </div>
    `;
    this.container.appendChild(overlay);

    overlay.querySelector('#btn-evolve-confirm')?.addEventListener('click', () => {
      const wp = parseInt((overlay.querySelector<HTMLInputElement>('#evolve-wp-input'))?.value ?? '1', 10);
      const landId = (overlay.querySelector<HTMLSelectElement>('#evolve-land-select'))?.value ?? '';
      overlay.remove();
      this.act({ t: 'evolve', wp, landscapeId: landId });
    });
    overlay.querySelector('#btn-evolve-cancel')?.addEventListener('click', () => overlay.remove());
  }

  private showNourishModal(): void {
    const gs = this.gameState;
    const myUid = this.viewerUid;
    const ps = getPlayerState(gs, myUid);
    const bfBeings = ps.battlefield.filter(c => CARD_DEFS[c.defId]?.type === 'being');
    const yardLandscapes = ps.yard.filter(c => CARD_DEFS[c.defId]?.type === 'landscape');

    const overlay = document.createElement('div');
    overlay.className = 'overlay';
    overlay.id = 'nourish-overlay';

    const beingOptions = bfBeings.map(c => {
      const d = CARD_DEFS[c.defId];
      return `<option value="${c.id}">${d?.name} (${d?.power}/${d?.toughness})</option>`;
    }).join('');

    const landOptions = yardLandscapes.map(c => {
      const d = CARD_DEFS[c.defId];
      return `<option value="${c.id}">${d?.name}</option>`;
    }).join('');

    overlay.innerHTML = `
      <div class="modal" style="max-width:360px;width:90vw">
        <div class="modal-title" style="color:var(--green)">🌿 NOURISH</div>
        <p style="font-size:9px;color:var(--text-dim);margin-bottom:10px">Sacrifice a being to return a landscape from your yard to hand.</p>
        <div style="margin-bottom:8px">
          <div style="font-size:9px;color:var(--text-dim);margin-bottom:4px">Sacrifice being:</div>
          <select id="nourish-being-select" style="width:100%;background:var(--bg3);color:var(--text);border:1px solid var(--border);padding:4px;font-size:10px">${beingOptions}</select>
        </div>
        <div style="margin-bottom:10px">
          <div style="font-size:9px;color:var(--text-dim);margin-bottom:4px">Return landscape from yard:</div>
          <select id="nourish-land-select" style="width:100%;background:var(--bg3);color:var(--text);border:1px solid var(--border);padding:4px;font-size:10px">${landOptions}</select>
        </div>
        <div style="display:flex;gap:8px">
          <button id="btn-nourish-confirm" class="btn-green" style="flex:1">Nourish</button>
          <button id="btn-nourish-cancel" class="btn-danger" style="flex:1">Cancel</button>
        </div>
      </div>
    `;
    this.container.appendChild(overlay);

    overlay.querySelector('#btn-nourish-confirm')?.addEventListener('click', () => {
      const beingId = (overlay.querySelector<HTMLSelectElement>('#nourish-being-select'))?.value ?? '';
      const landId = (overlay.querySelector<HTMLSelectElement>('#nourish-land-select'))?.value ?? '';
      overlay.remove();
      this.act({ t: 'nourish', beingId, yardLandscapeId: landId });
    });
    overlay.querySelector('#btn-nourish-cancel')?.addEventListener('click', () => overlay.remove());
  }

  private showSacAncientModal(): void {
    const gs = this.gameState;
    const myUid = this.viewerUid;
    const ps = getPlayerState(gs, myUid);
    const landscapes = ps.battlefield.filter(c => CARD_DEFS[c.defId]?.type === 'landscape');

    const overlay = document.createElement('div');
    overlay.className = 'overlay';
    overlay.id = 'sac-ancient-overlay';

    const landOptions = landscapes.map(c => {
      const d = CARD_DEFS[c.defId];
      return `<label style="display:flex;gap:6px;align-items:center;font-size:10px;margin-bottom:4px"><input type="checkbox" class="sac-land-cb" value="${c.id}"> ${d?.name}</label>`;
    }).join('');

    overlay.innerHTML = `
      <div class="modal" style="max-width:360px;width:90vw">
        <div class="modal-title" style="color:var(--gold)">⭐ SAC ANCIENT + 2 LANDSCAPES</div>
        <p style="font-size:9px;color:var(--text-dim);margin-bottom:10px">Sacrifice your Ancient and 2 Landscapes → draw 3 cards, discard 1.</p>
        <div style="margin-bottom:10px">
          <div class="sac-land-hint" style="font-size:9px;color:var(--text-dim);margin-bottom:4px">Check exactly 2 landscapes to sacrifice:</div>
          <div>${landOptions}</div>
        </div>
        <div style="display:flex;gap:8px">
          <button id="btn-sac-ancient-confirm" class="btn-gold" style="flex:1">Sacrifice</button>
          <button id="btn-sac-ancient-cancel" class="btn-danger" style="flex:1">Cancel</button>
        </div>
      </div>
    `;
    this.container.appendChild(overlay);

    overlay.querySelector('#btn-sac-ancient-confirm')?.addEventListener('click', () => {
      const landIds = Array.from(overlay.querySelectorAll<HTMLInputElement>('.sac-land-cb:checked')).map(cb => cb.value);
      if (landIds.length !== 2) {
        // Said in the dialog, not with alert(): the browser's dialogs stop the page's clocks (retention §6.5).
        const hint = overlay.querySelector<HTMLElement>('.sac-land-hint');
        if (hint) {
          hint.textContent = 'Select exactly 2 landscapes.';
          hint.style.color = 'var(--red)';
          hint.setAttribute('role', 'alert');
        }
        return;
      }
      overlay.remove();
      // The discard it owes shows from the state (scheduleDiscardModal).
      this.act({ t: 'sacAncientAndLandscapes', landscapeIds: [landIds[0], landIds[1]] });
    });
    overlay.querySelector('#btn-sac-ancient-cancel')?.addEventListener('click', () => overlay.remove());
  }

  /**
   * The forced discard after sacAncientAndLandscapes shows while the state says
   * the viewer owes it (`pendingDiscard`), 400 ms after the render that first
   * finds it owed, as master showed it 400 ms after the sacrifice. A render
   * destroys the modal; the next one schedules it again, so the discard is
   * never lost (online it also comes back after a reload). Never once the match
   * is over (a winner, an abort, or online a no contest), in either mode: not
   * even scheduled then.
   */
  private scheduleDiscardModal(): void {
    if (this.matchOver(this.gameState) || this.discardModalScheduled || !this.owesDiscard() || this.container.querySelector('#discard-overlay')) return;
    this.discardModalScheduled = true;
    this.discardCheckId = this.clock.later(() => {
      this.discardCheckId = null;
      this.discardModalScheduled = false;
      if (this.destroyed || this.gameState.winner || this.noContest !== null || !this.owesDiscard()) return;
      if (!this.container.querySelector('#discard-overlay')) this.showDiscardModal();
    }, 400);
  }

  private owesDiscard(): boolean {
    const owed = this.ctl.state.pendingDiscard;
    return !!owed && owed.n > 0 && owed.uid === this.viewerUid;
  }

  private showDiscardModal(): void {
    const gs = this.gameState;
    const myUid = this.viewerUid;
    const ps = getPlayerState(gs, myUid);

    const overlay = document.createElement('div');
    overlay.className = 'overlay';
    overlay.id = 'discard-overlay';

    const cardOptions = ps.hand.map(c => {
      const d = CARD_DEFS[c.defId];
      return `<button class="btn-target discard-card-btn" data-id="${c.id}" style="margin-bottom:4px">[${d?.type}] ${d?.name}</button>`;
    }).join('');

    overlay.innerHTML = `
      <div class="modal" style="max-width:320px;width:90vw;text-align:center">
        <div class="modal-title" style="color:var(--gold)">🗑 DISCARD A CARD</div>
        <p style="font-size:9px;color:var(--text-dim);margin-bottom:10px">Choose 1 card from your hand to discard.</p>
        ${cardOptions}
      </div>
    `;
    this.container.appendChild(overlay);

    overlay.querySelectorAll<HTMLButtonElement>('.discard-card-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const cardId = btn.dataset.id!;
        overlay.remove();
        // Refused (not in hand any more): the next render shows the modal again.
        if (!this.act({ t: 'discard', cardId })) this.render();
      });
    });
  }

  destroy(): void {
    this.destroyed = true;
    if (this.ritualPopupTimerId !== null) clearTimeout(this.ritualPopupTimerId);
    if (this.turnPopupTimerId !== null) clearTimeout(this.turnPopupTimerId);
    if (this.onlineTickId !== null) {
      clearInterval(this.onlineTickId);
      this.onlineTickId = null;
    }
    // Online the countdown is painted one last time (the driver hides its own as it ends).
    if (this.online) this.updateTimerDisplay();
    // Every tracked setTimeout, including the ones that used to be fire-and-forget.
    this.clock.clearAllTimeouts();
    if (this.mouseMoveHandler) {
      document.removeEventListener('mousemove', this.mouseMoveHandler);
      this.mouseMoveHandler = null;
    }
    if (this.spacebarHandler) {
      document.removeEventListener('keydown', this.spacebarHandler);
      this.spacebarHandler = null;
    }
    this.wide?.removeEventListener('change', this.onWide);
    this.gestures.dispose();
    this.rotateHint.remove();
    this.releaseZoom();
    this.unsubscribe();
    // A local controller disposes Willow's driver with it: every loop stops, and a wait
    // for the player is released.
    this.ctl.dispose();
  }
}

export { BOT_USER };
