// Starts, watches and stops the staged desktop app, one window at a time. Playwright drives it
// (_electron.launch with the app's own binary, so without Playwright's extra Chromium switches).
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { _electron } from 'playwright-core';
import { APP, BOT_DEMO, CannotRun, plainEnv } from './stage.mjs';
import { ConsoleCapture, PROBE_SCRIPT, sleep } from './suite.mjs';

const require = createRequire(import.meta.url);
const { PROFILE_MARKER } = require('./guard.cjs');

/**
 * The Electron binary the project has installed. Throws when it is missing: nothing is downloaded,
 * which require('electron') would do.
 */
export function electronBinary() {
  const folder = join(BOT_DEMO, 'node_modules', 'electron');
  let binary = '';
  try {
    binary = join(folder, 'dist', readFileSync(join(folder, 'path.txt'), 'utf8'));
  } catch {
    // not installed
  }
  if (!binary || !existsSync(binary)) throw new CannotRun('the Electron binary is missing: `node node_modules/electron/install.js` fetches it');
  return binary;
}

/**
 * Runs in the page before its own code: keeps Content-Security-Policy violations, and answers
 * alert() and confirm() without the Mac's own message box (in Electron those are real windows).
 * window.__check.yes says what confirm() answers.
 */
const PAGE_SETUP = `(() => {
  const check = { csp: [], dialogs: [], yes: false };
  window.__check = check;
  document.addEventListener('securitypolicyviolation', (e) => check.csp.push(e.effectiveDirective + ' ' + e.blockedURI));
  window.alert = (text) => { check.dialogs.push('alert: ' + text); };
  window.confirm = (text) => { check.dialogs.push('confirm: ' + text); return check.yes; };
})();`;

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** The pid of the app in front, or null where macOS's lsappinfo is missing. */
function frontPid() {
  try {
    const asn = execFileSync('/usr/bin/lsappinfo', ['front'], { encoding: 'utf8' }).trim();
    const info = execFileSync('/usr/bin/lsappinfo', ['info', '-only', 'pid', asn], { encoding: 'utf8' });
    return Number(/=(\d+)/.exec(info)?.[1] ?? NaN) || null;
  } catch {
    return null;
  }
}

/** Whether `word` is in what the app keeps in localStorage on the disk (the profile's own files; plain text in them). */
export function onDisk(profile, word) {
  const folder = join(profile, 'Local Storage', 'leveldb');
  return readdirSync(folder).some((file) => readFileSync(join(folder, file)).includes(word));
}

/** Opens and closes the app for one whole run, and answers for what it leaves behind. */
export class Desktops {
  /** `allow`: the "host:port" pairs the app may reach. `tmp`: where throwaway profiles go. */
  constructor({ allow, tmp }) {
    this.allow = allow;
    this.tmp = tmp;
    this.open = null;
    this.all = [];
  }

  /** A new throwaway profile (userData folder), marked so that the wrapper accepts it. */
  profile(name) {
    mkdirSync(this.tmp, { recursive: true });
    const dir = mkdtempSync(join(this.tmp, `profile-${name}-`));
    writeFileSync(join(dir, PROFILE_MARKER), 'Made by tools/electron/check-packaged.mjs. Safe to delete.\n');
    return dir;
  }

  /**
   * Starts the app on `profile` and waits for the start screen. One window at a time: one that a
   * failed check left open is closed first, unless this one stays hidden.
   *
   * `executable`: the packaged app's binary, instead of Electron with the staged folder.
   * `allow`: what this visit may reach, instead of the emulators.
   * `redirect`: other hosts' "host:port" → a stand-in on this Mac (guard.cjs, network).
   * `waitForStart: false`: return as soon as the window exists.
   */
  async start(label, profile, { executable = null, hidden = false, allow = this.allow, redirect = {}, waitForStart = true } = {}) {
    if (this.open && !hidden) await this.open.kill();
    const network = { allow, redirect };
    const desktop = await Desktop.launch({ label, profile, executable, hidden, waitForStart, network, created: (one) => this.all.push(one) });
    if (!hidden) {
      this.open = desktop;
      void desktop.exited.then(() => {
        if (this.open === desktop) this.open = null;
      });
    }
    return desktop;
  }

  /** Stops whatever is still running. For the end of a run, also after an error. */
  async stopAll() {
    for (const desktop of this.all) if (!desktop.ended) await desktop.kill();
  }

  /** Process ids of ours that are still alive (none, when everything closed). */
  leftovers() {
    return this.all.flatMap((d) => [...d.pids]).filter(alive);
  }
}

