// The game screen's card action sheet and its in-app question.
//
// The sheet, the card's box: touching and holding a card (or tapping one that has no tap action),
// or a right-click, opens it with what the player may do with that card right now, from legal.ts
// (legalActionsForCard), plus "Card details" (a right-click opens those at once). Each item runs the
// same code of the game screen as the mouse's way to the same move.
//
// The question: the screen asks before what cannot be undone (conceding, the last landscape, Last
// Breath, leaving a match from the Ancient picker) in its own dialog instead of the browser's
// confirm(): confirm() stops every clock of the page while it is open, looks like the browser
// rather than the game, and some phones' browsers show it badly.
//
// Every render replaces the whole board, so the screen keeps the open sheet and question in its
// fields and draws them with each render, like its other dialogs; this module builds the markup
// and reads the gestures. Moves run in the click handlers, synchronously, as clicks on the board do.
import type { CardInstance } from '../types';
import type { GameAction } from '../game/actions/types';
import { CARD_DEFS } from '../game/constants';
import { esc } from './escape';
import { icon, type IconName } from './icons';
import '../styles/dialogs.css';
import '../styles/mobile.css';

// ── The question ─────────────────────────────────────────────────────────────────────────────

/** What the screen asks, and what it does on yes. */
export interface GameQuestion {
  /** The question: "Concede this game?". */
  readonly title: string;
  /** The icon before it. */
  readonly sign?: IconName;
  /** One line under it: what follows from yes. */
  readonly body: string;
  /** The yes button: what it does ("Concede"). */
  readonly confirm: string;
  /** The no button. Default: "Cancel". */
  readonly cancel?: string;
  /** Asked on the Ancient picker: the question goes when the board comes. Default: the board's. */
  readonly picker?: boolean;
  /** Yes: runs in the click handler of the confirm button, after the question is closed. */
  readonly onConfirm: () => void;
}

const QUESTION_IDS = {
  overlay: 'game-question',
  confirm: 'btn-question-confirm',
  cancel: 'btn-question-cancel',
} as const;

/** The question as an overlay of the board (or of the picker). Every text is escaped. */
export function questionHtml(q: GameQuestion): string {
  return `
    <div class="overlay game-question-overlay" id="${QUESTION_IDS.overlay}">
      <div class="dialog is-message" role="alertdialog" aria-modal="true"
        aria-labelledby="game-question-title" aria-describedby="game-question-body">
        <div class="dialog-title" id="game-question-title">${q.sign ? `${icon(q.sign)} ` : ''}${esc(q.title)}</div>
        <div class="dialog-body"><p class="dialog-text" id="game-question-body">${esc(q.body)}</p></div>
        <div class="dialog-foot">
          <button type="button" id="${QUESTION_IDS.cancel}">${esc(q.cancel ?? 'Cancel')}</button>
          <button type="button" id="${QUESTION_IDS.confirm}" class="btn-danger">${esc(q.confirm)}</button>
        </div>
      </div>
    </div>
  `;
}

/**
 * Wires a drawn question: the confirm button calls `yes`, the cancel button, Escape and a press
 * on the dimmed board around it call `no`. The cancel button takes the focus, so Enter from the
 * keyboard never gives up a game by accident.
 */
export function attachQuestion(root: ParentNode, yes: () => void, no: () => void): void {
  const overlay = root.querySelector<HTMLElement>(`#${QUESTION_IDS.overlay}`);
  if (!overlay) return;
  overlay.querySelector(`#${QUESTION_IDS.confirm}`)?.addEventListener('click', yes);
  overlay.querySelector(`#${QUESTION_IDS.cancel}`)?.addEventListener('click', no);
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) no();
  });
  overlay.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    no();
  });
  overlay.querySelector<HTMLElement>(`#${QUESTION_IDS.cancel}`)?.focus();
}

// ── The sheet ────────────────────────────────────────────────────────────────────────────────

/** The sheet's items, each the same move as the mouse's way to it. */
export type SheetItemId =
  | 'play' | 'use-ancient' | 'exile-cancel' | 'sacrifice-landscape' | 'ritual-add' | 'ritual-draw' | 'ritual-remove'
  | 'attack' | 'no-attack' | 'no-block' | 'discard-three' | 'details';

export interface SheetItem {
  readonly id: SheetItemId;
  readonly icon: IconName;
  readonly label: string;
  /** The card on the stack that it is about. */
  readonly at?: string;
}

