// Start screen: logo, Start (a game against Willow) and Play Online, over the lobby's dusk landscape,
// and under them the games against Willow that this browser has played (net/achievementRecord.ts).
//
// Before all of that, when there is one: the online match this browser has left and not seen the
// result of (#match-waiting). The page and the desktop app open here after a restart, while that
// match goes on. How the installed app's own update goes on stands here too (ui/UpdateBar.ts).
//
// The same page lies still under Play Online's window (#/signin, N20.11): underWindow().

import { readRecord, willowLine } from '../net/achievementRecord';
import { learnedHere } from '../net/lineageRecord';
import { LIMITS, SECRET_STORAGE_PREFIX, isMatchId, type MatchId } from '../net/contract';
import { onlineAvailable, onlineHolds } from '../net/firebase';
import { onlineLimits } from '../net/limits';
import { pushIdTime } from '../net/pushId';
import { browserStore, type KeyValueStore } from '../net/store';
import '../styles/match-waiting.css';
import { clockText } from '../ui/clockText';
import { el } from '../ui/dom';
import { landscape } from '../ui/landscape';
import { updateBar } from '../ui/UpdateBar';

const LOGO_URL = `${import.meta.env.BASE_URL}cards/Scape_logo.png`;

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

/** "Against Willow: 12 games, 5 wins", and "She has learned 39 moves from you." while learning is on; null before anything. */
function willowNow(): string | null {
  const store = browserStore();
  const games = willowLine(readRecord(store));
  const learned = learnedHere(store) ?? 0;
  const lessons = learned > 0 ? `${games === null ? 'Willow has' : 'She has'} learned ${learned} ${learned === 1 ? 'move' : 'moves'} from you.` : null;
  return games !== null && lessons !== null ? `${games}. ${lessons}` : games ?? lessons;
}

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
  /** The line in #start-willow. */
  private willow: string | null = null;
  /** No restart while a match waits, or while the player is still in the queue (Willow while they wait). */
  private readonly updateBar = updateBar({ isBusy: () => this.waiting !== null || onlineHolds() > 0 });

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
    this.updateBar?.dispose();
  }

  /** Another tab has started that match, or seen its result, or played Willow. */
  private readonly onStorage = (): void => {
    if (this.waitingNow() !== this.waiting || willowNow() !== this.willow) this.refresh();
  };

  private waitingNow(): MatchId | null {
    return onlineAvailable() ? waitingMatch() : null;
  }

  private build(): HTMLElement {
    const root = el('div', { class: 'start-screen' },
      landscape(225, 190),
      el('img', { attrs: { src: LOGO_URL, alt: 'Scape' } }),
      el('button', { attrs: { id: 'btn-play' }, on: { click: () => this.actions.onStart() } }, 'Start'),
      el('button', { attrs: { id: 'btn-play-online' }, on: { click: () => this.actions.onPlayOnline() } }, 'Play Online'));
    this.willow = willowNow();
    if (this.willow !== null) root.append(el('p', { class: 'start-willow', attrs: { id: 'start-willow' } }, this.willow));
    this.waiting = this.waitingNow();
    if (this.updateBar) root.append(this.updateBar.el);
    this.updateBar?.check();
    // The note takes the top of the page, and the screen the rest of it.
    return this.waiting === null ? root : el('div', { class: 'match-waiting-page' }, buildWaitingNote(this.waiting), root);
  }

  private refresh(): void {
    const next = this.build();
    this.root.replaceWith(next);
    this.root = next;
  }
}

/** A screen as the router mounts it (main.ts AppScreen). */
interface Mountable {
  getElement(): HTMLElement;
  destroy(): void;
}

/**
 * The start screen under a window that is a screen of its own: Play Online's sign-in (N20.11). Behind
 * the window it is only a picture: out of reach, following nothing, and without the ids of the real
 * one, which is not on the page meanwhile. Closing the window is the window's: it leads to a route.
 */
export function underWindow(over: Mountable): Mountable {
  const home = new StartScreen({ onStart: () => {}, onPlayOnline: () => {} });
  const picture = home.getElement();
  picture.querySelector('.update-bar')?.remove();
  home.destroy();
  for (const node of picture.querySelectorAll('[id]')) node.removeAttribute('id');
  const root = el('div', { class: 'signin-route' },
    el('div', { class: 'signin-behind', attrs: { inert: true, 'aria-hidden': 'true' } }, picture),
    over.getElement());
  return { getElement: () => root, destroy: () => over.destroy() };
}
