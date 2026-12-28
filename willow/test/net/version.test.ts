// A page that is too old for the servers (src/net/version.ts). When it says so: budget.test.ts.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PROTOCOL_VERSION } from '../../src/net/contract';
import {
  DOWNLOAD_PAGE, FILES_TRIED_KEY, FILES_TRY_AGAIN_MS, appUpdates, isDesktopApp, isOutdated, reloadForFiles, reloadToUpdate, takeUpdate, updateHelp,
  type AppUpdate,
} from '../../src/net/version';
import { fakeApp } from './app-fake';
import { memoryStore } from './fakes';

const NEXT = PROTOCOL_VERSION + 1;

describe('isOutdated', () => {
  it('only a newer version on the servers makes a page old', () => {
    expect(isOutdated(NEXT)).toBe(true);
    expect(isOutdated(PROTOCOL_VERSION)).toBe(false);
    expect(isOutdated(PROTOCOL_VERSION - 1)).toBe(false); // the page is ahead: loading it again changes nothing
    expect(isOutdated(null)).toBe(false); // not known, or not yet
  });
});

describe('what the player can do about it', () => {
  it('in a browser: load the page again', () => {
    const store = memoryStore();
    const first = updateHelp(NEXT, null, store);
    expect(first.button).toBe('Reload to update');
    const reload = vi.fn();
    reloadToUpdate(NEXT, reload, store);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('still the old page after that: it says that the new one can take some minutes', () => {
    const store = memoryStore();
    const first = updateHelp(NEXT, null, store);
    reloadToUpdate(NEXT, () => {}, store);
    const second = updateHelp(NEXT, null, store);
    expect(second.text).not.toBe(first.text);
    expect(second.text).toContain('ten minutes');
    expect(second.button).toBe('Reload to update');
    expect(updateHelp(NEXT + 1, null, store)).toEqual(first); // another release, another first try
  });

  it('a browser that keeps nothing for the tab reloads all the same', () => {
    const reload = vi.fn();
    reloadToUpdate(NEXT, reload, null);
    reloadToUpdate(NEXT, reload, { getItem: () => null, setItem: () => { throw new Error('full'); } });
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it.each<[string, AppUpdate, string, string | null]>([
    ['looks for it', { state: 'looking' }, 'looking for the new one', null],
    ['fetches it', { state: 'loading', percent: 37 }, 'downloading the new one: 37%', null],
    ['has it', { state: 'ready', version: '1.6.1' }, 'The new one is here', 'Restart to update'],
    ['could not get it', { state: 'failed' }, 'Get it from scapecg.com', 'Open scapecg.com'],
    ['found none', { state: 'none' }, 'Get it from scapecg.com', 'Open scapecg.com'],
  ])('the desktop app %s: it says so, with a button only for what can be done now', (_what, app, words, button) => {
    const help = updateHelp(NEXT, app);
    expect(help.text).toContain(words);
    expect(help.button).toBe(button);
  });

  it('knows the desktop app by what its preload script sets', () => {
    expect(isDesktopApp({ electronAPI: {} })).toBe(true);
    expect(isDesktopApp({})).toBe(false);
  });
});

describe('the button does what it says', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  async function pressed(electronAPI?: object) {
    const [reload, open] = [vi.fn(), vi.fn()];
    vi.stubGlobal('open', open);
    vi.stubGlobal('window', globalThis);
    if (electronAPI) {
      vi.stubGlobal('electronAPI', electronAPI);
      appUpdates();
      await Promise.resolve(); // the app has said how its update stands
    }
    takeUpdate(NEXT, reload);
    return { reload, open };
  }

  it('in a browser it loads the page again', async () => {
    const { reload, open } = await pressed();
    expect([reload.mock.calls.length, open.mock.calls.length]).toEqual([1, 0]);
  });

  it('in the app it restarts once the new version is there', async () => {
    const app = fakeApp({ state: 'ready', version: '1.6.1' });
    const { reload, open } = await pressed(app.electronAPI);
    expect(app.update.restart).toHaveBeenCalledTimes(1);
    expect([reload.mock.calls.length, open.mock.calls.length]).toEqual([0, 0]);
  });

  it.each([
    ['could not get it', fakeApp({ state: 'failed' }).electronAPI],
    ['has no updater', {}],
  ])('in an app that %s it opens the download page, in the browser', async (_what, electronAPI) => {
    const { reload, open } = await pressed(electronAPI);
    expect(open.mock.calls).toEqual([[DOWNLOAD_PAGE]]);
    expect(DOWNLOAD_PAGE).toBe('https://scapecg.com');
    expect(reload).not.toHaveBeenCalled();
  });
});

describe('the app\'s update, as the page follows it', () => {
  it('a browser has none', () => {
    expect(appUpdates({})).toBeNull();
    expect(appUpdates({ electronAPI: {} })).toBeNull();
  });

  it('begins with how it stands, and hears of every change; one follower for the whole page', async () => {
    const app = fakeApp({ state: 'loading', percent: 12 });
    const updates = appUpdates(app)!;
    expect(updates.now).toEqual({ state: 'none' });
    const [first, second] = [vi.fn(), vi.fn()];
    updates.subscribe(first);
    const stop = appUpdates(app)!.subscribe(second);
    await Promise.resolve();
    expect(updates.now).toEqual({ state: 'loading', percent: 12 });
    stop();
    app.says({ state: 'ready', version: '1.6.1' });
    expect(updates.now).toEqual({ state: 'ready', version: '1.6.1' });
    expect([first.mock.calls.length, second.mock.calls.length]).toEqual([2, 1]);
    expect(app.update.onChange).toHaveBeenCalledTimes(1);
  });

  it('a change that comes before the first answer counts', async () => {
    const app = fakeApp();
    app.update.state.mockResolvedValue({ state: 'looking' });
    const updates = appUpdates(app)!;
    app.says({ state: 'failed' });
    await Promise.resolve();
    expect(updates.now).toEqual({ state: 'failed' });
  });

  it('asked to look, it is looking at once, whatever the last look brought; one that is under way goes on', async () => {
    const app = fakeApp({ state: 'failed' });
    const updates = appUpdates(app)!;
    await Promise.resolve();
    updates.look();
    expect(updates.now).toEqual({ state: 'looking' }); // before the app has answered
    app.says({ state: 'loading', percent: 40 });
    updates.look();
    expect(updates.now).toEqual({ state: 'loading', percent: 40 });
    await Promise.resolve();
    expect(updates.now).toEqual({ state: 'loading', percent: 40 });
    expect(app.update.look).toHaveBeenCalledTimes(2);
  });

  it('an app that does not answer counts as one that could not get it', async () => {
    const app = fakeApp();
    app.update.look.mockRejectedValue(new Error('No handler registered'));
    app.update.restart.mockRejectedValue(new Error('No handler registered'));
    const updates = appUpdates(app)!;
    updates.look();
    updates.restart();
    await vi.waitFor(() => expect(updates.now).toEqual({ state: 'failed' }));
  });
});

describe('a file of the app that is gone', () => {
  const there = async () => true;
  const gone = async () => false;

  it('loads the page again once: a release has replaced the files', async () => {
    const [store, reload] = [memoryStore(), vi.fn()];
    expect(await reloadForFiles(reload, store, there)).toBe(true);
    expect(await reloadForFiles(reload, store, there)).toBe(false); // it didn't help
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('does so again for a later release', async () => {
    const [store, reload] = [memoryStore({ [FILES_TRIED_KEY]: String(Date.now() - FILES_TRY_AGAIN_MS - 1) }), vi.fn()];
    expect(await reloadForFiles(reload, store, there)).toBe(true);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('keeps the page without a network, in the desktop app, and where it would forget that it has tried', async () => {
    const reload = vi.fn();
    expect(await reloadForFiles(reload, memoryStore(), gone)).toBe(false);
    expect(await reloadForFiles(reload, null, there)).toBe(false);
    expect(await reloadForFiles(reload, { getItem: () => null, setItem: () => { throw new Error('full'); } }, there)).toBe(false);
    vi.stubGlobal('electronAPI', {});
    expect(await reloadForFiles(reload, memoryStore(), there)).toBe(false);
    vi.unstubAllGlobals();
    expect(reload).not.toHaveBeenCalled();
  });
});
