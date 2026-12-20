import type { GameState, CardInstance, PlayerGameState, GamePhase } from '../types';
import { CARD_DEFS, ANCIENTS } from '../game/constants';
import { getPlayerState, getOpponentState, getPartialRitualMatches, priorityWindowMatches } from '../game/engine';
import type { ActionType, GameAction } from '../game/actions/types';
import { finalBlowPlan, type FinalBlowPlan } from '../game/finalBlow';
import { attempt, canDo, legalActionsForCard, whyIllegal, type LegalCtx } from '../game/legal';
import { finalBlowStriker, isStarted, opponentOf, owedChoice } from '../game/pending';
import { canAttack, canBlock, damageOf, inPlay, landscapesOf, priceOf, standingLandscapes } from '../game/rules';
import { LocalBotController } from '../match/LocalBotController';
import type { ActResult, MatchController, MatchUpdate } from '../match/MatchController';
import { GameClock } from '../match/local/clock';
import { BOT_UID } from '../match/local/WillowDriver';
import type { ApplyMode, PlayerWaitKind, WillowDriver, WillowUi } from '../match/local/WillowDriver';
import { esc } from '../ui/escape';
import { giveBack, keepsSpace } from '../ui/keyboard';
import { logText } from '../ui/logText';
import { refusalText, whyNotPlay } from '../ui/refusals';
import {
  CardGestures, attachQuestion, attachSheet, questionHtml, sheetHtml, sheetItems,
  type GameQuestion, type SheetItemId, type SheetView,
} from '../ui/CardActionSheet';
import { RotateHint, lockZoom } from '../ui/RotateHint';
import { skinUrl } from '../ui/skin';
import { loadModel, resetQuestion, saveModel } from '../ui/willow-model';
import { wonHow } from '../ui/won';
import { cardHtml, emojiOf, fan, lies, mouseHint, stacked, upright, type CardLook } from './board/cards';
import { BoardDialogs, type Aim } from './board/dialogs';
import '../styles/board.css';

// ── Timing ───────────────────────────────────────────────────────────────────
/** Online: how often the countdown repaints. */
const ONLINE_TICK_MS = 250;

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

/** The other player of a local game. */
export const BOT_USER = { uid: BOT_UID, name: 'Willow' } as const;

/** The rituals of the Rituals window, each with the dialog of its name (screens/board/dialogs.ts). */
const RITUALS = [
  { t: 'cultivate', id: 'btn-ritual-cultivate', name: 'CULTIVATE', desc: 'Sacrifice beings (equal total power) → summon a being from yard (exhausted)' },
  { t: 'study', id: 'btn-ritual-study', name: 'STUDY', desc: 'Sacrifice beings (their power) and landscapes (1 each) worth exactly its cost → cast a spell from your yard. You take twice its cost as damage' },
  { t: 'evolve', id: 'btn-ritual-evolve', name: 'EVOLVE', desc: 'Spend WP ≤ landscape count → transform a landscape into a WP/WP-2 being' },
  { t: 'nourish', id: 'btn-ritual-nourish', name: 'NOURISH', desc: 'Sacrifice a being → return a landscape from yard to hand' },
  { t: 'sacAncientAndLandscapes', id: 'btn-ritual-sac-ancient', name: 'SAC ANCIENT + 2 LANDS', desc: 'Sacrifice ancient + 2 landscapes → draw 3 cards, discard 1' },
] as const;

/** What else the Rituals window tells, in groups of a title and rows of a name and what it does. */
const RULES: ReadonlyArray<readonly [title: string, rows: ReadonlyArray<readonly [name: string, what: string]>]> = [
  ['On the stack: one after the other, by either player', [
    ['Cancel, Cancel, Spike', 'the Spike deals 2 more, and both Cancels are free'],
    ['Ignite, Ignite, Grow', 'a landscape of the other player is destroyed'],
    ['Flyer, Cancel, Ignite', 'a 3/1 flyer'],
    ['Shroon, Spike, Grow', 'a Merfolk'],
    ['Grow, Cancel', 'each player draws a card'],
    ['Grow, Grow', 'one from each player: neither chooses a new Ancient'],
    ['Five cards or more', 'whoever played the last one draws a card (Stack War)'],
  ]],
  ['In the ritual zone: on your turn, in this order', [
    ['2 landscapes, Ignite, Merfolk', 'an Ignite that deals 3'],
    ['2 landscapes, 2 Insects, Ignite', 'the same'],
    ['2 flyers', 'you take a being of the other player and draw a card'],
    ['Cancel', "with 5 cards in your yard: the other player's yard is exiled"],
    ['A spell in it', 'costs its WP there too'],
  ]],
  ['Whenever you like', [
    ['2 landscapes or 2 beings of one name', 'in the ritual zone: a card for both'],
    ['3 cards of your hand', 'a new one for them'],
    ['A landscape', '1 WP for it'],
  ]],
  ['Whenever you have priority', [
    ['Your Ancient', 'its ability, and it leaves the game'],
    ['A Cancel of your hand', 'exiled for its cost: a new Ancient'],
    ['Last Breath', 'with 10 cards in your yard: the yard is exiled, and your WP become 1'],
  ]],
  ['Prices and damage', [
    ['Grow', 'costs 3 more for each one you have cast this turn'],
    ['Ignite', 'deals 1 more for each other Ignite on the stack'],
    ['Spike or Ignite', 'at one of 3 beings of one name, on your turn: hits all of them but that one'],
  ]],
  ['Three turns of yours in a row', [
    ['without a landscape played', 'one comes from your deck, exhausted'],
    ['without a card cast', 'you draw one card more'],
  ]],
  ['The game is won', [
    ['at 0 WP of the other player', 'who may have a last strike first (Final Blow). With both at 0 the last card on the stack decides'],
    ['with 10 landscapes', 'or the 5th Field of Imagination'],
    ['with one of each', 'when your turn begins: a landscape and all six beings in play, all four spells in your yard'],
    ['with an empty deck', 'when your turn ends'],
    ['without a landscape', 'by the other player: when their turn ends and they have none in play'],
  ]],
];

type NavCallback = (screen: string, data?: Record<string, unknown>) => void;
type BoardView = ReturnType<GameScreen['boardView']>;

/** The player's main pointer is a finger (a phone or a tablet): no hover, no double-click. */
function coarsePointer(): boolean {
  return typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
}

/** What "Attack with All" picks: the beings that can attack and aren't picked yet. */
const moreAttackers = (ps: PlayerGameState): CardInstance[] => ps.battlefield.filter(c => canAttack(c) && !ps.attackers.includes(c.id));

const isLandscape = (c: CardInstance): boolean => CARD_DEFS[c.defId]?.type === 'landscape';
const isBeing = (c: CardInstance): boolean => CARD_DEFS[c.defId]?.type === 'being';

/** What follows from having none, in the questions about the last landscape. */
const NO_LANDSCAPE = 'Whoever has no landscape in play when their turn ends loses the game.';

