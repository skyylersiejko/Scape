// The board on a phone (p1-mobile; retention §6.3, §6.5): the hint to turn a phone held upright,
// and the zoom lock of the board routes.
//
// Phones play in landscape. A phone held upright (portrait, at most 600 px wide) sees "Turn your
// phone sideways" over the board, with "Play anyway". The hint never pauses anything: the clocks
// keep running under it, and it says so. A finished game shows its result without it. Whether it
// shows is the stylesheet's (mobile.css), so turning the phone needs no code; "Play anyway" hides
// it for the rest of the browser tab's session.
//
// Zoom: index.html lets the player zoom every page (WCAG 1.4.4). The board takes it away while it
// is on screen, because a pinch fights the long press and the board's own gestures.
import '../styles/mobile.css';

/** Session storage: the player chose to play upright. */
export const PLAY_ANYWAY_KEY = 'scape.rotate.v1';

function readAnyway(): boolean {
  try {
    return sessionStorage.getItem(PLAY_ANYWAY_KEY) === 'anyway';
  } catch {
    return false;
  }
}

function saveAnyway(): void {
  try {
    sessionStorage.setItem(PLAY_ANYWAY_KEY, 'anyway');
  } catch {
    // Storage refused (a private window): the choice holds for this board only.
  }
}

/**
 * The hint's element. The board is drawn whole at every render, so its screen puts this same
 * element back after each render (attachTo); the element keeps its state.
 */
export class RotateHint {
  readonly el: HTMLElement;

  constructor() {
    this.el = document.createElement('div');
    this.el.className = 'rotate-hint';
    this.el.setAttribute('role', 'dialog');
    this.el.setAttribute('aria-labelledby', 'rotate-hint-title');
    this.el.innerHTML = `
      <div class="rotate-hint-box">
        <div class="rotate-hint-phone" aria-hidden="true"></div>
        <div class="rotate-hint-title" id="rotate-hint-title">Turn your phone sideways</div>
        <p class="rotate-hint-text">The board is made for a phone on its side. The game goes on meanwhile: your clock keeps running.</p>
        <button type="button" id="btn-rotate-anyway" class="btn-gold">Play anyway</button>
      </div>
    `;
    this.el.hidden = readAnyway();
    this.el.querySelector('#btn-rotate-anyway')?.addEventListener('click', () => {
      saveAnyway();
      this.el.hidden = true;
    });
  }

  /** Put the hint (back) on `parent`, over the board. */
  attachTo(parent: HTMLElement): void {
    if (this.el.parentElement !== parent) parent.appendChild(this.el);
  }

  remove(): void {
    this.el.remove();
  }
}

/** The page's viewport meta tag, if there is one. */
function viewportMeta(): HTMLMetaElement | null {
  return typeof document === 'undefined' ? null : document.querySelector<HTMLMetaElement>('meta[name="viewport"]');
}

/** What the board adds to the viewport: no zoom (iOS Safari lets a pinch zoom all the same). */
const NO_ZOOM = ['maximum-scale=1.0', 'user-scalable=no'];

/** Boards holding the lock, and the meta's content from before the first. */
let locks = 0;
let zoomable: string | null = null;

/**
 * Take zoom away while a board is on screen; the returned function gives it back. Locks nest
 * (the next route's board may open before the last one is gone): zoom comes back with the last
 * release.
 */
export function lockZoom(): () => void {
  const meta = viewportMeta();
  if (!meta) return () => {};
  if (locks === 0) {
    zoomable = meta.content;
    const parts = zoomable.split(',').map(p => p.trim())
      .filter(p => p !== '' && !/^(maximum-scale|user-scalable)\s*=/.test(p));
    meta.content = [...parts, ...NO_ZOOM].join(', ');
  }
  locks += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    locks -= 1;
    if (locks === 0 && zoomable !== null) {
      meta.content = zoomable;
      zoomable = null;
    }
  };
}
