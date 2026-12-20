// A page that is too old for the servers. config/version/engine is the version of the protocol
// (PROTOCOL_VERSION) a client must have (CONTRACT.md §4.14). The owner raises it with a release
// that older pages can't play with any more: they would be refused, or call a fair game a dispute.
//
// An unknown version never counts as old, and neither does a page that is ahead of the servers:
// loading it again would not change that. When to say so is budget.ts's business.

import { PROTOCOL_VERSION } from './contract';

export function isOutdated(engine: number | null): boolean {
  return engine !== null && engine > PROTOCOL_VERSION;
}

/** What the player reads and can do. `button` is null where the page can't do it for them. */
export interface UpdateHelp {
  readonly text: string;
  readonly button: string | null;
}

/** In sessionStorage: the version for which this tab has been loaded again already. */
export const UPDATE_TRIED_KEY = 'scape.update-tried';

/**
 * In the browser a reload brings the new version; a copy of the old one may stay in between for
 * some minutes. The desktop app has to be downloaded again, and can't open a page itself
 * (electron/preload.cjs), so that is only words.
 */
export function updateHelp(engine: number, desktop = isDesktopApp(), store = tabStore()): UpdateHelp {
  if (desktop) {
    return {
      text: "This one can't play online any more. Download the new version from where you got this one, and open that. Willow still plays here.",
      button: null,
    };
  }
  return {
    text: store?.getItem(UPDATE_TRIED_KEY) === String(engine)
      ? 'This is still the old one. It can take up to ten minutes until the new one reaches you. Try again then.'
      : "This page is still the old one and can't play online any more. Loading the new one takes a few seconds.",
    button: 'Reload to update',
  };
}

/** Loads the page again, and remembers for which version. */
export function reloadToUpdate(engine: number, reload: () => void, store = tabStore()): void {
  try {
    store?.setItem(UPDATE_TRIED_KEY, String(engine));
  } catch {
    // Not remembered: the words are the first ones again.
  }
  reload();
}

/** In sessionStorage: when this tab was loaded again for a file that was gone. */
export const FILES_TRIED_KEY = 'scape.files-tried';
/** It isn't loaded again before that: then something else is wrong. */
export const FILES_TRY_AGAIN_MS = 60_000;

/**
 * A file of the app couldn't be fetched. If the page itself can, a release has replaced the files that
 * this tab knows: loads the page again and answers true.
 */
export async function reloadForFiles(reload = () => location.reload(), store = tabStore(), canReload = pageIsThere): Promise<boolean> {
  if (isDesktopApp() || !store || Date.now() - Number(store.getItem(FILES_TRIED_KEY)) < FILES_TRY_AGAIN_MS) return false;
  if (!(await canReload())) return false;
  try {
    store.setItem(FILES_TRIED_KEY, String(Date.now()));
  } catch {
    return false; // not remembered, it could go on for ever
  }
  reload();
  return true;
}

/** Loading the page again without a network would leave the player with nothing, not even Willow. */
export async function pageIsThere(): Promise<boolean> {
  if (location.protocol === 'file:') return true; // the desktop app
  try {
    return (await fetch(location.href, { method: 'HEAD', cache: 'no-store' })).ok;
  } catch {
    return false;
  }
}

/** electron/preload.cjs is the only one that sets this. */
export function isDesktopApp(page: object = globalThis): boolean {
  return 'electronAPI' in page;
}

function tabStore(): Pick<Storage, 'getItem' | 'setItem'> | null {
  try {
    return typeof sessionStorage === 'undefined' ? null : sessionStorage;
  } catch {
    return null;
  }
}