/**
 * The items for one of the player's own cards, from its legal actions (legalActionsForCard),
 * then "Card details". Several actions of one kind (Use Ancient at each target, the three cards
 * to discard) are one item: it opens the screen's own way to choose. Legal actions without an
 * item (playing, blocking, the discard that is owed, the rituals menu) keep their ways on the board.
 */
export function sheetItems(actions: readonly GameAction[]): SheetItem[] {
  const has = (t: GameAction['t'], on?: boolean) =>
    actions.some(a => a.t === t && (on === undefined || (a.t === 'declareAttackers' && a.on === on)));
  const items: SheetItem[] = [];
  if (has('useAncient')) items.push({ id: 'use-ancient', icon: 'ancient', label: 'Use Ancient' });
  if (has('exileCancel')) items.push({ id: 'exile-cancel', icon: 'ancient', label: 'Exile it for a new Ancient' });
  if (has('sacrificeLandscape')) items.push({ id: 'sacrifice-landscape', icon: 'flame', label: 'Sacrifice (+1 WP)' });
  if (has('ritualAdd')) items.push({ id: 'ritual-add', icon: 'ritual', label: 'Add to ritual' });
  if (has('ritualDraw')) items.push({ id: 'ritual-draw', icon: 'draw', label: 'Draw a card for both' });
  if (has('ritualRemove')) items.push({ id: 'ritual-remove', icon: 'return', label: 'Return from ritual' });
  if (has('declareAttackers', true)) items.push({ id: 'attack', icon: 'attack', label: 'Attack' });
  if (has('declareAttackers', false)) items.push({ id: 'no-attack', icon: 'hand', label: "Don't attack" });
  if (has('withdrawBlockers')) items.push({ id: 'no-block', icon: 'hand', label: "Don't block" });
  if (has('discardThree')) items.push({ id: 'discard-three', icon: 'discard', label: 'Discard 3, draw 1' });
  items.push({ id: 'details', icon: 'info', label: 'Card details' });
  return items;
}

/** What the sheet shows: a card, whose it is, its items, and whether its details are open. */
export interface SheetView {
  readonly card: CardInstance;
  readonly mine: boolean;
  /** What it costs its player now. */
  readonly price: number;
  readonly items: readonly SheetItem[];
  readonly details: boolean;
}

/** Ids of the sheet's parts, for the screen's listeners and for tests. */
export const SHEET_IDS = {
  overlay: 'card-sheet',
  close: 'btn-sheet-close',
} as const;

/** The card's kind and numbers in one line, as markup: "Being · 3/3 · 2" with the landscape's icon before the price, "Spell · 2 WP". */
export function cardLine(card: CardInstance, price: number): string {
  const def = CARD_DEFS[card.defId];
  if (!def) return '';
  const parts: string[] = [];
  if (def.isAncient || def.type === 'ancient') parts.push('Ancient');
  else if (def.type === 'being') parts.push('Being', `${def.power}/${def.toughness}`, `${icon('landscape', { label: 'landscapes' })}${price}`);
  else if (def.type === 'spell') parts.push('Spell', `${price} WP`);
  else parts.push('Landscape');
  if (def.isFlyer) parts.push('Flyer');
  if (card.exhausted) parts.push('Exhausted');
  if (card.counters > 0) parts.push(`Damage ${card.counters}`);
  return parts.join(' · ');
}

/**
 * The sheet as an overlay of the board: at the bottom of a phone's screen, in the middle of a
 * larger one. Its body scrolls when the screen is low; Close stays in sight.
 */
