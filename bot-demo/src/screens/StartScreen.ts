// Start screen: logo, Start (a game against Willow) and Play Online, over the lobby's dusk landscape.
//
// Before all of that, when there is one: the online match this browser has left and not seen the
// result of (#match-waiting). The page and the desktop app open here after a restart, while that
// match goes on.

import { browserStore, type KeyValueStore } from '../match/online/storage';
import { LIMITS, SECRET_STORAGE_PREFIX, isMatchId, type MatchId } from '../net/contract';
import { onlineAvailable } from '../net/firebase';
import { onlineLimits } from '../net/limits';
import { pushIdTime } from '../net/pushId';
import '../styles/match-status.css';
import { el } from '../ui/dom';
import { landscape } from '../ui/landscape';
import { clockText } from '../ui/match/ConnectionBanner';

const LOGO_URL = `${import.meta.env.BASE_URL}cards/Scape_logo.png`;

function buildStartMarkup(): string {
  return `
    <div style="position:relative;display:flex;flex-direction:column;align-items:center;justify-content:center;height:100vh;gap:24px;background:rgba(51, 0, 51);">
      <img src="${LOGO_URL}" alt="Scape" style="max-width:min(420px,80vw);height:auto;" />
      <button id="btn-play" style="
        font-family:'Press Start 2P',monospace;
        font-size:14px;
        padding:16px 48px;
        background:var(--gold,#ffd700);
        color:#000;
        border:2px solid var(--gold,#ffd700);
        cursor:pointer;
      ">Start</button>
      <button id="btn-play-online" style="
        font-family:'Press Start 2P',monospace;
        font-size:14px;
        padding:16px 48px;
        background:#120830cc;
        color:var(--gold,#ffd700);
        border:2px solid var(--gold,#ffd700);
        cursor:pointer;
      ">Play Online</button>
    </div>
  `;
}

// ── A match that is waiting ───────────────────────────────────────────────────

/**
 * The match that this browser has started and not yet seen the result of, or null. Its secret is
 * stored at the start and deleted with the result (match/online/storage.ts), so this is known
 * without going online. A match older than a day is over in any case. Ids sort by time.
 */
export function waitingMatch(store: Pick<KeyValueStore, 'keys'> | null = browserStore(), now = Date.now()): MatchId | null {
  const mids = (store?.keys() ?? [])
    .filter((key) => key.startsWith(SECRET_STORAGE_PREFIX))
    .map((key) => key.slice(SECRET_STORAGE_PREFIX.length))
    .filter((mid) => isMatchId(mid) && now - pushIdTime(mid) < LIMITS.staleMatchMs);
  return mids.sort().at(-1) ?? null;
}

function buildWaitingNote(mid: MatchId): HTMLElement {
  return el('div', { class: 'match-waiting', attrs: { id: 'match-waiting', role: 'status' } },
    el('p', null,
      el('strong', null, 'A match is waiting for you.'),
      ` After about ${clockText(onlineLimits().abandonMs)} away your opponent can claim the win.`),
    el('button', {
      attrs: { id: 'btn-return-match', type: 'button' },
      on: { click: () => { location.hash = `#/match/${mid}`; } },
    }, 'Return to match'));
}

// ── The screen ────────────────────────────────────────────────────────────────

export interface StartScreenActions {
  /** Start was pressed: play a local game against Willow. */
  readonly onStart: () => void;
  /** Play Online was pressed. */
  readonly onPlayOnline: () => void;
}

export class StartScreen {
  private root: HTMLElement;
  /** The match in #match-waiting. */
  private waiting: MatchId | null = null;

  constructor(private readonly actions: StartScreenActions) {
    this.root = this.build();
    window.addEventListener('storage', this.onStorage);
  }

  getElement(): HTMLElement {
    return this.root;
  }

  destroy(): void {
    // Every other listener is on this screen's own elements and goes with them.
    window.removeEventListener('storage', this.onStorage);
  }

  /** Another tab has started that match, or seen its result. */
  private readonly onStorage = (): void => {
    if (this.waitingNow() !== this.waiting) this.refresh();
  };

  private waitingNow(): MatchId | null {
    return onlineAvailable() ? waitingMatch() : null;
  }

  private build(): HTMLElement {
    const holder = document.createElement('div');
    holder.innerHTML = buildStartMarkup();
    const root = holder.firstElementChild as HTMLElement;
    root.classList.add('start-screen');
    root.prepend(landscape(225, 190));
    root.querySelector('#btn-play')!.addEventListener('click', () => this.actions.onStart());
    root.querySelector('#btn-play-online')!.addEventListener('click', () => this.actions.onPlayOnline());

    this.waiting = this.waitingNow();
    if (this.waiting === null) return root;
    // The note takes the top of the page, and the screen the rest of it.
    root.style.height = 'auto';
    root.style.flex = '1';
    return el('div', { class: 'match-waiting-page' }, buildWaitingNote(this.waiting), root);
  }

  private refresh(): void {
    const next = this.build();
    this.root.replaceWith(next);
    this.root = next;
  }
}
