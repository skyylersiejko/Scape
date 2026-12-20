// A page that is too old for the servers (src/net/version.ts). When it says so: budget.test.ts.
import { describe, expect, it, vi } from 'vitest';
import { PROTOCOL_VERSION } from '../../src/net/contract';
import {
  FILES_TRIED_KEY, FILES_TRY_AGAIN_MS, UPDATE_TRIED_KEY, isDesktopApp, isOutdated, reloadForFiles, reloadToUpdate, updateHelp,
} from '../../src/net/version';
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
    const first = updateHelp(NEXT, false, store);
    expect(first.button).toBe('Reload to update');
    const reload = vi.fn();
    reloadToUpdate(NEXT, reload, store);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('still the old page after that: it says that the new one can take some minutes', () => {
    const store = memoryStore();
    const first = updateHelp(NEXT, false, store);
    reloadToUpdate(NEXT, () => {}, store);
    const second = updateHelp(NEXT, false, store);
    expect(second.text).not.toBe(first.text);
    expect(second.text).toContain('ten minutes');
    expect(second.button).toBe('Reload to update');
    expect(updateHelp(NEXT + 1, false, store)).toEqual(first); // another release, another first try
  });

  it('a browser that keeps nothing for the tab reloads all the same', () => {
    const reload = vi.fn();
    reloadToUpdate(NEXT, reload, null);
    reloadToUpdate(NEXT, reload, { getItem: () => null, setItem: () => { throw new Error('full'); } });
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it('the desktop app: download it again, and no button that would only load the old one', () => {
    const help = updateHelp(NEXT, true, memoryStore({ [UPDATE_TRIED_KEY]: String(NEXT) }));
    expect(help.button).toBeNull();
    expect(help.text).toContain('Download the new version');
  });

  it('knows the desktop app by what its preload script sets', () => {
    expect(isDesktopApp({ electronAPI: { platform: 'darwin' } })).toBe(true);
    expect(isDesktopApp({})).toBe(false);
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
