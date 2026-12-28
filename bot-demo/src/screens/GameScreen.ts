import type { CardInstance, GamePhase, GameState } from '../types';
import { CARD_DEFS, ANCIENTS } from '../game/constants';
import { getPlayerState, getOpponentState } from '../game/engine';
import type { ActionType, GameAction } from '../game/actions/types';
import { finalBlowPlan } from '../game/finalBlow';
import { attempt, canDo, legalActionsForCard, legalOf, whyIllegal, yardCasts, type LegalCtx } from '../game/legal';
import { finalBlowStriker, isStarted } from '../game/pending';
import { isBeing, isLandscape, losesLandless, priceOf } from '../game/rules';
import { LocalBotController } from '../match/LocalBotController';
import type { ActResult, MatchController, MatchUpdate } from '../match/MatchController';
import { GameClock } from '../match/local/clock';
import { BOT_UID, type WillowDriver } from '../match/local/WillowDriver';
import { say } from '../ui/dom';
import { esc } from '../ui/escape';
import { icon, iconEl } from '../ui/icons';
import { logLineHtml } from '../ui/logText';
import { giveBack, keepsSpace } from '../ui/keyboard';
import { refusalText, whyNotFromYard, whyNotPlay } from '../ui/refusals';
import {
  CardGestures, SHEET_GUARD_MS, attachQuestion, attachSheet, questionHtml, sheetHtml, sheetItems,
  type GameQuestion, type SheetItemId, type SheetView,
} from '../ui/CardActionSheet';
import { RotateHint, lockZoom } from '../ui/RotateHint';
import { RulesTab, type SideTab } from '../ui/RulesTab';
import { skinUrl } from '../ui/skin';
import { BoardFx } from '../fx/BoardFx';
import { fxSettings, nextVolume, setMotion, setSound } from '../fx/settings';
import { attachRitualTips, ritualTipsOn, setRitualTips, type RitualTips } from '../ui/ritualTips';
import { standBlockers } from './board/blockers';
import { BlockLines } from './board/blockLines';
import { cardHtml } from './board/cards';
import { BoardDialogs, exilePrice, type Aim } from './board/dialogs';
import { attachDragging, type Zone } from './board/dragging';
import { phoneBoard } from './board/phoneBoard';
import {
  RITUALS, damageChoicePopup, finalBlowPopup, newAncientPopup, noContestPopup, pausePopup, resultPopup, ritualPopup, ritualTargetPopup,
  ritualsPopup, settingsPopup, stackPopup, stackResultPopup, stopPopup, stoppedPopup, theirAncientPopup, turnPopup, yardPopup,
} from './board/popups';
import { boardData, boardView, moreAttackers, type Table } from './board/view';
import { wideBoard } from './board/wideBoard';
import { inWords, ownedCard, targetOf, type Seat } from './board/words';
import '../styles/board.css';

// ── Timing ───────────────────────────────────────────────────────────────────
/** How often the countdown repaints. */
const TICK_MS = 250;

/** A window with room for the whole board at once (styles/board.css). Any other has the phones' board. */
const WIDE = '(min-width: 901px) and (min-height: 600px)';
/** A second click this near the first one is in the same spot (guardDoubleClick). */
const SAME_SPOT_PX = 24;
/**
 * A second click this soon after the one before is the other half of a double click (guardDoubleClick). The
 * browser's own count goes by the computer's double-click time, which may be long: on a Mac set to slow, 1.7 s, and
 * then a second press of its own, on the button that has come there, counted as the end of a double click too.
 */
const DOUBLE_CLICK_MS = 200;

/** What lies over the board whatever is drawn under it: for a while, or all game long (the Rules tab). */
const PASSING = '#ritual-toast, #notice-toast, #block-svg, .rotate-hint, .rules-tab';

/** The other player of a local game. */
export const BOT_USER = { uid: BOT_UID, name: 'Willow' } as const;

type NavCallback = (screen: string, data?: Record<string, unknown>) => void;

/** A window over the board that the player opens: one at a time. */
type OwnWindow = 'yard' | 'their-yard' | 'rituals' | 'settings' | 'stop';
/** What closes it: its button, and a click beside it. */
const CLOSES = [
  'btn-close-yard', 'graveyard-overlay', 'btn-close-ritual-modal', 'ritual-modal-overlay',
  'btn-settings-close', 'settings-overlay', 'btn-bp-close', 'breakpoint-picker-overlay',
] as const;

/** The player's main pointer is a finger (a phone or a tablet): no hover, no double-click. */
function coarsePointer(): boolean {
  return typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
}

/** What follows from having none, in the questions about the last landscape. */
const NO_LANDSCAPE = 'Whoever has no landscape in play when a turn ends, yours or theirs, loses the game.';

