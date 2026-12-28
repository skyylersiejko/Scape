// The installed app has fetched a new version of itself (electron/updates.cjs): a small offer to restart
// with it now. It stands on the start screen and in the lobby's bar and nowhere else, so never over a
// game. The app installs the new version in any case when it is closed, so nothing is lost with "Later".
// In a browser there is no offer.
import '../styles/updateOffer.css';
import { appUpdates } from '../net/version';
import { el } from './dom';

/** In sessionStorage, which outlives a load of the page but not the app: "Later" was pressed. */
export const UPDATE_LATER_KEY = 'scape.update-later';

export interface UpdateOffer {
  readonly el: HTMLElement;
  dispose(): void;
}

/** One for each screen that has a place for it. It is hidden until there is something to offer. */
export function updateOffer(): UpdateOffer {
  const updates = appUpdates();
  const version = el('strong');
  const root = el('div', { class: 'update-offer', attrs: { id: 'update-offer', role: 'status', hidden: true } },
    el('p', null, version, el('span', null, ' It is installed when you close Scape.')),
    el('div', { class: 'update-offer-buttons' },
      el('button', { class: 'btn-flat btn-green', attrs: { id: 'btn-update-restart', type: 'button' }, on: { click: () => updates?.restart() } }, 'Restart to update'),
      el('button', { class: 'btn-flat', attrs: { id: 'btn-update-later', type: 'button' }, on: { click: later } }, 'Later')));

  function later(): void {
    try {
      sessionStorage.setItem(UPDATE_LATER_KEY, 'later');
    } catch {
      // Not remembered: it comes back with the next screen.
    }
    root.hidden = true;
  }

  function draw(): void {
    const now = updates?.now;
    if (now?.state !== 'ready' || isPutAway()) return;
    version.textContent = `Version ${now.version} is ready.`;
    root.hidden = false;
  }

  draw();
  return { el: root, dispose: updates?.subscribe(draw) ?? (() => {}) };
}

function isPutAway(): boolean {
  try {
    return sessionStorage.getItem(UPDATE_LATER_KEY) !== null;
  } catch {
    return false;
  }
}
