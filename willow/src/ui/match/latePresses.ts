// Presses that come too late: meant for a window that the game has just passed by itself, online
// (AutoPassChip.ts) or against Willow (screens/GameScreen.ts).
import '../../styles/autopass.css';
import { el } from '../dom';

/** How long after an automatic pass a press may still have been meant for the window it closed. */
export const LATE_PRESS_MS = 500;

/** The board's buttons that pass: in the action bar, in the stack popup, at blocks, and whatever stands where Pass Priority does on the wide board and on a phone's. */
const PASS_BUTTONS = '#btn-pass-priority, #btn-pass-in-stack, #btn-done-blocks, .foot-right > button, .next-step > button';

/**
 * Keeps a press that was meant for a window the game has just passed from doing something
 * else. People press Pass Priority or Space at about the time the automatic pass goes out,
 * and on their own turn both then mean something new: End Turn stands where Pass Priority
 * was, and Space ends the phase.
 *
 * From hold() until release() Space does nothing, and the places of the pass buttons take
 * no clicks. A shield is a little smaller than its button, so nothing that appears there is
 * ever covered completely.
 */
export function latePresses() {
  const EDGE = 3;
  const shields = el('div', { attrs: { 'aria-hidden': 'true' } });
  let timer: ReturnType<typeof setTimeout> | undefined;

  const onKey = (event: KeyboardEvent): void => {
    const typing = event.target instanceof HTMLElement && event.target.matches('input, textarea, [contenteditable]');
    if (event.code !== 'Space' || typing) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  const drop = (): void => {
    window.removeEventListener('keydown', onKey, true);
    shields.replaceChildren();
  };

  return {
    shields,
    hold(): void {
      clearTimeout(timer);
      shields.replaceChildren(...[...document.querySelectorAll(PASS_BUTTONS)].map((button) => {
        const { left, top, width, height } = button.getBoundingClientRect();
        const shield = el('div', { class: 'auto-pass-shield' });
        Object.assign(shield.style, {
          left: `${left + EDGE}px`, top: `${top + EDGE}px`, width: `${width - 2 * EDGE}px`, height: `${height - 2 * EDGE}px`,
        });
        return shield;
      }));
      window.addEventListener('keydown', onKey, true);
    },
    release(inMs: number): void {
      clearTimeout(timer);
      if (inMs > 0) timer = setTimeout(drop, inMs);
      else drop();
    },
  };
}