class Desktop {
  constructor({ label, profile, app, hidden }) {
    this.label = label;
    this.profile = profile;
    this.app = app;
    this.hidden = hidden;
    this.child = app.process(); // Playwright forgets it once the app has closed
    this.pids = new Set([this.child.pid]);
    this.page = null;
    this.console = null;
    /** { code, signal } once the process has ended. */
    this.ended = null;
    this.versions = null;
    /** What wrapper.cjs saw, as of the last look(). */
    this.seen = null;
    this.csp = [];
    this.dialogs = [];
    /** Every player the app was signed in as, at any look(): the run deletes them at the end. */
    this.players = new Set();
    /** Whether this app was in front, or one of its windows had the focus, at any look(). */
    this.tookFocus = false;
    this.exited = new Promise((resolve) => {
      this.child.once('exit', (code, signal) => {
        this.ended = { code, signal };
        resolve(this.ended);
      });
    });
  }

  static async launch({ label, profile, executable, hidden, waitForStart, network, created }) {
    const app = await _electron.launch({
      executablePath: executable ?? electronBinary(),
      args: executable ? [] : [APP],
      cwd: profile,
      timeout: 60_000,
      env: plainEnv({
        SCAPE_CHECK_PROFILE: profile,
        SCAPE_CHECK_NETWORK: JSON.stringify(network),
        SCAPE_CHECK_DOWNLOADS: join(profile, 'downloads'),
        SCAPE_CHECK_HOLD: '1',
        ...(hidden ? { SCAPE_CHECK_HIDDEN: '1' } : {}),
      }),
    });
    const desktop = new Desktop({ label, profile, app, hidden });
    created(desktop);
    try {
      const context = app.context();
      context.setDefaultTimeout(15_000);
      context.on('page', (page) => {
        desktop.page ??= page;
        desktop.console ??= new ConsoleCapture(page, label);
      });
      await context.addInitScript(PAGE_SETUP);
      await context.addInitScript(PROBE_SCRIPT);
      desktop.versions = await app.evaluate(() => ({ electron: process.versions.electron, chromium: process.versions.chrome, node: process.versions.node }));
      desktop.openedAt = performance.now();
      await app.evaluate(() => globalThis.__scapeCheck.start());
      await app.firstWindow({ timeout: 30_000 });
      if (waitForStart) {
        await desktop.page.waitForSelector('#btn-play', { timeout: 30_000 });
        desktop.startMs = Math.round(performance.now() - desktop.openedAt);
      }
      await desktop.look();
      return desktop;
    } catch (error) {
      await desktop.kill();
      throw error;
    }
  }

  /** Reads what the app has seen so far. Safe to call at any time while it runs. */
  async look() {
    const { seen, pids } = await this.app.evaluate(({ app }) => ({
      seen: globalThis.__scapeCheck.seen,
      pids: app.getAppMetrics().map((m) => m.pid),
    }));
    this.seen = seen;
    for (const pid of pids) this.pids.add(pid);
    if (seen.focused > 0 || this.pids.has(frontPid())) this.tookFocus = true;
    const page = await this.page.evaluate(() => ({
      ...window.__check,
      players: Object.keys(localStorage).filter((key) => key.startsWith('firebase:authUser:')).map((key) => JSON.parse(localStorage.getItem(key)).uid),
    })).catch(() => null); // reloading
    if (page?.csp) {
      this.csp = page.csp;
      this.dialogs = page.dialogs;
    }
    for (const uid of page?.players ?? []) this.players.add(uid);
    return seen;
  }

  /** Closes the window, as its red button does; main.cjs then quits the app. */
  async quit() {
    await this.look();
    const from = performance.now();
    await this.app.evaluate(({ BrowserWindow }) => {
      for (const window of BrowserWindow.getAllWindows()) window.close();
    }).catch(() => {}); // the app can be gone before it answers
    if (!(await this.#over(15_000))) {
      await this.kill();
      throw new Error(`${this.label}: the app did not quit within 15 s of its window closing`);
    }
    return { ...this.ended, ms: Math.round(performance.now() - from) };
  }

  /** Ends the process at once, like a crash or a power cut. Look first: nothing can be read afterwards. */
  async kill() {
    if (!this.ended) this.child.kill('SIGKILL');
    await this.#over(10_000);
    return this.ended;
  }

  /** Waits until the process and its helpers are gone. */
  async #over(timeoutMs) {
    const stopAt = performance.now() + timeoutMs;
    while (performance.now() < stopAt) {
      if (this.ended && ![...this.pids].some(alive)) return true;
      await sleep(20);
    }
    return this.ended !== null;
  }
}
