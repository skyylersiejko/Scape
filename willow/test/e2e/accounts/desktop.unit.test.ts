// What accounts need of the desktop app (electron/main.cjs): pasting into the form on a Mac, and one
// copy at a time, because a second one would be another guest. What becomes of a link out of the
// game, and the game's own address (app://scape), which keeps the window on the game. Electron never
// starts here: main.cjs runs, from a folder of its own with a small dist/, with a stand-in that writes
// down what it asks for. In the real app: C1, C4, C7, C11, C14 and C15 of
// tools/electron/check-packaged.mjs.
import { EventEmitter } from 'node:events';
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import Module, { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
let dir = '';
let MAIN = '';

beforeAll(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'scape-main-')));
  cpSync(fileURLToPath(new URL('../../../electron', import.meta.url)), join(dir, 'electron'), { recursive: true });
  mkdirSync(join(dir, 'dist', 'cards'), { recursive: true });
  writeFileSync(join(dir, 'dist', 'index.html'), '<title>Scape</title>');
  writeFileSync(join(dir, 'dist', 'cards', 'a b.png'), 'png');
  writeFileSync(join(dir, 'secret.txt'), 'not the game');
  MAIN = join(dir, 'electron', 'main.cjs');
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

interface Navigation { url: string; preventDefault(): void }