/** What the screen shows. */
export interface GameScreenOptions {
  /** The match. A local game needs a LocalBotController, at which Willow takes the other seat. */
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
export class GameScreen {
  private container: HTMLElement;
  private readonly onNav: NavCallback;
  // The controller owns the game state. `gameState` is the state this screen
  // last took in, what the player sees.
  private readonly ctl: MatchController;
  /** The local controller, where a move is made at once; null online. */
  private readonly local: LocalBotController | null;
  /** The player this screen draws for and moves as (the controller's viewer), and whom they play. */
  private readonly seat: Seat;
  /** The pictures for the viewer's deck and for the opponent's hand. */
  private readonly cardBacks: { readonly mine: string; readonly theirs: string };
  /** A placement game against Willow (GameScreenOptions.placement). */
  private readonly placement: boolean;
  private readonly unsubscribe: () => void;
  /** Repaints the countdown. */
  private tickId: ReturnType<typeof setInterval> | null = null;
  /** Online: why the match ended as no contest, once it has. */
  private noContest: string | null = null;
  /** Why the local game refused a move last. */
  private refusal = '';
  /** A discard modal is scheduled (scheduleDiscardModal). */
  private discardModalScheduled = false;
  /** The ritual messages of the newest move that raised any, not shown yet, one per line (showUnshownPopup). */
  private unshownPopup: string | null = null;
  /**
   * What happened that the player is to read before going on, as windows with OK, the first one shown: the stack's
   * result, the other player's Ancient (board/popups.ts). Against Willow the game waits while one is there.
   */
  private toRead: string[] = [];
  private gameState: GameState;
  private selectedCard: string | null = null;
  /** On the wide board, the Cancel of the hand that the player aims at a card on the stack, also `selectedCard` (castCancel). */
  private cancelling: string | null = null;
  /** The last click that counted: the button it pressed (null: none) and where (guardDoubleClick). */
  private lastClick: { button: string | null; x: number; y: number } = { button: null, x: 0, y: 0 };
  /** When the last click came, whether it counted or not (guardDoubleClick). */
  private lastClickAt = -Infinity;

  /** Willow's side of a local game, and its clock; null online, where there is neither. */
  private readonly driver: WillowDriver | null;

  /** The screen was left: nothing acts or draws any more. */
  private destroyed = false;

  /** Online: the viewer's final blow is being sent, one move after another. */
  private strikeInFlight = false;
  /** Online: Choose Attackers is being sent, one step after the other (nextPhase). */
  private stepsInFlight = false;

  // Every setTimeout this screen schedules is registered with its clock so `destroy()`
  // can cancel all of them.
  private readonly clock = new GameClock();

  /** The sounds and the animations. */
  private readonly fx: BoardFx;

  // UI state
  private gamePhase: 'ancient-selection' | 'playing' = 'ancient-selection';
  /** The window over the board that the player has opened. */
  private opened: OwnWindow | null = null;
  private handOrder: string[] = [];
  private phaseBreakpoint: GamePhase | null = null;
  private breakpointHitPhase: GamePhase | null = null;
  private gamePaused = false;
  /** The in-app question on screen (ui/CardActionSheet.ts), or null. */
  private question: GameQuestion | null = null;
  /** The card action sheet on screen: its card, whether its details are open, when it opened. */
  private sheet: { cardId: string; details: boolean; openedAt: number } | null = null;
  /** The wide board's log is open: all of its lines, not only the last. */
  private logOpen = false;
  /** The board as it was drawn last, and of how many parts (boardParts). */
  private drawn = { html: '', parts: 0 };
  /** Whether the scrolling field (a phone's board) has been shown at its foot once. */
  private fieldPlaced = false;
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
  private readonly dialogs: BoardDialogs;
  private readonly blockLines: BlockLines;
  /** The blocks are drawn by where the cards are: again when the board comes onto the page or changes its size. */
  private readonly sizes = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => this.showBlocks());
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
    // A finger's way to the card actions: the listeners stay on the root through every render.
    this.gestures = new CardGestures(this.container, this.clock, {
      longPress: (cardId) => this.openSheet(cardId),
      tap: (cardId) => this.tapCard(cardId),
    });
    this.container.addEventListener('click', (e) => this.guardDoubleClick(e), true);
    this.container.addEventListener('click', (e) => {
      this.click(e);
      if (!this.hasOpenModal()) giveBack(e);
    });
    this.container.addEventListener('contextmenu', (e) => this.rightClick(e));
    this.releaseDrags = attachDragging(this.container, {
      onZone: (cardId, zone) => this.dropOnZone(cardId, zone),
      onHandCard: (cardId, onto) => this.reorderHand(cardId, onto),
    });
    this.blockLines = new BlockLines(this.container);
    // A pinch fights the long press and the board's own gestures.
    this.releaseZoom = lockZoom();