export function sheetHtml(view: SheetView): string {
  const def = CARD_DEFS[view.card.defId];
  const name = def?.name ?? view.card.defId;
  const image = def?.imageUrl
    ? `<div class="card-sheet-picture"><img class="card-sheet-image" src="${esc(def.imageUrl)}" alt="" onerror="this.style.display='none'" /></div>`
    : '';
  const details = view.details ? `
      <div class="card-sheet-details">
        ${image}
        <p class="card-sheet-desc">${esc(def?.description ?? '')}</p>
      </div>` : '';
  const items = view.items
    .filter(item => !(view.details && item.id === 'details'))
    .map(item => `<button type="button" class="card-sheet-item" data-item="${item.id}"${item.at === undefined ? '' : ` data-at="${esc(item.at)}"`}>${icon(item.icon)} ${esc(item.label)}</button>`)
    .join('');
  return `
    <div class="overlay card-sheet-overlay" id="${SHEET_IDS.overlay}" data-card="${esc(view.card.id)}">
      <div class="card-sheet" role="dialog" aria-modal="true" aria-labelledby="card-sheet-title" tabindex="-1">
        <div class="card-sheet-head">
          <div class="card-sheet-title" id="card-sheet-title">${esc(name)}${view.mine ? '' : ' <span class="card-sheet-whose">(opponent)</span>'}</div>
          <div class="card-sheet-line">${cardLine(view.card, view.price)}</div>
        </div>
        <div class="card-sheet-body">
          ${details}
          ${items ? `<div class="card-sheet-items">${items}</div>` : ''}
        </div>
        <button type="button" id="${SHEET_IDS.close}" class="card-sheet-close">Close</button>
      </div>
    </div>
  `;
}

/** A press this soon after the sheet opened is the end of the gesture that opened it, not a choice. */
export const SHEET_GUARD_MS = 350;

/**
 * Wires a drawn sheet: an item calls `choose`, Close, Escape and a press beside the sheet call
 * `close`. Presses within SHEET_GUARD_MS of `openedAt` (on `now`'s clock) are ignored: the second
 * tap of a double tap lands where the sheet now is.
 */
export function attachSheet(
  root: ParentNode, now: () => number, openedAt: number,
  choose: (item: SheetItemId, at?: string) => void, close: () => void,
): void {
  const overlay = root.querySelector<HTMLElement>(`#${SHEET_IDS.overlay}`);
  if (!overlay) return;
  const settled = () => now() - openedAt >= SHEET_GUARD_MS;
  overlay.querySelectorAll<HTMLElement>('.card-sheet-item').forEach(button => {
    button.addEventListener('click', () => {
      if (settled()) choose(button.dataset.item as SheetItemId, button.dataset.at);
    });
  });
  overlay.querySelector(`#${SHEET_IDS.close}`)?.addEventListener('click', () => {
    if (settled()) close();
  });
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay && settled()) close();
  });
  overlay.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    close();
  });
}

// ── The gestures ─────────────────────────────────────────────────────────────────────────────

/** Touch and hold this long to open a card's sheet. */
export const LONG_PRESS_MS = 450;
/** A finger that moves farther than this is scrolling, not holding. */
export const LONG_PRESS_SLOP_PX = 10;
/** A finger that has come this far up or down when it lifts has drawn the hand there. */
export const SWIPE_PX = 40;

/** The clock gestures are timed with: the screen's GameClock, so they end with its timers. */
export interface GestureClock {
  later(fn: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearLater(id: ReturnType<typeof setTimeout> | null): void;
}

export interface GestureHandlers {
  /** A finger held a card still for LONG_PRESS_MS. */
  longPress(cardId: string): void;
  /** A finger tapped a card. True when the tap was taken: the click goes no further. */
  tap(cardId: string): boolean;
  /** A finger drew the player's hand up, or down. Down not while a hand that scrolls has its first row out of view. */
  drawHand(up: boolean): void;
}

/** A card under `target` that a finger can touch: one of the board or of its stack, or of an open yard. Not in any other dialog. */
function cardUnder(target: EventTarget | null): HTMLElement | null {
  if (!(target instanceof Element)) return null;
  const card = target.closest<HTMLElement>('.card[data-id], .stack-entry[data-id]');
  return card && (!card.closest('.overlay') || card.closest('.graveyard-grid')) ? card : null;
}

/**
 * Touch and hold, and a finger's taps, on the cards of a board that is drawn whole at every
 * render: the listeners sit on the screen's root element, which stays, and look for the card
 * under the finger when it comes down. Only a finger or a pen starts a long press; a mouse's
 * clicks, double-clicks, right-clicks and drags pass untouched.
 *
 * A finger that draws the hand up or down is followed by its touch: the browser takes a moving finger
 * for one that scrolls, and then the pointer's lift is never heard.
 *
 * On a finger the browser's own long-press reactions are taken out: its context menu (Android
 * fires contextmenu, which the board would take as a mouse's right-click: the box at once, without
 * the guard that the hold's lift needs) and a drag of a draggable card (the hand's order and the
 * drops stay the mouse's).
 */
export class CardGestures {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private held: { pointerId: number; x: number; y: number; cardId: string } | null = null;
  /** Where a finger came down on the hand, and whether the hand was scrolled then. */
  private drawn: { x: number; y: number; scrolled: boolean } | null = null;
  private finger = false;
  /** A long press opened a sheet: the click that may follow its lift is not a tap. */
  private swallowClick = false;
  private readonly listeners: Array<[string, EventListener, boolean]>;

