// The mouse dragging a card of the board (src/screens/board/dragging.ts), as the browser sends it: the press on the
// card, the pointer's moves over what it passes, the release over where the card is let go, and the click that
// comes with that release. A test's board has no layout: each event goes to the element it is said to be over.

/** One event of the mouse's main button, at (x, y) in the window. */
export const mouse = (kind: 'pointerdown' | 'pointermove' | 'pointerup', x = 0, y = 0, pointerType = 'mouse'): PointerEvent =>
  new PointerEvent(kind, { bubbles: true, cancelable: true, pointerType, pointerId: 1, button: 0, clientX: x, clientY: y });

/** The press on `card`. */
export const press = (card: Element): boolean => card.dispatchEvent(mouse('pointerdown'));

/** The pointer, still pressed, over `at`: far enough from where it was pressed to take the card along. */
export const moveOver = (at: Element): boolean => at.dispatchEvent(mouse('pointermove', 40, 40));

/** The release over `at`, and the click that the browser sends with it there. */
export function release(at: Element): void {
  at.dispatchEvent(mouse('pointerup', 40, 40));
  at.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
}

/** `card` taken to `onto` and let go there. */
export function drag(card: Element, onto: Element): void {
  press(card);
  moveOver(onto);
  release(onto);
}