    this.ctl = opts.controller;
    const online = this.ctl.kind === 'online';
    this.local = this.ctl instanceof LocalBotController ? this.ctl : null;
    if (!online && !this.local) throw new Error('GameScreen: a local game needs a LocalBotController');
    this.seat = { uid: this.ctl.viewerUid, opponent: online ? opts.opponentName ?? 'Opponent' : BOT_USER.name, online };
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
      if (e.key === 'Escape' && this.cancelling !== null && !this.hasOpenModal()) {
        this.stopCancelling();
        return;
      }
      if (e.key === 'Escape' && this.opened === 'yard' && !e.defaultPrevented && [...this.container.querySelectorAll('.overlay')].at(-1)?.id === 'graveyard-overlay') {
        this.open(null);
        return;
      }
      if (e.key === 'Escape' && this.pickedBlocker() !== null && !this.hasOpenModal()) {
        this.selectedCard = null;
        this.render();
        return;
      }
      if (this.toRead.length > 0 && (e.key === 'Enter' || e.code === 'Space') && !e.repeat && !keepsSpace(e.target)) {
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
    this.driver = this.local?.startWillow(this.clock) ?? null;

    this.wide?.addEventListener('change', this.onWide);
    this.render();
    this.sizes?.observe(this.container);
  }

  getElement(): HTMLElement {
    return this.container;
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
    this.gameState = newState;
    this.render();
    // Show the ritual popup raised since the last one shown, once.
    this.showUnshownPopup();
  }

