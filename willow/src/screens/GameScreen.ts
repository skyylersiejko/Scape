import type { CardInstance, GamePhase, GameState } from '../types';
import { CARD_DEFS, ANCIENTS } from '../game/constants';
import { getPlayerState, getOpponentState, isCardValidForRitualZone } from '../game/engine';
import type { ActionType, GameAction } from '../game/actions/types';
import { finalBlowPlan } from '../game/finalBlow';
import { attempt, canDo, legalActionsForCard, legalOf, pastTheChoice, projectWindow, whyIllegal, yardCasts, type LegalCtx } from '../game/legal';
import { finalBlowStriker, isStarted, opponentOf, owedChoice } from '../game/pending';
import { isBeing, isLandscape, losesLandless, priceOf } from '../game/rules';
import { LocalController } from '../match/LocalController';
import type { ActResult, MatchController, MatchUpdate } from '../match/MatchController';
import { GameClock } from '../match/local/clock';
import { PASS_OVERDUE_MS, goesBy, readAutoPass, writeAutoPass } from '../match/autoPassSetting';
import { WILLOW_UID, type WillowDriver } from '../match/local/WillowDriver';
import { writeWillowLevel, type WillowLevel } from '../match/local/willowLevel';
import { el } from '../ui/dom';
import { esc } from '../ui/escape';
import { icon, iconEl, type IconName } from '../ui/icons';
import { logLineHtml } from '../ui/logText';
import { giveBack, keepsSpace } from '../ui/keyboard';
import { NightSky } from '../ui/nightSky';
import { framePicker } from '../ui/pickerFrames';
import { refusalText, whyNotFromYard, whyNotPlay } from '../ui/refusals';
import {
  CardGestures, SHEET_GUARD_MS, attachQuestion, attachSheet, questionHtml, sheetHtml, sheetItems,
  type GameQuestion, type SheetItem, type SheetItemId, type SheetView,
} from '../ui/CardActionSheet';
import { RotateHint, lockZoom } from '../ui/RotateHint';
import { LATE_PRESS_MS, latePresses } from '../ui/match/latePresses';
import { RulesTab, type SideTab } from '../ui/RulesTab';
import { skinUrl } from '../ui/skin';
import { BoardFx } from '../fx/BoardFx';
import { fxSettings, nextVolume, setMotion, setSound } from '../fx/settings';
import { attachRitualTips, ritualTipsOn, setRitualTips, type RitualTips } from '../ui/ritualTips';
import { standBlockers } from './board/blockers';
import { BlockLines } from './board/blockLines';
import { cardHtml } from './board/cards';
import { showTime } from './board/clocks';
import { BoardDialogs, exilePrice, type Aim } from './board/dialogs';
import { attachDragging, type Zone } from './board/dragging';
import { phoneBoard } from './board/phoneBoard';
import {
  RITUALS, autoPassPopup, damageChoicePopup, finalBlowPopup, logPopup, newAncientPopup, noContestPopup, pausePopup, resultPopup, ritualTargetPopup,
  ritualsPopup, settingsPopup, stackPopup, stackResultPopup, stopPopup, stoppedPopup, theirAncientPopup, theirFinalBlowPopup, turnPopup, yardPopup,
} from './board/popups';
import { smallBoard } from './board/smallBoard';
import { boardData, boardView, moreAttackers, toCancel, type Table } from './board/view';
import { wideBoard } from './board/wideBoard';
import { hasPassed, inWords, ownedCard, targetOf, type Seat } from './board/words';
import type { MatchBoard } from './match/chrome';
import '../styles/board.css';
import '../styles/phone.css';
import '../styles/picker.css';

// ── Timing ───────────────────────────────────────────────────────────────────
/** How often the countdown repaints. */
const TICK_MS = 250;

/** A window with room for the whole board at once (styles/board.css). */
const WIDE = '(min-width: 901px) and (min-height: 600px)';
/** One with room for the small board (style.css), such as a tablet held upright. A smaller one has a phone's, held either way (styles/phone.css). */
const SMALL = '(min-width: 601px) and (min-height: 600px)';
/** A phone held sideways. */
const SIDEWAYS = '(orientation: landscape)';
/** A second click this near the first one is in the same spot (guardDoubleClick). */
const SAME_SPOT_PX = 24;
/**
 * A second click this soon after the one before is the other half of a double click (guardDoubleClick). The
 * browser's own count goes by the computer's double-click time, which may be long: on a Mac set to slow, 1.7 s, and
 * then a second press of its own, on the button that has come there, counted as the end of a double click too.
 */
const DOUBLE_CLICK_MS = 200;

/** What lies over the board whatever is drawn under it: for a while, or all game long (the Rules tab). */
const PASSING = '#ritual-toast, #notice-toast, #block-svg, .rotate-hint, .rules-tab, .announcer';

/** What is read out of a window that comes by itself (board/popups.ts, `data-aloud`): its title and its lines, not its buttons. */
const ALOUD = '.dialog-title, .turn-popup-title, .dialog-body :is(p, li)';
/** The place for it has to be on the page this long before its words come, or a screen reader says nothing. */
const ALOUD_AFTER_MS = 100;

/** A window that covers the board. A message that stands aside (dialogs.css) isn't one: the game goes on under it. */
const COVERS = '.overlay:not(.is-aside)';
/** So long a message has to be in view before the player's next move takes it along. */
const SEEN_MS = 1000;
/** The longest that a press doesn't count while a card that goes out by itself is on its way. */
const REST_MS = 2000;

/** The window that explains auto-pass, in a game against Willow: once it is read, it doesn't come again. */
const AUTO_PASS_TOLD = autoPassPopup();

/** The other player of a local game. */
export const WILLOW_USER = { uid: WILLOW_UID, name: 'Willow' } as const;

type NavCallback = (screen: string, data?: Record<string, unknown>) => void;

/** A card that the player sees (boardCard): whose it is, and where it lies. */
interface SeenCard {
  readonly card: CardInstance;
  readonly mine: boolean;
  readonly zone: 'hand' | 'battlefield' | 'ritual' | 'ancient' | 'stack' | 'yard';
}
/** The card is still one of the board's, and not over: on the stack or in a yard it can only be read. */
const isOnBoard = ({ zone }: SeenCard): boolean => zone !== 'stack' && zone !== 'yard';

/** A window over the board that the player opens: one at a time. */
type OwnWindow = 'yard' | 'their-yard' | 'rituals' | 'settings' | 'stop' | 'log';
/** What can be done with a card that is only read: its box shows the details at once then. */
const READS: ReadonlySet<SheetItemId> = new Set<SheetItemId>(['play', 'discard-three', 'details']);
/** What closes it: its button, and a click beside it. */
const CLOSES = [
  'btn-close-yard', 'graveyard-overlay', 'btn-close-ritual-modal', 'ritual-modal-overlay',
  'btn-settings-close', 'settings-overlay', 'btn-bp-close', 'breakpoint-picker-overlay', 'btn-close-log', 'log-overlay',
] as const;

/** What follows from having none, in the questions about the last landscape. */
const NO_LANDSCAPE = 'Whoever has no landscape in play when a turn ends, yours or theirs, loses the game.';

/** What the screen shows. */
export interface GameScreenOptions {
  /** The match. A local game needs a LocalController, at which Willow takes the other seat. */
  controller: MatchController;
  /** The opponent's display name online (their presence name). Shown as text only. */
  opponentName?: string;
  /** The card backs (contract.ts SKIN_RE) of the viewer's deck and of the opponent's hand. None: the game's own. */
  cardBacks?: { readonly mine: string | null; readonly theirs: string | null };
  /** A tab under the Rules tab: an online match's Chats tab (ui/ChatDock.ts). The screen disposes it when it goes. */
  side?: SideTab | null;
  /**
   * A placement game against Willow (N20.10, parts/willow.ts): the way back leads to the lobby, where it is counted,
   * and the player is told that a game left or conceded doesn't count.
   */
  placement?: boolean;
}

/**
 * The game's screen, for a local game against Willow and for an online one: the board,
 * the input, the popups and panels, the countdown. It decides nothing: every move goes
 * to the controller (`act`), and every state comes back from it.
 *
 * Whom the game waits for, and for what, the state says in both (game/pending.ts). In a local
 * game Willow's driver (match/local/WillowDriver.ts) moves her and runs the clock; the screen
 * paints its countdown and tells it when the game stands still. Online `driver` is null: there
 * is no pause and no phase stop, and the countdown is the state's own deadline.
 */
export class GameScreen implements MatchBoard {
  private container: HTMLElement;
  private readonly onNav: NavCallback;
  // The controller owns the game state. `gameState` is the state this screen
  // last took in, what the player sees.
  private readonly ctl: MatchController;
  /** The local controller, where a move is made at once; null online. */
  private readonly local: LocalController | null;
  /** The player this screen draws for and moves as (the controller's viewer), and whom they play. */
  private readonly seat: Seat;
  /** The pictures for the viewer's deck and for the opponent's hand. */
  private readonly cardBacks: { readonly mine: string; readonly theirs: string };
  /** A placement game against Willow (GameScreenOptions.placement). */
  private readonly placement: boolean;
  private readonly unsubscribe: () => void;
  /** Repaints the time. */
  private tickId: ReturnType<typeof setInterval> | null = null;
  /** The player's own rope burns, so its sound has been heard. */
  private ropeBurns = false;
  /** Online: why the match ended as no contest, once it has. */
  private noContest: string | null = null;
  /** Why the local game refused a move last. */
  private refusal = '';
  /** A discard modal is scheduled (scheduleDiscardModal). */
  private discardModalScheduled = false;
  /** The ritual messages of the newest move that raised any, not shown yet, one per line (showUnshownPopup). */
  private unshownPopup: string | null = null;
  /**
   * What the player is to read before going on, as windows with OK, the first one shown: the stack's result, the
   * other player's Ancient, what auto-pass is (board/popups.ts). Against Willow the game waits while one is there.
   */
  private toRead: string[] = [];
  /** The one of them that is on the screen, and since when. */
  private inView: { readonly message: string; readonly at: number } | null = null;
  private gameState: GameState;
  private selectedCard: string | null = null;
  /** On the wide board, the Cancel of the hand that the player aims at a card on the stack, also `selectedCard`: they drag it (`held`, dragCancel), or it had to ask (castCancel). */
  private cancelling: { readonly cardId: string; readonly held: boolean } | null = null;
  /**
   * A spell that was pressed while the other player still goes first over the stack: it goes out by itself once they pass
   * (play, goEarly). `top`: the card on top of the stack then, and `wp`: what the player had. With another card there, or
   * with fewer WP, the spell stays with them. `at`: the card on the stack that a Cancel was let go on, or that its box named.
   */
  private early: { readonly cardId: string; readonly top: string; readonly wp: number; readonly at?: string } | null = null;
  /**
   * A card goes out by itself, or a window opens by itself (a card's, or that of a new Ancient): until then, and for a moment
   * after it, no press counts, as something else lies where the player pressed (guardDoubleClick). `card`: it is still on its way.
   */
  private rest: { readonly until: number; readonly card: string | null } = { until: 0, card: null };
  /** The last click that counted: what it pressed (null: nothing that takes a press), how far the game was, and where (guardDoubleClick). */
  private lastClick: { what: string | null; card: string | null; when: string; x: number; y: number } = { what: null, card: null, when: '', x: 0, y: 0 };
  /** When the last click came, whether it counted or not (guardDoubleClick). */
  private lastClickAt = -Infinity;

  /** Willow's side of a local game, and its clock; null online, where there is neither. */
  private readonly driver: WillowDriver | null;

  /** After a pass that the game made for the player against Willow: a press that comes late does nothing else (online: ui/match/AutoPassChip.ts). */
  private readonly late = latePresses();

  /** The window that waits for the player goes by without them: the board shows it as one that is not theirs. */
  private passing = false;
  /** That window, and the timer that gives it to the player if it doesn't go by (watchPass). */
  private goingBy: { readonly gs: GameState; readonly timer: ReturnType<typeof setTimeout> } | null = null;
  /** The window that should have gone by and didn't: the player's to pass. */
  private stuckAt: GameState | null = null;

  /** The screen was left: nothing acts or draws any more. */
  private destroyed = false;

  /** Online: the viewer's final blow is being sent, one move after another. */
  private strikeInFlight = false;

  // Every setTimeout this screen schedules is registered with its clock so `destroy()`
  // can cancel all of them.
  private readonly clock = new GameClock();

  /** The sounds and the animations. */
  private readonly fx: BoardFx;
  /** The night over the Ancient choice, until the board comes. */
  private sky: NightSky | null = null;

