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
const os = require('os');
const path = require('path');

const MINUTE = 60_000;
/** So many looks in a row that failed are repeated soon: the network may not have been there yet. After more of them it is as if none had failed. */
const TRIES = 3;

const TIMES = {
  /** From the start to the first look: the game comes first. */
  first: 1_500,
  /** From one look to the next. */
  every: 4 * 60 * MINUTE,
  /** The same while a page that is too old waits for the new version, and after a look that failed. */
  soon: 5 * MINUTE,
  /** Nothing heard for this long: the look or the download hangs. Neither has a time limit of its own. */
  silent: 2 * MINUTE,
};

/**
 * - `load()` gives electron-updater, and on a Mac Electron's own updater (Squirrel), which does the
 *   rest there. It is called at the first look, so that nothing about updates can hold up the start.
 *   Null means no updates at all.
 * - `place()`: `here` when the app can be replaced where it is, `misplaced` when it could if the player
 *   moved it, else `locked`.
 * - `tell(state)` passes a new state on to the page: `none`, `looking`, `misplaced`, `loading` (with
 *   `percent` and `version`), `ready` (with `version`) or `failed`.
 * - `quit()` closes the app.
 */
function createUpdates({ load, place, tell, quit, log, times = TIMES, timers = globalThis }) {
  let now = { state: 'none' };
  /** electron-updater, set up, from the first look on. */
  let updater = null;
  /** The version that was found, and what stops its download. */
  let version = '';
  let token = null;
  /** A page that is too old waits for the new version. */
  let waiting = false;
  /** So many looks in a row have failed. */
  let failed = 0;
  let restarting = false;
  /** The next look or, while one is under way, the moment from which it counts as hanging. */
  let timer;

  function set(next) {
    timers.clearTimeout(timer);
    if (next.state === 'looking' || next.state === 'loading') {
      timer = timers.setTimeout(hangs, times.silent);
    } else if (next.state !== 'ready') {
      if (next.state !== 'failed') failed = 0;
      else if (now.state !== 'failed') failed += 1; // one failure can be told twice (prepare(), look())
      timer = timers.setTimeout(look, waiting || (failed > 0 && failed <= TRIES) ? times.soon : times.every);
    }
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

  /**
   * electron-updater would hand out what hangs at every later look, until the app closes: it has to forget it. The next
   * one takes the whole file, because that can be stopped, and the parts that have changed can't.
   */
  function hangs() {
    log.warn(`Update: nothing heard for ${times.silent / MINUTE} minutes`);
    token?.cancel();
    if (updater) {
      updater.checkForUpdatesPromise = null;
      updater.downloadPromise = null;
      updater.disableDifferentialDownload = true;
    }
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
    const where = place();
    if (where === 'misplaced') {
      set({ state: 'misplaced' });
      return;
    }
    if (where !== 'here') throw new Error('this user may not replace the app');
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
    if (now.state === 'looking' || now.state === 'loading' || now.state === 'ready') return;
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
 * Where the Mac app at `bundle` (…/Scape.app) is. On its disk image it can't be replaced, and neither
 * where macOS runs an app that was never moved from the folder it was downloaded to. In an Applications
 * folder of somebody else's Squirrel would ask for an administrator's password.
 */
function placeOfBundle(bundle) {
  try {
    const place = fs.realpathSync(bundle);
    fs.accessSync(place, fs.constants.W_OK);
    fs.accessSync(path.dirname(place), fs.constants.W_OK);
    return 'here';
  } catch {
    return path.basename(path.dirname(bundle)) === 'Applications' ? 'locked' : 'misplaced';
  }
}

/**
 * What the updater does, one line each: the only place that says why an update doesn't come. It goes on
 * over the starts of the app and begins anew when it is longer than `most` bytes. A player may pass it on, so
 * it leaves out who they are: the name of their account in a path, and the number that electron-updater
 * makes for each installation and that no request has (prepare()).
 */
function createLog(file, most = 200_000) {
  try {
    if (fs.statSync(file).size > most) fs.rmSync(file);
  } catch {
    // there is none yet
  }
  const home = os.homedir();
  const line = (message) => {
    const text = String(message?.message ?? message).split('\n')[0].replaceAll(home, '~');
    if (/staging (user id|percentage)/i.test(text)) return;
    try {
      fs.appendFileSync(file, `${new Date().toISOString()} ${text.slice(0, 500)}\n`);
    } catch {
      // then it isn't written
    }
  };
  return { info: line, warn: line, error: line };
}

module.exports = { TIMES, answerPage, createLog, createUpdates, placeOfBundle };
