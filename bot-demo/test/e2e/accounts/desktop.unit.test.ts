// What accounts need of the desktop app (electron/main.cjs): pasting into the form on a Mac, and one
// copy at a time, because a second one would be another guest. And what becomes of a link out of the
// game. Electron never starts here: main.cjs runs with a stand-in that writes down what it asks for.
// In the real app: C4, C7 and C11 of tools/electron/check-packaged.mjs.
import { EventEmitter } from 'node:events';
import Module, { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';

const MAIN = fileURLToPath(new URL('../../../electron/main.cjs', import.meta.url));
const require = createRequire(import.meta.url);

/** Runs main.cjs up to its first window. */
async function start({ platform = 'darwin', alone = true, minimized = false } = {}) {
  vi.spyOn(process, 'platform', 'get').mockReturnValue(platform as NodeJS.Platform);
  const calls: string[] = [];
  const menus: unknown[] = [];
  const windows: object[] = [];
  const opened: string[] = [];
  let onLink: (details: { url: string }) => { action: string } = () => ({ action: 'nobody asked' });
  const call = (name: string) => () => void calls.push(name);
  class BrowserWindow {
    static getAllWindows = () => windows;
    loadFile = call('load');
    restore = call('restore');
    show = call('show');
    focus = call('focus');
    isMinimized = () => minimized;
    webContents = { setWindowOpenHandler: (handler: typeof onLink) => { onLink = handler; } };
    constructor() {
      calls.push('window');
      windows.push(this);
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
  });
  const shell = { openExternal: (url: string) => void opened.push(url) };
  const Menu = { buildFromTemplate: (template: unknown) => template, setApplicationMenu: (menu: unknown) => menus.push(menu) };

  const loader = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
  const load = loader._load;
  loader._load = (request, ...rest) => (request === 'electron' ? { app, BrowserWindow, Menu, shell } : load.call(Module, request, ...rest));
  delete require.cache[MAIN];
  try {
    require(MAIN);
  } finally {
    loader._load = load;
  }
  await Promise.resolve();
  return { app, calls, menus, windows, opened, link: (url: string) => onLink({ url }) };
}

afterEach(() => { vi.restoreAllMocks(); });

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
