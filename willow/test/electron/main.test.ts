import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import Module, { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * What electron/main.cjs and preload.cjs do with the app's updates (updates.cjs), with stand-ins for Electron and
 * electron-updater. The rest of main.cjs: wrapper.test.ts, and in the real app `npm run check:electron`.
 */

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const require = createRequire(import.meta.url);
const loader = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
const load = loader._load;
const [platform, execPath] = [process.platform, process.execPath];

/** What a module asked for, in place of the real ones. */
let modules: Record<string, unknown>;
let asked: string[];
let dir = '';

beforeEach(() => {
  vi.useFakeTimers();
  dir = mkdtempSync(join(tmpdir(), 'scape-main-'));
  mkdirSync(join(dir, 'Scape.app', 'Contents', 'MacOS'), { recursive: true });
  asked = [];
  loader._load = (request, ...rest) => {
    if (!(request in modules)) return load.call(Module, request, ...rest);
    asked.push(request);
    return modules[request];
  };
});
afterEach(() => {
  loader._load = load;
  Object.defineProperty(process, 'platform', { value: platform });
  process.execPath = execPath;
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

const run = (file: string) => {
  delete require.cache[here(file)];
  require(here(file));
};

/** Starts main.cjs. `ask` is a request of the page at `url`. */
async function start({ installed = true, on = 'darwin' }: { installed?: boolean; on?: string } = {}) {
  Object.defineProperty(process, 'platform', { value: on });
  process.execPath = join(dir, 'Scape.app', 'Contents', 'MacOS', 'Scape');
  const app = Object.assign(new EventEmitter(), {
    isPackaged: installed, setName() {}, quit: vi.fn(), getPath: () => dir, whenReady: async () => {}, requestSingleInstanceLock: () => true,
  });
  const sent: unknown[] = [];
  class BrowserWindow {
    static all: BrowserWindow[] = [];
    static getAllWindows = () => BrowserWindow.all;
    webContents = { send: (...args: unknown[]) => sent.push(args), setWindowOpenHandler() {}, on() {} };
    constructor() { BrowserWindow.all.push(this); }
    loadURL() {}
  }
  const updater = Object.assign(new EventEmitter(), {
    checkForUpdates: vi.fn(async () => ({ isUpdateAvailable: true, updateInfo: { version: '1.6.1' } })), downloadUpdate: vi.fn(async () => []), quitAndInstall: vi.fn(),
  });
  const squirrel = new EventEmitter();
  const handlers = new Map<string, (event: unknown) => unknown>();
  modules = {
    electron: {
      app, BrowserWindow, autoUpdater: squirrel, ipcMain: { handle: (channel: string, handler: (event: unknown) => unknown) => handlers.set(channel, handler) },
      Menu: { buildFromTemplate() {}, setApplicationMenu() {} }, net: {}, protocol: { registerSchemesAsPrivileged() {}, handle() {} }, shell: {},
    },
    'electron-updater': { autoUpdater: updater },
  };
  run('../../electron/main.cjs');
  await vi.advanceTimersByTimeAsync(1_500);
  return { app, sent, updater, squirrel, ask: (channel: string, url = 'app://scape/index.html') => handlers.get(channel)!({ senderFrame: { url } }) };
}

describe('the installed app', () => {
  it('looks a moment after it has opened, and tells its window how that goes', async () => {
    const { updater, squirrel, sent } = await start();
    expect(updater.checkForUpdates).toHaveBeenCalledTimes(1);
    squirrel.emit('update-downloaded');
    expect(sent).toEqual([{ state: 'looking' }, { state: 'loading', percent: 0, version: '1.6.1' }, { state: 'ready', version: '1.6.1' }].map((state) => ['update:changed', state]));
    expect(readFileSync(join(dir, 'updates.log'), 'utf8')).toContain('Update: ready 1.6.1');
  });

  it('on Windows electron-updater alone says when it is ready', async () => {
    const { updater, ask } = await start({ on: 'win32' });
    updater.emit('update-downloaded');
    expect(ask('update:state')).toEqual({ state: 'ready', version: '1.6.1' });
  });

  it('answers its own page and no other', async () => {
    const { updater, squirrel, ask } = await start();
    squirrel.emit('update-downloaded');
    for (const url of ['https://scapecg.com/', 'app://other/index.html', 'http://localhost:5173/willow/', 'file:///index.html']) {
      for (const channel of ['update:state', 'update:look', 'update:restart']) expect(ask(channel, url)).toBeNull();
    }
    expect(updater.quitAndInstall).not.toHaveBeenCalled();
    expect(ask('update:state')).toEqual({ state: 'ready', version: '1.6.1' });
  });

  it('quits with its window, except when it restarts for an update: then the updater ends it, and opens it again', async () => {
    const { app, updater, squirrel, ask } = await start();
    app.emit('window-all-closed');
    expect(app.quit).toHaveBeenCalledTimes(1);
    squirrel.emit('update-downloaded');
    expect(ask('update:restart')).toBe(true);
    expect(updater.quitAndInstall).toHaveBeenCalledTimes(1);
    app.emit('window-all-closed');
    expect(app.quit).toHaveBeenCalledTimes(1);
  });

  it('on its disk image, which nobody can write to, it does not look, and says that it is in the wrong place', async () => {
    rmSync(join(dir, 'Scape.app'), { recursive: true });
    const { updater, ask, sent } = await start();
    expect(updater.checkForUpdates).not.toHaveBeenCalled();
    expect(ask('update:state')).toEqual({ state: 'misplaced' });
    expect(sent.at(-1)).toEqual(['update:changed', { state: 'misplaced' }]);
  });
});

it.each([
  ['started from the source code', { installed: false }],
  ['on Linux, for which there is no release', { on: 'linux' }],
])('an app %s has no updater at all', async (_what, options) => {
  const { ask, sent } = await start(options);
  expect(ask('update:look')).toEqual({ state: 'none' });
  await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
  expect(asked).not.toContain('electron-updater');
  expect(sent).toEqual([]);
  expect(existsSync(join(dir, 'updates.log'))).toBe(false);
});

it('the page is given four ways to deal with an update, and nothing else of Electron or Node', async () => {
  const given: Record<string, unknown> = {};
  const invoke = vi.fn(async () => null);
  const on = vi.fn();
  modules = { electron: { contextBridge: { exposeInMainWorld: (name: string, value: unknown) => { given[name] = value; } }, ipcRenderer: { invoke, on } } };
  run('../../electron/preload.cjs');
  const { electronAPI } = given as { electronAPI: { update: Record<string, (hear?: unknown) => unknown> } };
  expect(Object.keys(given)).toEqual(['electronAPI']);
  expect(Object.keys(electronAPI)).toEqual(['update']);
  expect(Object.keys(electronAPI.update).sort()).toEqual(['look', 'onChange', 'restart', 'state']);
  for (const name of ['state', 'look', 'restart']) await electronAPI.update[name]();
  expect(invoke.mock.calls).toEqual([['update:state'], ['update:look'], ['update:restart']]);
  const hear = vi.fn();
  expect(electronAPI.update.onChange(hear)).toBeUndefined();
  const [channel, listener] = on.mock.calls[0];
  listener({ sender: 'ipcRenderer' }, { state: 'looking' });
  expect(channel).toBe('update:changed');
  expect(hear.mock.calls).toEqual([[{ state: 'looking' }]]); // never the event, which leads to Electron
});
