// Dragging a card with the mouse: one of the hand, of the player's beings or of their landscapes goes onto
// a zone of the board (data-drop), or one of the hand to another place in it. The listeners stay on the
// board's root through every drawing. A finger doesn't drag: it has the card's sheet (ui/CardActionSheet.ts).

/** Where a card can be let go on the board. */
export type Zone = 'being' | 'landscape' | 'attack' | 'ritual';

export interface Drops {
  /** The card was let go over that zone. */
  readonly onZone: (cardId: string, zone: Zone) => void;
  /** A card of the hand was let go over another one there. */
  readonly onHandCard: (cardId: string, onto: string) => void;
}

const DRAGS = '.hand-card, #my-being-zone .card, #my-landscapes .card';

export function attachDragging(root: HTMLElement, { onZone, onHandCard }: Drops): void {
  /** The card under way. */
  let dragged: string | null = null;
  const unmark = (el: Element): void => el.classList.remove('drag-over', 'drag-over-card');
  const under = (e: Event, what: string): HTMLElement | null => (e.target as Element).closest<HTMLElement>(what);
  /** What the card is over: a card of the hand, or a zone. */
  const over = (e: Event): HTMLElement | null => under(e, '.hand-card, [data-drop]');

  root.addEventListener('dragstart', (e) => {
    const card = under(e, DRAGS);
    if (!card) return;
    dragged = card.dataset.id!;
    card.classList.add('dragging');
    if (e.dataTransfer) {
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', dragged);
    }
    // On the card itself, which a drawing may have taken off the board by then.
    card.addEventListener('dragend', () => {
      dragged = null;
      card.classList.remove('dragging');
      root.querySelectorAll('.drag-over, .drag-over-card').forEach(unmark);
    }, { once: true });
  });

  root.addEventListener('dragover', (e) => {
    const at = over(e);
    if (!at) return;
    e.preventDefault(); // it may be let go here
    if (at.dataset.drop) at.classList.add('drag-over');
    else if (dragged !== null && dragged !== at.dataset.id) at.classList.add('drag-over-card');
  });

  root.addEventListener('dragleave', (e) => {
    const at = over(e);
    if (at) unmark(at);
  });

  root.addEventListener('drop', (e) => {
    const at = over(e);
    if (!at) return;
    e.preventDefault();
    unmark(at);
    const cardId = dragged ?? e.dataTransfer?.getData('text/plain') ?? '';
    dragged = null;
    if (cardId === '') return;
    if (at.dataset.drop) onZone(cardId, at.dataset.drop as Zone);
    else if (cardId !== at.dataset.id) onHandCard(cardId, at.dataset.id!);
  });
}
