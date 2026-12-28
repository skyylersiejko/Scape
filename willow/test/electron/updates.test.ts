import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The installed app's updates (electron/updates.cjs), with a stand-in for electron-updater. What the
 * real one does with a real package: .github/workflows/windows-update-check.yml, and on a Mac by hand.
 */

type State = { state: string; percent?: number; version?: string };
interface Updates { start(): void; state(): State; lookNow(): State; restart(): boolean; isRestarting(): boolean }
const { TIMES, answerPage, createLog, createUpdates, placeOfBundle } = createRequire(import.meta.url)('../../electron/updates.cjs') as {
  TIMES: Record<'first' | 'every' | 'soon' | 'silent', number>;
  answerPage(ipcMain: unknown, updates: Updates, isOwn: (url: string) => boolean): void;
  createLog(file: string, most?: number): Record<'info' | 'warn' | 'error', (message: unknown) => void>;
  createUpdates(options: Record<string, unknown>): Updates;
  placeOfBundle(bundle: string): 'here' | 'misplaced' | 'locked';
};

/**
 * electron-updater, as far as the module uses it: a failure is thrown and also told as an event, and whoever asks while
 * a look or a download is under way gets that one, as there.
 */
class FakeUpdater extends EventEmitter {
  checks = 0;
  downloads = 0;
  checkForUpdatesPromise: Promise<unknown> | null = null;
  downloadPromise: Promise<unknown> | null = null;
  disableDifferentialDownload = false;
  readonly quitAndInstall = vi.fn();
  readonly cancel = vi.fn();
  found: (() => unknown) | null = null;
  download: () => unknown = () => new Promise(() => {});

  checkForUpdates = () => this.checkForUpdatesPromise ??= this.look().finally(() => { this.checkForUpdatesPromise = null; });
  downloadUpdate = () => this.downloadPromise ??= this.load().finally(() => { this.downloadPromise = null; });

  private look(): Promise<unknown> {
    this.checks += 1;
    return this.answer(() => (this.found ? this.found() : { isUpdateAvailable: false, updateInfo: { version: '1.6.0' } }));
  }

  private load(): Promise<unknown> {
    this.downloads += 1;
    return this.answer(this.download);
  }

  private async answer(what: () => unknown): Promise<unknown> {
    try {
      return await what();
    } catch (error) {
      this.emit('error', error);
      throw error;
    }
  }
}

const newer = (updater: FakeUpdater, version = '1.6.1') => () => ({ isUpdateAvailable: true, updateInfo: { version }, cancellationToken: { cancel: updater.cancel } });
const fails = (message: string) => () => { throw new Error(message); };

let unhandled: unknown[];
const onUnhandled = (error: unknown) => { unhandled.push(error); };
beforeEach(() => {
  vi.useFakeTimers();
  unhandled = [];
  process.on('unhandledRejection', onUnhandled);
});
afterEach(() => {
  vi.useRealTimers();
  process.off('unhandledRejection', onUnhandled);
  expect(unhandled).toEqual([]); // in the app it would open a message box
});

function setup({ mac = false, ...options }: { mac?: boolean } & Record<string, unknown> = {}) {
  const updater = new FakeUpdater();
  const squirrel = mac ? new EventEmitter() : null;
  const told: State[] = [];
  const quit = vi.fn();
  const lines: string[] = [];
  const log = { info: (line: string) => lines.push(line), warn: (line: string) => lines.push(line), error: (line: string) => lines.push(line) };
  const load = vi.fn(() => ({ updater, squirrel }));
  const updates = createUpdates({ load, place: () => 'here', tell: (state: State) => told.push(state), quit, log, ...options });
  return { updater, squirrel, told, quit, lines, load, updates, wait: (ms: number) => vi.advanceTimersByTimeAsync(ms) };
}

/** Up to a version that is ready. */
async function ready(options: Parameters<typeof setup>[0] = {}) {
  const all = setup(options);
  all.updater.found = newer(all.updater);
  all.updates.lookNow();
  await all.wait(0);
  (all.squirrel ?? all.updater).emit('update-downloaded');
  expect(all.updates.state()).toEqual({ state: 'ready', version: '1.6.1' });
  return all;
}

