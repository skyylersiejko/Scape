import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The installed app's updates (electron/updates.cjs), with a stand-in for electron-updater. What the
 * real one does with a real package: .github/workflows/windows-update-check.yml, and on a Mac by hand.
 */

type State = { state: string; percent?: number; version?: string };
interface Updates { start(): void; state(): State; lookNow(): State; restart(): boolean; isRestarting(): boolean }
const { TIMES, answerPage, canReplaceBundle, createLog, createUpdates } = createRequire(import.meta.url)('../../electron/updates.cjs') as {
  TIMES: Record<'first' | 'every' | 'waiting' | 'silent', number>;
  answerPage(ipcMain: unknown, updates: Updates, isOwn: (url: string) => boolean): void;
  canReplaceBundle(bundle: string): boolean;
  createLog(file: string, most?: number): Record<'info' | 'warn' | 'error', (message: unknown) => void>;
  createUpdates(options: Record<string, unknown>): Updates;
};

/** electron-updater, as far as the module uses it: a failure is thrown and also told as an event, as there. */
class FakeUpdater extends EventEmitter {
  checks = 0;
  downloads = 0;
  readonly quitAndInstall = vi.fn();
  readonly cancel = vi.fn();
  found: (() => unknown) | null = null;
  download: () => unknown = () => new Promise(() => {});

  checkForUpdates = () => {
    this.checks += 1;
    return this.answer(() => (this.found ? this.found() : { isUpdateAvailable: false, updateInfo: { version: '1.6.0' } }));
  };

  downloadUpdate = () => {
    this.downloads += 1;
    return this.answer(this.download);
  };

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
  const updates = createUpdates({ load, canReplace: () => true, tell: (state: State) => told.push(state), quit, log, ...options });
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
    await wait(TIMES.waiting);
    expect(updater.checks).toBe(2);
    updater.found = newer(updater);
    await wait(TIMES.waiting);
    updater.emit('update-downloaded');
    await wait(10 * TIMES.waiting);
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
  ])('%s: it says so to the page alone, and tries again later', async (_what, breaks) => {
    const { updater, updates, told, quit, wait } = setup();
    breaks(updater);
    updates.start();
    await wait(TIMES.first);
    expect(told.at(-1)).toEqual({ state: 'failed' });
    updater.found = newer(updater);
    updater.download = () => new Promise(() => {});
    await wait(TIMES.every);
    updater.emit('update-downloaded');
    expect(updates.state()).toEqual({ state: 'ready', version: '1.6.1' });
    expect(quit).not.toHaveBeenCalled();
  });

  it('the app can not be replaced where it is (its disk image): it does not even look', async () => {
    const { updates, load, lines, wait } = setup({ canReplace: () => false });
    updates.start();
    await wait(TIMES.first);
    expect(updates.state()).toEqual({ state: 'failed' });
    expect(load).not.toHaveBeenCalled();
    expect(lines.join('\n')).toContain('can not be replaced');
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
    await wait(TIMES.waiting - 1);
    expect(updates.state()).toEqual({ state: 'failed' }); // long enough to be read
    await wait(1);
    expect(updates.state()).toEqual({ state: 'looking' });
    expect(updater.checks).toBe(2);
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

  it('a Mac app can be replaced where it and its folder can be written', () => {
    const app = join(dir, 'Scape.app');
    expect(canReplaceBundle(app)).toBe(false);
    mkdirSync(app);
    expect(canReplaceBundle(app)).toBe(true);
    chmodSync(app, 0o555);
    expect(canReplaceBundle(app)).toBe(false);
    chmodSync(app, 0o755);
    symlinkSync(app, join(tmpdir(), `${dir.split('/').pop()}.app`));
    chmodSync(dir, 0o555); // as /Applications is for a player who isn't an administrator
    expect(canReplaceBundle(app)).toBe(false);
    expect(canReplaceBundle(join(tmpdir(), `${dir.split('/').pop()}.app`))).toBe(false); // it is the real place that counts
    rmSync(join(tmpdir(), `${dir.split('/').pop()}.app`));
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

  it('a log that can not be written stops nothing', () => {
    writeFileSync(join(dir, 'file'), '');
    expect(() => createLog(join(dir, 'file', 'updates.log')).info('x')).not.toThrow();
  });
});
