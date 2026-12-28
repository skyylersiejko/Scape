// A page that is too old for the servers (src/net/version.ts). When it says so: budget.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PROTOCOL_VERSION } from '../../src/net/contract';
import {
  DOWNLOAD_PAGE, FILES_TRIED_KEY, FILES_TRY_AGAIN_MS, UPDATE_LOBBY_KEY, UPDATE_LOBBY_MS, UPDATE_RESTARTED_KEY, appUpdates, isDesktopApp, isOutdated,
  reloadForFiles, reloadToUpdate, takeUpdate, updateHelp, wasInLobby, type AppUpdate,
} from '../../src/net/version';
import { memoryStore as fullStore } from '../../src/net/store';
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
    ['fetches it', { state: 'loading', percent: 37, version: '1.6.1' }, 'downloading the new one', null],
    ['has it', { state: 'ready', version: '1.6.1' }, 'Once Scape has restarted, you can play online again', null],
    ['could not get it', { state: 'failed' }, 'could not download the new one itself. Get it from scapecg.com', 'Open scapecg.com'],
    ['found none', { state: 'none' }, "the new one isn't out yet. Scape gets it by itself as soon as it is", null],
    ['has not installed it', { state: 'stuck' }, 'Close Scape, wait a few seconds and open it again. If it is still the old one, get the new one from scapecg.com', 'Open scapecg.com'],
    ['can not be replaced where it is', { state: 'misplaced' }, 'Get the new one from scapecg.com and move it to your Applications folder', 'Open scapecg.com'],
  ])('the desktop app %s: it says so, and has a button only where the player must do it', (_what, app, words, button) => {
    const help = updateHelp(NEXT, app);
    expect(help.text).toContain(words);
    expect(help.button).toBe(button);
    expect(help.title).toBe(app.state === 'none' ? 'Scape is being updated' : undefined); // "There is a new version" would not be true yet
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
    const app = fakeApp({ state: 'loading', percent: 12, version: '1.6.1' });
    const updates = appUpdates(app)!;
    expect(updates.now).toEqual({ state: 'none' });
    const [first, second] = [vi.fn(), vi.fn()];
    updates.subscribe(first);
    const stop = appUpdates(app)!.subscribe(second);
    await Promise.resolve();
    expect(updates.now).toEqual({ state: 'loading', percent: 12, version: '1.6.1' });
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
    const loading = { state: 'loading', percent: 40, version: '1.6.1' } as const;
    app.says(loading);
    updates.look();
    expect(updates.now).toEqual(loading);
    await Promise.resolve();
    expect(updates.now).toEqual(loading);
    expect(app.update.look).toHaveBeenCalledTimes(2);
  });

  it('an answer that a change has overtaken is dropped: the look had failed at once, and the page would wait for it', async () => {
    const app = fakeApp({ state: 'failed' });
    const updates = appUpdates(app)!;
    await Promise.resolve();
    app.update.look.mockImplementation(async () => ({ state: 'looking' }));
    updates.look();
    app.says({ state: 'looking' });
    app.says({ state: 'failed' }); // this user may not replace the app
    await new Promise((resolve) => setTimeout(resolve));
    expect(updates.now).toEqual({ state: 'failed' });
  });

  it('an app that does not answer counts as one that could not get it', async () => {
    const app = fakeApp();
    app.update.look.mockRejectedValue(new Error('No handler registered'));
    const updates = appUpdates(app)!;
    updates.look();
    await vi.waitFor(() => expect(updates.now).toEqual({ state: 'failed' }));
  });
});

