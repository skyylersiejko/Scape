// "Export debug log" over the result of a match that ended as no contest (CONTRACT.md §9): the
// player saves, as a file, the one record this device kept of this match, to send to the people
// who review disputes if they ask. The session wrote that record when the no contest came
// (DEBUG_STORAGE_PREFIX + mid): the match as this device read it, the digests it computed, why it
// ended, and the browser's name. The file holds that record and nothing else of this device, and
// nothing is sent anywhere: the button says so.
import '../../styles/admin-disputes.css';
import { DEBUG_STORAGE_PREFIX, type MatchId } from '../../net/contract';
import { browserStore, type KeyValueStore } from '../../match/online/storage';
import type { MatchChromeContext, MatchChromeItem, MountedItem } from '../../screens/match/chrome';
import { el } from '../dom';

export const EXPORT_TEXT = {
  button: "Export debug log: this device's record of this match",
  what: "A file with what this device saw of this match: its moves, the checks it made, why it ended, and your browser's name. Nothing else from this device is in it, and nothing is sent anywhere.",
  saved: (file: string) => `Saved as ${file}.`,
  missing: 'This device has no record of this match any more.',
  failed: "The file couldn't be made.",
} as const;

/** How often, and how far apart, the record is looked for after the no contest: the session writes it in the same moment. */
const LOOKS = 5;
const LOOK_MS = 1_000;

/** The file's name: the match id, which is all letters, digits, - and _. */
export const debugFileName = (mid: MatchId): string => `scape-debug-${mid}.json`;

/** The record as stored, made readable; null when there is none. */
export function debugLogText(store: KeyValueStore | null, mid: MatchId): string | null {
  let raw: string | null = null;
  try {
    raw = store?.getItem(DEBUG_STORAGE_PREFIX + mid) ?? null;
  } catch {
    return null;
  }
  if (raw === null) return null;
  try {
    return `${JSON.stringify(JSON.parse(raw), null, 2)}\n`;
  } catch {
    return raw; // not JSON after all: the file holds it as it is
  }
}

/** Hands `text` to the browser as a download. False when the page can't. */
function download(name: string, text: string): boolean {
  if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return false;
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  try {
    const link = el('a', { attrs: { href: url, download: name, hidden: true } });
    document.body.append(link);
    link.click();
    link.remove();
    return true;
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }
}

/** The item; `store` is this device's storage (localStorage), where the session keeps the record. */
export function mountExportDebugLog(ctx: Pick<MatchChromeContext, 'session'>, store: KeyValueStore | null = browserStore()): MountedItem {
  const { mid } = ctx.session;
  const said = el('p', { class: 'dz-export-said', attrs: { id: 'match-debug-said', role: 'status' } });
  const button = el('button', {
    class: 'dz-export-button',
    attrs: { id: 'btn-export-debug-log', type: 'button' },
    on: { click: () => {
      const text = debugLogText(store, mid);
      if (text === null) {
        said.textContent = EXPORT_TEXT.missing;
        return;
      }
      const name = debugFileName(mid);
      said.textContent = download(name, text) ? EXPORT_TEXT.saved(name) : EXPORT_TEXT.failed;
    } },
  }, EXPORT_TEXT.button);
  const box = el('div', { class: 'match-notice is-info dz-export', attrs: { id: 'match-debug-export', hidden: true } },
    button, el('p', { class: 'dz-export-what' }, EXPORT_TEXT.what), said);
  let looks = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const update = (): void => {
    if (disposed) return;
    const nocontest = ctx.session.outcome.kind === 'nocontest';
    const kept = nocontest && debugLogText(store, mid) !== null;
    box.hidden = !kept;
    if (nocontest && !kept && timer === null && looks < LOOKS) {
      looks += 1;
      timer = setTimeout(() => {
        timer = null;
        update();
      }, LOOK_MS);
    }
  };

  return {
    el: el('div', { class: 'match-notices' }, box),
    update,
    dispose() {
      disposed = true;
      if (timer !== null) clearTimeout(timer);
    },
  };
}

export const exportDebugLog: MatchChromeItem = {
  id: 'export-debug-log',
  slot: 'result',
  order: 90,
  mount: (ctx) => mountExportDebugLog(ctx),
};
