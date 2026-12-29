// Dragging a card with the mouse: one of the hand, of the player's beings or of their landscapes goes onto
// a zone of the board (data-drop), or one of the hand to another place in it. The card itself goes along, in
// front of everything, held where the pointer took it, and its place stays, dimmed. Let go over a zone or over
// another card of the hand, it goes there; anywhere else, or on Escape, it goes back. Pressed and let go without
// moving, it is a click. The browser's own drag is not used: its picture of the card is see-through, and it sits
// where the browser puts it, not where the pointer took the card. The board's root keeps the listeners through
// every drawing. A finger doesn't drag: it has the card's sheet (ui/CardActionSheet.ts).

/** Where a card can be let go on the board. `table`: anywhere else on it, the stack included, for a spell of the hand. */
export type Zone = 'being' | 'landscape' | 'attack' | 'ritual' | 'table';

export interface Drops {
  /** The card was let go over that zone; `pick`: over that card on the stack. */
  readonly onZone: (cardId: string, zone: Zone, pick?: string) => void;
  /** The card comes along now. Null: it doesn't any more, before it is told where it was let go. */
  readonly onHeld: (cardId: string | null) => void;
  /** Whether the card can be let go anywhere on the table. */
  readonly anywhere: (cardId: string) => boolean;
  /** A card of the hand was let go over another one there. */
  readonly onHandCard: (cardId: string, onto: string) => void;
}

/**
 * The cards that can be dragged: every card of the hand, at any time (its place in the hand is the player's), and the
 * player's beings and landscapes. What a drop does, the screen decides (GameScreen.dropOnZone): it may say no.
 */
const DRAGS = '.hand-card, #my-being-zone .card, #my-landscapes .card';
/** How far the pointer goes, pressed on a card, before the card comes along: less is a click. */
const START_PX = 10;
/** How the card under way leans. */
const TILT = 'rotate(4deg)';

/** A card pressed with the mouse, that has not come along yet. */
interface Press {
  readonly id: string;
  readonly card: HTMLElement;
  readonly pointerId: number;
  readonly x: number;
  readonly y: number;
}

/** The card under way: the copy of it that follows the pointer, where the pointer holds it, and what it is over. */
interface Held {
  readonly id: string;
  readonly copy: HTMLElement;
  readonly gx: number;
  readonly gy: number;
  readonly watch: MutationObserver;
  at: HTMLElement | null;
}

/**
 * How much larger than its box a card is drawn (a card of the hand under the pointer grows), and whether it is
 * turned (one that lies). Read from its transform as the browser has worked it out.
 */