describe('when it looks', () => {
  it('a moment after the start, then every four hours', async () => {
    const { updater, updates, load, wait } = setup();
    expect(TIMES.first).toBe(1_500);
    updates.start();
    await wait(TIMES.first - 1);
    expect(load).not.toHaveBeenCalled(); // nothing of it holds up the start
    await wait(1);
    expect(updater.checks).toBe(1);
    await wait(4 * 60 * 60_000 - 1);
    expect(updater.checks).toBe(1);
    await wait(1);
    expect(updater.checks).toBe(2);
    await wait(3 * TIMES.every);
    expect(updater.checks).toBe(5);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('at once for a page that is too old, and every few minutes until the new version is there', async () => {
    const { updater, updates, wait } = setup();
    updates.start();
    expect(updates.lookNow()).toEqual({ state: 'looking' }); // the page has its answer right away
    await wait(0);
    expect(updater.checks).toBe(1);
    await wait(TIMES.soon);
    expect(updater.checks).toBe(2);
    updater.found = newer(updater);
    await wait(TIMES.soon);
    updater.emit('update-downloaded');
    await wait(10 * TIMES.soon);
    expect(updater.checks).toBe(3);
  });

  it('once at a time: a look or a download that is under way goes on', async () => {
    const { updater, updates, wait } = setup();
    let answer = (_: unknown) => {};
    updater.found = () => new Promise((resolve) => { answer = resolve; });
    updates.lookNow();
    updates.lookNow();
    await wait(0);
    expect(updater.checks).toBe(1);
    answer(newer(updater)());
    await wait(0);
    expect(updates.lookNow()).toEqual({ state: 'loading', percent: 0, version: '1.6.1' });
    await wait(0);
    expect([updater.checks, updater.downloads]).toEqual([1, 1]);
  });

  it('not any more once a version is ready: the next one is found after the restart', async () => {
    const { updater, updates, wait } = await ready();
    updater.found = newer(updater, '1.6.2');
    updates.lookNow();
    await wait(2 * TIMES.every);
    expect([updater.checks, updater.downloads]).toEqual([1, 1]);
    expect(updates.state()).toEqual({ state: 'ready', version: '1.6.1' });
  });
});

describe('what the page hears', () => {
  it('no newer version: it looked, and that was all', async () => {
    const { updates, told, wait } = setup();
    expect(updates.state()).toEqual({ state: 'none' });
    updates.start();
    await wait(TIMES.first);
    expect(told).toEqual([{ state: 'looking' }, { state: 'none' }]);
  });

  it('a newer one: which, how much of it is there, each per cent once, and that it is ready', async () => {
    const { updater, updates, told, wait } = setup();
    updater.found = newer(updater);
    updates.start();
    await wait(TIMES.first);
    for (const percent of [0.4, 36.2, 36.9, 37, 100]) updater.emit('download-progress', { percent });
    updater.emit('update-downloaded');
    expect(told).toEqual([
      { state: 'looking' }, ...[0, 36, 37, 100].map((percent) => ({ state: 'loading', percent, version: '1.6.1' })), { state: 'ready', version: '1.6.1' },
    ]);
  });

  it('on a Mac it is ready only when Squirrel has taken it, not when it is downloaded', async () => {
    const { updater, squirrel, updates, wait } = setup({ mac: true });
    updater.found = newer(updater);
    updater.download = () => [];
    updates.lookNow();
    await wait(0);
    updater.emit('download-progress', { percent: 100 });
    updater.emit('update-downloaded');
    await wait(1_000);
    expect(updates.state()).toEqual({ state: 'loading', percent: 100, version: '1.6.1' });
    expect(updates.restart()).toBe(false);
    squirrel!.emit('update-downloaded');
    expect(updates.state()).toEqual({ state: 'ready', version: '1.6.1' });
  });

  it('on a Mac a signature that does not fit comes as an error after the download', async () => {
    const { updater, updates, wait } = setup({ mac: true });
    updater.found = newer(updater);
    updater.download = () => [];
    updates.lookNow();
    await wait(0);
    updater.emit('error', new Error('Code signature did not pass validation'));
    expect(updates.state()).toEqual({ state: 'failed' });
  });
});

describe('when it goes wrong', () => {
  it.each([
    ['there is no network', (updater: FakeUpdater) => { updater.found = fails('net::ERR_INTERNET_DISCONNECTED'); }],
    ['the download breaks off', (updater: FakeUpdater) => { updater.found = newer(updater); updater.download = fails('sha512 checksum mismatch'); }],
  ])('%s: it says so to the page alone, and tries again soon', async (_what, breaks) => {
    const { updater, updates, told, quit, wait } = setup();
    breaks(updater);
    updates.start();
    await wait(TIMES.first);
    expect(told.at(-1)).toEqual({ state: 'failed' });
    updater.found = newer(updater);
    updater.download = () => new Promise(() => {});
    await wait(TIMES.soon);
    updater.emit('update-downloaded');
    expect(updates.state()).toEqual({ state: 'ready', version: '1.6.1' });
    expect(quit).not.toHaveBeenCalled();
  });

  it('what goes on failing is tried three times soon, then as rarely as if nothing had happened, and after a look that worked it starts over', async () => {
    const { updater, updates, wait } = setup();
    updater.found = fails('net::ERR_INTERNET_DISCONNECTED'); // the lid was just opened: no Wi-Fi yet
    updates.start();
    await wait(TIMES.first);
    for (const looks of [2, 3, 4]) {
      await wait(TIMES.soon);
      expect(updater.checks).toBe(looks);
    }
    await wait(TIMES.every - 1);
    expect(updater.checks).toBe(4);
    updater.found = null;
    await wait(1);
    expect([updater.checks, updates.state()]).toEqual([5, { state: 'none' }]);
    updater.found = fails('net::ERR_INTERNET_DISCONNECTED');
    await wait(TIMES.every + TIMES.soon);
    expect(updater.checks).toBe(7);
  });

  it('the app can not be replaced where it is (its disk image): the page hears that alone, and it never asks the network', async () => {
    const { updates, load, told, wait } = setup({ place: () => 'misplaced' });
    updates.start();
    await wait(TIMES.first + 3 * TIMES.every);
    expect(new Set(told.map(({ state }) => state))).toEqual(new Set(['looking', 'misplaced']));
    expect(updates.state()).toEqual({ state: 'misplaced' });
    expect(updates.lookNow()).toEqual({ state: 'misplaced' }); // for a page that is too old, too
    expect(updates.restart()).toBe(false);
    expect(load).not.toHaveBeenCalled();
  });

  it('it is moved while it runs: the next look finds that', async () => {
    let place = 'misplaced';
    const { updater, updates, wait } = setup({ place: () => place });
    updates.start();
    await wait(TIMES.first);
    expect(updates.state()).toEqual({ state: 'misplaced' });
    place = 'here';
    updater.found = newer(updater);
    await wait(TIMES.every);
    expect(updates.state()).toEqual({ state: 'loading', percent: 0, version: '1.6.1' });
  });

  it('this user may not replace it, in an Applications folder of somebody else: it does not even look', async () => {
    const { updates, load, lines, wait } = setup({ place: () => 'locked' });
    updates.start();
    await wait(TIMES.first);
    expect(updates.state()).toEqual({ state: 'failed' });
    expect(load).not.toHaveBeenCalled();
    expect(lines.join('\n')).toContain('may not replace');
  });

  it('electron-updater itself can not be loaded', async () => {
    const { updates, wait } = setup({ load: fails('Cannot find module') });
    updates.start();
    await wait(TIMES.first);
    expect(updates.state()).toEqual({ state: 'failed' });
  });

  it('a look that hangs, without a time limit of its own', async () => {
    const { updater, updates, wait } = setup();
    updater.found = () => new Promise(() => {});
    updates.lookNow();
    await wait(TIMES.silent - 1);
    expect(updates.state()).toEqual({ state: 'looking' });
    await wait(1);
    expect(updates.state()).toEqual({ state: 'failed' });
    await wait(TIMES.soon - 1);
    expect(updates.state()).toEqual({ state: 'failed' }); // long enough to be read
    await wait(1);
    expect(updates.state()).toEqual({ state: 'looking' });
    expect(updater.checks).toBe(2);
  });

  it('a download that hangs where nothing stops it, in the parts that have changed: the next look begins anew, with the whole file', async () => {
    const { updater, updates, wait } = setup();
    updater.found = newer(updater);
    updates.start();
    await wait(TIMES.first);
    expect([updater.downloads, updater.disableDifferentialDownload]).toEqual([1, false]);
    await wait(TIMES.silent);
    expect(updates.state()).toEqual({ state: 'failed' });
    await wait(TIMES.soon);
    expect([updater.checks, updater.downloads, updater.disableDifferentialDownload]).toEqual([2, 2, true]);
    updater.emit('update-downloaded');
    expect(updates.state()).toEqual({ state: 'ready', version: '1.6.1' });
  });

  it('what it makes electron-updater forget is what that one keeps, in the version that the app has', () => {
    const itself = readFileSync(createRequire(import.meta.url).resolve('electron-updater/out/AppUpdater.js'), 'utf8');
    for (const line of ['if (checkForUpdatesPromise != null)', 'let checkForUpdatesPromise = this.checkForUpdatesPromise;', 'if (this.downloadPromise != null)', 'disableDifferentialDownload: this.disableDifferentialDownload,']) expect(itself).toContain(line);
  });

  it('a download that hangs is stopped; one that goes on is not, however long it takes', async () => {
    const { updater, updates, wait } = setup();
    updater.found = newer(updater);
    updates.start();
    await wait(TIMES.first);
    for (let percent = 1; percent <= 20; percent += 1) {
      await wait(TIMES.silent - 1);
      updater.emit('download-progress', { percent });
    }
    expect(updates.state()).toEqual({ state: 'loading', percent: 20, version: '1.6.1' });
    expect(updater.cancel).not.toHaveBeenCalled();
    await wait(TIMES.silent);
    expect(updater.cancel).toHaveBeenCalledTimes(1);
    expect(updates.state()).toEqual({ state: 'failed' });
  });

  it('what is ready stays ready', async () => {
    const { updater, updates } = await ready();
    updater.emit('error', new Error('later'));
    expect(updates.state()).toEqual({ state: 'ready', version: '1.6.1' });
  });
});

describe('the restart', () => {
  it('comes from the page alone, however long the new version is ready: a page that hangs ends no game', async () => {
    const { updater, quit, wait } = await ready();
    await wait(7 * 24 * 60 * 60_000);
    expect(updater.quitAndInstall).not.toHaveBeenCalled();
    expect(quit).not.toHaveBeenCalled();
  });

  it('is there only when a version is ready, and once', async () => {
    const early = setup();
    expect(early.updates.restart()).toBe(false);
    early.updates.lookNow();
    expect(early.updates.restart()).toBe(false);
    expect(early.updater.quitAndInstall).not.toHaveBeenCalled();
    const { updater, updates } = await ready({ mac: true });
    expect(updates.isRestarting()).toBe(false);
    expect([updates.restart(), updates.restart()]).toEqual([true, false]);
    expect(updates.isRestarting()).toBe(true);
    expect(updater.quitAndInstall).toHaveBeenCalledTimes(1);
  });

  it('that fails ends the app all the same: its window is closed already', async () => {
    const { updater, updates, quit } = await ready({ mac: true });
    updates.restart();
    updater.emit('error', new Error('ShipIt'));
    expect(quit).toHaveBeenCalledTimes(1);
  });
});

it('electron-updater is set up for the newest release only, installs when the app closes, and sends nothing that tells one player from another', async () => {
  const { updater, updates, wait } = setup();
  updates.lookNow();
  await wait(0);
  expect(updater).toMatchObject({
    autoDownload: false, autoInstallOnAppQuit: true, allowPrerelease: false, allowDowngrade: false, disableWebInstaller: true, requestHeaders: { 'x-user-staging-id': 'scape' },
  });
});

it('an app that is not installed has no updates: it never looks, whoever asks', async () => {
  const { updates, told, wait } = setup({ load: null });
  updates.start();
  expect(updates.lookNow()).toEqual({ state: 'none' });
  expect(updates.restart()).toBe(false);
  await wait(3 * TIMES.every);
  expect(updates.state()).toEqual({ state: 'none' });
  expect(told).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
});

describe('what the page may ask for', () => {
  const OWN = 'app://scape/index.html#lobby';

  async function asked() {
    const all = await ready();
    const handlers = new Map<string, (event: unknown) => unknown>();
    answerPage({ handle: (channel: string, handler: (event: unknown) => unknown) => handlers.set(channel, handler) }, all.updates, (url) => url === OWN);
    return { ...all, channels: [...handlers.keys()], ask: (channel: string, url: string | null) => handlers.get(channel)!({ senderFrame: url === null ? null : { url } }) };
  }

  it('the state, a look and the restart', async () => {
    const { updater, channels, ask } = await asked();
    expect(channels).toEqual(['update:state', 'update:look', 'update:restart']);
    expect(ask('update:state', OWN)).toEqual({ state: 'ready', version: '1.6.1' });
    expect(ask('update:look', OWN)).toEqual({ state: 'ready', version: '1.6.1' });
    expect(ask('update:restart', OWN)).toBe(true);
    expect(updater.quitAndInstall).toHaveBeenCalledTimes(1);
  });

  it.each([['another page', 'https://example.org/'], ['a file', 'file:///index.html'], ['a page that is gone', null]])('%s gets nothing', async (_who, url) => {
    const { updater, updates, channels, ask } = await asked();
    for (const channel of channels) expect(ask(channel, url)).toBeNull();
    expect(updater.quitAndInstall).not.toHaveBeenCalled();
    expect(updates.isRestarting()).toBe(false);
  });
});

describe('files', () => {
  let dir = '';
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'scape-updates-')); });
  afterEach(() => {
    chmodSync(dir, 0o755);
    rmSync(dir, { recursive: true, force: true });
  });

  it('a Mac app can be replaced where it and its folder can be written; elsewhere it is for the player to move it', () => {
    const app = join(dir, 'Scape.app');
    expect(placeOfBundle(app)).toBe('misplaced');
    mkdirSync(app);
    expect(placeOfBundle(app)).toBe('here');
    chmodSync(app, 0o555);
    expect(placeOfBundle(app)).toBe('misplaced');
    chmodSync(app, 0o755);
    symlinkSync(app, join(tmpdir(), `${dir.split('/').pop()}.app`));
    chmodSync(dir, 0o555); // as a disk image is
    expect(placeOfBundle(app)).toBe('misplaced');
    expect(placeOfBundle(join(tmpdir(), `${dir.split('/').pop()}.app`))).toBe('misplaced'); // it is the real place that counts
    rmSync(join(tmpdir(), `${dir.split('/').pop()}.app`));
  });

  it('in an Applications folder it is where it belongs: a player who may not write there has nothing to put right', () => {
    const applications = join(dir, 'Applications');
    const app = join(applications, 'Scape.app');
    mkdirSync(app, { recursive: true });
    expect(placeOfBundle(app)).toBe('here');
    chmodSync(applications, 0o555); // as /Applications is for a player who isn't an administrator
    expect(placeOfBundle(app)).toBe('locked');
    chmodSync(applications, 0o755);
  });

  it('the log has one short line for each thing, and begins anew when it is long', () => {
    const file = join(dir, 'updates.log');
    const log = createLog(file);
    expect(existsSync(file)).toBe(false);
    log.info('Checking for update');
    log.warn(new Error('Cannot find latest.yml\n<feed>all of it</feed>'));
    log.error('x'.repeat(5_000));
    const lines = readFileSync(file, 'utf8').trimEnd().split('\n').map((line) => line.replace(/^\S+ /, ''));
    expect(lines).toEqual(['Checking for update', 'Cannot find latest.yml', 'x'.repeat(500)]);
    createLog(file).info('the next start');
    expect(readFileSync(file, 'utf8').trimEnd().split('\n')).toHaveLength(4);
    createLog(file, 100).info('anew');
    expect(readFileSync(file, 'utf8').trimEnd().split('\n')).toHaveLength(1);
  });

  it('the log says nothing of who the player is: they may pass it on', () => {
    const file = join(dir, 'updates.log');
    const log = createLog(file);
    log.info('Generated new staging user ID: 0af000fc-0000-5000-8000-000000000000');
    log.info(`New version 1.6.1 has been downloaded to ${homedir()}/Library/Caches/scape-willow-updater/pending/Scape.zip`);
    expect(readFileSync(file, 'utf8').replace(/^\S+ /, '')).toBe('New version 1.6.1 has been downloaded to ~/Library/Caches/scape-willow-updater/pending/Scape.zip\n');
  });

  it('a log that can not be written stops nothing', () => {
    writeFileSync(join(dir, 'file'), '');
    expect(() => createLog(join(dir, 'file', 'updates.log')).info('x')).not.toThrow();
  });
});
