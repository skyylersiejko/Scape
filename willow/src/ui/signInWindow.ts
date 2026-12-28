// Play Online's window over the home page (N20.11, route #/signin): a heading, what the window
// holds, and at its foot the way on without an account. The owner, 24 Dec 2026: "when you click play
// online a popup with the signin container should pop up with the option to skip at the bottom and
// "continue as guest"". While the page connects the window says so (main.ts); then it holds the
// account page's own tabs and forms (screens/AccountScreen.ts in its window mode). main.ts loads it
// with the start screen, so that it stands as soon as Play Online is pressed.

import type { Navigate } from '../main';
import '../styles/dialogs.css';
import '../styles/signin.css';
import { el } from './dom';

/** The window's history entry was opened from the home page: Esc goes back to it. */
const FROM_HOME = 'scapeSignInFromHome';

/** What can take the keyboard in the window, in order. */
const FOCUSABLE = 'button:not([disabled]), input:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])';

export interface SignInWindowParts {
  /** The heading. The window is named after it, by its id. */
  readonly title: HTMLElement;
  /** What the window holds: the part that scrolls when the screen is low. */
  readonly content: HTMLElement;
  /** Continue as guest, or Continue once there is an account: on to the lobby. */
  readonly onContinue: () => void;
  /** Esc: the window closes, and the home page stays. */
  readonly onClose: () => void;
}

export class SignInWindow {
  /** The layer over the page, with the window in it. */
  readonly element: HTMLElement;
  private readonly box: HTMLElement;
  private readonly footText = el('p', { class: 'signin-foot-text', attrs: { id: 'signin-foot-text' } }, 'Casual games need no account.');
  private readonly button: HTMLButtonElement;
  private destroyed = false;

  constructor(private readonly parts: SignInWindowParts) {
    this.button = el('button', {
      attrs: { id: 'btn-signin-continue', type: 'button' },
      on: { click: () => parts.onContinue() },
    }, 'Continue as guest');
    this.box = el('div', {
      class: 'dialog signin-window',
      attrs: { id: 'signin-window', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': parts.title.id, tabindex: -1 },
    }, parts.title, parts.content, el('div', { class: 'signin-foot' }, this.footText, this.button));
    this.element = el('div', { class: 'overlay signin-layer', attrs: { id: 'signin-layer' } }, this.box);
    window.addEventListener('keydown', this.onKey, true);
  }

  /** The foot as a guest sees it ("Casual games need no account." and Continue as guest), or just Continue. */
  setGuest(guest: boolean): void {
    this.footText.hidden = !guest;
    this.button.textContent = guest ? 'Continue as guest' : 'Continue';
  }

  /**
   * Puts the keyboard in the window: on `target`, or on the window itself. Not where the player is in
   * the window already: what they type goes where they put it (a password manager too).
   */
  focus(target?: HTMLElement | null): void {
    if (this.destroyed) return;
    const at = document.activeElement;
    if (at instanceof HTMLElement && at !== this.box && this.box.contains(at)) return;
    (target && this.box.contains(target) ? target : this.box).focus({ preventScroll: true });
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    window.removeEventListener('keydown', this.onKey, true);
  }

  /** Esc closes the window; Tab goes round what is in it, and never out to the page behind. */
  private readonly onKey = (event: KeyboardEvent): void => {
    if (!this.element.isConnected) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      this.parts.onClose();
      return;
    }
    if (event.key !== 'Tab') return;
    const stops = [...this.box.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((stop) => !stop.closest('[hidden]'));
    if (stops.length === 0) return;
    const [first, last] = [stops[0], stops[stops.length - 1]];
    const at = document.activeElement;
    const inside = at instanceof HTMLElement && this.box.contains(at);
    if (!inside || (event.shiftKey ? at === first || at === this.box : at === last)) {
      event.preventDefault();
      (event.shiftKey ? last : first).focus();
    }
  };
}

/**
 * Marks the history entry that Play Online has just opened from the home page, so that Esc can go
 * back to that page instead of adding another one.
 */
export function markOpenedFromHome(): void {
  try {
    history.replaceState({ ...(history.state as object | null), [FROM_HOME]: true }, '');
  } catch {
    // Esc then opens a new home page; nothing else depends on it.
  }
}

/** Esc in the window: back to the home page it was opened from, or a new one in its place. */
export function closeToHome(navigate: Navigate): void {
  const state = history.state as Record<string, unknown> | null;
  if (state?.[FROM_HOME] === true) history.back();
  else navigate({ name: 'start' }, { replace: true });
}