function drawnAs(card: HTMLElement): { scale: number; turned: boolean } {
  const m = /^matrix\(([^,]+),\s*([^,]+)/.exec(getComputedStyle(card).transform);
  if (!m) return { scale: 1, turned: false };
  const [a, b] = [Number(m[1]), Number(m[2])];
  return { scale: Math.hypot(a, b) || 1, turned: Math.abs(b) > 1e-3 };
}

/** Lets the mouse drag the cards of `root`. Returns what stops it, and the drag under way. */
export function attachDragging(root: HTMLElement, { onZone, onHeld, onHandCard, anywhere }: Drops): () => void {
  /** From the press on a card to its release. */
  let pressed: Press | null = null;
  /** The card came along during this press (it may have gone back on Escape since). */
  let moved = false;
  let held: Held | null = null;

  const unmark = (el: Element): void => el.classList.remove('drag-over', 'drag-over-card');
  const placeOf = (id: string): HTMLElement | null => root.querySelector<HTMLElement>(`.card[data-id="${id}"]`);
  /** What the pointer is over: a card of the hand, or a zone. The card under way lets the pointer through. */
  const over = (target: EventTarget | null, id: string): HTMLElement | null => {
    const at = target instanceof Element ? target.closest<HTMLElement>('.hand-card, [data-drop]') : null;
    // The decks and the yards on the table take nothing.
    return at?.dataset.drop === 'table' && (!anywhere(id) || (target as Element).closest('.piles')) ? null : at;
  };
  /** What lights up when the card is over it. For the table that is the stack's box, if there is one. */
  const lit = (at: HTMLElement): HTMLElement | null => (at.dataset.drop === 'table' ? root.querySelector<HTMLElement>('.stack-popup') : at);

  /** Where the last drag was let go, until the click that comes with that release. */
  let releasedOn: Element | null = null;
  /**
   * The click that the browser sends with the release of a drag, on what holds both of its ends (so also where it
   * was let go): not a click. When the drop drew the board anew, that place is gone, and no click comes.
   */
  const swallow = (e: Event): void => {
    const on = releasedOn;
    stopSwallowing();
    if (!on?.isConnected || !(e.target instanceof Node) || !e.target.contains(on)) return;
    e.stopPropagation();
    e.preventDefault();
  };
  const stopSwallowing = (): void => {
    releasedOn = null;
    window.removeEventListener('click', swallow, true);
  };

  const onMove = (e: Event): void => move(e as PointerEvent);
  const onUp = (e: Event): void => release(e as PointerEvent);
  const onCancel = (): void => {
    back();
    endPress();
  };
  const onKey = (e: KeyboardEvent): void => {
    if (e.key !== 'Escape' || !held) return;
    e.preventDefault();
    e.stopPropagation();
    back();
  };
  const listen = (on: boolean): void => {
    const turn = on ? window.addEventListener.bind(window) : window.removeEventListener.bind(window);
    turn('pointermove', onMove, true);
    turn('pointerup', onUp, true);
    turn('pointercancel', onCancel, true);
    turn('keydown', onKey as EventListener, true);
    turn('blur', onCancel);
  };

  // The browser's own drag of a card never starts: the card itself is moved.
  const noNativeDrag = (e: Event): void => {
    if ((e.target as Element).closest(DRAGS)) e.preventDefault();
  };
  root.addEventListener('dragstart', noNativeDrag);

  const press = (e: PointerEvent): void => {
    stopSwallowing();
    if (e.pointerType !== 'mouse' || e.button !== 0 || e.ctrlKey || pressed) return;
    const card = (e.target as Element).closest<HTMLElement>(DRAGS);
    if (!card?.dataset.id) return;
    pressed = { id: card.dataset.id, card, pointerId: e.pointerId, x: e.clientX, y: e.clientY };
    moved = false;
    listen(true);
  };
  root.addEventListener('pointerdown', press);

  /** The card comes along: a copy of it, held where the pointer took it; the card stays in its place, dimmed. */
  function lift(p: Press): Held {
    const { card } = p;
    const box = card.getBoundingClientRect();
    const { scale, turned } = drawnAs(card);
    const [w, h] = [card.offsetWidth, card.offsetHeight];
    // A card that lies is held by its middle, upright.
    const gx = turned ? w / 2 : (p.x - box.left) / scale;
    const gy = turned ? h / 2 : (p.y - box.top) / scale;
    const copy = card.cloneNode(true) as HTMLElement;
    for (const name of ['id', 'data-id', 'draggable']) copy.removeAttribute(name);
    copy.classList.remove('can-play', 'selected', 'dragging', 'drag-over-card', 'exhausted');
    copy.classList.add('held-card');
    copy.setAttribute('aria-hidden', 'true');
    Object.assign(copy.style, {
      width: `${w}px`, height: `${h}px`, left: `${p.x - gx}px`, top: `${p.y - gy}px`,
      transformOrigin: `${gx}px ${gy}px`, transform: `${TILT} scale(${scale})`,
    });
    root.append(copy);
    card.classList.add('dragging');
    root.classList.add('drag-on');
    // A drawing of the board meanwhile takes the copy away and draws the card anew: both are put back as they were.
    const watch = new MutationObserver(() => {
      if (!held) return;
      if (!held.copy.isConnected) root.append(held.copy);
      placeOf(held.id)?.classList.add('dragging');
    });
    watch.observe(root, { childList: true, subtree: true });
    return { id: p.id, copy, gx, gy, watch, at: null };
  }

  function move(e: PointerEvent): void {
    if (!pressed || e.pointerId !== pressed.pointerId) return;
    if (!held) {
      // Once gone back on Escape, the card stays for the rest of this press.
      if (moved || Math.hypot(e.clientX - pressed.x, e.clientY - pressed.y) < START_PX) return;
      held = lift(pressed);
      moved = true;
      onHeld(held.id);
    }
    held.copy.style.left = `${e.clientX - held.gx}px`;
    held.copy.style.top = `${e.clientY - held.gy}px`;
    const at = over(e.target, held.id);
    const before = held.at && lit(held.at);
    if (at !== held.at && before) unmark(before);
    held.at = at;
    if (!at) return;
    if (at.dataset.drop) lit(at)?.classList.add('drag-over');
    else if (at.dataset.id !== held.id) at.classList.add('drag-over-card');
  }

  /** The release: the card under way goes where it is let go, or back. After a drag, the click that comes with it is not one. */
  function release(e: PointerEvent): void {
    if (!pressed || e.pointerId !== pressed.pointerId) return;
    const was = held;
    const at = was ? over(e.target, was.id) : null;
    const pick = at?.dataset.drop ? (e.target as Element).closest<HTMLElement>('[data-cancel-at]')?.dataset.cancelAt : undefined;
    back();
    if (moved && e.target instanceof Element) {
      releasedOn = e.target;
      window.addEventListener('click', swallow, true);
      // It comes with the release, before this.
      setTimeout(stopSwallowing, 0);
    }
    endPress();
    if (!was || !at) return;
    if (at.dataset.drop) onZone(was.id, at.dataset.drop as Zone, pick);
    else if (at.dataset.id && at.dataset.id !== was.id) onHandCard(was.id, at.dataset.id);
  }

  /** The card under way, if any, back in its place: the copy gone, nothing marked. */
  function back(): void {
    const was = held;
    held = null;
    if (!was) return;
    was.watch.disconnect();
    was.copy.remove();
    placeOf(was.id)?.classList.remove('dragging');
    root.classList.remove('drag-on');
    root.querySelectorAll('.drag-over, .drag-over-card').forEach(unmark);
    onHeld(null);
    if (was.at) unmark(was.at); // it may stand over the board, not on it: the chat's tab at the ritual zone
  }

  function endPress(): void {
    pressed = null;
    moved = false;
    listen(false);
  }

  return () => {
    back();
    endPress();
    stopSwallowing();
    root.removeEventListener('dragstart', noNativeDrag);
    root.removeEventListener('pointerdown', press);
  };
}