  /** True when any blocking modal/overlay is currently on screen. */
  private hasOpenModal(): boolean {
    return !!this.container.querySelector('.overlay')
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

  /**
   * A short message for this player only, e.g. a move the game refused.
   * Never part of the shared game log. Like the ritual toast it lives until the
   * next render: show it after rendering. On the wide board it stands in the line
   * in the middle, which covers no card; on a phone it looks like the ritual toast.
   */
  private showNoticeToast(msg: string): void {
    this.fx.refused();
    this.container.querySelector('#notice-toast')?.remove();
    const toast = document.createElement('div');
    toast.id = 'notice-toast';
    toast.className = 'ritual-toast';
    const band = this.container.classList.contains('wide') ? this.container.querySelector('.center-phase-banner') : null;
    const sign = document.createElement('div');
    sign.className = 'ritual-toast-icon';
    sign.append(iconEl('warning', { size: band ? 16 : 32 }));
    const text = document.createElement('div');
    text.className = 'ritual-toast-msg';
    text.textContent = msg;
    toast.append(sign, text);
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
      this.render();
    }, 2000);
  }

  /** The player has read the window with OK that is shown: the next one, or the board; against Willow the game goes on when none is left. */
  private dismissTold(): void {
    if (this.toRead.length === 0) return;
    this.toRead.shift();
    this.render();
    if (this.toRead.length === 0) this.haltOrGoOn();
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
    // The stack has resolved: what each card did, and its rituals after it, in a window with OK. A game that
    // ended with it shows its result instead. One card alone says what it did on the board, and raises no
    // ritual: a stack ritual takes two cards or more.
    if (u.move !== null && before.stack.length >= 2 && u.state.stack.length === 0 && !u.state.winner && !u.state.aborted) {
      const log = u.events.flatMap(e => (e.k === 'log' ? e.lines : []));
      this.toRead.push(stackResultPopup(before, u.state, this.seat, said, log));
    } else if (said.length > 0) {
      this.unshownPopup = said.join('\n');
    }
    // The other player has used their Ancient.
    if (u.move?.action.t === 'useAncient' && u.move.by !== this.seat.uid) {
      const ancient = getPlayerState(before, u.move.by).ancient;
      if (ancient) this.toRead.push(theirAncientPopup(before, this.seat, u.move.by, ancient.defId, u.move.action.target));
    }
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

  /** Where a move of the player's would lead, or null when the rules refuse it. */
  private whatIf(action: GameAction): GameState | null {
    return attempt(this.ctl.state, this.seat.uid, action, this.rules());
  }

  /** Whether the player's turn can't end now without losing them the game: they have no landscape in play. */
  private needsLandscape(): boolean {
    const end = this.whatIf({ t: 'endTurn' });
    // The other player may be the one without: then the turn's end wins.
    return end?.endReason === 'noLandscapes' && end.winner !== this.seat.uid;
  }

  /**
   * The turn goes on with `action`, or ends. When its end would lose the game for want of a landscape,
   * the player is asked first, and early enough: the way into the end phase is the last chance to play one.
   */
  private goOn(action: GameAction): void {
    if (this.isHalted()) return;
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

  /**
   * Next Phase. On the wide board, at the start of combat, it is Choose Attackers: one press goes on to them, through
   * the step before (engine.ts advancePhase). Online the second step goes out once the first has come back.
   */
  private nextPhase(): void {
    if (this.stepsInFlight) return;
    const gs = this.ctl.state;
    if (!(this.wide?.matches && gs.phase === 'combat' && gs.combatStep === 'none')) return this.goOn({ t: 'advancePhase' });
    if (this.isHalted()) return;
    const steps: GameAction[] = [{ t: 'advancePhase' }, { t: 'advancePhase' }];
    if (!this.seat.online) {
      steps.every(step => this.act(step));
      return;
    }
    this.stepsInFlight = true;
    void this.submitInOrder(steps).finally(() => { this.stepsInFlight = false; });
  }

  /** Online: send `actions` one after another; stop at the first one refused (submit says why). */
  private async submitInOrder(actions: readonly GameAction[]): Promise<void> {
    for (const action of actions) {
      if (!(await this.submit(action))) return;
    }
  }

  // ── The countdown ──────────────────────────────────────────────────────────

  /** The only writer for the countdown element, its visibility included: whose time runs, and how much is left. */
  private updateTimerDisplay(): void {
    const el = this.container.querySelector<HTMLElement>('#priority-timer');
    const words = el?.querySelector<HTMLElement>('.priority-timer-text');
    if (!el || !words) return;
    const d = this.driver ? this.driver.countdown : this.gameState.deadline;
    el.hidden = !d || this.matchOver(this.gameState) || this.isHalted();
    if (!d || el.hidden) return say(words, '');
    const remaining = Math.max(0, d.at - this.ctl.now());
    const mine = d.actors.includes(this.seat.uid);
    // A final-blow window on its empty stack: the striker's clock, whose timeout declines.
    const label = d.kind === 'finalBlow' ? (mine ? 'your final blow' : `${this.seat.opponent}'s final blow`)
      : !mine ? this.seat.opponent : d.kind === 'blocks' ? 'blocks' : 'you';
    say(words, `${Math.ceil(remaining / 1000)}s · ${label}`);
    el.classList.toggle('is-urgent', remaining <= 5000);
  }

  // ── FINAL BLOW ───────────────────────────────────────────────────────────
  //
  // A player who hits zero may get a final-blow window (`state.finalBlow`, see
  // game/finalBlow.ts): on its empty stack only the striker acts, and it keeps
  // priority after each blow until it passes. The engine opens, gates and
  // decides windows; the screen draws the striker's popup and plays its choice.

  /** The viewer's own final-blow window is open on its empty stack: the popup's moment. */
  private isOwnWindowOnEmptyStack(gs: GameState): boolean {
    return finalBlowStriker(gs) === this.seat.uid && gs.stack.length === 0 && !this.matchOver(gs);
  }

  /**
   * U1 "Final blow": the player plays finalBlowPlan's moves in order, the
   * harvests and then each cast at the opponent, and stops at the first one
   * refused. Online each goes out once the one before has come back.
   */
  private strikeFinalBlow(): void {
    const gs = this.ctl.state;
    if (this.isHalted() || this.strikeInFlight || !this.isOwnWindowOnEmptyStack(gs)) return;
    const plan = finalBlowPlan(gs, this.seat.uid);
    if (!plan) return;
    if (this.seat.online) {
      this.strikeInFlight = true;
      void this.submitInOrder(plan.actions).finally(() => { this.strikeInFlight = false; });
      return;
    }
    if (!plan.actions.every(action => this.act(action))) this.showNoticeToast('That final blow is not possible any more.');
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
        ? `<img src="${def.imageUrl}" alt="${def.name}" onerror="this.style.display='none'" />`
        : '';
      return `
        <div class="ancient-select-card" data-id="${defId}">
          <div class="ancient-select-img">${imgTag}<span class="ancient-select-sign">${icon('ancient', { size: 48 })}</span></div>
          <div class="ancient-select-name">${def.name}</div>
          <div class="ancient-select-desc">${def.description}</div>
        </div>
      `;
    }).join('');

    // Both open the Ancient's sheet, whose Use Ancient uses it.
    const howToUse = `${coarsePointer() ? 'Touch and hold your Ancient' : 'Click your Ancient, then Use Ancient,'} during the game to use its ability. It leaves the game with that, so choose wisely.`;
    const ps = getPlayerState(this.gameState, this.seat.uid);
    const sheetView = this.sheetView(this.gameState);
    // In a small window the picker scrolls: it keeps its place when it is drawn again.
    const top = this.container.querySelector('.ancient-selection-screen')?.scrollTop ?? 0;
    this.container.innerHTML = `
      <div class="ancient-selection-screen${this.seat.online ? ' is-online' : ''}">
        <div class="ancient-selection-header">
          <h1 class="ancient-selection-title">${icon('ancient', { size: 32 })} CHOOSE YOUR ANCIENT ${icon('ancient', { size: 32 })}</h1>
          <p class="ancient-selection-subtitle">${this.seat.online && ps.ancient
            ? `Waiting for ${esc(this.seat.opponent)} to choose…`
            : howToUse}</p>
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
    this.container.querySelector('.ancient-selection-screen')!.scrollTop = top;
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
    // Drawn anew, the window has new buttons: the keyboard stays on the one that was pressed.
    const at = this.container.contains(document.activeElement) ? document.activeElement?.id : '';
    this.render();
    if (at) this.container.querySelector<HTMLElement>(`#${at}`)?.focus({ preventScroll: true });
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

  /**
   * A card the player sees on the board: their own in the hand, in play, in the ritual zone or as
   * the Ancient; the opponent's in play, in the ritual zone or as the Ancient. Null otherwise.
   */
  private boardCard(gs: GameState, cardId: string): { card: CardInstance; mine: boolean; zone: 'hand' | 'battlefield' | 'ritual' | 'ancient' } | null {
    const mine = getPlayerState(gs, this.seat.uid);
    const theirs = getOpponentState(gs, this.seat.uid);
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

  /**
   * Open a card's sheet: a long press, or a tap on a card without a tap action; or the mouse's right-click,
   * which opens it with the card's details, and whose button leaves no press behind that the sheet must
   * ignore (SHEET_GUARD_MS is for the second tap of a finger's double tap).
   */
  private openSheet(cardId: string, mouse = false): void {
    const gs = this.gameState;
    if (this.destroyed || this.matchOver(gs) || this.question) return;
    if (!this.boardCard(gs, cardId)) return;
    this.sheet = { cardId, details: mouse, openedAt: this.clock.now() - (mouse ? SHEET_GUARD_MS : 0) };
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
    const actions: GameAction[] = where.mine
      ? legalActionsForCard(gs, this.seat.uid, where.card.id, this.rules()).map(e => e.action)
      : [];
    // The player's own Ancient always offers Use Ancient, the only way to use it: where the rules don't allow it now,
    // pressing it says why (useAncientFlow).
    if (where.mine && where.zone === 'ancient' && !actions.some(a => a.t === 'useAncient')) actions.push({ t: 'useAncient' });
    const items = sheetItems(actions);
    // With nothing to do with it but read it, or discard it with two more, the details at once.
    const only = items.every(({ id }) => id === 'details' || id === 'discard-three');
    const whose = where.mine ? getPlayerState(gs, this.seat.uid) : getOpponentState(gs, this.seat.uid);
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
   * An item of the sheet runs the same code as the mouse's way to the same move: the drop on the
   * ritual zone, the click on a being, the button at the hand. The
   * sheet closes first, without a render, so that a dialog the item opens (Smoldering Volcano's
   * targets, the three cards to discard) stays.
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
    switch (item) {
      case 'use-ancient': this.useAncientFlow(); break;
      case 'exile-cancel': this.tryMove({ t: 'exileCancel', cardId: sheet.cardId }); break;
      case 'discard-three': this.dialogs.discardThree([sheet.cardId]); break;
      case 'sacrifice-landscape': this.sacrificeLandscapeFlow(sheet.cardId); break;
      case 'ritual-add': this.tryMove({ t: 'ritualAdd', cardId: sheet.cardId }); break;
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
    this.container.classList.toggle('wide', wide);
    this.container.classList.toggle('is-still', !fxSettings().motion);
    Object.assign(this.container.dataset, boardData(gs, this.seat.uid));
    const cancelling = this.aimedCancel(gs, wide && !over);
    const view = boardView(gs, {
      seat: this.seat, wide, over, handOrder: this.handOrder, selected: this.selectedCard, cancelling, cardBacks: this.cardBacks,
      stop: this.phaseBreakpoint, logOpen: this.logOpen, told: this.told, ritualTips: ritualTipsOn(), can: t => this.can(t),
      needsLandscape: () => this.needsLandscape(),
      yardLit: () => !over && (this.can('study') || this.can('cultivate')),
      plays: () => legalOf(gs, this.seat.uid, 'playCard', this.rules()).map(a => a.cardId),
    });
    const html = `
      ${wide ? wideBoard(view) : phoneBoard(view)}
      ${over ? this.ending(gs) : this.windows(gs, wide)}
      ${sheetView ? sheetHtml(sheetView) : ''}
      ${!over && this.question ? questionHtml(this.question) : ''}
    `;
    // With nothing new to show, the board stays as it is: the card under the pointer, the place in the log,
    // a note. A dialog over it is something to take away (reopen puts those back that have to stay).
    if (html !== this.drawn.html || this.boardParts() !== this.drawn.parts) this.drawBoard(html, over);
    this.rulesTab.update();
    // A tooltip whose element is drawn away goes with it.
    this.tips.check();

    this.showBlocks();
    this.updateTimerDisplay();
    if (!over) this.dialogs.reopen();
    this.scheduleDiscardModal();
  }

  /**
   * The Cancel aimed at the stack, as the board shows it: what its other use costs, when the rules allow that now. It
   * is aimed no longer once it has left the hand, the stack is empty, or the board is not the wide one any more.
   */
  private aimedCancel(gs: GameState, wide: boolean): Table['cancelling'] {
    const cardId = this.cancelling;
    if (cardId === null) return null;
    const me = getPlayerState(gs, this.seat.uid);
    if (!wide || gs.stack.length === 0 || this.selectedCard !== cardId || !me.hand.some(c => c.id === cardId)) {
      if (this.selectedCard === cardId) this.selectedCard = null;
      this.cancelling = null;
      return null;
    }
    if (!legalOf(gs, this.seat.uid, 'exileCancel', this.rules()).some(a => a.cardId === cardId)) return { exile: null };
    const { cost, have } = priceOf(me, me.hand.find(c => c.id === cardId)!);
    return { exile: { cost, all: cost >= have, price: exilePrice(me, cardId) } };
  }

  /** Each blocker in front of its attacker, and the line between them. */
  private showBlocks(): void {
    standBlockers(this.container, this.gameState, this.seat.uid);
    this.blockLines.show(this.gameState, this.seat.uid, this.selectedCard);
  }

  /** The parts of the board on the screen now: a dialog laid over it is one more, a question that was answered one less. */
  private boardParts(): number {
    return [...this.container.children].filter(part => !part.matches(PASSING)).length;
  }

  private drawBoard(html: string, over: boolean): void {
    // On a phone the field may scroll (style.css): it keeps its place across drawings, and the first
    // one that can scroll it shows its foot (your side and the action bar).
    const fieldTop = this.container.querySelector('.game-area')?.scrollTop ?? null;
    const toast = over ? null : this.container.querySelector('#ritual-toast');
    // All but the Rules tab, which keeps what is typed in its search and where the keyboard is.
    const tab = this.rulesTab.element;
    const board = document.createElement('template');
    board.innerHTML = html;
    for (const node of [...this.container.childNodes]) if (node !== tab) node.remove();
    this.container.prepend(board.content);
    if (tab.parentNode !== this.container) this.container.append(tab);
    // The small board's top bar has the side tab's button, before the book: the bar is drawn anew, the button is kept.
    if (this.side) this.container.querySelector('.game-info-bar #btn-rules')?.before(this.side.barButton);
    this.drawn = { html, parts: this.boardParts() };
    this.fx.redrawn();

    // A ritual's toast has its own time, whatever is drawn meanwhile.
    if (toast) {
      toast.classList.add('ritual-toast-stays');
      this.container.append(toast);
    }
    const log = this.container.querySelector('#game-log');
    if (log) log.scrollTop = log.scrollHeight;
    const field = this.container.querySelector<HTMLElement>('.game-area');
    if (field && field.scrollHeight > field.clientHeight && getComputedStyle(field).overflowY === 'auto') {
      field.scrollTop = this.fieldPlaced && fieldTop !== null ? fieldTop : field.scrollHeight;
      this.fieldPlaced = true;
    }

    this.attachSheetListeners();
    this.attachQuestionListeners();
    // Over the board, never over the picker or the result, which a phone held upright shows well.
    if (!over) this.rotateHint.attachTo(this.container);
  }

  /** The match is over: its result, and nothing over it. A no contest can come after the ending move, and takes the result's place. */
  private ending(gs: GameState): string {
    return gs.winner && this.noContest === null ? resultPopup(gs, this.seat, this.placement) : noContestPopup(this.noContest ?? 'The game ended before it started.');
  }

  /** The windows over the board: what goes on, what the state asks of the player, and what they have opened. The later one lies over the earlier. The wide board has the stack in a column of its own. */
  private windows(gs: GameState, wide: boolean): string {
    const { seat } = this;
    const ps = getPlayerState(gs, seat.uid);
    return [
      !wide && stackPopup(gs, seat),
      !wide && ritualPopup(gs, seat),
      this.opened === 'yard' && yardPopup(gs, seat, 'mine', yardCasts(gs, seat.uid, this.rules())),
      this.opened === 'their-yard' && yardPopup(gs, seat, 'opp'),
      // It waits while somebody has a final blow: the rules refuse the choice there, and the window, which has
      // no Close, would cover the striker's Pass and the other player's hand.
      ps.needsNewAncient && finalBlowStriker(gs) === null && newAncientPopup(ps),
      gs.pendingRitualTarget?.uid === seat.uid && ritualTargetPopup(gs, seat, this.dialogs.toDamage()),
      gs.pendingDamageChoice && gs.currentTurn === seat.uid && damageChoicePopup(gs),
      this.isOwnWindowOnEmptyStack(gs) && finalBlowPopup(gs, seat),
      this.opened === 'rituals' && ritualsPopup(t => this.can(t)),
      this.turnPopupVisible && turnPopup(gs.currentTurn === seat.uid, seat),
      this.gamePaused && pausePopup(),
      this.opened === 'settings' && settingsPopup(seat.online, this.gamePaused, ritualTipsOn(), this.placement, fxSettings()),
      this.opened === 'stop' && stopPopup(this.phaseBreakpoint),
      this.breakpointHitPhase && stoppedPopup(this.breakpointHitPhase),
      // What happened, over everything else until its OK.
      this.toRead[0],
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
    'btn-settings-sound': () => this.fxSetting(() => setSound(!fxSettings().sound)),
    'btn-settings-volume': () => this.fxSetting(nextVolume),
    'btn-settings-motion': () => this.fxSetting(() => setMotion(!fxSettings().motion)),
    'btn-picker-back': () => this.leavePicker(),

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
    'btn-next-phase': () => this.nextPhase(),
    'btn-end-turn': () => this.goOn({ t: 'endTurn' }),
    'btn-pass-priority': () => this.handlePassPriority(),
    'btn-pass-in-stack': () => this.handlePassPriority(),
    'btn-log': () => {
      this.logOpen = !this.logOpen;
      this.render();
    },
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
    'final-blow-strike': () => this.strikeFinalBlow(),
    'final-blow-decline': () => this.declineFinalBlow(),
    // A ritual's dialog opens over the window, which is there again when it is left.
    ...Object.fromEntries(RITUALS.map(({ t, id }) => [id, () => this.dialogs[t]()])),
  };

  private click(e: Event): void {
    const on = e.target as HTMLElement;
    // The Rules tab listens for itself.
    if (on.closest('.rules-tab')) return;
    const button = on.closest('button');
    if (button?.disabled) return; // browsers differ in whether a click on something inside of it comes here
    const id = button ? button.id : on.id;
    // The match is over: there is only the way back.
    if (this.matchOver(this.gameState) && id !== 'btn-back-lobby') return;
    const does = this.does[id];
    if (does) does();
    else if (button) this.choose(button);
    else this.clickCard(on.closest<HTMLElement>('.card, .ancient-select-card'));
  }

  /** A button of a window that offers several of a kind. */
  private choose(button: HTMLButtonElement): void {
    const { phase, defid, target } = button.dataset;
    if (button.matches('.bp-phase-btn')) this.stopAt(phase as GamePhase);
    else if (button.matches('.btn-ancient-choice')) this.actOrDraw({ t: 'reselectAncient', defId: defid! });
    else if (button.matches('#ritual-target-overlay .btn-target')) this.actOrDraw({ t: 'resolveRitualTarget', target: target! });
    else if (button.matches('.stack-pick')) this.cancelAt(button.dataset.cancelAt!);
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
    } else if (this.boardCard(this.gameState, id)?.zone === 'ancient') {
      // Either player's Ancient: its box, as a right click opens it. It is never used by a click, only by the box's Use Ancient.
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

  /** Opens one of the player's own windows over the board, or closes the one that is open. */
  private open(which: OwnWindow | null): void {
    this.opened = which;
    this.render();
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
   */
  private guardDoubleClick(e: MouseEvent): void {
    const on = e.target as Element;
    const pressed = on.closest('button');
    const button = pressed && `${pressed.id || pressed.outerHTML} ${(pressed.textContent ?? '').replace(/\d+/g, '').trim()}`;
    const last = this.lastClick;
    const now = Date.now();
    const soon = now - this.lastClickAt < DOUBLE_CLICK_MS;
    this.lastClickAt = now;
    const second = e.detail > 1 && soon && Math.hypot(e.clientX - last.x, e.clientY - last.y) < SAME_SPOT_PX;
    if (second && (button !== last.button || on.closest('#hand-cards, #attack-zone'))) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    this.lastClick = { button, x: e.clientX, y: e.clientY };
  }

  /**
   * The player passes: priority, or their blocks; in the quiet of their own play phases the turn goes
   * on. Never on the empty stack of their final blow, where a pass declines it: its window has a button
   * for that.
   */
  private handlePassPriority(): void {
    if (this.can('passPriority') && !this.isOwnWindowOnEmptyStack(this.gameState)) this.goOn({ t: 'passPriority' });
  }

  // ── Cards ───────────────────────────────────────────────────────────────────

  private clickHandCard(cardId: string): void {
    const card = getPlayerState(this.gameState, this.seat.uid).hand.find(c => c.id === cardId);
    if (!card) return;
    if (this.selectedCard === cardId) {
      this.selectedCard = null;
      this.cancelling = null;
      this.render();
    } else this.play(card);
  }

  /** A card was let go over a zone: one of the hand is played, where its kind goes; a spell, anywhere. */
  private dropOnZone(cardId: string, zone: Zone): void {
    if (this.matchOver(this.gameState)) return;
    const ps = getPlayerState(this.gameState, this.seat.uid);
    if (zone === 'ritual') {
      this.tryMove({ t: 'ritualAdd', cardId });
      return;
    }
    if (zone === 'attack' && ps.battlefield.some(c => c.id === cardId && isBeing(c))) {
      this.clickMyBeing(cardId);
      return;
    }
    const card = ps.hand.find(c => c.id === cardId);
    if (card) this.play(card, zone);
  }

  /** A card of the hand takes the place of another one. */
  private reorderHand(cardId: string, onto: string): void {
    const to = this.handOrder.indexOf(onto);
    if (to === -1 || !this.handOrder.includes(cardId)) return;
    this.handOrder = this.handOrder.filter(id => id !== cardId);
    this.handOrder.splice(to, 0, cardId);
    this.render();
  }

  /** Plays a card of the hand, let go over `zone` or clicked: at once, or after its dialog has asked what it is for or how it is paid. */
  private play(card: CardInstance, zone?: Zone): void {
    const why = whyNotPlay(this.gameState, this.seat.uid, card, this.seat.opponent);
    if (why !== null) {
      this.showNoticeToast(why);
      return;
    }
    const type = CARD_DEFS[card.defId]?.type;
    if (zone !== undefined && type !== 'spell' && type !== zone) return; // the other kind's row
    this.selectedCard = null;
    this.cancelling = null;
    switch (card.defId) {
      case 'ignite':
      case 'spike':
        this.selectedCard = card.id;
        this.render();
        this.dialogs.aim(card.id);
        break;
      case 'cancel': this.castCancel(card.id); break;
      case 'wasp': this.dialogs.wasp(card.id); break;
      default: this.tryMove({ t: 'playCard', cardId: card.id });
    }
  }

  /** The player's being, clicked in a fight: it attacks, or comes back; on defense it is picked to block, or put down. */
  private clickMyBeing(cardId: string): void {
    const gs = this.gameState;
    if (gs.phase !== 'combat') return;
    const myTurn = gs.currentTurn === this.seat.uid;
    if (gs.combatStep === 'attackers' && myTurn) {
      this.tryMove({ t: 'declareAttackers', cardIds: [cardId], on: !getPlayerState(gs, this.seat.uid).attackers.includes(cardId) });
    } else if (gs.combatStep === 'blocks' && !myTurn) {
      this.selectedCard = this.selectedCard === cardId ? null : cardId;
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
   * A Cancel of the hand, by a click or a drop. With one card on the stack, the opponent's, it takes that one at once.
   * Otherwise the player chooses, the cards of their own included: on the wide board with a click on the card in the
   * stack's pile, opened out (Escape, or another click on the Cancel, takes it back); on a phone, or with nothing on
   * the stack, in the Cancel's window. Both offer its other use too, a new Ancient.
   */
  private castCancel(cardId: string): void {
    const { stack } = this.gameState;
    if (stack.length === 1 && stack[0].playerId !== this.seat.uid) {
      this.selectedCard = null;
      this.tryMove({ t: 'playCard', cardId, target: stack[0].id });
      return;
    }
    this.selectedCard = cardId;
    if (this.wide?.matches && stack.length > 0) {
      this.cancelling = cardId;
      this.render();
      return;
    }
    this.render();
    this.dialogs.cancel(cardId);
  }

  /** The Cancel aimed at the stack takes the card `entryId` of its pile. */
  private cancelAt(entryId: string): void {
    const cardId = this.cancelling;
    if (cardId === null) return;
    this.stopCancelling();
    this.tryMove({ t: 'playCard', cardId, target: entryId });
  }

  /** The Cancel aimed at the stack leaves the game for a new Ancient instead. */
  private exileCancel(): void {
    const cardId = this.cancelling;
    if (cardId === null) return;
    this.stopCancelling();
    this.tryMove({ t: 'exileCancel', cardId });
  }

  /** The Cancel aimed at the stack goes back into the hand: nothing is cast. */
  private stopCancelling(): void {
    if (this.selectedCard === this.cancelling) this.selectedCard = null;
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
    if (this.tickId !== null) clearInterval(this.tickId);
    // Every timer of this screen, and Willow's.
    this.clock.clearAllTimeouts();
    this.sizes?.disconnect();
    this.blockLines.dispose();
    if (this.keyHandler) {
      document.removeEventListener('keydown', this.keyHandler);
      this.keyHandler = null;
    }
    this.wide?.removeEventListener('change', this.onWide);
    this.rulesTab.dispose();
    this.tips.detach();
    this.fx.dispose();
    this.side?.dispose();
    this.gestures.dispose();
    this.releaseDrags();
    this.rotateHint.remove();
    this.releaseZoom();
    this.unsubscribe();
    this.ctl.dispose(); // and with a local one Willow's driver
  }
}
