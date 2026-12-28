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

/** What the player reads and can do. `button` is null while there is nothing to press. */
export interface UpdateHelp {
  /** Only when it isn't that there is a new version. */
  readonly title?: string;
  readonly text: string;
  readonly button: string | null;
}

/** In sessionStorage: the version for which this tab has been loaded again already. */
export const UPDATE_TRIED_KEY = 'scape.update-tried';

/**
 * In the browser a reload brings the new version; a copy of the old one may stay in between for
 * some minutes. The desktop app fetches it itself (`app`: how far that is; null in a browser).
 */
export function updateHelp(engine: number, app = appUpdate(), store = tabStore()): UpdateHelp {
  if (app) return appHelp(app);
  return {
    text: store?.getItem(UPDATE_TRIED_KEY) === String(engine)
      ? 'This is still the old one. It can take up to ten minutes until the new one reaches you. Try again then.'
      : "This page is still the old one and can't play online any more. Loading the new one takes a few seconds.",
    button: 'Reload to update',
  };
}

/** How far it is, and the restart, are the bar's business (ui/UpdateBar.ts), which stands below these words. */
function appHelp({ state }: AppUpdate): UpdateHelp {
  switch (state) {
    case 'looking':
      return { text: "This one can't play online any more. Scape is looking for the new one. You can play Willow meanwhile.", button: null };
    case 'loading':
      return { text: "This one can't play online any more. Scape is downloading the new one. You can play Willow meanwhile.", button: null };
    case 'ready':
      return { text: 'Once Scape has restarted, you can play online again.', button: null };
    case 'none': // it has looked: the servers have moved on already, and the release comes last (OPERATIONS.md)
      return {
        title: 'Scape is being updated',
        text: "This version can't play online any more, and the new one isn't out yet. Scape gets it by itself as soon as it is. You can play Willow meanwhile.",
        button: null,
      };
    case 'misplaced':
      return {
        text: "This one can't play online any more, and Scape can't update itself where it is now. Get the new one from scapecg.com and move it to your Applications folder: there it keeps itself up to date.",
        button: 'Open scapecg.com',
      };
    case 'failed':
      return {
        text: "This one can't play online any more, and Scape could not download the new one itself. Get it from scapecg.com and open that. Willow still plays here.",
        button: 'Open scapecg.com',
      };
    case 'stuck': // opened again too soon, it was not installed yet: then it is when the app closes
      return {
        text: "This one can't play online any more. Close Scape, wait a few seconds and open it again. If it is still the old one, get the new one from scapecg.com and open that.",
        button: 'Open scapecg.com',
      };
  }
}