describe('the restart', () => {
  const READY: AppUpdate = { state: 'ready', version: '1.6.1' };
  afterEach(() => { vi.unstubAllGlobals(); });

  it('is asked of the app once the new version is there, and noted before that', async () => {
    const store = memoryStore();
    vi.stubGlobal('localStorage', store);
    const app = fakeApp();
    const updates = appUpdates(app)!;
    expect(updates.restart()).toBe(false);
    app.says({ state: 'loading', percent: 40, version: '1.6.1' });
    expect(updates.restart()).toBe(false);
    expect([app.update.restart.mock.calls.length, store.getItem(UPDATE_RESTARTED_KEY)]).toEqual([0, null]);
    app.says(READY);
    app.update.restart.mockImplementation(async () => {
      expect(store.getItem(UPDATE_RESTARTED_KEY)).toBe('1.6.1');
      return true;
    });
    expect(updates.restart()).toBe(true);
    await Promise.resolve();
    expect([app.update.restart.mock.calls.length, updates.now]).toEqual([1, READY]);
  });

  it('is asked once for each version: one that was not installed by it would restart the app for ever', () => {
    vi.stubGlobal('localStorage', memoryStore({ [UPDATE_RESTARTED_KEY]: '1.6.1' }));
    const app = fakeApp();
    const updates = appUpdates(app)!;
    for (const state of [{ state: 'loading', percent: 40, version: '1.6.1' }, READY] as const) {
      app.says(state);
      expect(updates.now).toEqual({ state: 'stuck' });
    }
    expect(updates.restart()).toBe(false);
    app.says({ state: 'ready', version: '1.6.2' });
    expect(updates.restart()).toBe(true);
    expect(app.update.restart).toHaveBeenCalledTimes(1);
  });

  it('is not asked where that could not be noted', () => {
    vi.stubGlobal('localStorage', { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); } });
    const app = fakeApp();
    const updates = appUpdates(app)!;
    app.says(READY);
    expect(updates.restart()).toBe(false);
    expect(app.update.restart).not.toHaveBeenCalled();
  });

  it.each([
    ['refuses', (app: ReturnType<typeof fakeApp>) => app.update.restart.mockResolvedValue(false)],
    ['does not answer', (app: ReturnType<typeof fakeApp>) => app.update.restart.mockRejectedValue(new Error('No handler registered'))],
  ])('an app that %s has failed: the page does not promise a restart for ever', async (_what, answers) => {
    vi.stubGlobal('localStorage', memoryStore());
    const app = fakeApp();
    answers(app);
    const updates = appUpdates(app)!;
    app.says(READY);
    updates.restart();
    await vi.waitFor(() => expect(updates.now).toEqual({ state: 'failed' }));
  });
});

describe('the lobby after a restart', () => {
  const NOW = Date.UTC(2026, 11, 28, 12);
  beforeEach(() => { vi.useFakeTimers({ now: NOW }); });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  /** The app restarts for a new version while the page shows `hash`. What it has kept afterwards. */
  function restartsAt(hash: string) {
    const store = fullStore();
    vi.stubGlobal('localStorage', store);
    vi.stubGlobal('location', { hash });
    const app = fakeApp();
    appUpdates(app);
    app.says({ state: 'ready', version: '1.6.1' });
    expect(appUpdates(app)!.restart()).toBe(true);
    return store;
  }

  it('whoever was in it is there again, once', () => {
    const store = restartsAt('#/lobby');
    expect(store.getItem(UPDATE_LOBBY_KEY)).toBe(String(NOW));
    expect(wasInLobby(NOW + 20_000)).toBe(true);
    expect(store.getItem(UPDATE_LOBBY_KEY)).toBeNull();
    expect(wasInLobby(NOW + 20_000)).toBe(false);
  });

  it.each(['', '#/', '#/willow', '#/account'])('from "%s" the app opens as ever', (hash) => {
    expect(restartsAt(hash).getItem(UPDATE_LOBBY_KEY)).toBeNull();
    expect(wasInLobby()).toBe(false);
  });

  it('an app that is opened much later begins with its start screen: the update was not what closed it', () => {
    restartsAt('#/lobby');
    expect(wasInLobby(NOW + UPDATE_LOBBY_MS)).toBe(false);
    restartsAt('#/lobby');
    expect(wasInLobby(NOW - UPDATE_LOBBY_MS)).toBe(false); // the clock was set back
  });

  it('what somebody else has written there, or a browser that keeps nothing, is nothing', () => {
    vi.stubGlobal('localStorage', fullStore({ [UPDATE_LOBBY_KEY]: 'soon' }));
    expect(wasInLobby()).toBe(false);
    vi.stubGlobal('localStorage', { getItem: () => { throw new Error('denied'); } });
    expect(wasInLobby()).toBe(false);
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