/** Runs main.cjs up to its first window. */
async function start({ platform = 'darwin', alone = true, minimized = false, dev = false } = {}) {
  vi.spyOn(process, 'platform', 'get').mockReturnValue(platform as NodeJS.Platform);
  vi.stubEnv('ELECTRON_DEV', dev ? 'true' : '');
  const calls: string[] = [];
  const menus: unknown[] = [];
  const windows: object[] = [];
  const opened: string[] = [];
  const loaded: string[] = [];
  const fetched: string[] = [];
  const schemes: unknown[] = [];
  const handlers = new Map<string, (request: { url: string }) => unknown>();
  let options: { webPreferences?: Record<string, unknown> } = {};
  let onLink: (details: { url: string }) => { action: string } = () => ({ action: 'nobody asked' });
  let onNavigate: (event: Navigation) => void = () => {};
  const call = (name: string) => () => void calls.push(name);
  class BrowserWindow {
    static getAllWindows = () => windows;
    restore = call('restore');
    show = call('show');
    focus = call('focus');
    isMinimized = () => minimized;
    webContents = {
      setWindowOpenHandler: (handler: typeof onLink) => { onLink = handler; },
      on: (event: string, listener: typeof onNavigate) => { if (event === 'will-navigate') onNavigate = listener; },
      openDevTools: () => {},
    };
    constructor(given: typeof options) {
      calls.push('window');
      windows.push(this);
      options = given;
    }

    loadURL(url: string) {
      calls.push('load');
      loaded.push(url);
    }
  }
  const app = Object.assign(new EventEmitter(), {
    setName: call('name'),
    quit: call('quit'),
    requestSingleInstanceLock: () => {
      calls.push('lock');
      return alone;
    },
    whenReady: () => Promise.resolve(),
    getPath: () => dir,
  });
  const ipcMain = { handle: () => {} }; // the app's own update: test/electron
  const shell = { openExternal: (url: string) => void opened.push(url) };
  const Menu = { buildFromTemplate: (template: unknown) => template, setApplicationMenu: (menu: unknown) => menus.push(menu) };
  const protocol = {
    registerSchemesAsPrivileged: (list: unknown[]) => void schemes.push(...list),
    handle: (scheme: string, handler: (request: { url: string }) => unknown) => void handlers.set(scheme, handler),
  };
  const net = { fetch: (url: string) => { fetched.push(url); return { status: 200 }; } };

  const loader = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
  const load = loader._load;
  loader._load = (request, ...rest) => (request === 'electron' ? { app, BrowserWindow, ipcMain, Menu, net, protocol, shell } : load.call(Module, request, ...rest));
  delete require.cache[MAIN];
  try {
    require(MAIN);
  } finally {
    loader._load = load;
  }
  await Promise.resolve();
  return {
    app, calls, menus, windows, opened, loaded, fetched, schemes, options: () => options,
    link: (url: string) => onLink({ url }),
    /** What app://… answers: the file that net.fetch was given, or the status. */
    serve: async (url: string) => {
      const before = fetched.length;
      const answer = await handlers.get('app')?.({ url }) as { status: number } | undefined;
      return fetched.length > before ? fetched.at(-1) : answer?.status;
    },
    /** Whether the window would go to `url`. */
    navigate: (url: string) => {
      let refused = false;
      onNavigate({ url, preventDefault: () => { refused = true; } });
      return !refused;
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('the menu', () => {
  it('is there on a Mac, where copy and paste are entries of it', async () => {
    const { menus } = await start();
    expect(menus).toEqual([[{ role: 'appMenu' }, { role: 'editMenu' }]]);
  });

  it.each(['win32', 'linux'])('stays away on %s', async (platform) => {
    const { menus } = await start({ platform });
    expect(menus).toEqual([null]);
  });
});

it('a link out of the game opens in the browser or the mail program, and never a window of the app', async () => {
  const { opened, link } = await start();
  const out = ['https://example.org/issues', 'mailto:ann@example.org?subject=A%20bug'];
  for (const url of [...out, 'http://example.org/', 'file:///etc/hosts', 'about:blank']) expect(link(url), url).toEqual({ action: 'deny' });
  expect(opened).toEqual(out);
});

describe('a second copy', () => {
  it('quits before it opens anything', async () => {
    const { app, calls } = await start({ alone: false });
    // The name comes first: the lock lies in the folder that is named after it.
    expect(calls).toEqual(['name', 'lock', 'quit']);
    expect(app.eventNames()).toEqual([]);
  });

  it('brings the window of the first one to the front', async () => {
    const { app, calls } = await start();
    expect(calls).toEqual(['name', 'lock', 'window', 'load']);
    app.emit('second-instance');
    expect(calls.slice(4)).toEqual(['show', 'focus']);
  });

  it('brings it back from the dock or the taskbar', async () => {
    const { app, calls } = await start({ minimized: true });
    app.emit('second-instance');
    expect(calls.slice(4)).toEqual(['restore', 'show', 'focus']);
  });

  it('gets a window while the first one has none', async () => {
    const { app, calls, windows } = await start();
    windows.length = 0;
    app.emit('second-instance');
    expect(calls.slice(4)).toEqual(['window', 'load']);
  });
});

describe('the game\'s own address', () => {
  it('is a standard, secure scheme, registered by the first copy before Electron is ready, and the window starts there', async () => {
    const { schemes, loaded } = await start();
    expect(schemes).toEqual([{ scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true } }]);
    expect(loaded).toEqual(['app://scape/index.html']);
    expect((await start({ alone: false })).schemes).toEqual([]);
  });

  it('serves the files of dist, and nothing outside them, no folder and no other host', async () => {
    const { serve } = await start();
    expect(await serve('app://scape/index.html')).toBe(pathToFileURL(join(dir, 'dist', 'index.html')).href);
    expect(await serve('app://scape/cards/a%20b.png')).toBe(pathToFileURL(join(dir, 'dist', 'cards', 'a b.png')).href);
    for (const url of ['app://scape/..%2Fsecret.txt', 'app://scape/cards/..%2F..%2Fsecret.txt', 'app://scape/', 'app://scape/cards', 'app://scape/nothing.png', 'app://other/index.html', 'app://scape/%E0%A4%A']) {
      expect(await serve(url), url).toBe(404);
    }
  });

  it('keeps the window on the game: a reload stays, any other address is refused, and a dropped file is not opened', async () => {
    const { navigate, options } = await start();
    expect(navigate('app://scape/index.html#/lobby')).toBe(true);
    for (const url of ['https://example.org/', 'file:///etc/hosts', 'app://other/index.html', 'http://localhost:5173/willow/', 'about:blank']) {
      expect(navigate(url), url).toBe(false);
    }
    expect(options().webPreferences).toMatchObject({ navigateOnDragDrop: false });
  });

  it('is the Vite server in development', async () => {
    const { loaded, navigate } = await start({ dev: true });
    expect(loaded).toEqual(['http://localhost:5173/willow/']);
    expect(navigate('http://localhost:5173/willow/#/lobby')).toBe(true);
    for (const url of ['app://scape/index.html', 'https://example.org/']) expect(navigate(url), url).toBe(false);
  });
});