/** What the button of updateHelp() does. */
export function takeUpdate(engine: number, reload: () => void): void {
  if (isDesktopApp()) window.open(DOWNLOAD_PAGE); // in the browser, as every link out of the app (electron/main.cjs)
  else reloadToUpdate(engine, reload);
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
  if (isDesktopApp()) return true; // its files are on the computer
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

// ── The desktop app's own update (electron/updates.cjs) ───────────────────────

/** Where the installers are. */
export const DOWNLOAD_PAGE = 'https://scapecg.com';

/**
 * How it stands. `misplaced`: a Mac app that was opened from its disk image, or from where it was
 * downloaded to, can't be replaced there. `stuck`: the app has restarted for this version already and
 * is still the old one, so installing it doesn't work here. Neither that nor `failed` is news for the
 * player as long as this version still plays online.
 */
export type AppUpdate =
  | { readonly state: 'none' | 'looking' | 'misplaced' | 'failed' | 'stuck' }
  | { readonly state: 'loading'; readonly percent: number; readonly version: string }
  | { readonly state: 'ready'; readonly version: string };

/** In localStorage: the version that the app has restarted for. Without it, one that can't be installed would restart the app for ever. */
export const UPDATE_RESTARTED_KEY = 'scape.update-restarted';
/** In localStorage: when the app has restarted for a new version out of the lobby. */
export const UPDATE_LOBBY_KEY = 'scape.update-lobby';
/** Installing takes less than that. An app that is opened later begins with its start screen, as ever. */
export const UPDATE_LOBBY_MS = 10 * 60_000;

/** What electron/preload.cjs gives the page. An answer is null when the page isn't the app's own. */
export interface UpdateBridge {
  state(): Promise<AppUpdate | null>;
  onChange(hear: (update: AppUpdate) => void): void;
  look(): Promise<AppUpdate | null>;
  restart(): Promise<boolean | null>;
}

export interface AppUpdates {
  readonly now: AppUpdate;
  subscribe(listener: () => void): () => void;
  /** This page is too old for the servers: the app looks for a new version at once, and goes on looking. */
  look(): void;
  /** Closes the app and opens it again as the new version. When to do that is decided in ui/UpdateBar.ts alone. False: it won't. */
  restart(): boolean;
}

/** One for each bridge, which means one for the page. */
const followed = new WeakMap<UpdateBridge, AppUpdates>();

/** Null in a browser. */
export function appUpdates(page: { readonly electronAPI?: { readonly update?: UpdateBridge } } = globalThis as object): AppUpdates | null {
  const bridge = page.electronAPI?.update;
  if (!bridge) return null;
  const known = followed.get(bridge) ?? follow(bridge);
  followed.set(bridge, known);
  return known;
}

/** Null in a browser. An app without an updater can only be downloaded again. */
function appUpdate(): AppUpdate | null {
  return isDesktopApp() ? appUpdates()?.now ?? { state: 'failed' } : null;
}

function follow(bridge: UpdateBridge): AppUpdates {
  let now: AppUpdate = { state: 'none' };
  let heard = 0;
  const listeners = new Set<() => void>();
  const restarted = restartedFor();
  const hear = (next: AppUpdate | null): void => {
    heard += 1;
    now = next ?? { state: 'failed' };
    if ('version' in now && now.version === restarted) now = { state: 'stuck' };
    for (const listener of [...listeners]) listener();
  };
  const fails = () => hear(null);
  /** An answer is out of date once a change was heard after the question: the two come on different ways. */
  const ask = (question: () => Promise<AppUpdate | null>): void => {
    const before = heard;
    question().then((answer) => { if (heard === before) hear(answer); }, fails);
  };
  bridge.onChange(hear);
  ask(bridge.state);
  return {
    get now() {
      return now;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    look() {
      if (now.state === 'none' || now.state === 'failed') hear({ state: 'looking' }); // until the app answers
      ask(bridge.look);
    },
    restart() {
      if (now.state !== 'ready') return false;
      try {
        localStorage.setItem(UPDATE_RESTARTED_KEY, now.version);
        if (globalThis.location?.hash === '#/lobby') localStorage.setItem(UPDATE_LOBBY_KEY, String(Date.now()));
      } catch {
        return false; // not noted, it could go on for ever
      }
      bridge.restart().then((goes) => { if (!goes) fails(); }, fails);
      return true;
    },
  };
}

/** Whether the app has just restarted for a new version while the player was in the lobby: it opens there again. True once. */
export function wasInLobby(now = Date.now()): boolean {
  try {
    const at = localStorage.getItem(UPDATE_LOBBY_KEY);
    if (at === null) return false;
    localStorage.removeItem(UPDATE_LOBBY_KEY);
    return Math.abs(now - Number(at)) < UPDATE_LOBBY_MS;
  } catch {
    return false;
  }
}

function restartedFor(): string | null {
  try {
    return localStorage.getItem(UPDATE_RESTARTED_KEY);
  } catch {
    return null;
  }
}

function tabStore(): Pick<Storage, 'getItem' | 'setItem'> | null {
  try {
    return typeof sessionStorage === 'undefined' ? null : sessionStorage;
  } catch {
    return null;
  }
}