/** What the screen shows. */
export interface GameScreenOptions {
  /** The match. A local game needs a LocalBotController, through which Willow moves as its own player. */
  controller: MatchController;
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
 * what the player did. Online `driver` is null: there is no pause and no phase stop
 * either, and the countdown runs from `state.deadline` on the controller's clock.
 */
export class GameScreen {
  private container: HTMLElement;
  private readonly onNav: NavCallback;
  // The controller owns the game state. `gameState` is the state this screen
  // last took in (rendered and scheduled against).
  private readonly ctl: MatchController;
  /** The local controller (both seats move through it at once); null online. */
  private readonly local: LocalBotController | null;
  /** The opponent is another client (the controller's kind). */
  private readonly online: boolean;
  /** The player this screen renders for and moves as: the controller's viewer. */
  private readonly viewerUid: string;
  /** What the other player is called: Willow, or online their display name. Not escaped. */
  private readonly opponentName: string;
  /** The pictures for the viewer's deck and for the opponent's hand. */
  private readonly cardBacks: { readonly mine: string; readonly theirs: string };
  private readonly unsubscribe: () => void;
  /** Online: repaints the countdown. */
  private onlineTickId: ReturnType<typeof setInterval> | null = null;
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
  /** The newest state that has arrived, taken in by the screen yet or not (arrived). */
  private latest: GameState;
  private selectedCard: string | null = null;
  /** The last click that counted: the button it pressed (null: none) and where (guardDoubleClick). */
  private lastClick: { button: string | null; x: number; y: number } = { button: null, x: 0, y: 0 };
  private blockDragPos: { x: number; y: number } | null = null;
  private mouseMoveHandler: ((e: MouseEvent) => void) | null = null;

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
  private readonly dialogs: BoardDialogs;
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

  constructor(onNav: NavCallback, opts: GameScreenOptions) {
    this.onNav = onNav;
    this.container = document.createElement('div');
    this.container.className = 'game-screen';
    // A finger's way to the card actions: the listeners stay on the root through every render.
    this.gestures = new CardGestures(this.container, this.clock, {
      longPress: (cardId) => this.openSheet(cardId),
      tap: (cardId) => this.tapCard(cardId),
    });
    this.container.addEventListener('click', (e) => this.guardDoubleClick(e), true);
    this.container.addEventListener('click', (e) => {
      if (!this.hasOpenModal()) giveBack(e);
    });
    // A pinch fights the long press and the board's own gestures.
    this.releaseZoom = lockZoom();

    this.ctl = opts.controller;
    this.online = this.ctl.kind === 'online';
    this.local = this.ctl instanceof LocalBotController ? this.ctl : null;
    if (!this.online && !this.local) throw new Error('GameScreen: a local game needs a LocalBotController');
    this.viewerUid = this.ctl.viewerUid;
    this.cardBacks = { mine: skinUrl(opts.cardBacks?.mine ?? null), theirs: skinUrl(opts.cardBacks?.theirs ?? null) };
    this.opponentName = this.online ? opts.opponentName ?? 'Opponent' : BOT_USER.name;
    this.gameState = this.ctl.state;
    this.latest = this.gameState;
    this.dialogs = new BoardDialogs({
      root: this.container,
      uid: this.viewerUid,
      opponent: this.opponentName,
      state: () => this.ctl.state,
      rules: () => this.rules(),
      onTheStack: () => this.onTheStack(),
      move: (action) => {
        this.selectedCard = null;
        this.showRitualModal = false;
        if (!this.act(action)) this.tooLate();
      },
      late: () => this.tooLate(),
      left: () => {
        this.selectedCard = null;
        this.render();
      },
    });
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
      if (e.code !== 'Space' || e.repeat || keepsSpace(e.target)) return;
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
      this.onlineTickId = setInterval(() => this.updateTimerDisplay(), ONLINE_TICK_MS);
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
    };
  }