  constructor(
    private readonly root: HTMLElement,
    private readonly clock: GestureClock,
    private readonly on: GestureHandlers,
  ) {
    this.listeners = [
      ['pointerdown', (e) => this.down(e as PointerEvent), true],
      ['pointermove', (e) => this.move(e as PointerEvent), true],
      ['pointerup', (e) => this.lift(e as PointerEvent), true],
      ['pointercancel', (e) => this.lift(e as PointerEvent), true],
      ['click', (e) => this.click(e as MouseEvent), true],
      ['contextmenu', (e) => this.contextMenu(e as MouseEvent), true],
      ['dragstart', (e) => this.dragStart(e), true],
      ['touchstart', (e) => this.touchDown(e as TouchEvent), true],
      ['touchend', (e) => this.touchUp(e as TouchEvent), true],
    ];
    // The touches are only watched: a list goes on scrolling at once.
    for (const [type, fn, capture] of this.listeners) root.addEventListener(type, fn, { capture, passive: type.startsWith('touch') });
  }

  /** The last pointer that came down was a finger or a pen. */
  get byFinger(): boolean {
    return this.finger;
  }

  /** Stop a long press that is under way (the match ended, or the screen is going). */
  cancel(): void {
    this.clock.clearLater(this.timer);
    this.timer = null;
    this.held = null;
  }

  dispose(): void {
    this.cancel();
    for (const [type, fn, capture] of this.listeners) this.root.removeEventListener(type, fn, capture);
  }

  private down(e: PointerEvent): void {
    this.cancel();
    this.swallowClick = false;
    this.finger = e.pointerType === 'touch' || e.pointerType === 'pen';
    if (!this.finger || !e.isPrimary) return;
    const card = cardUnder(e.target);
    if (!card) return;
    this.held = { pointerId: e.pointerId, x: e.clientX, y: e.clientY, cardId: card.dataset.id! };
    this.timer = this.clock.later(() => {
      this.timer = null;
      const held = this.held;
      this.held = null;
      this.drawn = null;
      if (!held) return;
      this.swallowClick = true;
      this.on.longPress(held.cardId);
    }, LONG_PRESS_MS);
  }

  private move(e: PointerEvent): void {
    const held = this.held;
    if (!held || e.pointerId !== held.pointerId) return;
    if (Math.hypot(e.clientX - held.x, e.clientY - held.y) > LONG_PRESS_SLOP_PX) this.cancel();
  }

  private lift(e: PointerEvent): void {
    if (this.held && e.pointerId === this.held.pointerId) this.cancel();
  }

  private click(e: MouseEvent): void {
    if (this.swallowClick) {
      this.swallowClick = false;
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    if (!this.finger) return;
    const card = cardUnder(e.target);
    if (card && this.on.tap(card.dataset.id!)) {
      e.preventDefault();
      e.stopPropagation();
    }
  }

  private touchDown(e: TouchEvent): void {
    const hand = e.target instanceof Element ? e.target.closest('#hand-area') : null;
    const [finger] = e.touches;
    this.drawn = hand && e.touches.length === 1 ? { x: finger.clientX, y: finger.clientY, scrolled: hand.scrollTop > 0 } : null;
  }

  private touchUp(e: TouchEvent): void {
    const { drawn } = this;
    this.drawn = null;
    if (!drawn) return;
    const [finger] = e.changedTouches;
    const down = finger.clientY - drawn.y;
    if (Math.abs(down) < SWIPE_PX || Math.abs(down) < Math.abs(finger.clientX - drawn.x)) return;
    if (down < 0 || !drawn.scrolled) this.on.drawHand(down < 0);
  }

  private contextMenu(e: MouseEvent): void {
    // Where the browser says which pointer it was, that decides; elsewhere the last one down.
    const type = (e as Partial<PointerEvent>).pointerType;
    const finger = type ? type === 'touch' || type === 'pen' : this.finger;
    if (!finger) return;
    e.preventDefault();
    e.stopPropagation();
  }

  private dragStart(e: Event): void {
    if (!this.finger) return;
    e.preventDefault();
    e.stopPropagation();
  }
}
