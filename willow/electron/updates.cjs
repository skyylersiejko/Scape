// The installed app updates itself. electron-updater finds the newest version among the releases on
// GitHub, downloads it, and has it installed when the app closes. This module decides when it looks,
// tells the page how it stands, and restarts the app when the page asks for that. It never does so of
// its own accord: only the page knows whether the player is in the middle of something
// (src/ui/UpdateBar.ts). Whatever goes wrong is written into a log.
//
// Everything it works with is handed in, so that test/electron/updates.test.ts needs neither Electron
// nor a network.
'use strict';

const fs = require('fs');
const path = require('path');

const MINUTE = 60_000;

const TIMES = {
  /** From the start to the first look: the game comes first. */
  first: 1_500,
  /** From one look to the next. */
  every: 4 * 60 * MINUTE,
  /** The same while a page that is too old waits for the new version. */
  waiting: 5 * MINUTE,
  /** Nothing heard for this long: the look or the download hangs. Neither has a time limit of its own. */
  silent: 2 * MINUTE,
};

/**
 * - `load()` gives electron-updater, and on a Mac Electron's own updater (Squirrel), which does the
 *   rest there. It is called at the first look, so that nothing about updates can hold up the start.
 *   Null means no updates at all.
 * - `canReplace()`: whether the app can be replaced where it is.
 * - `tell(state)` passes a new state on to the page: `none`, `looking`, `loading` (with `percent` and
 *   `version`), `ready` (with `version`) or `failed`.
 * - `quit()` closes the app.
 */
function createUpdates({ load, canReplace, tell, quit, log, times = TIMES, timers = globalThis }) {
  let now = { state: 'none' };
  /** electron-updater, set up, from the first look on. */
  let updater = null;
  /** The version that was found, and what stops its download. */
  let version = '';
  let token = null;
  /** A page that is too old waits for the new version. */
  let waiting = false;
  let restarting = false;
  /** The next look or, while one is under way, the moment from which it counts as hanging. */
  let timer;

  function set(next) {
    timers.clearTimeout(timer);
    if (next.state === 'looking' || next.state === 'loading') timer = timers.setTimeout(hangs, times.silent);
    else if (next.state !== 'ready') timer = timers.setTimeout(look, waiting ? times.waiting : times.every);
    if (next.state === now.state && next.percent === now.percent) return;
    if (next.state !== now.state) log.info(`Update: ${next.state} ${next.version ?? ''}`);
    now = next;
    tell(now);
  }

  /** What is ready stays ready, whatever happens after that. */
  function fail() {
    if (restarting) quit(); // its windows are closed already
    else if (now.state !== 'ready') set({ state: 'failed' });
  }

  function hangs() {
    log.warn(`Update: nothing heard for ${times.silent / MINUTE} minutes`);
    token?.cancel();
    fail();
  }

  function prepare() {
    const { updater: loaded, squirrel } = load();
    loaded.logger = log;
    loaded.autoDownload = false; // look() starts it, with a way to stop it
    loaded.autoInstallOnAppQuit = true;
    loaded.allowPrerelease = false;
    loaded.allowDowngrade = false;
    loaded.disableWebInstaller = true;
    // Every request would carry a number that belongs to this one installation. Nobody needs it.
    loaded.requestHeaders = { 'x-user-staging-id': 'scape' };
    loaded.on('download-progress', ({ percent }) => set({ state: 'loading', percent: Math.floor(percent), version }));
    loaded.on('error', fail);
    // On a Mac electron-updater calls it downloaded before Squirrel has looked at its signature.
    (squirrel ?? loaded).on('update-downloaded', () => set({ state: 'ready', version }));
    return loaded;
  }

  async function find() {
    if (!canReplace()) throw new Error('the app can not be replaced where it is');
    updater ??= prepare();
    const found = await updater.checkForUpdates();
    if (!found?.isUpdateAvailable) {
      set({ state: 'none' });
      return;
    }
    version = found.updateInfo.version;
    token = found.cancellationToken;
    set({ state: 'loading', percent: 0, version });
    await updater.downloadUpdate(token);
  }

  /** Once at a time. And not any more when a version is ready: the one after that is found after the restart. */
  function look() {
    if (now.state !== 'none' && now.state !== 'failed') return;
    token = null;
    set({ state: 'looking' });
    find().catch((error) => {
      log.warn(`Update: ${error?.message ?? error}`);
      fail();
    });
  }

  return {
    start() {
      if (load) timer = timers.setTimeout(look, times.first);
    },
    state: () => now,
    /** For a page that is too old for the servers: looks now, and more often from now on. */
    lookNow() {
      waiting = true;
      if (load) look();
      return now;
    },
    /** Closes the app and opens it again with the new version. On Windows the installer shows how far it is. */
    restart() {
      if (now.state !== 'ready' || restarting) return false;
      restarting = true;
      updater.quitAndInstall();
      return true;
    },
    isRestarting: () => restarting,
  };
}

/** What the page may ask for (preload.cjs). A page that isn't the game's own gets nothing. */
function answerPage(ipcMain, updates, isOwn) {
  const answer = (channel, act) => ipcMain.handle(channel, (event) => (isOwn(event.senderFrame?.url) ? act() : null));
  answer('update:state', updates.state);
  answer('update:look', updates.lookNow);
  answer('update:restart', updates.restart);
}

/**
 * Whether the Mac app at `bundle` (…/Scape.app) can be replaced. On its disk image it can't, and in a
 * folder of somebody else's Squirrel would ask for an administrator's password.
 */
function canReplaceBundle(bundle) {
  try {
    const place = fs.realpathSync(bundle);
    fs.accessSync(place, fs.constants.W_OK);
    fs.accessSync(path.dirname(place), fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * What the updater does, one line each: the only place that says why an update doesn't come. It goes on
 * over the starts of the app and begins anew when it is longer than `most` bytes.
 */
function createLog(file, most = 200_000) {
  try {
    if (fs.statSync(file).size > most) fs.rmSync(file);
  } catch {
    // there is none yet
  }
  const line = (message) => {
    try {
      fs.appendFileSync(file, `${new Date().toISOString()} ${String(message?.message ?? message).split('\n')[0].slice(0, 500)}\n`);
    } catch {
      // then it isn't written
    }
  };
  return { info: line, warn: line, error: line };
}

module.exports = { TIMES, answerPage, canReplaceBundle, createLog, createUpdates };
