// @vitest-environment happy-dom
// The parts of the app that are fetched when they are needed first (parts/part.ts), and what the router
// (main.ts) does while one is on its way and when it can't be fetched: it says so, unless a new version
// has taken the place of the files. Then it loads the page again (net/version.ts, version.test.ts).
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { part } from '../../src/parts/part';

const net = vi.hoisted(() => ({
  /** What fetching each file does, and how often it was asked for. */
  willow: (async () => {}) as () => Promise<void>,
  online: (async () => {}) as () => Promise<void>,
  asked: [] as string[],
  /** Whether the page is being loaded again. */
  reloads: false,
}));
vi.mock('../../src/parts/part', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/parts/part')>();
  return {
    ...actual,
    // main.ts makes Willow's part first, then the online one.
    part: (fetch: () => Promise<unknown>) => {
      const name = net.asked.length === 0 ? 'willow' : 'online';
      if (fetch.toString().includes('parts/')) net.asked.push(`made ${name}`);
      else return actual.part(fetch);
      return actual.part(async () => {
        net.asked.push(name);
        await net[name]();
        return fetch();
      });
    },
  };
});
vi.mock('../../src/net/firebase', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/net/firebase')>()),
  onlineAvailable: () => true,
  resolveOnlineConfig: () => ({ ok: true }),
  fetchSdk: async () => {},
}));
vi.mock('../../src/net/version', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/net/version')>()),
  reloadForFiles: async () => net.reloads,
}));
vi.mock('../../src/parts/willow', () => ({
  createWillowScreen: () => ({ getElement: () => Object.assign(document.createElement('div'), { id: 'fake-willow' }), destroy() {} }),
}));

const $ = (selector: string) => document.querySelector<HTMLElement>(selector);
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const offline = () => Promise.reject(new TypeError('Failed to fetch dynamically imported module'));

function setHash(hash: string): void {
  location.hash = hash;
  window.dispatchEvent(new HashChangeEvent('hashchange'));
}

describe('a part', () => {
  it('is fetched once, however often it is asked for', async () => {
    const fetch = vi.fn(async () => ({ name: 'lobby' }));
    const lobby = part(fetch);
    expect(lobby.here).toBeNull();
    const [first, second] = await Promise.all([lobby.load(), lobby.load()]);
    expect(first).toBe(second);
    expect(await lobby.load()).toBe(lobby.here);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('is asked for again after it could not be fetched', async () => {
    const cause = new TypeError('no network');
    const fetch = vi.fn<() => Promise<string>>().mockRejectedValueOnce(cause).mockResolvedValue('here');
    const lobby = part(fetch);
    await expect(lobby.load()).rejects.toMatchObject({ name: 'PartMissing', cause });
    expect(lobby.here).toBeNull();
    expect(await lobby.load()).toBe('here');
  });
});

describe('the router', () => {
  beforeAll(async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    net.asked.length = 0;
    net.willow = offline;
    document.body.innerHTML = '<div id="app"></div>';
    await import('../../src/main');
  });
  beforeEach(() => {
    setHash('#/');
    net.reloads = false;
  });

  it('fetches Willow\'s part as soon as the start screen stands, and says nothing when that fails', async () => {
    await flush();
    expect(net.asked).toEqual(['made willow', 'made online', 'willow']);
    expect($('#btn-play')).not.toBeNull();
  });

  it('hears the page\'s first press before the online part is there: only in one does Safari let a sound start', async () => {
    const resume = vi.fn(async () => {});
    vi.stubGlobal('AudioContext', class { state = 'suspended'; resume = resume; async suspend() {} });
    net.online = offline;
    $('#btn-play-online')!.click();
    expect(resume).toHaveBeenCalledOnce();
    vi.unstubAllGlobals();
    await flush();
  });

  it('Start tries again, and says when it cannot be fetched; Back leads to the start screen', async () => {
    await flush();
    $('#btn-play')!.click();
    expect($('#online-message')!.textContent).toBe('Loading…');
    await vi.waitFor(() => expect($('#online-message')!.textContent).toBe("This page couldn't be loaded. Reload the app and try again."));
    $('#btn-online-back')!.click();
    expect($('#btn-play')).not.toBeNull();
  });

  it('waits with "Loading…" while the page is loaded again for a new version', async () => {
    net.reloads = true;
    setHash('#/willow');
    await flush();
    await flush();
    expect($('#online-message')!.textContent).toBe('Loading…');
  });

  it('a player who has gone on is left where they are', async () => {
    let fail!: (error: Error) => void;
    net.online = () => new Promise((_, reject) => { fail = reject; });
    setHash('#/lobby');
    expect($('#online-title')!.textContent).toBe('Play Online');
    expect($('#online-message')!.textContent).toBe('Connecting…');
    await flush();
    setHash('#/');
    fail(new TypeError('no network'));
    await flush();
    expect($('#btn-play')).not.toBeNull();
  });

  it('opens Willow at once when her part is here', async () => {
    net.willow = async () => {};
    setHash('#/willow');
    await vi.waitFor(() => expect($('#fake-willow')).not.toBeNull());
    setHash('#/');
    $('#btn-play')!.click();
    expect($('#fake-willow')).not.toBeNull();
  });
});