  // UI state
  private gamePhase: 'ancient-selection' | 'playing' = 'ancient-selection';
  /** The window over the board that the player has opened, and the button that they opened it from with the keyboard (its id). */
  private opened: OwnWindow | null = null;
  private openedBy = '';
  /** The last click came from the mouse or a finger, not from a key. */
  private pointed = false;
  private handOrder: string[] = [];
  private phaseBreakpoint: GamePhase | null = null;
  private breakpointHitPhase: GamePhase | null = null;
  private gamePaused = false;
  /** The in-app question on screen (ui/CardActionSheet.ts), or null. */
  private question: GameQuestion | null = null;
  /** The card action sheet on screen: its card, whether that was one of the board's (isOnBoard), whether its details are open, when it opened. */
  private sheet: { cardId: string; onBoard: boolean; details: boolean; openedAt: number } | null = null;
  /** The wide board's log is open: all of its lines, not only the last. */
  private logOpen = false;
  /** On a phone's board, the list behind the round button is open. */
  private moreOpen = false;
  /** The board as it was drawn last, and of how many parts (boardParts). */
  private drawn = { html: '', parts: 0 };
  /** How many lines the game's log had then. */
  private logged = 0;
  /** Where the small board's field has been scrolled to; null while it shows its foot, your side, as it does first. */
  private fieldAt: number | null = null;
  /** Touch and hold, and a finger's taps on the cards (ui/CardActionSheet.ts). */
  private readonly gestures: CardGestures;
  /** Stops the mouse's drags of the cards (board/dragging.ts), the one under way included. */
  private readonly releaseDrags: () => void;
  /** "Turn your phone sideways" over the board of a phone held upright (ui/RotateHint.ts). */
  private readonly rotateHint = new RotateHint();
  /** The rule book at the left of the play area (ui/RulesTab.ts), with the rituals the player can form now. */
  private readonly rulesTab = new RulesTab({
    now: () => (this.matchOver(this.gameState) ? null : {
      gs: this.gameState,
      uid: this.seat.uid,
      can: t => this.can(t),
      plays: () => legalOf(this.gameState, this.seat.uid, 'playCard', this.rules()).map(a => a.cardId),
    }),
    busy: () => this.hasOpenModal(),
  });
  /** The tab under the Rules tab, from the screen's owner; null in a game against Willow. */
  private readonly side: SideTab | null;
  /** What lies in the player's ritual zone, behind its cards (layInRitualZone); null in a game against Willow. */
  private slate: { readonly el: HTMLElement; readonly moved: () => void } | null = null;
  /** Where a screen reader hears of the windows that come by themselves, and what it says now (readAloud). */
  private readonly announcer = el('div', { class: 'announcer', attrs: { role: 'status' } });
  private aloud = '';
  private aloudTimerId: ReturnType<typeof setTimeout> | null = null;
  private readonly dialogs: BoardDialogs;
  private readonly blockLines: BlockLines;
  /** The board has come onto the page, or it or the slate has changed its size: its field is put in its place, and the blocks, which are drawn by where the cards are, are drawn again. */
  private readonly sizes = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => {
    this.placeField();
    this.showBlocks();
    this.slate?.moved();
  });
  /** Gives the page its zoom back (taken while the board is on screen). */
  private readonly releaseZoom: () => void;
  /** Whether the window has room for the wide board, and for the small one, and is wider than high; null where nothing can say (the small board then). */
  private readonly wide = typeof matchMedia === 'function' ? matchMedia(WIDE) : null;
  private readonly small = typeof matchMedia === 'function' ? matchMedia(SMALL) : null;
  private readonly sideways = typeof matchMedia === 'function' ? matchMedia(SIDEWAYS) : null;
  /** The window has got room for another board. Not under a dialog, which a render would close: once the last one is gone. */
  private readonly onSize = () => {
    this.dialogsGone?.disconnect();
    this.dialogsGone = null;
    if (!this.container.querySelector(COVERS)) {
      this.render();
      return;
    }
    this.dialogsGone = new MutationObserver(() => { if (!this.container.querySelector(COVERS)) this.onSize(); });
    this.dialogsGone.observe(this.container, { childList: true, subtree: true });
  };
  private dialogsGone: MutationObserver | null = null;

  // Ritual popup dismiss timer
  private ritualPopupTimerId: ReturnType<typeof setTimeout> | null = null;

  // Turn popup state
  private turnPopupVisible = false;
  private turnPopupTimerId: ReturnType<typeof setTimeout> | null = null;
  /** The deck whose tip a tap shows (its id), and the timer that puts the tip away again. */
  private told: string | null = null;
  private toldTimerId: ReturnType<typeof setTimeout> | null = null;

  /** The board's keys: Space passes priority (or dismisses the turn popup), Escape takes back a Cancel aimed at the stack. */
  private keyHandler: ((e: KeyboardEvent) => void) | null = null;
  /** The tooltips of the rituals, on the root through every drawing (ui/ritualTips.ts). */
  private readonly tips: RitualTips;

  constructor(onNav: NavCallback, opts: GameScreenOptions) {
    this.onNav = onNav;
    this.container = document.createElement('div');
    this.container.className = 'game-screen';
    this.tips = attachRitualTips(this.container);
    // Before all that takes a click, the taps of the gestures included.
    this.container.addEventListener('click', (e) => this.guardDoubleClick(e), true);
    // A finger's way to the card actions: the listeners stay on the root through every render.
    this.gestures = new CardGestures(this.container, this.clock, {
      longPress: (cardId) => this.openSheet(cardId),
      tap: (cardId) => this.tapCard(cardId),
      drawHand: (up) => { if (this.gamePhase === 'playing') this.raiseHand(up); },
    });
    this.container.addEventListener('click', (e) => {
      this.click(e);
      if (!this.hasOpenModal()) giveBack(e);
    });
    this.container.addEventListener('contextmenu', (e) => this.rightClick(e));
    this.container.addEventListener('pointerover', (e) => this.hoverHand(e));
    // A scroll doesn't bubble: it is heard on its way down.
    this.container.addEventListener('scroll', ({ target }) => {
      if (!(target instanceof Element) || !target.matches('.game-area')) return;
      this.fieldAt = target.scrollTop + target.clientHeight < target.scrollHeight - 1 ? target.scrollTop : null;
      this.slate?.moved();
    }, true);
    this.releaseDrags = attachDragging(this.container, {
      onZone: (cardId, zone, pick) => this.dropOnZone(cardId, zone, pick),
      onHeld: (cardId) => this.dragCancel(cardId),
      anywhere: (cardId) => this.spellInHand(cardId) !== undefined,
      onHandCard: (cardId, onto) => this.reorderHand(cardId, onto),
    });
    this.blockLines = new BlockLines(this.container);
    // A pinch fights the long press and the board's own gestures.
    this.releaseZoom = lockZoom();

    this.ctl = opts.controller;
    const online = this.ctl.kind === 'online';
    this.local = this.ctl instanceof LocalController ? this.ctl : null;
    if (!online && !this.local) throw new Error('GameScreen: a local game needs a LocalController');
    this.seat = { uid: this.ctl.viewerUid, opponent: online ? opts.opponentName ?? 'Opponent' : WILLOW_USER.name, online };
    this.cardBacks = { mine: skinUrl(opts.cardBacks?.mine ?? null), theirs: skinUrl(opts.cardBacks?.theirs ?? null) };
    this.placement = !online && opts.placement === true;
    this.side = opts.side ?? null;
    if (this.side) this.rulesTab.attach(this.side);
    this.gameState = this.ctl.state;
    this.dialogs = new BoardDialogs({
      root: this.container,
      uid: this.seat.uid,
      opponent: this.seat.opponent,
      state: () => this.ctl.state,
      rules: () => this.rules(),
      onTheStack: () => this.onTheStack(),
      move: (action) => {
        this.selectedCard = null;
        this.opened = null;
        if (!this.act(action)) this.tooLate();
      },
      late: () => this.tooLate(),
      left: () => {
        this.selectedCard = null;
        this.render();
      },
      leftYard: (cardId, made) => {
        // The card is on its way: the yard's window would cover where it goes.
        if (made) this.open(null);
        else this.yardButton(cardId)?.focus();
      },
    });
    // A game handed over with both Ancients chosen (online: a rejoin) skips the picker.
    if (isStarted(this.gameState) || this.gameState.winner || this.gameState.aborted || this.noContest !== null) this.gamePhase = 'playing';
    this.fx = new BoardFx(this.container, this.seat.uid);
    this.unsubscribe = this.ctl.subscribe((u) => this.onUpdate(u));
    // Initialize hand order
    this.handOrder = getPlayerState(this.gameState, this.seat.uid).hand.map(c => c.id);

    this.keyHandler = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented && this.cancelling !== null && !this.hasOpenModal()) {
        this.stopCancelling();
        return;
      }
      if (e.key === 'Escape' && !e.defaultPrevented && this.early !== null && !this.hasOpenModal()) {
        this.keep();
        return;
      }
      if (e.key === 'Escape' && (this.moreOpen || this.handUp) && !this.hasOpenModal()) {
        this.putAway();
        return;
      }
      if (e.key === 'Escape' && this.opened !== null && !e.defaultPrevented && [...this.container.querySelectorAll(COVERS)].at(-1) === this.ownWindow()) {
        this.open(null);
        return;
      }
      if (e.key === 'Escape' && this.pickedBlocker() !== null && !this.hasOpenModal()) {
        this.selectedCard = null;
        this.render();
        return;
      }
      // A message that stands aside is read first too, but for a window that lies over it.
      const toRead = this.toRead.length > 0 && (this.local !== null || !(this.turnPopupVisible || this.hasOpenModal()));
      if (toRead && (e.key === 'Enter' || e.code === 'Space') && !e.repeat && !keepsSpace(e.target)) {
        e.preventDefault();
        this.dismissTold();
        return;
      }
      if (e.code !== 'Space' || e.repeat || keepsSpace(e.target)) return;
      e.preventDefault();
      if (this.turnPopupVisible) {
        this.dismissTurnPopup();
        return;
      }
      // A paused game and an open modal both mean the player is not looking at the
      // board; passing priority from under them was how the target picker ended up
      // confirming into a state that had already moved on.
      if (this.hasOpenModal()) return;
      this.handlePassPriority();
    };
    document.addEventListener('keydown', this.keyHandler);

    // Not for a match already over (opened after its end, e.g. a reload): nothing runs on.
    if (!this.matchOver(this.gameState)) this.tickId = setInterval(() => this.updateTimerDisplay(), TICK_MS);

    // Willow takes the other seat of a local game. Online there is no Willow.
    this.driver = this.local?.startWillow(this.clock, pass => this.passFor(pass)) ?? null;
    if (this.local) document.body.append(this.late.shields);

    for (const size of [this.wide, this.small, this.sideways]) size?.addEventListener('change', this.onSize);
    // A page that comes back to its match while the other player may strike has not seen them fall to 0.
    if (this.seat.online && this.theyMayStrike(this.gameState)) this.toRead.push(theirFinalBlowPopup(this.gameState, this.seat));
    this.render();
    this.sizes?.observe(this.container);
    if (this.gamePhase === 'ancient-selection') this.fx.opens();
  }

  /** The other player has fallen to 0 and has a last strike before the game ends. Once it is on the stack it is this player's to answer, with no window over it. */
  private theyMayStrike(gs: GameState): boolean {
    return !this.matchOver(gs) && gs.stack.length === 0 && finalBlowStriker(gs) === opponentOf(gs, this.seat.uid);
  }

  getElement(): HTMLElement {
    return this.container;
  }

  /** MatchBoard (match/chrome.ts). */
  layInRitualZone(slate: HTMLElement | null, moved: () => void = () => {}): void {
    if (this.slate) {
      this.sizes?.unobserve(this.slate.el);
      this.slate.el.remove();
    }
    this.slate = slate && { el: slate, moved };
    if (slate) this.sizes?.observe(slate); // a notice on a phone gives the zone another height, and nothing is drawn anew for it
    this.drawn = { html: '', parts: 0 }; // the zone is drawn anew for it, also where its own markup stays the same
    this.render();
  }

  /**
   * Take in the controller's latest state, and what follows from it: the hand's order and the
   * popups. The screen never makes a state of its own.
   */
  private setState(): void {
    const newState = this.ctl.state;
    // The picker closes once both Ancients are in, or the match ended (a
    // no contest included, e.g. a void because an Ancient was never picked), so
    // renderGame draws the result with its Return to Lobby.
    if (this.gamePhase === 'ancient-selection'
        && (isStarted(newState) || newState.winner || newState.aborted || this.noContest !== null)) {
      this.gamePhase = 'playing';
    }
    // The hand keeps the player's order; a new card comes at its end.
    const hand = getPlayerState(newState, this.seat.uid).hand.map(c => c.id);
    this.handOrder = [...this.handOrder.filter(id => hand.includes(id)), ...hand.filter(id => !this.handOrder.includes(id))];

    if (newState.currentTurn !== this.gameState.currentTurn && !this.matchOver(newState)) this.announceTurn();
    const chose = this.choosesAncient();
    this.gameState = newState;
    // A card on the stack is there to be answered: nothing lies over it.
    if (newState.stack.length > 0) this.hideTurnPopup();
    if (this.rest.card !== null && !this.mineToCast(this.rest.card)) this.rest = { until: this.clock.now() + LATE_PRESS_MS, card: null };
    // The window of a new Ancient comes with the other player's pass, which nobody foresees. What the player has open to read would
    // lie over it while the clock runs, and a press that is on its way now was meant for the board.
    if (!chose && this.choosesAncient()) {
      this.opened = null;
      this.sheet = null;
      this.rest = { until: this.clock.now() + LATE_PRESS_MS, card: null };
    }
    const kept = this.earlyStays(newState) ? null : this.early;
    if (kept) this.early = null;
    this.render();
    // Show the ritual popup raised since the last one shown, once.
    this.showUnshownPopup();
    const card = kept && this.mineToCast(kept.cardId);
    if (card && newState.stack.length > 0) {
      const why = newState.stack.at(-1)!.id === kept.top ? 'You have fewer WP now' : 'The stack has changed';
      this.notice('stack', `${why}: your ${CARD_DEFS[card.defId]?.name ?? 'card'} stays with you.`);
    }
    // Not inside of this update: against Willow the move would be answered before the last one is drawn.
    if (this.early && newState.priorityPlayer === this.seat.uid) this.clock.later(() => this.goEarly(), 0);
  }

  /** True when any blocking modal/overlay is currently on screen. */
  private hasOpenModal(): boolean {
    return !!this.container.querySelector(COVERS)
      || this.opened !== null
      || this.breakpointHitPhase !== null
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
      <div class="ritual-toast-icon">${icon('ritual', { size: 32 })}</div>
      ${msg.split('\n').map(line => `<div class="ritual-toast-msg">${logLineHtml(inWords(this.gameState, this.seat, line))}</div>`).join('')}
      ${msg.split('\n').some(line => /^\S+ [-\dA-Z ]+: /.test(line)) ? '<div class="ritual-toast-sub">RITUAL ACTIVATED</div>' : ''}
    `;
    this.container.appendChild(popup);

    this.ritualPopupTimerId = this.clock.later(() => {
      popup.classList.add('ritual-toast-fade');
      this.clock.later(() => popup.remove(), 600);
      this.ritualPopupTimerId = null;
    }, 3500);
  }

  /** What the game refused, and why, with its sound. */
  private showNoticeToast(msg: string): void {
    this.fx.refused();
    this.notice('warning', msg);
  }

  /**
   * A short message for this player only. Never part of the shared game log. Like the
   * ritual toast it lives until the next render: show it after rendering. On the wide
   * board it stands in the line in the middle, which covers no card; elsewhere it looks
   * like the ritual toast.
   */
  private notice(sign: IconName, msg: string): void {
    this.container.querySelector('#notice-toast')?.remove();
    const toast = document.createElement('div');
    toast.id = 'notice-toast';
    toast.className = 'ritual-toast';
    const band = this.container.classList.contains('wide') ? this.container.querySelector('.center-phase-banner') : null;
    const mark = document.createElement('div');
    mark.className = 'ritual-toast-icon';
    mark.append(iconEl(sign, { size: band ? 16 : 32 }));
    const text = document.createElement('div');
    text.className = 'ritual-toast-msg';
    text.textContent = msg;
    toast.append(mark, text);
    (band ?? this.container).appendChild(toast);
    this.clock.later(() => {
      toast.classList.add('ritual-toast-fade');
      this.clock.later(() => toast.remove(), 600);
    }, 2500);
  }

  /**
   * Show the ritual popup raised since the last one shown, if any. Each popup is
   * one reducer event. One raised under the turn popup waits for that to close. Not
   * once the match is over (the ending move can raise one): nothing shows over the
   * result, no fade runs on.
   */
  private showUnshownPopup(): void {
    const msg = this.unshownPopup;
    if (msg === null || this.turnPopupVisible) return;
    this.unshownPopup = null;
    if (this.matchOver(this.gameState)) return;
    this.showRitualPopupToast(msg);
  }

  /** Whose turn it is now stands over the board that is drawn next, for three seconds. */
  private announceTurn(): void {
    if (this.breakpointHitPhase !== null) return; // the phase stop's own window says where the game is
    if (this.turnPopupTimerId !== null) clearTimeout(this.turnPopupTimerId);
    this.turnPopupVisible = true;
    this.turnPopupTimerId = this.clock.later(() => this.dismissTurnPopup(), 3000);
  }

  /** A tap on a deck says what it holds for two seconds, as the pointer over it does. */
  private tell(pile: string): void {
    if (this.toldTimerId !== null) clearTimeout(this.toldTimerId);
    this.told = pile;
    this.render();
    this.toldTimerId = this.clock.later(() => {
      this.toldTimerId = null;
      this.told = null;
      // A drawing would take away the window that was opened since.
      if (this.container.querySelector(COVERS)) this.container.querySelector('.pile.is-told')?.classList.remove('is-told');
      else this.render();
    }, 2000);
  }

  /** The player chooses a new Ancient now: a Grow has resolved, or they have exiled a Cancel. The game waits for it. */
  private choosesAncient(): boolean {
    const owed = owedChoice(this.gameState);
    return owed?.kind === 'newAncient' && owed.uid === this.seat.uid;
  }

  /** The message that is shown now, the first of `toRead`. Online it waits while the player chooses a new Ancient: half of it would look out from under that window. */
  private shownMessage(): string | undefined {
    return this.seat.online && this.choosesAncient() ? undefined : this.toRead[0];
  }

  /**
   * The Ancient that the player can use for the last time now, by name: their Grow at the top of the stack brings a new one
   * in its place. The game stops for them there (legal.ts, stopReasons), and the board says why. Null: there is none to
   * use, or an Ancient Stasis would let them keep it.
   */
  private lastUse(): string | null {
    const gs = this.gameState;
    const { uid } = this.seat;
    const top = gs.stack.at(-1);
    const { ancient } = getPlayerState(gs, uid);
    if (top?.playerId !== uid || top.cardDefId !== 'grow' || !ancient || !this.can('useAncient')) return null;
    return getPlayerState(projectWindow(gs, this.rules()), uid).needsNewAncient ? CARD_DEFS[ancient.defId].name : null;
  }

  /** The player has read the window with OK that is shown: the next one, or the board; against Willow the game goes on when none is left. */
  private dismissTold(): void {
    if (this.toRead.length === 0) return;
    const autoPass = readAutoPass();
    if (this.toRead.shift() === AUTO_PASS_TOLD && autoPass.explained === false) writeAutoPass({ ...autoPass, explained: 'willow' });
    this.inView = null;
    if (this.toRead.length === 0) this.haltOrGoOn();
    this.render();
  }

  /**
   * Online a message stands aside, and goes with the player's own next move, once it was in view for a moment. The board
   * under it stays as it was drawn; the next message comes with the next drawing.
   */
  private leaveMessage(): void {
    if (!this.inView || this.clock.now() - this.inView.at < SEEN_MS || this.hasOpenModal()) return;
    this.toRead.shift();
    this.inView = null;
    this.container.querySelector('.overlay.is-aside')?.remove();
  }

  private hideTurnPopup(): void {
    if (this.turnPopupTimerId !== null) clearTimeout(this.turnPopupTimerId);
    this.turnPopupTimerId = null;
    this.turnPopupVisible = false;
  }

  private dismissTurnPopup(): void {
    this.hideTurnPopup();
    this.render();
    this.showUnshownPopup();
  }

  /** The game stands still: a pause, or a phase stop. Nothing acts then. Online there is neither. */
  private isHalted(): boolean {
    return this.gamePaused || this.breakpointHitPhase !== null || (this.local !== null && this.toRead.length > 0);
  }

  /** The pause or the phase stop has come or gone: Willow and the clock stand still, or go on. */
  private haltOrGoOn(): void {
    if (this.isHalted()) this.driver?.pause();
    else this.driver?.resume();
  }

  // ── Moves through the controller ──────────────────────────────────────────

  /** Every change of the game arrives here, the player's own moves included. */
  private onUpdate(u: MatchUpdate): void {
    if (this.destroyed) return;
    const before = this.gameState;
    const said = u.events.flatMap(e => (e.k === 'popup' ? [e.message] : []));
    const waiting = this.toRead.length;
    // The other player has used their Ancient. It can have emptied the stack, so it comes before what became of that.
    if (u.move?.action.t === 'useAncient' && u.move.by !== this.seat.uid) {
      const ancient = getPlayerState(before, u.move.by).ancient;
      if (ancient) this.toRead.push(theirAncientPopup(before, this.seat, u.move.by, ancient.defId, u.move.action.target));
    }
    // The stack is empty: what each card did, and their ritual after them, in a window with OK. A
    // game that ended with it shows its result instead. One card alone says what it did on the board, and raises
    // no ritual: a stack ritual takes two cards or more.
    if (u.move !== null && before.stack.length > 0 && before.stackHistoryPlays.length >= 2 && u.state.stack.length === 0 && !u.state.winner && !u.state.aborted) {
      const log = u.events.flatMap(e => (e.k === 'log' ? e.lines : []));
      this.toRead.push(stackResultPopup(before, u.state, this.seat, said, log));
    } else if (said.length > 0) {
      this.unshownPopup = said.join('\n');
    }
    // What it means for this player that the other one may strike now.
    if (!before.finalBlow && this.theyMayStrike(u.state)) this.toRead.push(theirFinalBlowPopup(u.state, this.seat));
    if (this.toRead.length !== waiting) this.haltOrGoOn();
    if (u.noContest) this.noContest = u.noContest.why || 'No contest';
    const stop = this.phaseBreakpoint;
    if (stop !== null && u.state.phase === stop && this.gameState.phase !== stop && u.state.currentTurn === this.seat.uid) {
      this.breakpointHitPhase = stop;
      this.turnPopupVisible = false;
      this.haltOrGoOn();
    }
    if (this.matchOver(u.state)) this.stopForMatchEnd();
    const show = this.fx.change({ before, after: u.state, move: u.move, events: u.events });
    this.setState();
    show();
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
   */
  private stopForMatchEnd(): void {
    if (this.tickId !== null) clearInterval(this.tickId);
    this.tickId = null;
    this.clock.clearAllTimeouts();
    this.turnPopupTimerId = null;
    this.turnPopupVisible = false;
    this.ritualPopupTimerId = null;
    this.discardModalScheduled = false;
    // Every panel closes; renderGame draws none of the state's prompts either.
    this.opened = null;
    this.moreOpen = false;
    this.raiseHand(false);
    this.breakpointHitPhase = null;
    this.gamePaused = false;
    this.question = null;
    this.sheet = null;
    this.gestures.cancel();
  }

  /**
   * The player's move. Against Willow it is made at once: true when it was accepted. Online it is
   * sent, and comes back as a notification (submit).
   */
  private act(action: GameAction): boolean {
    if (!this.local) {
      this.leaveMessage();
      void this.submit(action);
      return true;
    }
    const r = this.local.actNow(action);
    if (!r.ok) this.refusal = r.reason;
    return r.ok;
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
    this.rest = { until: 0, card: null };
    if (this.destroyed) return false;
    // Redraw first: a render clears whatever is appended to the screen. Nothing to
    // tell once the match is over: its result is the answer.
    this.render();
    if (!this.matchOver(this.gameState)) this.showNoticeToast(refusalText(result.reason, this.seat.opponent));
    return false;
  }

  /** What the rules are asked with: is this move allowed now? (game/legal.ts) */
  private rules(): LegalCtx {
    return { now: this.ctl.now(), online: this.seat.online };
  }

  /** Whether the rules let the player make any move of this kind now. */
  private can(t: ActionType): boolean {
    return canDo(this.ctl.state, this.seat.uid, t, this.rules());
  }

  /** The player chose in a dialog what the game doesn't allow any more. Drawn first: a drawing takes the message away. */
  private tooLate(): void {
    this.render();
    this.showNoticeToast('Too late: the game had already moved on.');
  }

  /** A move by the player's own hand: one that the game refuses says why. Online `submit` says it, when the answer comes. */
  private tryMove(action: GameAction): void {
    if (!this.act(action)) this.showNoticeToast(refusalText(this.refusal, this.seat.opponent));
  }

  /** Undo over the ritual zone: its cards go back where they came from, in their order. */
  private undoRitual(): void {
    for (const { id } of getPlayerState(this.gameState, this.seat.uid).ritualZone) {
      if (!this.act({ t: 'ritualRemove', cardId: id })) {
        this.showNoticeToast(refusalText(this.refusal, this.seat.opponent));
        return;
      }
    }
  }

  /** A choice that a window asks for. Refused, the window is drawn as it is now. */
  private actOrDraw(action: GameAction): void {
    if (!this.act(action)) this.render();
  }

  /** Where a move of the player's would lead, or null when the rules refuse it. `passed`: once both have passed in the window it opens. */
  private whatIf(action: GameAction, passed = false): GameState | null {
    const next = attempt(this.ctl.state, this.seat.uid, action, this.rules());
    return next && passed ? projectWindow(next, this.rules()) : next;
  }

  /** Whether the player's turn can't end now without losing them the game: they have no landscape in play. */
  private needsLandscape(): boolean {
    const end = this.whatIf({ t: 'endTurn' }, true);
    // The other player may be the one without: then the turn's end wins.
    return end?.endReason === 'noLandscapes' && end.winner !== this.seat.uid;
  }

  /**
   * The turn goes on with `action`, or ends. When its end would lose the game for want of a landscape,
   * the player is asked first, and early enough: the way into the end phase is the last chance to play one.
   */
  private goOn(action: GameAction): void {
    if (this.isHalted()) return;
    // Where it leads when the other player only passes.
    const next = this.whatIf(action, true);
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

  /**
   * Against Willow the game passes for the player, who has nothing to do in a window that they saw. The first time
   * on this device a window says so instead, and the game passes once they have read it.
   */
  private passFor(pass: () => void): void {
    if (readAutoPass().explained === false) {
      this.toRead.push(AUTO_PASS_TOLD);
      this.haltOrGoOn();
      this.render();
      return;
    }
    this.late.hold();
    pass();
    this.late.release(this.destroyed ? 0 : LATE_PRESS_MS);
  }

  /** Online: send `actions` one after another; stop at the first one refused (submit says why). */
  private async submitInOrder(actions: readonly GameAction[]): Promise<void> {
    for (const action of actions) {
      if (!(await this.submit(action))) return;
    }
  }

  // ── The time ───────────────────────────────────────────────────────────────

  /** Whose time runs, and how much is left (board/clocks.ts). Again and again, as it goes by. */
  private updateTimerDisplay(): void {
    const gs = this.gameState;
    const timed = !this.matchOver(gs) && !this.isHalted() && !this.passing;
    const deadline = (timed && (this.driver ? this.driver.countdown : gs.deadline)) || null;
    const ropeBurns = showTime(this.container, { gs, seat: this.seat, now: this.ctl.now(), deadline });
    // While the other player answers it only stops: it is the same rope that goes on afterwards.
    if (ropeBurns === null) return;
    if (ropeBurns && !this.ropeBurns) this.fx.rope();
    this.ropeBurns = ropeBurns;
  }

  // ── FINAL BLOW ───────────────────────────────────────────────────────────
  //
  // A player who hits zero may get a final-blow window (`state.finalBlow`, see
  // game/finalBlow.ts): on its empty stack only the striker acts, and they keep
  // priority after each blow until they pass, and have it back after an answer. The engine opens, gates and
  // decides windows; the screen draws the striker's popup and plays its choice.

  /** The viewer may strike and a pass would lose, as the last card on the stack is not theirs: with nothing there yet, or once the other player has answered. The popup's moment. */
  private strikesOrLoses(gs: GameState): boolean {
    return finalBlowStriker(gs) === this.seat.uid && gs.priorityPlayer === this.seat.uid
      && gs.stack.at(-1)?.playerId !== this.seat.uid && !this.matchOver(gs);
  }

  /**
   * U1 "Final blow": the player plays finalBlowPlan's moves in order, the
   * harvests and then each cast at the opponent, and stops at the first one
   * refused. Online each goes out once the one before has come back.
   */
  private strikeFinalBlow(): void {
    const gs = this.ctl.state;
    if (this.isHalted() || this.strikeInFlight || !this.strikesOrLoses(gs)) return;
    const plan = finalBlowPlan(gs, this.seat.uid);
    if (!plan) return;
    if (this.seat.online) {
      this.strikeInFlight = true;
      void this.submitInOrder(plan.actions).finally(() => { this.strikeInFlight = false; });
      return;
    }
    if (!plan.actions.every(action => this.act(action))) this.showNoticeToast('That final blow is not possible any more.');
  }

  /** U1 "Accept defeat": the striker's pass without a card of theirs on top, which declines. */
  private declineFinalBlow(): void {
    if (this.isHalted() || !this.strikesOrLoses(this.ctl.state)) return;
    this.act({ t: 'passPriority' });
  }

  // ── Rendering ───────────────────────────────────────────────────────────────

  private render(): void {
    this.container.classList.toggle('is-still', !fxSettings().motion);
    if (this.gamePhase === 'ancient-selection') {
      this.renderAncientSelection();
      return;
    }
    this.sky?.dispose();
    this.sky = null;
    this.renderGame();
  }

  /** How strong Willow plays, to choose until the game begins (match/local/willowLevel.ts). */
  private levelHtml(): string {
    const level = this.local?.level;
    if (!level) return '';
    const one = (is: WillowLevel, name: string): string => `<button type="button" id="btn-level-${is}" aria-pressed="${level === is}">${name}</button>`;
    return `<div class="willow-level" role="group" aria-label="How strong Willow plays"><span aria-hidden="true">Willow</span>${one('normal', 'Normal')}${one('strong', 'Strong')}</div>`;
  }

  private chooseLevel(level: WillowLevel): void {
    if (!this.local?.level) return;
    this.local.level = level;
    writeWillowLevel(level);
    this.render();
    this.container.querySelector<HTMLElement>(`#btn-level-${level}`)?.focus({ preventScroll: true });
  }

  private renderAncientSelection(): void {
    const ancientCards = ANCIENTS.map(defId => {
      const def = CARD_DEFS[defId];
      if (!def) return '';
      const imgTag = def.imageUrl
        ? `<img src="${def.imageUrl}" alt="${def.name}" onerror="this.style.display='none'" />`
        : '';
      return `
        <div class="ancient-select-card" data-id="${defId}">
          <div class="ancient-select-img">${imgTag}<span class="ancient-select-sign">${icon('ancient')}</span></div>
          <div class="ancient-select-name">${def.name}</div>
          <div class="ancient-select-desc">${def.description}</div>
        </div>
      `;
    }).join('');

    const ps = getPlayerState(this.gameState, this.seat.uid);
    const sheetView = this.sheetView(this.gameState);
    // In a small window the picker scrolls: it keeps its place when it is drawn again.
    const top = this.container.querySelector('.ancient-selection-screen')?.scrollTop ?? 0;
    this.container.innerHTML = `
      <div class="ancient-selection-screen${this.seat.online ? ' is-online' : ''}">
        <div class="ancient-selection-header">
          <h1 class="ancient-selection-title">${icon('ancient', { size: 32 })} CHOOSE YOUR ANCIENT ${icon('ancient', { size: 32 })}</h1>
          ${this.seat.online && ps.ancient ? `<p class="ancient-selection-subtitle">Waiting for ${esc(this.seat.opponent)} to choose…</p>` : ''}
          ${this.levelHtml()}
          <button type="button" id="btn-picker-back" class="ancient-selection-back">${this.seat.online ? '← Leave match' : '← Back'}</button>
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
    const picker = this.container.querySelector<HTMLElement>('.ancient-selection-screen')!;
    framePicker(picker);
    picker.scrollTop = top;
    this.sky ??= new NightSky();
    this.sky.show(this.container, fxSettings().motion);
    this.attachSheetListeners();
    this.attachQuestionListeners();
  }

  /**
   * The picker's way back. Against Willow nothing is lost: straight back to where the game was
   * started from. Online it leaves a match that goes on without the player, so it asks first.
   */
  private leavePicker(): void {
    if (!this.seat.online) {
      this.onNav('lobby');
      return;
    }
    const picked = !!getPlayerState(this.gameState, this.seat.uid).ancient;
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

  /** A setting of the sounds or the animations, which can be heard or seen at once. */
  private fxSetting(change: () => void): void {
    change();
    this.fx.settingsChanged();
    this.render();
  }

  /** Concede: the settings close and the game ends as the player's loss. */
  private askConcede(): void {
    this.ask({
      title: 'Concede this game?',
      sign: 'flag',
      body: this.placement ? "This placement game won't count." : 'This will count as a loss.',
      confirm: 'Concede',
      onConfirm: () => {
        if (this.matchOver(this.gameState)) return;
        this.opened = null;
        if (!this.act({ t: 'concede' })) this.render();
      },
    });
  }

  private askLastBreath(): void {
    const next = this.whatIf({ t: 'lastBreath' });
    const without = next !== null && losesLandless(next, this.seat.uid);
    this.ask({
      title: 'Last Breath',
      sign: 'skull',
      body: 'Your whole yard is exiled and your WP become 1. For the rest of this turn nothing deals damage, to you or to the other player. '
        + `What you pay still counts: at 0 WP you lose.${without ? ` And you have no landscape in play. ${NO_LANDSCAPE}` : ''}`,
      confirm: 'Last Breath',
      onConfirm: () => this.tryMove({ t: 'lastBreath' }),
    });
  }

  // ── The card action sheet (ui/CardActionSheet.ts) ──────────────────────────

  /** A card the player sees: either's in play, in the ritual zone, as the Ancient, on the stack or in the yard, and their own in the hand. Null otherwise. */
  private boardCard(gs: GameState, cardId: string): SeenCard | null {
    const me = getPlayerState(gs, this.seat.uid);
    for (const ps of [me, getOpponentState(gs, this.seat.uid)]) {
      const mine = ps === me;
      for (const [zone, cards] of [
        ['ancient', ps.ancient ? [ps.ancient] : []], ['battlefield', ps.battlefield], ['ritual', ps.ritualZone], ['stack', ps.limbo], ['yard', ps.yard],
        ['hand', mine ? ps.hand : []],
      ] as const) {
        const card = cards.find(c => c.id === cardId);
        if (card) return { card, mine, zone };
      }
    }
    return null;
  }

  /**
   * Open a card's sheet: a long press, or a tap on a card without a tap action; or the mouse's right-click,
   * which opens it with the card's details, and whose button leaves no press behind that the sheet must
   * ignore (SHEET_GUARD_MS is for the second tap of a finger's double tap).
   */
  private openSheet(cardId: string, mouse = false): void {
    const gs = this.gameState;
    if (this.destroyed || this.matchOver(gs) || this.question) return;
    const seen = this.boardCard(gs, cardId);
    if (!seen) return;
    this.sheet = { cardId, onBoard: isOnBoard(seen), details: mouse, openedAt: this.clock.now() - (mouse ? SHEET_GUARD_MS : 0) };
    this.render();
  }

  /**
   * A finger's tap on a card. Where it has nothing else to do, it opens the card's sheet: a finger has no pointer to rest
   * on a card and read it. On a phone held upright a tap on the hand, tucked in, only brings it up.
   */
  private tapCard(cardId: string): boolean {
    const where = this.boardCard(this.gameState, cardId);
    if (where && this.gamePhase === 'playing' && this.onPhone) {
      const hand = where.zone === 'hand';
      if (this.putAway(hand)) return true;
      if (hand && this.tucksHand && !this.handUp) {
        this.raiseHand(true);
        return true;
      }
    }
    if (!where || this.tapDoes(where)) return false;
    this.openSheet(cardId);
    return true;
  }

  /** Whether a tap on this card is a move, or picks one: a card of the hand is played, and in a fight the beings attack and block. The player's own yard has buttons on its cards. */
  private tapDoes({ card, mine, zone }: SeenCard): boolean {
    const gs = this.gameState;
    if (this.gamePhase !== 'playing') return false; // the hand, while the Ancient is chosen
    if (zone === 'hand' || (zone === 'yard' && mine)) return true;
    if (gs.phase !== 'combat' || !isOnBoard({ card, mine, zone }) || !isBeing(card)) return false;
    const myTurn = gs.currentTurn === this.seat.uid;
    return mine ? zone === 'battlefield' && gs.combatStep === (myTurn ? 'attackers' : 'blocks') : this.pickedBlocker() !== null;
  }

  // ── What a phone's board has open: the hand, and the list behind the round button ──────────

  /** The board on the screen is a phone's (board/phoneBoard.ts). */
  private get onPhone(): boolean {
    return this.container.classList.contains('phone');
  }

  /** Its hand is tucked in at the foot until it is wanted: a phone held upright. Sideways it lies there whole. */
  private get tucksHand(): boolean {
    return this.onPhone && this.sideways?.matches !== true;
  }

  private get handUp(): boolean {
    return this.container.classList.contains('hand-up');
  }

  /** The hand comes up whole from the foot of a phone's board, or is tucked in again: by a tap, or drawn there. The styles move it: nothing is drawn anew. */
  private raiseHand(up: boolean): void {
    const cards = getPlayerState(this.gameState, this.seat.uid).hand.length;
    this.container.classList.toggle('hand-up', up && this.tucksHand && cards > 0);
  }

  /** The mouse brings it up while it is on it. (A finger taps it: tapCard, click.) */
  private hoverHand(e: PointerEvent): void {
    const on = e.target as Element;
    if (e.pointerType === 'mouse' && this.onPhone && !on.closest('.overlay')) this.raiseHand(on.closest('#hand-area') !== null);
  }

  /** Closes the list, and tucks the hand in unless it is what was pressed (`hand`). True: one of them was open. */
  private putAway(hand = false): boolean {
    const open = this.moreOpen || (this.handUp && !hand);
    if (!hand) this.raiseHand(false);
    if (this.moreOpen) this.openMore(false);
    return open;
  }

  /** The list behind the round button opens or closes. The board is drawn anew: the keyboard stays on the button. */
  private openMore(open: boolean): void {
    const had = this.container.querySelector('.more')?.contains(document.activeElement);
    this.moreOpen = open;
    this.render();
    if (had) this.container.querySelector<HTMLElement>('#btn-more')?.focus({ preventScroll: true });
  }

  /** The open sheet as it is now, or null (and closed) when its card has left the board. */
  private sheetView(gs: GameState): SheetView | null {
    if (!this.sheet) return null;
    const where = this.boardCard(gs, this.sheet.cardId);
    if (!where || (this.sheet.onBoard && !isOnBoard(where))) {
      this.sheet = null;
      return null;
    }
    const actions: GameAction[] = where.mine
      ? legalActionsForCard(gs, this.seat.uid, where.card.id, this.rules()).map(e => e.action)
      : [];
    // The player's own Ancient always offers Use Ancient, the only way to use it: where the rules don't allow it now,
    // pressing it says why (useAncientFlow).
    if (where.mine && where.zone === 'ancient' && !actions.some(a => a.t === 'useAncient')) actions.push({ t: 'useAncient' });
    const items = sheetItems(actions);
    items.unshift(...this.playItems(gs, where));
    // With nothing to do with it but play it, read it, or discard it with two more, the details at once. They stay: the
    // card may come into play while it is read.
    if (items.every(({ id }) => READS.has(id))) this.sheet = { ...this.sheet, details: true };
    const whose = where.mine ? getPlayerState(gs, this.seat.uid) : getOpponentState(gs, this.seat.uid);
    // What the next Grow costs, too: on the stack and in the yard it is what the card says.
    const price = isOnBoard(where) ? priceOf(whose, where.card).cost : CARD_DEFS[where.card.defId]?.cost ?? 0;
    return { card: where.card, mine: where.mine, price, items, details: this.sheet.details };
  }

  /**
   * The first items of the box of a card that can be played: any card of the hand, and a spell that lies in the player's
   * ritual zone. A Cancel has one for each card on the stack: first the one that a click takes, then from the top down.
   */
  private playItems(gs: GameState, { card, mine, zone }: SeenCard): SheetItem[] {
    const spell = CARD_DEFS[card.defId]?.type === 'spell';
    if (!mine || this.gamePhase !== 'playing' || !(zone === 'hand' || (zone === 'ritual' && spell))) return [];
    const play = (label: string, at?: string): SheetItem => ({ id: 'play', icon: 'play', label, at });
    if (zone === 'ritual') return [play('Take it back and cast it')];
    if (card.defId !== 'cancel' || gs.stack.length === 0 || gs.finalBlow) return [play(spell ? 'Cast it' : 'Play it')];
    const items = gs.stack.map((e, i) => play(`Cast it on ${ownedCard(this.seat, e.playerId, e.cardDefId)}${gs.stack.length > 1 ? ` (${i + 1})` : ''}`, e.id)).reverse();
    const first = toCancel(gs, this.seat.uid)?.id;
    return [...items.filter(({ at }) => at === first), ...items.filter(({ at }) => at !== first)];
  }

  private attachSheetListeners(): void {
    const sheet = this.sheet;
    if (!sheet) return;
    attachSheet(this.container, () => this.clock.now(), sheet.openedAt,
      (item, at) => this.chooseSheetItem(item, at), () => this.closeSheet());
    this.container.querySelector<HTMLElement>('#card-sheet .card-sheet')?.focus();
  }

  private closeSheet(): void {
    this.sheet = null;
    this.container.querySelector('#card-sheet')?.remove();
  }

  /**
   * An item of the sheet runs the same code as the mouse's way to the same move: the drop on the
   * ritual zone, the click on a being, the button at the hand. The
   * sheet closes first, without a render, so that a dialog the item opens (Smoldering Volcano's
   * targets, the three cards to discard) stays. `at`: the card on the stack that the item names.
   */
  private chooseSheetItem(item: SheetItemId, at?: string): void {
    const sheet = this.sheet;
    if (!sheet) return;
    if (item === 'details') {
      this.sheet = { ...sheet, details: true };
      this.render();
      return;
    }
    this.closeSheet();
    switch (item) {
      case 'play': void this.playFrom(sheet.cardId, at); break;
      case 'use-ancient': this.useAncientFlow(); break;
      case 'exile-cancel': this.tryMove({ t: 'exileCancel', cardId: sheet.cardId }); break;
      case 'discard-three': this.dialogs.discardThree([sheet.cardId]); break;
      case 'sacrifice-landscape': this.sacrificeLandscapeFlow(sheet.cardId); break;
      case 'ritual-add':
        this.raiseHand(false); // what comes next, a being or the gold button, is on the board under it
        this.tryMove({ t: 'ritualAdd', cardId: sheet.cardId });
        break;
      case 'ritual-remove': this.returnFromRitual(sheet.cardId); break;
      case 'ritual-draw': this.giveUpFlow({ t: 'ritualDraw' }); break;
      case 'attack':
      case 'no-attack': this.clickMyBeing(sheet.cardId); break;
      case 'no-block': this.tryMove({ t: 'withdrawBlockers', cardIds: [sheet.cardId] }); break;
    }
  }

  /**
   * Use the Ancient (its sheet's Use Ancient). When the rules don't allow it now, the
   * player is told why. Smoldering Volcano asks for its target, the Cavern of the See whether to look;
   * any other is used at once.
   */
  private useAncientFlow(): void {
    const gs = this.ctl.state;
    const use: GameAction = { t: 'useAncient' };
    if (!this.can('useAncient')) {
      const why = whyIllegal(gs, this.seat.uid, use, this.rules());
      if (why !== null) this.showNoticeToast(refusalText(why, this.seat.opponent));
      return;
    }
    switch (getPlayerState(gs, this.seat.uid).ancient?.defId) {
      case 'smoldering_volcano': this.dialogs.volcano(); break;
      case 'cavern_of_the_see': this.askCavern(); break;
      default: this.tryMove(use);
    }
  }

  /** The Cavern of the See shows the other hand. So the question comes before the look, and the choice of a card after it (dialogs.reopen). */
  private askCavern(): void {
    const name = this.seat.opponent;
    const empty = getOpponentState(this.ctl.state, this.seat.uid).hand.length === 0;
    this.ask({
      title: 'Use Cavern of the See?',
      sign: 'search',
      body: empty
        ? `${name} has no cards in hand, so it would do nothing.`
        : `You see ${name}'s hand and choose one card, which goes back into their deck. They draw one for it. Once you have looked, you have to choose.`,
      confirm: empty ? 'Use it anyway' : 'Look',
      onConfirm: () => this.tryMove({ t: 'useAncient' }),
    });
  }

  /** Sacrifice a landscape for 1 WP (an item of the card's box). */
  private sacrificeLandscapeFlow(cardId: string): void {
    const card = getPlayerState(this.gameState, this.seat.uid).battlefield.find(c => c.id === cardId);
    if (!card || !isLandscape(card)) return;
    this.giveUpFlow({ t: 'sacrificeLandscape', cardId });
  }

  /** A move that can take landscapes out of play. When it takes the last one, and the turn's end would then lose the game, only after a question; but not in a final blow, which ends the game. */
  private giveUpFlow(action: GameAction): void {
    const { uid } = this.seat;
    const next = this.whatIf(action);
    if (!next || next.winner || finalBlowStriker(next) !== null || losesLandless(this.ctl.state, uid) || !losesLandless(next, uid)) {
      this.tryMove(action);
      return;
    }
    this.ask({ title: 'Give up your last landscape?', body: NO_LANDSCAPE, confirm: 'Give it up', onConfirm: () => this.tryMove(action) });
  }

  /** Take a card back from the ritual zone (an item of the card's box). */
  private returnFromRitual(cardId: string): void {
    this.tryMove({ t: 'ritualRemove', cardId });
  }

  private renderGame(): void {
    // A question asked on the picker is about the picker: the board has replaced it.
    if (this.question?.picker) this.question = null;
    const gs = this.gameState;
    const over = this.matchOver(gs);
    // The card action sheet, with what its card allows now (it is drawn afresh with the board).
    const sheetView = over ? null : this.sheetView(gs);
    const wide = this.wide?.matches ?? false;
    const phone = !(this.small?.matches ?? true);
    this.container.classList.toggle('wide', wide);
    this.container.classList.toggle('phone', phone);
    this.container.classList.toggle('has-slate', this.slate !== null);
    if (!phone) this.moreOpen = false;
    this.raiseHand(this.handUp); // on another board, or with its last card gone, it goes down
    this.passing = !over && gs !== this.stuckAt && goesBy(gs, this.seat.uid, this.rules());
    const cancelling = this.aimedCancel(gs, wide && !over);
    Object.assign(this.container.dataset, boardData(gs, this.seat.uid, this.passing));
    const view = boardView(gs, {
      seat: this.seat, wide, phone, sideways: phone && this.sideways?.matches === true, over, handOrder: this.handOrder, selected: this.selectedCard, cancelling, cardBacks: this.cardBacks,
      early: this.earlyCard(), lastUse: this.lastUse(), stop: this.phaseBreakpoint, logOpen: this.logOpen, moreOpen: this.moreOpen, told: this.told, ritualTips: ritualTipsOn(), passing: this.passing,
      slate: this.slate !== null,
      can: t => this.can(t),
      needsLandscape: () => this.needsLandscape(),
      yardLit: () => !over && (this.can('study') || this.can('cultivate')),
      plays: () => legalOf(gs, this.seat.uid, 'playCard', this.rules()).map(a => a.cardId),
    });
    const html = `
      ${wide ? wideBoard(view) : phone ? phoneBoard(view) : smallBoard(view)}
      ${over ? this.ending(gs) : this.windows(gs, !wide && !phone)}
      ${sheetView ? sheetHtml(sheetView) : ''}
      ${!over && this.question ? questionHtml(this.question) : ''}
    `;
    // With nothing new to show, the board stays as it is: the card under the pointer, the place in the log,
    // a note. A dialog over it is something to take away (reopen puts those back that have to stay).
    if (html !== this.drawn.html || this.boardParts() !== this.drawn.parts) this.drawBoard(html, over);
    const message = this.shownMessage();
    if (message !== this.inView?.message) this.inView = message === undefined ? null : { message, at: this.clock.now() };
    this.rulesTab.update();
    // A tooltip whose element is drawn away goes with it.
    this.tips.check();
    this.readAloud();

    this.showBlocks();
    this.updateTimerDisplay();
    this.watchPass();
    if (!over) this.dialogs.reopen();
    this.scheduleDiscardModal();
  }

  /**
   * A window that is drawn as one that goes by has no button, no countdown and online no Space key either. But its pass
   * is made elsewhere, and may be refused or never sent. So a window that stays is drawn as the player's own after a
   * moment, and before half of the time left to answer it is over. While the game stands still nothing goes by.
   */
  private watchPass(): void {
    const gs = this.gameState;
    const watched = this.passing && !this.isHalted();
    if (watched && this.goingBy?.gs === gs) return;
    this.clock.clearLater(this.goingBy?.timer ?? null);
    this.goingBy = null;
    if (!watched) return;
    const left = this.seat.online && gs.deadline ? gs.deadline.at - this.ctl.now() : Infinity;
    this.goingBy = { gs, timer: this.clock.later(() => {
      this.stuckAt = gs;
      this.render();
    }, Math.max(0, Math.min(PASS_OVERDUE_MS, left / 2))) };
  }

  /**
   * The Cancel aimed at the stack, as the board shows it: what its other use costs, when the rules allow that now. It
   * is aimed no longer once it has left the hand, the stack is empty, or the board is not the wide one any more.
   */
  private aimedCancel(gs: GameState, wide: boolean): Table['cancelling'] {
    if (this.cancelling === null) return null;
    const { cardId, held } = this.cancelling;
    const me = getPlayerState(gs, this.seat.uid);
    if (!wide || gs.stack.length === 0 || this.selectedCard !== cardId || !me.hand.some(c => c.id === cardId)) {
      if (this.selectedCard === cardId) this.selectedCard = null;
      this.cancelling = null;
      return null;
    }
    if (held || !legalOf(gs, this.seat.uid, 'exileCancel', this.rules()).some(a => a.cardId === cardId)) return { held, exile: null };
    const { cost, have } = priceOf(me, me.hand.find(c => c.id === cardId)!);
    return { held, exile: { cost, all: cost >= have, price: exilePrice(me, cardId) } };
  }

  /** Each blocker in front of its attacker, and the line between them. */
  private showBlocks(): void {
    standBlockers(this.container, this.gameState, this.seat.uid);
    this.blockLines.show(this.gameState, this.seat.uid, this.selectedCard);
  }

  /**
   * A window that comes by itself leaves the keyboard where it is: the player may be writing in the chat. So a screen
   * reader hears it from a place of its own, which stays through every drawing: the words of the one on top.
   */
  private readAloud(): void {
    const top = [...this.container.querySelectorAll('[data-aloud]')].at(-1);
    const lines = [...(top?.querySelectorAll(ALOUD) ?? [])].map(line => line.textContent!.replace(/\s+/g, ' ').trim());
    const words = lines.join('\n');
    if (words === this.aloud) return;
    this.aloud = words;
    this.clock.clearLater(this.aloudTimerId);
    const write = (): void => this.announcer.replaceChildren(...lines.map(line => el('p', null, line)));
    // The first drawing is made before the screen is on the page. Once the match is over, nothing is scheduled any more.
    if (this.announcer.isConnected || this.matchOver(this.gameState)) write();
    else this.aloudTimerId = this.clock.later(write, ALOUD_AFTER_MS);
  }

  /** The parts of the board on the screen now: a dialog laid over it is one more, a question that was answered one less. */
  private boardParts(): number {
    return [...this.container.children].filter(part => !part.matches(PASSING)).length;
  }

  /** The small board's field scrolls when both sides don't fit (style.css): it keeps its place through every drawing. */
  private placeField(): void {
    const field = this.container.querySelector('.game-area');
    if (field) field.scrollTop = this.fieldAt ?? field.scrollHeight;
  }

  /** Where the keyboard is in the window that the player has opened, which stays there while the game goes on behind it: as a selector, or ''. */
  private keysAt(): string {
    const at = document.activeElement;
    const own = this.ownWindow();
    if (!(at instanceof HTMLElement) || !own?.contains(at)) return '';
    return at.id ? `#${at.id}` : at.dataset.yardCard ? `.yard-press[data-yard-card="${at.dataset.yardCard}"]` : `#${own.id} > .dialog`;
  }

  /** The window that the player has opened, and how far it is scrolled. */
  private readingAt(): { own: string | undefined; at: number } {
    const own = this.ownWindow();
    return { own: own?.id, at: own?.querySelector('.dialog-body')?.scrollTop ?? 0 };
  }

  /**
   * The window that the player has opened stays at what is being read. The log counts from its newest line (dialogs.css:
   * 0 or less): what has come since lies under what is read, and at the newest line it goes with the new ones.
   */
  private readOn(was: { own: string | undefined; at: number }): void {
    const lines = this.gameState.log.length;
    const own = this.ownWindow();
    const body = own?.querySelector('.dialog-body');
    if (body && was.at !== 0 && own?.id === was.own) {
      const more = lines > this.logged ? [...body.querySelectorAll<HTMLElement>('.game-log-entry')].slice(this.logged - lines) : [];
      body.scrollTop = was.at - more.reduce((sum, line) => sum + line.offsetHeight, 0);
    }
    this.logged = lines;
  }

  private drawBoard(html: string, over: boolean): void {
    const toast = over ? null : this.container.querySelector('#ritual-toast');
    const reading = this.readingAt();
    const keysAt = this.keysAt();
    // All but the Rules tab, which keeps what is typed in its search and where the keyboard is, and the place that is read out.
    const stay: readonly Node[] = [this.rulesTab.element, this.announcer];
    const board = document.createElement('template');
    board.innerHTML = html;
    for (const node of [...this.container.childNodes]) if (!stay.includes(node)) node.remove();
    this.container.prepend(board.content);
    for (const node of stay) if (node.parentNode !== this.container) this.container.append(node);
    // The top bar of a board without the side tab has its button, before the book: the bar is drawn anew, the button is kept.
    if (this.side) this.container.querySelector('.game-info-bar #btn-rules')?.before(this.side.barButton);
    // What lies in the ritual zone too: it is in the new zone before anything is painted, with all that is written on it.
    if (this.slate) this.container.querySelector('#ritual-zone')?.prepend(this.slate.el);
    this.drawn = { html, parts: this.boardParts() };
    this.fx.redrawn();
    if (keysAt) this.container.querySelector<HTMLElement>(keysAt)?.focus({ preventScroll: true });
    this.readOn(reading);

    // A ritual's toast has its own time, whatever is drawn meanwhile.
    if (toast) {
      toast.classList.add('ritual-toast-stays');
      this.container.append(toast);
    }
    const log = this.container.querySelector('#game-log');
    if (log) log.scrollTop = log.scrollHeight;
    this.placeField();
    this.slate?.moved();

    this.attachSheetListeners();
    this.attachQuestionListeners();
    // Over the board, never over the picker or the result, which a phone held upright shows well.
    if (!over) this.rotateHint.attachTo(this.container);
  }

  /** The match is over: its result, and nothing over it. A no contest can come after the ending move, and takes the result's place. */
  private ending(gs: GameState): string {
    return gs.winner && this.noContest === null ? resultPopup(gs, this.seat, this.placement) : noContestPopup(this.noContest ?? 'The game ended before it started.');
  }

  /** The windows over the board: what goes on, what the state asks of the player, and what they have opened. The later one lies over the earlier. Only the small board (`small`) has the stack and the ritual zone in windows: the others have a place for them. */
  private windows(gs: GameState, small: boolean): string {
    const { seat } = this;
    const message = this.shownMessage();
    return [
      seat.online && message,
      small && stackPopup(gs, seat, this.earlyCard()?.name, this.lastUse()),
      this.opened === 'yard' && yardPopup(gs, seat, 'mine', yardCasts(gs, seat.uid, this.rules())),
      this.opened === 'their-yard' && yardPopup(gs, seat, 'opp'),
      gs.pendingRitualTarget?.uid === seat.uid && ritualTargetPopup(gs, seat, this.dialogs.toDamage()),
      this.choosesAncient() && newAncientPopup(gs, seat), // the game takes it before a ritual's target
      gs.pendingDamageChoice && gs.currentTurn === seat.uid && damageChoicePopup(gs),
      this.strikesOrLoses(gs) && finalBlowPopup(gs, seat),
      this.opened === 'rituals' && ritualsPopup(t => this.can(t)),
      this.turnPopupVisible && turnPopup(gs.currentTurn === seat.uid, seat),
      this.gamePaused && pausePopup(),
      this.opened === 'settings' && settingsPopup(seat.online, this.gamePaused, ritualTipsOn(), this.placement, readAutoPass().on, fxSettings()),
      this.opened === 'stop' && stopPopup(this.phaseBreakpoint),
      this.opened === 'log' && logPopup(gs, seat),
      this.breakpointHitPhase && stoppedPopup(this.breakpointHitPhase),
      // What happened, over everything else until its OK. Online it stands aside, under every other window.
      !seat.online && message,
    ].filter(Boolean).join('');
  }

  // ── Clicks ──────────────────────────────────────────────────────────────────
  //
  // The listeners are on the container and stay there through every drawing. Not in here: the dialogs
  // (board/dialogs.ts), the question and the card's sheet (ui/CardActionSheet.ts) listen for themselves.

  /** What each button does, by its id. A window that a click beside it closes is in here with the id of its overlay. */
  private readonly does: Readonly<Partial<Record<string, () => void>>> = {
    'btn-back-lobby': () => this.onNav('lobby'),
    'btn-told-ok': () => this.dismissTold(),
    'btn-settings-ritual-tips': () => {
      setRitualTips(!ritualTipsOn());
      this.tips.hide();
      this.render();
    },
    'btn-settings-autopass': () => {
      writeAutoPass({ on: !readAutoPass().on, explained: true });
      this.driver?.next();
      this.render();
    },
    'btn-settings-sound': () => this.fxSetting(() => setSound(!fxSettings().sound)),
    'btn-settings-volume': () => this.fxSetting(nextVolume),
    'btn-settings-motion': () => this.fxSetting(() => setMotion(!fxSettings().motion)),
    'btn-picker-back': () => this.leavePicker(),
    'btn-level-normal': () => this.chooseLevel('normal'),
    'btn-level-strong': () => this.chooseLevel('strong'),

    // Windows
    'btn-my-yard': () => {
      this.open('yard');
      // The keyboard goes on from the first card that can be used.
      this.container.querySelector<HTMLElement>('.card.can-play > .yard-press')?.focus({ preventScroll: true });
    },
    'btn-opp-yard': () => this.open('their-yard'),
    'my-deck': () => this.tell('my-deck'),
    'opp-deck': () => this.tell('opp-deck'),
    'btn-rituals': () => this.open('rituals'),
    'btn-settings': () => this.open('settings'),
    'btn-rules': () => this.rulesTab.toggle(false),
    'btn-chats': () => this.side?.toggle(false),
    'btn-pause-settings': () => this.open('settings'),
    'btn-stop-auto': () => this.open('stop'),
    ...Object.fromEntries(CLOSES.map(id => [id, () => this.open(null)])),
    'btn-turn-popup-okay': () => this.dismissTurnPopup(),
    'btn-turn-popup-yield': () => {
      this.phaseBreakpoint = 'play1';
      this.dismissTurnPopup();
    },

    // The settings, the pause and the phase stop
    'btn-settings-lobby': () => this.onNav('lobby'),
    'btn-settings-concede': () => this.askConcede(),
    'btn-settings-pause': () => this.pause(!this.gamePaused),
    'btn-pause-resume': () => this.pause(false),
    'btn-settings-bug': () => {
      this.open(null);
      this.dialogs.bug();
    },
    'btn-bp-clear': () => this.stopAt(null),
    'btn-bp-hit-continue': () => this.leaveStop(),
    'btn-bp-hit-clear': () => {
      this.phaseBreakpoint = null;
      this.leaveStop();
    },

    // Moves
    'btn-next-phase': () => this.goOn({ t: 'advancePhase' }),
    'btn-end-turn': () => this.goOn({ t: 'endTurn' }),
    'btn-pass-priority': () => this.handlePassPriority(),
    'btn-pass-in-stack': () => this.handlePassPriority(),
    'btn-log': () => {
      this.logOpen = !this.logOpen;
      this.render();
    },
    'btn-more': () => this.openMore(!this.moreOpen),
    'btn-open-log': () => this.open('log'),
    'btn-attack-all': () => {
      const cardIds = moreAttackers(getPlayerState(this.gameState, this.seat.uid)).map(c => c.id);
      if (cardIds.length > 0) this.act({ t: 'declareAttackers', cardIds, on: true });
    },
    'btn-done-attackers': () => this.act({ t: 'advancePhase' }),
    'btn-done-blocks': () => this.act({ t: 'finishBlocks' }),
    'btn-damage-additive': () => this.act({ t: 'chooseDamageMode', mode: 'additive' }),
    'btn-damage-multiplicative': () => this.act({ t: 'chooseDamageMode', mode: 'multiplicative' }),
    'btn-cancel-ritual-target': () => this.actOrDraw({ t: 'cancelRitualTarget' }),
    'btn-ritual-draw': () => this.giveUpFlow({ t: 'ritualDraw' }),
    'btn-zone-form': () => this.giveUpFlow({ t: 'ritualForm' }),
    'btn-zone-draw': () => this.giveUpFlow({ t: 'ritualDraw' }),
    'btn-zone-undo': () => this.undoRitual(),
    'btn-last-breath': () => this.askLastBreath(),
    'btn-discard-three': () => this.dialogs.discardThree(),
    'btn-exile-for-ancient': () => this.exileCancel(),
    'btn-keep': () => this.keep(),
    'final-blow-strike': () => this.strikeFinalBlow(),
    'final-blow-decline': () => this.declineFinalBlow(),
    // A ritual's dialog opens over the window, which is there again when it is left.
    ...Object.fromEntries(RITUALS.map(({ t, id }) => [id, () => this.dialogs[t]()])),
  };

  private click(e: MouseEvent): void {
    const on = e.target as HTMLElement;
    this.pointed = e.detail > 0;
    // The Rules tab listens for itself.
    if (on.closest('.rules-tab')) return;
    const button = on.closest('button');
    if (button?.disabled) return; // browsers differ in whether a click on something inside of it comes here
    const id = button ? button.id : on.id;
    // The match is over: there is only the way back.
    if (this.matchOver(this.gameState) && id !== 'btn-back-lobby') return;
    if (this.onPhone && id !== 'btn-more' && !on.closest('.overlay')) {
      const hand = on.closest('#hand-area') !== null;
      if (this.putAway(hand) && !button) return;
      if (hand && !on.closest('.card')) {
        this.raiseHand(!this.handUp);
        return;
      }
    }
    const does = this.does[id];
    if (does) does();
    else if (button) this.choose(button);
    else if (this.onPhone && on.closest('.log-bar')) this.open('log');
    else this.clickCard(on.closest<HTMLElement>('.card, .ancient-select-card'));
  }

  /** A button of a window that offers several of a kind. */
  private choose(button: HTMLButtonElement): void {
    const { phase, defid, target } = button.dataset;
    if (button.matches('.bp-phase-btn')) this.stopAt(phase as GamePhase);
    else if (button.matches('.btn-ancient-choice')) this.actOrDraw({ t: 'reselectAncient', defId: defid! });
    else if (button.matches('#ritual-target-overlay .btn-target')) this.actOrDraw({ t: 'resolveRitualTarget', target: target! });
    else if (button.matches('[data-cancel-at]')) this.cancelAt(button.dataset.cancelAt!);
    else if (button.matches('.yard-press')) this.fromYard(button.dataset.yardCard!);
  }

  private yardButton(cardId: string): HTMLElement | null {
    return this.container.querySelector<HTMLElement>(`.yard-press[data-yard-card="${cardId}"]`);
  }

  /** A card of the player's open yard was pressed: it is cast (or comes back to the hand), or the window says why it can't be. */
  private fromYard(cardId: string): void {
    const gs = this.ctl.state;
    const { uid, opponent } = this.seat;
    if (yardCasts(gs, uid, this.rules()).has(cardId)) return this.dialogs.fromYard(cardId);
    const card = getPlayerState(gs, uid).yard.find(c => c.id === cardId);
    const why = this.container.querySelector('#yard-why');
    // Written into the window as it is: a drawing would take the keyboard's place in it.
    if (card && why) why.textContent = whyNotFromYard(gs, uid, card, opponent);
  }

  private clickCard(card: HTMLElement | null): void {
    const id = card?.dataset.id;
    if (!card || !id) return;
    if (card.matches('.ancient-select-card')) {
      // The player's own pick: the other one's comes from them.
      if (!getPlayerState(this.ctl.state, this.seat.uid).ancient) this.act({ t: 'selectAncient', defId: id });
    } else if (this.boardCard(this.gameState, id)?.zone === 'ancient' || card.closest('#ritual-zone')) {
      // Either player's Ancient, or a card of the player's ritual zone: its box, as a right click opens it. An Ancient is
      // never used by a click, only by the box's Use Ancient.
      this.openSheet(id, true);
    } else if (card.closest('#hand-cards')) this.clickHandCard(id);
    else if (card.closest('#my-being-zone, #attack-zone')) this.clickMyBeing(id);
    else if (card.closest('#opp-being-zone')) this.clickTheirBeing(id);
  }

  /**
   * A right click on a card of the board opens its box: the card large, what it is, and what the player can do
   * with it now (giving up a landscape, taking a card back from the ritual zone, ...). The browser's own menu
   * stays away from the board; a field to type in keeps it.
   */
  private rightClick(e: Event): void {
    const on = e.target as Element;
    if (on.closest('input, textarea, [contenteditable="true"]')) return;
    e.preventDefault();
    const card = on.closest<HTMLElement>('.card[data-id]');
    if (!card || card.closest('.overlay') || this.matchOver(this.gameState)) return;
    if (this.takeBackBlock(card.dataset.id!)) return;
    this.openSheet(card.dataset.id!, true);
  }

  /** In the player's blocks step: their being that they picked to block, or null. */
  private pickedBlocker(): string | null {
    const gs = this.gameState;
    const picked = this.selectedCard;
    if (picked === null || gs.phase !== 'combat' || gs.combatStep !== 'blocks' || gs.currentTurn === this.seat.uid) return null;
    return getPlayerState(gs, this.seat.uid).battlefield.some(c => c.id === picked) ? picked : null;
  }

  /**
   * A right click in the player's blocks step on their being that blocks takes its block back, and on the being they
   * picked puts it down. Its box stays a long press away on a phone, with "Don't block" in it.
   */
  private takeBackBlock(cardId: string): boolean {
    if (this.pickedBlocker() === cardId) {
      this.selectedCard = null;
      this.render();
      return true;
    }
    const gs = this.gameState;
    if (gs.phase !== 'combat' || gs.combatStep !== 'blocks' || gs.currentTurn === this.seat.uid) return false;
    if (!Object.hasOwn(getPlayerState(gs, this.seat.uid).blockers, cardId)) return false;
    this.tryMove({ t: 'withdrawBlockers', cardIds: [cardId] });
    return true;
  }

  /**
   * Opens one of the player's own windows over the board, or closes the one that is open. The keyboard goes into it, and
   * back to the button it was opened from; after the mouse or a finger the space bar is the board's again (ui/keyboard.ts).
   */
  private open(which: OwnWindow | null): void {
    if (which !== null && this.opened === null) {
      const from = document.activeElement;
      this.openedBy = !this.pointed && this.container.contains(from) ? from!.id : '';
    }
    this.opened = which;
    this.render();
    const to = which !== null ? this.ownWindow()?.querySelector<HTMLElement>('.dialog') : this.openedBy ? this.container.querySelector<HTMLElement>(`#${this.openedBy}`) : null;
    to?.focus({ preventScroll: true });
  }

  /** The window that the player has opened, on the screen. */
  private ownWindow(): HTMLElement | null {
    return [...this.container.querySelectorAll<HTMLElement>('.overlay')].find(({ id }) => (CLOSES as readonly string[]).includes(id)) ?? null;
  }

  private pause(on: boolean): void {
    this.gamePaused = on;
    this.haltOrGoOn();
    this.open(null);
  }

  /** The game stops whenever a turn of the player's comes to `phase`. Null: it doesn't. */
  private stopAt(phase: GamePhase | null): void {
    this.phaseBreakpoint = phase;
    this.open(null);
  }

  /** The game goes on from a phase stop. */
  private leaveStop(): void {
    this.breakpointHitPhase = null;
    this.haltOrGoOn();
    this.render();
  }

  /**
   * The second click of a double click counts only on the button that was pressed first, and
   * never on a card in the hand or in the attack zone. The first click has changed the board
   * by then, and something else may lie under the pointer: Next Phase where Pass Priority was,
   * the next card in the place of the one that was played. A button is known by its id and its
   * words without their count: Pass Priority that turns into Enter Combat under the pointer is
   * another button, Attack with All for one fewer the same. Every single click counts at once.
   * A click is the second of a double click when the browser counts it so and it comes within
   * 0.2 s of the one before (DOUBLE_CLICK_MS), in the same spot: a finger's two quick taps count
   * as a double click when they are only near each other.
   *
   * A finger's double tap is slower (SHEET_GUARD_MS), and where the first tap brought something else under it, the
   * browser counts the second one as a first. Only the button (the box to tick, the link) that was pressed first takes
   * it, and only while the game has not gone on: against Willow the same button stands there again at once, and Next
   * Phase would skip the second play phase, a pass let one card more of the stack resolve, an OK close a window unread.
   * (Who presses it on and on goes on with the first tap after that time.) Everywhere else the first tap has answered
   * already: with the hand that came up, a card's sheet, the being that attacks, or the window that opened or closed.
   * (A press of the keyboard has no `detail`.)
   */
  private guardDoubleClick(e: MouseEvent): void {
    const on = e.target as Element;
    if (e.detail > 0 && this.clock.now() < this.rest.until) {
      e.preventDefault();
      e.stopImmediatePropagation();
      return;
    }
    const card = on.closest<HTMLElement>('#hand-cards .card')?.dataset.id ?? null;
    // The box in a label is pressed with it: some browsers count that press too.
    const pressed = on.closest('label') ?? on.closest('button, input, select, a');
    const what = pressed && `${pressed.id || pressed.outerHTML} ${(pressed.textContent ?? '').replace(/\d+/g, '').trim()}`;
    const last = this.lastClick;
    const same = what === last.what;
    const { turnNumber, phase, combatStep, stack } = this.gameState;
    const when = [turnNumber, phase, combatStep, stack.length, this.toRead.length].join();
    const now = Date.now();
    const finger = this.gestures.byFinger && e.detail > 0;
    const soon = now - this.lastClickAt < (finger ? SHEET_GUARD_MS : DOUBLE_CLICK_MS);
    const second = (finger || e.detail > 1) && soon && Math.hypot(e.clientX - last.x, e.clientY - last.y) < SAME_SPOT_PX;
    const counts = same && (finger ? pressed && when === last.when : !on.closest('#hand-cards, #attack-zone'));
    if (second && !counts) {
      if (!(finger && same && (pressed || (card !== null && card === last.card)))) this.lastClickAt = now;
      e.preventDefault();
      e.stopImmediatePropagation();
      return;
    }
    this.lastClickAt = now;
    this.lastClick = { what, card, when, x: e.clientX, y: e.clientY };
  }

  /**
   * The player passes: priority, or their blocks; in the quiet of their own play phases the turn goes
   * on. Never on the empty stack of their final blow, where a pass declines it: its window has a button
   * for that.
   */
  private handlePassPriority(): void {
    // Online the pass that the game makes for them is on its way already.
    if (this.passing && this.seat.online) return;
    if (this.can('passPriority') && !this.strikesOrLoses(this.gameState)) this.goOn({ t: 'passPriority' });
  }

  // ── Cards ───────────────────────────────────────────────────────────────────

  /** `at`: the card on the stack that a Cancel takes, where the player has named it. */
  private clickHandCard(cardId: string, at?: string): void {
    const card = getPlayerState(this.gameState, this.seat.uid).hand.find(c => c.id === cardId);
    if (!card) return;
    // Its pile is open: back into the hand.
    if (this.cancelling?.cardId === cardId && at === undefined) {
      this.stopCancelling();
      return;
    }
    // Its window was taken away by a drawing: the mark goes, and it is asked again.
    if (this.selectedCard === cardId) {
      this.selectedCard = null;
      this.render();
    }
    this.play(card, undefined, at);
  }

  private spellInHand(cardId: string): CardInstance | undefined {
    return getPlayerState(this.gameState, this.seat.uid).hand.find(c => c.id === cardId && CARD_DEFS[c.defId]?.type === 'spell');
  }

  /** A card of the player's that they can play: of the hand, or a spell that lies in their ritual zone. */
  private mineToCast(cardId: string): CardInstance | undefined {
    const { hand, ritualZone } = getPlayerState(this.gameState, this.seat.uid);
    return [...hand, ...ritualZone].find(c => c.id === cardId);
  }

  /** The first items of a card's box: it is played as by a click, a Cancel at the card `at`. A spell of the ritual zone comes back into the hand first. */
  private async playFrom(cardId: string, at?: string): Promise<void> {
    const card = this.mineToCast(cardId);
    if (!card) return;
    if (getPlayerState(this.gameState, this.seat.uid).ritualZone.includes(card)) {
      if (this.waitsForPass(card)) {
        this.hold(card);
        return;
      }
      const why = whyNotPlay(this.gameState, this.seat.uid, card, this.seat.opponent);
      if (why !== null) {
        this.showNoticeToast(why);
        return;
      }
      const back: GameAction = { t: 'ritualRemove', cardId };
      if (this.local) {
        if (!this.act(back)) {
          this.showNoticeToast(refusalText(this.refusal, this.seat.opponent));
          return;
        }
      } else if (!(await this.submit(back)) || this.destroyed) return;
    }
    this.clickHandCard(cardId, at);
  }

  // ── A spell that waits for the other player's pass ──────────────────────────

  /** Whether `card` can't be cast now only because the other player still goes first over the stack. */
  private waitsForPass(card: CardInstance): boolean {
    const gs = this.gameState;
    const { uid, opponent } = this.seat;
    return gs.stack.length > 0 && gs.priorityPlayer !== uid && !hasPassed(gs, uid) && !this.choosesAncient() && !this.matchOver(gs)
      && whyNotPlay({ ...pastTheChoice(gs), priorityPlayer: uid }, uid, card, opponent) === null;
  }

  /** It waits, marked, and the line over the stack says so. */
  private hold(card: CardInstance, at?: string): void {
    this.selectedCard = null;
    this.cancelling = null;
    this.early = { cardId: card.id, top: this.gameState.stack.at(-1)!.id, wp: getPlayerState(this.gameState, this.seat.uid).willPower, at };
    this.raiseHand(false);
    this.render();
  }

  /** The player has thought better of it. */
  private keep(): void {
    this.early = null;
    this.render();
  }

  private earlyCard(): Table['early'] {
    const card = this.early && this.mineToCast(this.early.cardId);
    if (!card) return null;
    const { stack } = this.gameState;
    const taken = card.defId === 'cancel' ? stack.find(({ id }) => id === this.early!.at) ?? toCancel(this.gameState, this.seat.uid) : undefined;
    return { cardId: card.id, name: CARD_DEFS[card.defId]?.name ?? 'card', takes: taken ? ownedCard(this.seat, taken.playerId, taken.cardDefId) : null };
  }

  private earlyStays(gs: GameState): boolean {
    const { early } = this;
    return early !== null && !this.matchOver(gs) && gs.stack.at(-1)?.id === early.top
      && this.mineToCast(early.cardId) !== undefined && getPlayerState(gs, this.seat.uid).willPower >= early.wp;
  }

  /** The other player has passed: the spell that waited for that goes out, or asks what it is aimed at. */
  private goEarly(): void {
    const { early } = this;
    if (this.destroyed || !early || !this.earlyStays(this.gameState) || this.gameState.priorityPlayer !== this.seat.uid) return;
    this.early = null;
    this.rest = { until: this.clock.now() + REST_MS, card: early.cardId };
    // It is no press of the player's: the message that is in view stays.
    if (this.inView) this.inView = { ...this.inView, at: this.clock.now() };
    this.render();
    void this.playFrom(early.cardId, early.at).then(() => {
      // Its window has opened instead: the pile, or what it is aimed at.
      if (this.selectedCard === early.cardId) this.rest = { until: this.clock.now() + LATE_PRESS_MS, card: null };
    });
  }

  /** A card was let go over a zone: one of the hand is played, where its kind goes; a spell, anywhere; a Cancel at the card `pick` of the stack under it. */
  private dropOnZone(cardId: string, zone: Zone, pick?: string): void {
    if (this.matchOver(this.gameState)) return;
    const ps = getPlayerState(this.gameState, this.seat.uid);
    if (zone === 'ritual') {
      // A spell, while a card of the other player's lies on the stack: it is cast, unless it goes on with a ritual begun there.
      const spell = this.spellInHand(cardId);
      const answers = this.gameState.stack.some(e => e.playerId !== this.seat.uid);
      const goesOn = spell && ps.ritualZone.length > 0 && isCardValidForRitualZone(this.gameState, this.seat.uid, spell);
      if (spell && answers && !goesOn) this.play(spell);
      else this.tryMove({ t: 'ritualAdd', cardId });
      return;
    }
    if (zone === 'attack' && ps.battlefield.some(c => c.id === cardId && isBeing(c))) {
      this.clickMyBeing(cardId);
      return;
    }
    const card = ps.hand.find(c => c.id === cardId);
    if (card) this.play(card, zone, pick);
  }

  /**
   * While a Cancel that can be cast, now or once the other player has passed, is dragged and two cards or more are on the
   * stack, the wide board's pile opens out: it can be let go on the card that it should take. Null: the drag is over.
   */
  private dragCancel(cardId: string | null): void {
    if (cardId === null) {
      if (this.cancelling?.held) this.stopCancelling();
      return;
    }
    const card = this.spellInHand(cardId);
    if (card?.defId !== 'cancel' || !this.wide?.matches || this.gameState.stack.length < 2 || this.matchOver(this.gameState)) return;
    if (whyNotPlay(this.gameState, this.seat.uid, card, this.seat.opponent) !== null && !this.waitsForPass(card)) return;
    this.selectedCard = cardId;
    this.cancelling = { cardId, held: true };
    this.render();
  }

  /** A card of the hand takes the place of another one. */
  private reorderHand(cardId: string, onto: string): void {
    const to = this.handOrder.indexOf(onto);
    if (to === -1 || !this.handOrder.includes(cardId)) return;
    this.handOrder = this.handOrder.filter(id => id !== cardId);
    this.handOrder.splice(to, 0, cardId);
    this.render();
  }

  /** Plays a card of the hand, let go over `zone` or clicked: at once, or after its dialog has asked what it is for or how it is paid. A Cancel takes the card `at` of the stack. */
  private play(card: CardInstance, zone?: Zone, at?: string): void {
    const why = whyNotPlay(this.gameState, this.seat.uid, card, this.seat.opponent);
    if (why !== null) {
      if (this.waitsForPass(card)) this.hold(card, at);
      else this.showNoticeToast(why);
      return;
    }
    this.early = null;
    const type = CARD_DEFS[card.defId]?.type;
    if (zone !== undefined && type !== 'spell' && type !== zone) return; // the other kind's row
    this.fx.leaves(card.id);
    this.raiseHand(false); // the card goes onto the board under it
    this.selectedCard = null;
    this.cancelling = null;
    switch (card.defId) {
      case 'ignite':
      case 'spike':
        this.selectedCard = card.id;
        this.render();
        this.dialogs.aim(card.id);
        break;
      case 'cancel': this.castCancel(card.id, at); break;
      case 'wasp': this.dialogs.wasp(card.id); break;
      default: this.tryMove({ t: 'playCard', cardId: card.id });
    }
  }

  /**
   * The player's being, clicked in a fight: it attacks, or comes back; on defense it is picked to block, or put down. A
   * finger has no right click (takeBackBlock), and a phone's board says "tap" to the mouse too: there a press on a being
   * that blocks takes the block back as well.
   */
  private clickMyBeing(cardId: string): void {
    const gs = this.gameState;
    if (gs.phase !== 'combat') return;
    const myTurn = gs.currentTurn === this.seat.uid;
    if (gs.combatStep === 'attackers' && myTurn) {
      this.tryMove({ t: 'declareAttackers', cardIds: [cardId], on: !getPlayerState(gs, this.seat.uid).attackers.includes(cardId) });
    } else if (gs.combatStep === 'blocks' && !myTurn) {
      const picks = this.selectedCard !== cardId;
      if (picks && (this.gestures.byFinger || this.onPhone)) this.takeBackBlock(cardId);
      this.selectedCard = picks ? cardId : null;
      this.render();
    }
  }

  /** The other player's being: the one that the player has picked blocks it. */
  private clickTheirBeing(cardId: string): void {
    const gs = this.gameState;
    const blocker = this.selectedCard;
    if (blocker === null || gs.phase !== 'combat' || gs.combatStep !== 'blocks' || gs.currentTurn === this.seat.uid) return;
    this.selectedCard = null;
    if (this.act({ t: 'declareBlockers', pairs: [[blocker, cardId]] })) return;
    this.render(); // it isn't picked any more
    this.showNoticeToast(refusalText(this.refusal, this.seat.opponent));
  }

  /**
   * A Cancel of the hand is cast at once, however many cards are on the stack: at the newest one of the other player's
   * that no Cancel takes yet, or at the card `at`, which the player let it go on or chose in its box. With none of
   * theirs to take they choose, the cards of their own included: on the wide board with a click on the card in the
   * stack's pile, opened out (Escape, or another click on the Cancel, takes it back); on a phone, or with nothing on
   * the stack, in the Cancel's window. Both offer its other use too, a new Ancient.
   */
  private castCancel(cardId: string, at?: string): void {
    const target = at ?? toCancel(this.gameState, this.seat.uid)?.id;
    if (target !== undefined) {
      this.tryMove({ t: 'playCard', cardId, target });
      return;
    }
    this.selectedCard = cardId;
    if (this.wide?.matches && this.gameState.stack.length > 0) {
      this.cancelling = { cardId, held: false };
      this.render();
      return;
    }
    this.render();
    this.dialogs.cancel(cardId);
  }

  /** The Cancel aimed at the stack takes the card `entryId` of its pile. */
  private cancelAt(entryId: string): void {
    if (this.cancelling === null) return;
    const { cardId } = this.cancelling;
    this.stopCancelling();
    this.tryMove({ t: 'playCard', cardId, target: entryId });
  }

  /** The Cancel aimed at the stack leaves the game for a new Ancient instead. */
  private exileCancel(): void {
    if (this.cancelling === null) return;
    const { cardId } = this.cancelling;
    this.stopCancelling();
    this.tryMove({ t: 'exileCancel', cardId });
  }

  /** The Cancel aimed at the stack goes back into the hand: nothing is cast. */
  private stopCancelling(): void {
    if (this.selectedCard === this.cancelling?.cardId) this.selectedCard = null;
    this.cancelling = null;
    this.render();
  }

  /** The cards on the stack as something to aim at, the top one first: "2 · Willow's Ignite → You". */
  private onTheStack(): Aim[] {
    const gs = this.ctl.state;
    return gs.stack.map((e, i) => ({
      target: e.id,
      label: `${i + 1} · ${ownedCard(this.seat, e.playerId, e.cardDefId)}${e.target ? ` → ${targetOf(gs, this.seat, e.target, e.playerId)}` : ''}`,
    })).reverse();
  }

  /**
   * The forced discard after sacAncientAndLandscapes shows while the state says the viewer owes it
   * (`pendingDiscard`), 400 ms after the render that first finds it owed. A drawing takes the dialog
   * away and the next one schedules it again, so the discard is never lost (online it also comes back
   * after a reload). Not once the match is over.
   */
  private scheduleDiscardModal(): void {
    if (this.matchOver(this.gameState) || this.discardModalScheduled || !this.owesDiscard() || this.container.querySelector('#discard-overlay')) return;
    this.discardModalScheduled = true;
    this.clock.later(() => {
      this.discardModalScheduled = false;
      if (this.destroyed || this.gameState.winner || this.noContest !== null || !this.owesDiscard()) return;
      if (!this.container.querySelector('#discard-overlay')) this.dialogs.discard();
    }, 400);
  }

  private owesDiscard(): boolean {
    const owed = this.ctl.state.pendingDiscard;
    return !!owed && owed.n > 0 && owed.uid === this.seat.uid;
  }

  destroy(): void {
    this.destroyed = true;
    this.late.release(0);
    this.late.shields.remove();
    if (this.tickId !== null) clearInterval(this.tickId);
    // Every timer of this screen, and Willow's.
    this.clock.clearAllTimeouts();
    this.sizes?.disconnect();
    this.blockLines.dispose();
    if (this.keyHandler) {
      document.removeEventListener('keydown', this.keyHandler);
      this.keyHandler = null;
    }
    for (const size of [this.wide, this.small, this.sideways]) size?.removeEventListener('change', this.onSize);
    this.dialogsGone?.disconnect();
    this.rulesTab.dispose();
    this.tips.detach();
    this.fx.dispose();
    this.sky?.dispose();
    this.side?.dispose();
    this.gestures.dispose();
    this.releaseDrags();
    this.rotateHint.remove();
    this.releaseZoom();
    this.unsubscribe();
    this.ctl.dispose(); // and with a local one Willow's driver
  }
}
