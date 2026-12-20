// The space bar on the match screen. It passes priority, unless it belongs to what has the focus: a
// button, a link, a box, a list or a field that the player went to with the keyboard.
//
// A button that was clicked with the mouse keeps the focus too, and a browser counts it as reached
// with the keyboard as soon as any key is pressed (:focus-visible), so nothing there tells the two
// apart. Whoever plays with the mouse passes with Space: so after a click a button gives the focus
// back (giveBack), and what has it then was reached on purpose (keepsSpace).

/** Whether a press of the space bar is for `target`, where it happened, and not for the board. */
export const keepsSpace = (target: EventTarget | null): boolean =>
  target instanceof Element && target.matches('button, a[href], input, select, textarea, [contenteditable]');

/** For `click` on whatever holds the buttons: after the mouse or a finger. A key's click has detail 0. */
export function giveBack({ detail, currentTarget }: MouseEvent): void {
  const { activeElement } = document;
  if (detail > 0 && activeElement instanceof HTMLButtonElement && currentTarget instanceof Node && currentTarget.contains(activeElement)) {
    activeElement.blur();
  }
}