  /**
   * Take in the controller's latest state, and what follows from it: hand order,
   * Willow's notifications, popups, and the bot and priority scheduling. The
   * screen never makes a state of its own.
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

    this.gameState = newState;
    // Settle BEFORE rendering: settling clears `waitingOnPlayer`, and rendering first
    // would paint the player's "Pass Priority" button for a window they have already
    // given up. The awaiting loop resumes on a microtask, i.e. after this render.
    if (playerReleasedPriority || finalBlowMovedOn) this.driver?.settlePlayerWait('acted');
    this.render();
    this.updateTimerDisplay();

    // Notify Willow of player actions (detect cards leaving player's hand)
    this.driver?.willowDetectPlayerActions(myUid, newState);

    // Show turn popup on turn switch
    if (turnChanged && !newState.winner) {
      this.showTurnPopupFor(newState);
    }

    // Show the ritual popup raised since the last one shown, once.
    this.showUnshownPopup();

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

  /** A ritual's message begins with its name in capitals. The others are about a card that came by itself. */
  private showRitualPopupToast(msg: string): void {
    // Remove any existing popup
    this.container.querySelector('#ritual-toast')?.remove();
    if (this.ritualPopupTimerId !== null) clearTimeout(this.ritualPopupTimerId);

    const popup = document.createElement('div');
    popup.id = 'ritual-toast';
    popup.className = 'ritual-toast';
    popup.innerHTML = `
      <div class="ritual-toast-icon">🔮</div>
      <div class="ritual-toast-msg">${esc(this.inWords(this.gameState, msg))}</div>
      ${/^\S+ [-\dA-Z ]+: /.test(msg) ? '<div class="ritual-toast-sub">RITUAL ACTIVATED</div>' : ''}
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
   * A short message for this player only, e.g. a move the game refused.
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
   * one reducer event. A popup raised on a quiet or commit path waits here for
   * the next setState or bot-path check, and for the turn popup to close. Not
   * once the match is over (the ending move can raise one), in either mode:
   * nothing shows over the result, no fade runs on.
   */
  private showUnshownPopup(): void {
    const msg = this.unshownPopup;
    if (msg === null || this.turnPopupVisible) return;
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

  /** A line that the game wrote into its log, or shows over the board, as this player reads it. Not escaped. */
  private inWords(gs: GameState, line: string): string {
    const me = this.viewerUid;
    return logText(line, { me, them: opponentOf(gs, me), name: this.opponentName, card: id => this.loggedCard(gs, id) });
  }

  /** The last `n` lines of the log, in words; `data-line` keeps each as the game wrote it. */
  private buildLog(gs: GameState, n: number): string {
    return (gs.log || []).slice(-n)
      .map(l => `<div class="game-log-entry" data-line="${esc(l)}">&gt; ${esc(this.inWords(gs, l))}</div>`).join('');
  }

  /** The viewer is the defender in a blocks step. Cards on the stack are played out first. */
  private isDefendingBlocks(gs: GameState): boolean {
    return gs.phase === 'combat' && gs.combatStep === 'blocks' && gs.currentTurn !== this.viewerUid && gs.stack.length === 0;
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
    if (this.breakpointHitPhase !== null) return; // the phase stop's own dialog says where the game is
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
    this.showUnshownPopup();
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
   * is taken in full (setState).
   */
  private onUpdate(u: MatchUpdate): void {
    if (this.destroyed) return;
    for (const e of u.events) if (e.k === 'popup') this.unshownPopup = e.message;
    if (u.noContest) this.noContest = u.noContest.why || 'No contest';
    const before = this.latest;
    this.latest = u.state;
    this.arrived(before, u.state);
    if (this.matchOver(u.state)) this.stopForMatchEnd();
    const mode = this.applyMode ?? 'set';
    if (mode === 'set') this.setState();
    else if (mode === 'commit') this.commit();
  }

  /**
   * What follows from a change of the game by itself, once, however the screen takes the new
   * state in: most of what Willow does is taken in quietly, her last blow and the end of her
   * turn too. Nothing is drawn here: the taking in does that.
   */
  private arrived(before: GameState, now: GameState): void {
    if (now.winner && !before.winner) this.driver?.willow.onGameEnd(now.winner, BOT_UID);
    const stop = this.phaseBreakpoint;
    if (stop !== null && now.phase === stop && before.phase !== stop && now.currentTurn === this.viewerUid && !this.matchOver(now)) {
      this.breakpointHitPhase = stop;
      this.turnPopupVisible = false;
      this.driver?.clearPlayerInactivityTimer();
      this.driver?.haltPlayerWaitClock();
      this.driver?.clearPriorityCountdown();
    }
  }

  /**
   * The match is over: the state has a winner or was aborted, or (online) the
   * match ended as no contest. The same in a local game against Willow and
   * online: panels close when a game ends.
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
   * Online the tick stops (the countdown is hidden), and every pending timer is
   * cancelled: the turn popup's (the popup closes), a discard check, the toasts'
   * fades. Locally the same timer set also holds Willow's delay() timers, which
   * its loops await: cancelling them would leave those loops waiting for ever. So
   * only the screen's own timers stop here: the turn popup's, the toasts' fades
   * and the discard check. The controller has stopped the driver's (the inactivity
   * clock, a wait's clock and the countdown, and the watchdog) with the move that
   * ended the game.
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
   * back (onUpdate); a refusal is a toast for this player only and a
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
    // Redraw first: a render clears whatever is appended to the screen. Nothing to
    // tell once the match is over: its result is the answer.
    this.render();
    if (!this.matchOver(this.gameState)) this.showNoticeToast(refusalText(result.reason, this.opponentName));
    return false;
  }

  /** What the rules are asked with: is this move allowed now? (game/legal.ts) */
  private rules(): LegalCtx {
    return { now: this.ctl.now(), online: this.online };
  }

  /** Whether the rules let the player make any move of this kind now. */
  private can(t: ActionType): boolean {
    return canDo(this.ctl.state, this.viewerUid, t, this.rules());
  }

  /** The player chose in a dialog what the game doesn't allow any more. Drawn first: a drawing takes the message away. */
  private tooLate(): void {
    this.render();
    this.showNoticeToast('Too late: the game had already moved on.');
  }

  /** A move by the player's own hand: one that the game refuses says why. Online `submit` says it, when the answer comes. */
  private tryMove(action: GameAction): void {
    if (!this.act(action)) this.showNoticeToast(refusalText(this.refusal, this.opponentName));
  }

  /** Where a move of the player's would lead, or null when the rules refuse it. */
  private whatIf(action: GameAction): GameState | null {
    return attempt(this.ctl.state, this.viewerUid, action, this.rules());
  }

  /** Whether the player's turn can't end now without losing them the game: they have no landscape in play. */
  private needsLandscape(): boolean {
    return this.whatIf({ t: 'endTurn' })?.endReason === 'noLandscapes';
  }

  /**
   * The turn goes on with `action`, or ends. When its end would lose the game for want of a landscape,
   * the player is asked first, and early enough: the way into the end phase is the last chance to play one.
   */
  private goOn(action: GameAction): void {
    const next = this.whatIf(action);
    const ending = next !== null && (next.phase === 'end' || next.winner !== undefined);
    if (!ending || !this.needsLandscape()) {
      this.act(action);
      return;
    }
    this.ask({
      title: 'End your turn without a landscape?',
      body: NO_LANDSCAPE,
      confirm: 'End it and lose',
      onConfirm: () => this.tryMove({ t: 'endTurn' }),
    });
  }

  /** Online: send `actions` one after another; stop at the first one refused (submit says why). */
  private async submitInOrder(actions: readonly GameAction[]): Promise<void> {
    for (const action of actions) {
      if (!(await this.submit(action))) return;
    }
  }

  /** The player's move, taken in full (setState) unless `mode` says otherwise. */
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

  // ── FINAL BLOW ───────────────────────────────────────────────────────────
  //
  // A player who hits zero may get a final-blow window (`state.finalBlow`, see
  // game/finalBlow.ts): on its empty stack only the striker acts, and it keeps
  // priority after each blow until it passes. The engine opens, gates and
  // decides windows; the screen draws the striker's popup and plays its choice.
  // Locally Willow's driver runs the clocks and Willow's part.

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
    const howToUse = `${coarsePointer() ? 'Touch and hold' : 'Double-click'} your Ancient during the game to use its ability. It leaves the game with that, so choose wisely.`;
    const ps = getPlayerState(this.gameState, this.viewerUid);
    const sheetView = this.sheetView(this.gameState);
    // In a small window the picker scrolls: it keeps its place when it is drawn again.
    const top = this.container.querySelector('.ancient-selection-screen')?.scrollTop ?? 0;
    this.container.innerHTML = `
      <div class="ancient-selection-screen${this.online ? ' is-online' : ''}">
        <div class="ancient-selection-header">
          <h1 class="ancient-selection-title">⭐ CHOOSE YOUR ANCIENT ⭐</h1>
          <p class="ancient-selection-subtitle">${this.online && ps.ancient
            ? `Waiting for ${esc(this.opponentName)} to choose…`
            : howToUse}</p>
          <button type="button" id="btn-picker-back" class="ancient-selection-back">${this.online ? '← Leave match' : '← Back'}</button>
        </div>
        <div class="ancient-selection-grid">
          ${ancientCards}
        </div>
        <section class="ancient-selection-hand" aria-label="Your hand">
          <h2>Your hand</h2>
          <div class="ancient-selection-cards">${ps.hand.map(c => cardHtml(c, { handPrice: priceOf(ps, c).cost })).join('')}</div>
        </section>
      </div>
      ${sheetView ? sheetHtml(sheetView) : ''}
      ${this.question?.picker ? questionHtml(this.question) : ''}
    `;
    this.container.querySelector('.ancient-selection-screen')!.scrollTop = top;
    this.container.querySelector('#btn-picker-back')?.addEventListener('click', () => this.leavePicker());
    this.attachSheetListeners();
    this.attachQuestionListeners();

    this.container.querySelectorAll<HTMLElement>('.ancient-select-card').forEach(el => {
      el.addEventListener('click', () => {
        const defId = el.dataset.id!;
        const myUid = this.viewerUid;
        if (this.online) {
          // Only the viewer's own pick: the opponent picks on their client.
          if (!getPlayerState(this.ctl.state, myUid).ancient) this.act({ t: 'selectAncient', defId });
          return;
        }
        // Both picks, taken in once.
        this.act({ t: 'selectAncient', defId }, 'quiet');
        this.driver?.pickAncient();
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
        // Nothing is scheduled any more: the game is over with it.
        if (!this.act({ t: 'concede' }, 'commit')) this.render();
      },
    });
  }

  private askLastBreath(): void {
    this.ask({
      title: '💀 Last Breath',
      body: 'Exile your entire yard and set WP to 1?',
      confirm: 'Last Breath',
      onConfirm: () => this.tryMove({ t: 'lastBreath' }),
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
    if (this.destroyed || this.matchOver(gs) || this.question) return;
    if (!this.boardCard(gs, cardId)) return;
    this.sheet = { cardId, details: false, openedAt: this.clock.now() };
    this.render();
  }

  /**
   * A finger's tap on a card. The player's own Ancient, landscapes and cards in the ritual zone
   * have no tap action (the mouse uses them with a double- or right-click), and neither has the
   * hand while the Ancient is chosen: the tap opens their sheet. Every other card keeps its tap.
   */
  private tapCard(cardId: string): boolean {
    const where = this.boardCard(this.gameState, cardId);
    if (!where?.mine) return false;
    const landscape = CARD_DEFS[where.card.defId]?.type === 'landscape';
    if (this.gamePhase === 'playing' && where.zone !== 'ancient' && where.zone !== 'ritual'
        && !(where.zone === 'battlefield' && landscape)) return false;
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
      ? legalActionsForCard(gs, this.viewerUid, where.card.id, this.rules()).map(e => e.action)
      : [];
    const items = sheetItems(actions);
    // With nothing to do with it but read it, or discard it with two more, the details at once.
    const only = items.every(({ id }) => id === 'details' || id === 'discard-three');
    const whose = where.mine ? getPlayerState(gs, this.viewerUid) : getOpponentState(gs, this.viewerUid);
    return { card: where.card, mine: where.mine, price: priceOf(whose, where.card).cost, items, details: this.sheet.details || only };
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
   * on the Ancient, the right-clicks, the drop on the ritual zone, the click on a being, the button
   * at the hand. The sheet closes first, without a render, so that a dialog the item opens
   * (Smoldering Volcano's targets, the three cards to discard) stays.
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
      case 'use-ancient': this.useAncientFlow(); break;
      case 'exile-cancel': this.tryMove({ t: 'exileCancel', cardId: sheet.cardId }); break;
      case 'discard-three': this.dialogs.discardThree([sheet.cardId]); break;
      case 'sacrifice-landscape': this.sacrificeLandscapeFlow(ps, sheet.cardId); break;
      case 'ritual-add': this.handleCardDropToZone(sheet.cardId, 'ritual'); break;
      case 'ritual-remove': this.returnFromRitual(sheet.cardId); break;
      case 'ritual-draw': this.tryMove({ t: 'ritualDraw' }); break;
      case 'attack':
      case 'no-attack': this.handleBattlefieldBeingClick(gs, ps, sheet.cardId, this.viewerUid, true); break;
    }
  }

  /**
   * Use the Ancient (the double-click's and the sheet's way). When the rules don't allow it now, the
   * player is told why. Smoldering Volcano asks for its target, the Cavern of the See whether to look;
   * any other is used at once.
   */
  private useAncientFlow(): void {
    const gs = this.ctl.state;
    const use: GameAction = { t: 'useAncient' };
    if (!this.can('useAncient')) {
      const why = whyIllegal(gs, this.viewerUid, use, this.rules());
      if (why !== null) this.showNoticeToast(refusalText(why, this.opponentName));
      return;
    }
    switch (getPlayerState(gs, this.viewerUid).ancient?.defId) {
      case 'smoldering_volcano': this.dialogs.volcano(); break;
      case 'cavern_of_the_see': this.askCavern(); break;
      default: this.tryMove(use);
    }
  }

  /** The Cavern of the See shows the other hand. So the question comes before the look, and the choice of a card after it (dialogs.reopen). */
  private askCavern(): void {
    const name = this.opponentName;
    const empty = getOpponentState(this.ctl.state, this.viewerUid).hand.length === 0;
    this.ask({
      title: '🔮 Use Cavern of the See?',
      body: empty
        ? `${name} has no cards in hand, so it would do nothing.`
        : `You see ${name}'s hand and choose one card, which goes back into their deck. They draw one for it. Once you have looked, you have to choose.`,
      confirm: empty ? 'Use it anyway' : 'Look',
      onConfirm: () => this.tryMove({ t: 'useAncient' }),
    });
  }

  /** Sacrifice a landscape for 1 WP (the right-click's and the sheet's way). The last one in play only after a question, but not in a final blow, which ends the game. */
  private sacrificeLandscapeFlow(ps: PlayerGameState, cardId: string): void {
    const card = ps.battlefield.find(c => c.id === cardId);
    if (!card || !isLandscape(card)) return;
    const action: GameAction = { t: 'sacrificeLandscape', cardId };
    const next = this.whatIf(action);
    if (!next || finalBlowStriker(next) !== null || inPlay(getPlayerState(next, this.viewerUid)).some(isLandscape)) {
      this.tryMove(action);
      return;
    }
    this.ask({ title: 'Give up your last landscape?', body: NO_LANDSCAPE, confirm: 'Give it up', onConfirm: () => this.tryMove(action) });
  }

  /** Take a card back from the ritual zone (the right-click's and the sheet's way). */
  private returnFromRitual(cardId: string): void {
    this.tryMove({ t: 'ritualRemove', cardId });
  }

  /** What the board shows of `gs`, and the parts that both frames are made of. */
  private boardView(gs: GameState) {
    const myUid = this.viewerUid;
    const ps = getPlayerState(gs, myUid);
    const opp = getOpponentState(gs, myUid);
    const isMyTurn = gs.currentTurn === myUid;
    const myHasP = gs.priorityPlayer === myUid;

    // The other player's ritual zone has no place of its own: its cards, which stay in play until the
    // ritual happens, stand in their rows with a mark, a spell of it with the beings.
    const theirs = [...opp.battlefield, ...opp.ritualZone];
    const oppLandscapes = theirs.filter(isLandscape);
    const oppBeings = theirs.filter(c => !isLandscape(c));
    const myLandscapes = ps.battlefield.filter(isLandscape);
    const myBeings = ps.battlefield.filter(isBeing);

    // The player's attackers lie in the attack zone from the pick until combat damage, in the order
    // they were picked; their places in the row stay empty, so the other beings don't move under
    // the pointer. The zone itself is there from the attackers step on.
    const myAttackers = gs.phase === 'combat' && isMyTurn
      ? ps.attackers.map(id => myBeings.find(c => c.id === id)).filter((c): c is CardInstance => c !== undefined)
      : [];
    const pickingAttackers = gs.phase === 'combat' && gs.combatStep === 'attackers' && isMyTurn;

    const orderedHand = this.handOrder
      .filter(id => ps.hand.some(c => c.id === id))
      .map(id => ps.hand.find(c => c.id === id)!);

    const oppHandBacks = Array(opp.hand.length).fill(0).map(() =>
      `<div class="card-back"><div class="card-back-inner"><img src="${this.cardBacks.theirs}" alt="?" onerror="this.outerHTML='?'" /></div></div>`
    ).join('');

    // Ritual zone partial match hints
    const partialRitualNames = getPartialRitualMatches(gs, myUid);
    const ritualHintHtml = partialRitualNames.length > 0
      ? `<div class="ritual-hint-active">${partialRitualNames.map(n => `✨ ${n}`).join('<br>')}</div>`
      : '';
    const ritualZoneActive = partialRitualNames.length > 0;

    // Block step instruction
    const isBlockStep = gs.phase === 'combat' && gs.combatStep === 'blocks' && !isMyTurn;

    // Priority timer. The element is always there, and `updateTimerDisplay()` alone sets
    // its text and visibility: a clock may start after the board was drawn.
    const timerHtml = '<span id="priority-timer" class="priority-timer" style="display:none"></span>';

    // WP colors for circles
    const wpColor = opp.willPower <= 5 ? '#ff4466' : opp.willPower <= 10 ? '#ff7700' : 'var(--red)';
    const myWpColor = ps.willPower <= 5 ? 'var(--red)' : ps.willPower <= 10 ? '#ff7700' : 'var(--gold)';

    /** The being picked to block, while its attacker isn't. */
    const picked = isBlockStep ? ps.battlefield.find(c => c.id === this.selectedCard) : undefined;
    const inRitual = (c: CardInstance) => opp.ritualZone.includes(c);
    const cards = {
      oppLandscapes: oppLandscapes.map(c => this.card(c, { inRitual: inRitual(c) })).join(''),
      oppBeings: oppBeings.map(c => {
        const isAtk = gs.p1State.attackers.includes(c.id) || gs.p2State.attackers.includes(c.id);
        return this.card(c, { attacking: isAtk, inRitual: inRitual(c), interactive: isAtk && picked !== undefined && canBlock(picked, c) });
      }).join('')
        + opp.limbo.filter(isBeing).map(c => this.card(c, { onStack: true })).join(''),
      attackers: myAttackers.map(c => this.card(c, { attacking: true, interactive: pickingAttackers })).join(''),
      myBeings: myBeings.map(c => {
        if (myAttackers.includes(c)) return '<div class="being-slot"></div>';
        return this.card(c, {
          interactive: isMyTurn || isBlockStep, draggable: isMyTurn && (gs.phase === 'play1' || gs.phase === 'play2'),
          attacking: ps.attackers.includes(c.id), blocking: !!ps.blockers[c.id], picksAttacker: c === picked,
        });
      }).join('')
        + ps.limbo.filter(isBeing).map(c => this.card(c, { onStack: true })).join(''),
      myLandscapes: myLandscapes.map(c => this.card(c, { interactive: isMyTurn, draggable: true })).join(''),
      hand: orderedHand.map(c => {
        const def = CARD_DEFS[c.defId];
        // Spell cards are instant-speed: interactive for any priority holder, not just the turn player
        const interactive = isMyTurn || (myHasP && def?.type === 'spell');
        return this.card(c, { handPrice: priceOf(ps, c).cost, interactive, draggable: interactive });
      }).join(''),
    };
    return {
      gs, ps, opp, isMyTurn, myHasP, oppLandscapes, oppBeings, myLandscapes, myBeings, myAttackers, pickingAttackers, isBlockStep,
      lands: landscapesOf(gs, myUid), orderedHand, oppHandBacks, partialRitualNames, ritualHintHtml, ritualZoneActive,
      timerHtml, wpColor, myWpColor, cards, actionBar: this.buildActionBar(gs, isMyTurn, myHasP),
    };
  }

  /** The board of a phone or a small window: as it was before the wide frame. */
  private phoneFrame(v: BoardView): string {
    const {
      gs, ps, opp, isMyTurn, myHasP, oppLandscapes, myLandscapes, myAttackers, pickingAttackers, isBlockStep,
      lands, orderedHand, oppHandBacks, partialRitualNames, ritualHintHtml, ritualZoneActive, timerHtml, wpColor, cards,
    } = v;
    const ritualMaxLen = partialRitualNames.length > 0 ? '?' : '2';

    // Center phase label with description
    const phaseDescriptions: Record<string, string> = {
      replenish: 'untapping & refresh',
      draw: 'each player draws a card',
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
      : this.needsLandscape() ? 'no landscape in play: you lose when your turn ends' : phaseDesc;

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
              ${opp.ancient ? this.card(opp.ancient, { ancient: true }) : this.buildEmptyAncient()}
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
              ${ps.ancient ? this.card(ps.ancient, { ancient: true, interactive: myHasP }) : this.buildEmptyAncient()}
              <div class="zone-label">ANCIENT</div>
              ${myHasP && ps.ancient ? '<span style="font-size:7px;color:var(--gold)">(dbl-click: use it)</span>' : ''}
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

              <div class="zone-label">🐉 BEINGS ${isMyTurn && (gs.phase === 'play1' || gs.phase === 'play2') ? `<span style="color:var(--green-dim);font-size:7px">(drag from hand · 🌿${standingLandscapes(ps).length} free)</span>` : ''}</div>
              <div class="battlefield-zone my-being-zone" id="my-being-zone"
                   data-drop="being"
                   ondragover="event.preventDefault()" ondragleave="" ondrop="">
                ${cards.myBeings}
              </div>

              <div class="zone-label">🌿 LANDSCAPES (${myLandscapes.length}) · ${lands.played}/${lands.most} ${isMyTurn && (gs.phase === 'play1' || gs.phase === 'play2') ? '<span style="color:var(--green-dim);font-size:7px">(drag from hand · right-click sac)</span>' : ''}</div>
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
                      ${this.card(c)}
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
        ${this.buildDiscardThree()}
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
    const { gs, ps, opp, isMyTurn, myHasP, oppLandscapes, oppBeings, myLandscapes, myBeings, myAttackers, pickingAttackers, lands, cards } = v;
    const fight = gs.phase === 'combat';
    const attacking = (c: CardInstance) => gs.p1State.attackers.includes(c.id) || gs.p2State.attackers.includes(c.id);
    /** A side's beings that are still on the stack: they stand at the end of its row. */
    const onStack = (side: PlayerGameState) => side.limbo.filter(isBeing).map(() => false);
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
              ${opp.ancient ? this.card(opp.ancient, { ancient: true }) : this.buildEmptyAncient()}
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
              ${ps.ancient ? this.card(ps.ancient, { ancient: true, interactive: myHasP }) : this.buildEmptyAncient()}
            </div>
            <div class="landscape-col">
              <div class="zone-label">Landscapes: ${myLandscapes.length}${isMyTurn ? ` (${lands.played} of ${lands.most}<span class="if-room"> played</span>)` : ''}</div>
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
                      ${this.card(c)}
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
          <div class="my-wp">
            <div class="my-wp-circle" style="--wp-color:${v.myWpColor}" title="Your WP">
              <span class="wp-value" style="color:${v.myWpColor}">${ps.willPower}</span>
            </div>
            ${this.buildDiscardThree()}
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

  /** At the hand, in both frames: always there, so that nothing beside it moves, and dark while the rules don't allow it. (A finger has the card's sheet as well.) */
  private buildDiscardThree(): string {
    return `<button id="btn-discard-three" title="Three cards of your hand for a new one" ${this.can('discardThree') ? '' : 'disabled'}>Discard 3, draw 1</button>`;
  }

  /** The wide frame's line between the two sides: what goes on, or what the viewer can do now. */
  private buildNow(v: BoardView): string {
    const { gs, isMyTurn, myHasP } = v;
    const them = this.them;
    const line = (text: string, attrs = '') => `<span class="center-phase-desc"${attrs}>${text}</span>`;
    if (this.matchOver(gs)) return line('');
    const striker = finalBlowStriker(gs);
    if (striker !== null && striker !== this.viewerUid) return line(`${them} is at 0 WP: final blow?`, ' id="final-blow-info"');
    const owed = owedChoice(gs);
    if (owed && owed.uid !== this.viewerUid) return line(owed.kind === 'recycle' ? `${them} looks at your hand and chooses a card of it.` : `${them} discards a card.`);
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
        : gs.phase === 'draw' ? 'Each player draws a card.'
        : gs.phase === 'end' ? `${them}'s turn ends.` : `${them} plays cards.`);
    }
    if (!myHasP) return line(`${them} has priority.`);
    if (this.needsLandscape()) return line('You have no landscape in play: you lose the game when your turn ends.');
    if (v.partialRitualNames.length > 0) {
      const names = v.partialRitualNames.join(', ');
      const rituals = esc(this.can('ritualDraw') ? `Draw a card for both, or go on: ${names}.` : `These cards can form: ${names}.`);
      return line(rituals, ` title="${rituals}"`); // there may be more of them than fit
    }
    return line(gs.phase === 'replenish' ? 'Your cards stand up again.'
      : gs.phase === 'draw' ? 'Each player draws a card.'
      : gs.phase === 'end' ? 'Your turn ends.' : 'Play cards, summon beings.');
  }

  /** buildNow in combat. */
  private fightLine(gs: GameState, isMyTurn: boolean): string {
    switch (gs.combatStep) {
      case 'attackers': return isMyTurn ? 'Click the beings that attack.' : `${this.them} picks the attackers.`;
      case 'blocks': return isMyTurn ? `${this.them} picks the blockers.` : 'Click your being, then the attacker it blocks.';
      case 'pre-damage': return 'Last answers before the damage.';
      default: return isMyTurn ? 'Your beings can attack now.' : `${this.them} goes into combat.`;
    }
  }

  /** What is on the board, as data for the styles and the browser tests: numbers and words the wide board puts into sentences. */
  private sayState(gs: GameState): void {
    const me = this.viewerUid;
    const ps = getPlayerState(gs, me);
    const opp = getOpponentState(gs, me);
    const lands = landscapesOf(gs, me);
    Object.assign(this.container.dataset, {
      phase: gs.phase, step: gs.combatStep, turn: gs.currentTurn === me ? 'you' : 'them', priority: gs.priorityPlayer === me ? 'you' : 'them',
      hand: ps.hand.length, deck: ps.deck.length, exile: ps.exile.length, theirHand: opp.hand.length, theirDeck: opp.deck.length,
      lands: lands.played, maxLands: lands.most,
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
    // the pick there, and its chooser, which has no Close, would cover the
    // striker's Pass and a racing player's hand. The window ends the game.
    const ancientChoice = prompts && this.showNewAncient && finalBlowStriker(gs) === null;
    // On a phone the field may scroll (style.css): it keeps its place across renders, and the first
    // render that can scroll it shows its foot (your side and the action bar).
    const fieldTop = this.container.querySelector('.game-area')?.scrollTop ?? null;

    const wide = this.wide?.matches ?? false;
    this.container.classList.toggle('wide', wide);
    this.sayState(gs);
    const view = this.boardView(gs);
    const popup = prompts ? this.container.querySelector('#ritual-toast') : null;
    this.container.innerHTML = `
      ${wide ? this.wideFrame(view) : this.phoneFrame(view)}

      ${gs.winner && this.noContest === null ? this.buildWinOverlay(gs.winner, myUid) : ''}
      ${this.noContest !== null || (!gs.winner && gs.aborted) ? this.buildNoContestOverlay() : ''}

      ${prompts ? this.buildStackPopup(gs, myUid, wide, view.actionBar.includes('btn-pass-priority')) : ''}
      ${prompts && !wide ? this.buildRitualZonePopup(gs, myUid) : ''}
      ${prompts && this.showGraveyard ? this.buildGraveyardPopup(gs) : ''}
      ${ancientChoice ? this.buildAncientChoicePopup(view.ps) : ''}
      ${prompts && gs.pendingRitualTarget && gs.pendingRitualTarget.uid === myUid ? this.buildRitualTargetPopup(gs, myUid) : ''}
      ${prompts && gs.pendingDamageChoice && gs.currentTurn === myUid ? this.buildDamageChoiceModal(gs) : ''}
      ${prompts && this.isOwnWindowOnEmptyStack(gs) ? this.buildFinalBlowPopup(gs) : ''}
      ${prompts && this.showRitualModal ? this.buildRitualModal() : ''}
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

    // A ritual's popup has its own time, whatever is drawn meanwhile.
    if (popup) {
      popup.classList.add('ritual-toast-stays');
      this.container.append(popup);
    }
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
    // Over the board, never over the picker or the result, which a phone held upright shows well.
    if (prompts) this.rotateHint.attachTo(this.container);
    this.updateBlockLinesSVG();
    // Repaint the clock into the freshly-built DOM.
    this.updateTimerDisplay();
    if (prompts) this.dialogs.reopen();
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
    // and nobody else may act. A pass offered here would decline the blow.
    if (finalBlowStriker(gs) !== null && gs.stack.length === 0) return '';
    // Locally the bot driver's open wait says what the player may do; online the
    // state does (onlineWaitKind).
    const waitKind = this.online ? this.onlineWaitKind(gs, isMyTurn, myHasP) : this.driver?.playerWait?.kind;
    const waiting = this.online ? waitKind !== undefined : this.waitingOnPlayer;
    if (!isMyTurn && !waiting) return '';
    // While bot is processing (and not waiting on the player), hide action buttons
    if (this.botRunning && !waiting) return '';

    const ps = getPlayerState(gs, this.viewerUid);
    const leftBtns: string[] = [];
    const rightBtns: string[] = [];
    let playPhase = false;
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
        const more = moreAttackers(ps).length;
        if (more > 0) {
          leftBtns.push(`<button id="btn-attack-all" class="btn-danger" style="font-size:11px;padding:8px 16px">⚔ Attack with All (${more})</button>`);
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
        playPhase = true;
        rightBtns.push(`<button id="btn-pass-priority" class="btn-gold"${bySpace}>⚡ Pass Priority</button>`);
        rightBtns.push(`<button id="btn-next-phase" class="btn-green">▶ Next Phase</button>`);
      }
    }
    // Study and Last Breath need only priority, as a spell does, and two cards of one name are a card at any time.
    if (playPhase || this.can('study')) leftBtns.push(`<button id="btn-rituals" class="btn-gold">🔮 Rituals</button>`);
    if (this.can('lastBreath')) leftBtns.push(`<button id="btn-last-breath" class="btn-danger">💀 Last Breath</button>`);
    if (this.can('ritualDraw')) leftBtns.push(`<button id="btn-ritual-draw" class="btn-green">🃏 Draw a card</button>`);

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
    const player = target === 'opponent' ? opponentOf(gs, caster) : target;
    if (player === this.viewerUid) return 'You';
    if (player === gs.player1 || player === gs.player2) return this.opponentName;
    for (const ps of [gs.p1State, gs.p2State]) {
      const card = [...inPlay(ps), ...ps.hand].find(c => c.id === target);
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
    if (gs.stack.length === 0) return '';

    const stackItems = [...gs.stack].reverse().map((entry, i) => {
      const def = CARD_DEFS[entry.cardDefId];
      const isTop = i === 0;
      const imgTag = def?.imageUrl
        ? `<img src="${def.imageUrl}" alt="${def.name}" class="stack-card-img" onerror="this.style.display='none'" />`
        : `<div class="stack-card-img-placeholder">${emojiOf(entry.cardDefId)}</div>`;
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

    // FINAL BLOW: the striker holding priority over its blows: more may be added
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

    const partialRitualNames = getPartialRitualMatches(gs, myUid);
    const ritualForming = partialRitualNames.length > 0;

    const items = ps.ritualZone.map((c, i) => {
      return `
        <div class="ritual-popup-entry">
          <span class="ritual-pos">${i + 1}</span>
          <span>${emojiOf(c.defId)} ${CARD_DEFS[c.defId]?.name ?? '?'}</span>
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
              : ps.yard.map(c => this.card(c)).join('')
            }
          </div>
          <button id="btn-close-yard" class="btn-green w-full mt-8">Close</button>
        </div>
      </div>
    `;
  }

  /** The new Ancient of a Grow or of an exiled Cancel. */
  private buildAncientChoicePopup({ ancient }: PlayerGameState): string {
    return `
      <div class="overlay" id="ancient-choice-overlay">
        <div class="modal">
          <div class="modal-title" style="color:var(--gold)">⭐ Choose a New Ancient</div>
          <p style="font-size:10px;color:var(--text-dim);margin-bottom:12px">${ancient
            ? `It takes the place of ${CARD_DEFS[ancient.defId]?.name}, which goes back to the pile outside the game.`
            : 'Yours has left the game. Any of the five can be the new one.'}</p>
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

  /** A card as it stands on the screen now. */
  private card(card: CardInstance, look: CardLook = {}): string {
    const hint = this.wide?.matches ? mouseHint(card, getPlayerState(this.gameState, this.viewerUid)) : '';
    return cardHtml(card, { selected: card.id === this.selectedCard, hint, ...look });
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

  /** How the game was won stands here against Willow. Online the match's own box over this one says it (ui/match/ResultStatus.ts). */
  private buildWinOverlay(winnerUid: string, myUid: string): string {
    const won = winnerUid === myUid;
    const arenaBase = `${import.meta.env.BASE_URL}arena/`;
    const resultImg = won ? `${arenaBase}Winner.png` : `${arenaBase}Defeat.png`;
    const how = this.online ? '' : wonHow(this.gameState.endReason, won, this.opponentName);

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
          ${how && `<p id="win-how" style="margin-bottom:12px;font-size:12px">${esc(how[0].toUpperCase() + how.slice(1))}.</p>`}
          <button id="btn-back-lobby" class="btn-green" style="width:100%">${this.online ? 'Return to Lobby' : 'Back to the start page'}</button>
        </div>
      </div>
    `;
  }

  private buildRitualTargetPopup(gs: GameState, myUid: string): string {
    const ritual = gs.pendingRitualTarget!;

    if (ritual.ritualName === 'Ignite Surge' || ritual.ritualName === 'Primal Ignite') {
      const boost = ritual.igniteBoost ?? 1;
      const dmg = damageOf('ignite') + boost;
      const targets = this.dialogs.toDamage().map(({ target, label }) =>
        `<button class="btn-flat btn-target ${target === 'opponent' ? 'is-player' : ''}" data-target="${target}">${esc(label)}</button>`);
      return `
        <div class="overlay" id="ritual-target-overlay">
          <div class="modal" style="text-align:center;max-width:320px">
            <div class="modal-title" style="color:var(--red)">🔥 ${esc(ritual.ritualName)}</div>
            <p style="font-size:10px;color:var(--text-dim);margin-bottom:12px">Ritual Ignite deals ${dmg} damage and costs ${CARD_DEFS.ignite.cost} WP. Choose a target.</p>
            ${targets.join('')}
            <button id="btn-cancel-ritual-target" class="btn-danger" style="width:100%;margin-top:8px">Cancel</button>
          </div>
        </div>
      `;
    }

    if (ritual.ritualName === 'Flock Control') {
      const opBeings = inPlay(getOpponentState(gs, myUid))
        .filter(isBeing)
        .map(c => `<button class="btn-flat btn-target" data-target="${c.id}">${CARD_DEFS[c.defId]?.name} (${CARD_DEFS[c.defId]?.power}/${CARD_DEFS[c.defId]?.toughness})</button>`)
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


  private buildRitualModal(): string {
    // A ritual is offered when a choice in its dialog works, which the rules know.
    const ritualButtons = RITUALS.map(({ t, id, name, desc }) => `
      <button id="${id}" class="btn-gold" style="text-align:left;padding:6px 8px" ${this.can(t) ? '' : 'disabled'}>
        <div style="font-size:9px;font-family:'Press Start 2P',monospace;color:var(--gold)">${name}</div>
        <div style="font-size:8px;color:var(--text-dim);margin-top:2px">${desc}</div>
      </button>
    `).join('');

    const rules = RULES.map(([title, rows]) => `
      <section class="rules-group">
        <h3>${title}</h3>
        <dl>${rows.map(([name, what]) => `<div><dt>${name}</dt> <dd>${what}</dd></div>`).join('')}</dl>
      </section>
    `).join('');

    return `
      <div class="overlay" id="ritual-modal-overlay">
        <div class="dialog dialog-rituals">
          <div class="modal-title dialog-title is-gold">🔮 RITUALS</div>
          <div class="dialog-body"><div class="rituals">
            <div class="rituals-menu">
              <p style="font-size:9px;color:var(--text-dim)">Study works whenever you have priority, the others in your own play phase:</p>
              ${ritualButtons}
            </div>
            ${rules}
          </div></div>
          <div class="dialog-foot"><button id="btn-close-ritual-modal" class="btn-flat btn-green">Close</button></div>
        </div>
      </div>
    `;
  }

  private buildSettingsModal(): string {
    const pauseLabel = this.gamePaused ? '▶ Resume Game' : '⏸ Pause Game';
    const pauseBtnClass = this.gamePaused ? 'btn-green' : 'btn-gold';
    const stats = this.driver?.willow.getStats(); // local games only
    // Online the match goes on without the player; a game against Willow lives on this screen only.
    const [leave, then] = this.online ? ['Exit to Lobby', 'game stays active'] : ['Leave this game', 'it ends'];
    return `
      <div class="overlay" id="settings-overlay">
        <div class="modal" style="max-width:340px;text-align:center">
          <div class="modal-title" style="color:var(--cyan)">⚙ SETTINGS</div>
          <div style="display:flex;flex-direction:column;gap:10px;margin-bottom:12px">
            ${this.online ? '' : `<button id="btn-settings-pause" class="${pauseBtnClass}" style="width:100%;padding:10px;font-size:10px">${pauseLabel}</button>`}
            <button id="btn-settings-lobby" class="btn-green" style="width:100%;padding:10px;font-size:10px">🏠 ${leave}<br><span style="font-size:8px;color:var(--text-dim)">(${then})</span></button>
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
      { id: 'draw', label: 'DRAW', desc: 'Each player draws a card' },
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
      this.dialogs.bug();
    });

    this.container.querySelector('#btn-willow-export')?.addEventListener('click', () => saveModel(this.driver!.willow));
    this.container.querySelector('#btn-willow-import')?.addEventListener('click', () => {
      loadModel(this.driver!.willow, (loaded) => {
        this.showSettings = false;
        // The news in the in-app dialog with one button, not alert(): that stops the clocks.
        this.ask({
          ...(loaded
            ? { title: 'Willow model imported successfully!', body: 'Willow now plays with the model in the file.' }
            : { title: 'Failed to import model.', body: 'Invalid or incompatible file. Willow keeps the model she had.' }),
          confirm: 'OK',
          cancel: null,
          onConfirm: () => {},
        });
      });
    });
    this.container.querySelector('#btn-willow-reset')?.addEventListener('click', () => {
      this.ask(resetQuestion(this.driver!.willow, () => {
        this.showSettings = false;
        this.render();
      }));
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
      // With cards on the stack the button passes priority: the phase goes on once the stack is empty.
      if (this.gameState.stack.length > 0) {
        this.handlePassPriority();
        return;
      }
      this.goOn({ t: 'advancePhase' });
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
      this.goOn({ t: 'endTurn' });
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

    this.container.querySelector('#btn-attack-all')?.addEventListener('click', () => {
      if (!isMyTurn || (this.botRunning && !this.waitingOnPlayer)) return;
      const cardIds = moreAttackers(getPlayerState(gs, myUid)).map(c => c.id);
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

    // Ancient choice (from Grow or an exiled Cancel)
    this.container.querySelectorAll<HTMLButtonElement>('.btn-ancient-choice').forEach(btn => {
      btn.addEventListener('click', () => {
        const defId = btn.dataset.defid!;
        this.showNewAncient = false;
        if (!this.act({ t: 'reselectAncient', defId })) this.render();
      });
    });

    this.container.querySelector('#btn-discard-three')?.addEventListener('click', () => this.dialogs.discardThree());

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

    // The player's Ancient: a double-click uses it.
    this.container.querySelector(`.card[data-id="${ps.ancient?.id}"]`)?.addEventListener('dblclick', () => this.useAncientFlow());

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

    // Final-blow popup
    this.container.querySelector('#final-blow-strike')?.addEventListener('click', () => this.strikeFinalBlow());
    this.container.querySelector('#final-blow-decline')?.addEventListener('click', () => this.declineFinalBlow());

    this.container.querySelector('#btn-ritual-draw')?.addEventListener('click', () => this.tryMove({ t: 'ritualDraw' }));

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

    // A ritual's dialog opens over the window, which is there again when it is left.
    for (const { t, id } of RITUALS) this.container.querySelector(`#${id}`)?.addEventListener('click', () => this.dialogs[t]());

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
    if (zone === 'ritual') {
      this.tryMove({ t: 'ritualAdd', cardId });
      return;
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
        this.dialogs.wasp(cardId);
      } else {
        this.tryMove({ t: 'playCard', cardId });
      }
    } else if (def.type === 'spell') {
      // Cast spell — show target picker if needed
      if (def.spellType === 'ignite' || def.spellType === 'spike') {
        this.dialogs.aim(cardId);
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
   * next.
   */
  private handlePassPriority(): void {
    const gs = this.gameState;
    const myUid = this.viewerUid;
    if (gs.winner) return;
    if (this.isHalted()) return;

    // FINAL BLOW: on a window's empty stack only the striker passes, and its pass
    // declines. The other player has no pass to make there; the reducer
    // refuses one, online with a toast. So whatever led here (Space, a Pass
    // button, a wait), nothing is sent for that player and no wait of theirs is
    // settled.
    const striker = finalBlowStriker(gs);
    if (striker !== null && striker !== myUid && gs.stack.length === 0) return;

    // Online the reducer decides what a pass does: the priority holder
    // passes, and outside a final-blow window the defender passing at blocks ends
    // the step. In a window only the priority holder passes: with blows on the
    // stack the reducer refuses anyone else's pass, with a toast (the defender's
    // while the striker holds priority over its blow).
    if (!this.driver) {
      if (gs.priorityPlayer === myUid || (striker === null && this.isDefendingBlocks(gs))) this.goOn({ t: 'passPriority' });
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
    this.goOn({ t: 'passPriority' });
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
      this.dialogs.aim(cardId);
      return;
    }

    if (def.spellType === 'cancel') {
      this.castCancel(cardId);
      return;
    }

    // Wasp requires special payment popup
    if (def.type === 'being' && def.id === 'wasp') {
      this.selectedCard = null;
      this.dialogs.wasp(cardId);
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
   * A Cancel of the hand, by a click or a drop. With one card of the opponent's on the stack it takes
   * that one at once. Otherwise its window asks what it is for: a card on the stack, the player's own
   * included, or a new Ancient.
   */
  private castCancel(cardId: string): void {
    const theirs = this.gameState.stack.filter(e => e.playerId !== this.viewerUid);
    if (theirs.length === 1) {
      this.selectedCard = null;
      this.tryMove({ t: 'playCard', cardId, target: theirs[0].id });
      return;
    }
    this.selectedCard = cardId;
    this.render();
    this.dialogs.cancel(cardId);
  }

  /** The cards on the stack as something to aim at, the top one first: "2 · Willow's Ignite → You". */
  private onTheStack(): Aim[] {
    const gs = this.ctl.state;
    return gs.stack.map((e, i) => ({
      target: e.id,
      label: `${i + 1} · ${this.ownedCard(e.playerId, e.cardDefId)}${e.target ? ` → ${this.targetLabel(gs, e.target, e.playerId)}` : ''}`,
    })).reverse();
  }

  /**
   * The forced discard after sacAncientAndLandscapes shows while the state says
   * the viewer owes it (`pendingDiscard`), 400 ms after the render that first
   * finds it owed. A render destroys the modal; the next one schedules it again,
   * so the discard is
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
      if (!this.container.querySelector('#discard-overlay')) this.dialogs.discard();
    }, 400);
  }

  private owesDiscard(): boolean {
    const owed = this.ctl.state.pendingDiscard;
    return !!owed && owed.n > 0 && owed.uid === this.viewerUid;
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
    // Every tracked setTimeout.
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
