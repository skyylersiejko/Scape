// @vitest-environment happy-dom
// The page's place on the servers (src/net/budget.ts): when it is given back, when it is taken
// again, and what the player reads and can do meanwhile. A page is built here as main.ts builds it
// (shell() below), on the real firebase.ts, auth.ts, presence.ts and tabLock.ts. Only the SDK, the
// browser's lock and the clock are stand-ins. In real browsers: test/e2e/reconnect.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Route } from '../../src/main';
import { PROTOCOL_VERSION, SECRET_STORAGE_PREFIX, configPath, presencePath } from '../../src/net/contract';
import { pushIdTime } from '../../src/net/pushId';
import { KEEP_KEY, USE_HERE_KEY, type TabGuard } from '../../src/net/tabLock';
import type { AppUpdate } from '../../src/net/version';
import { fakeApp } from './app-fake';
import { FakeChannels, FakeLocks, FakeServer, LAG_MS, tabStorage, type FakeClient } from './tabLock-fakes';

const ME = 'u1';
const MID = '-Nx_9abcdefghijklmno';
const ROW = presencePath(ME);
const MIN = 60_000;

/** The page's client, and the sign-in of this browser. */
const sdk = vi.hoisted(() => ({
  page: null as unknown as FakeClient,
  loaded: 0,
  userChanged: (() => {}) as (user: { uid: string } | null) => void,
}));

vi.mock('firebase/app', () => ({
  initializeApp: () => {
    sdk.loaded += 1;
    return {};
  },
}));
vi.mock('firebase/auth', () => ({
  browserLocalPersistence: {},
  initializeAuth: () => ({ authStateReady: async () => {}, currentUser: { uid: 'u1', isAnonymous: true } }),
  connectAuthEmulator: () => {},
  onIdTokenChanged: (_auth: unknown, listener: typeof sdk.userChanged) => { sdk.userChanged = listener; },
}));
vi.mock('firebase/database', () => {
  const names = ['ref', 'serverTimestamp', 'get', 'set', 'update', 'remove', 'onDisconnect', 'onValue', 'goOffline', 'goOnline'];
  const database = () => sdk.page.client.sdk.database as unknown as Record<string, (...args: unknown[]) => unknown>;
  return {
    ...Object.fromEntries(names.map((name) => [name, (...args: unknown[]) => database()[name](...args)])),
    getDatabase: () => {
      setTimeout(() => sdk.page.connect(), LAG_MS);
      return {};
    },
    connectDatabaseEmulator: () => {},
  };
});

const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);

let hidden = false;
Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (hidden ? 'hidden' : 'visible') });

function setHidden(value: boolean): void {
  hidden = value;
  document.dispatchEvent(new Event('visibilitychange'));
}

const press = (type = 'pointerdown') => void window.dispatchEvent(new Event(type));

/** A key as the browser sends it: to whatever has the focus. True if something kept it for itself. */
function key(code: string): boolean {
  const event = new KeyboardEvent('keydown', { code, bubbles: true, cancelable: true });
  (document.activeElement ?? document.body).dispatchEvent(event);
  return event.defaultPrevented;
}

const $ = (selector: string) => document.querySelector<HTMLElement>(selector);
const cover = () => $('#online-cover')?.dataset.cover ?? null;
const title = () => $('#online-cover-title')?.textContent;
const text = () => $('#online-cover-text')?.textContent;
const buttons = () => [...document.querySelectorAll<HTMLButtonElement>('#online-cover button')].filter((b) => !b.closest('[hidden]')).map((b) => b.textContent);
const inert = () => $('#app')!.hasAttribute('inert');

let cleanup: Array<() => void> = [];

beforeEach(() => {
  vi.stubEnv('VITE_FB_MODE', 'emulator');
  vi.stubEnv('VITE_FB_PROJECT_ID', 'demo-scape-p1-reconnect-budget');
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  document.body.innerHTML = '<div id="app"><button id="below"></button></div>';
  location.hash = '#/lobby';
  sessionStorage.clear();
  localStorage.clear();
  hidden = false;
  sdk.loaded = 0;
});
afterEach(() => {
  for (const end of cleanup.splice(0)) end();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** A browser with one page that main.ts runs, and other tabs. */
async function browser() {
  vi.resetModules(); // a page starts with fresh modules
  const budget = await import('../../src/net/budget');
  const firebase = await import('../../src/net/firebase');
  const auth = await import('../../src/net/auth');
  const presence = await import('../../src/net/presence');
  const { createTabGuard, webLock } = await import('../../src/net/tabLock');
  vi.useFakeTimers();

  const locks = new FakeLocks();
  const channels = new FakeChannels();
  const server = new FakeServer();
  const fake = (sdk.page = server.client('page'));
  const reload = vi.fn();
  const canReload = vi.fn(async () => true);
  const leave = vi.fn();
  const cancelSearch = vi.fn();
  const went: Route[] = [];

  /** Another tab of this browser; each has its own sessionStorage. */
  const tab = (reloadTab: () => void = () => {}, storage = tabStorage()): TabGuard =>
    createTabGuard({ lock: (onLost) => webLock(locks, onLost), channel: channels.port(), reload: reloadTab, storage });
  /** The sessionStorage of the page's own tab. */
  const pageStorage = tabStorage();

  const online = budget.createOnlinePage({
    navigate: (route) => {
      went.push(route);
      if (route.name === 'willow') void shell.willow();
    },
    guard: (afresh) => tab(afresh, pageStorage),
    reload,
    canReload,
  });

  /** What main.ts does with it: a session per page, and one hold for the route that is open. */
  const shell = {
    session: null as Promise<void> | null,
    release: null as (() => void) | null,
    /** Opens the lobby, or another online route, and waits until it is there. */
    async open(): Promise<void> {
      const before = shell.release;
      shell.release = online.hold();
      before?.();
      shell.session ??= online.admitted().then(async () => {
        const client = await firebase.getFirebase();
        const me = await auth.ensureGuest(client, { store: null });
        presence.startPresence(client, { uid: me.uid, name: me.name });
        await online.opened({ client, uid: me.uid, cancelSearch, leave });
      });
      await wait(200);
    },
    /** Goes from the lobby to a game against Willow in which friends can still reach the player. */
    async beside(): Promise<void> {
      const before = shell.release;
      shell.release = online.holdBeside();
      before?.();
      await wait(200);
    },
    /** Goes to Willow or to the start screen. */
    async willow(): Promise<void> {
      shell.release?.();
      shell.release = null;
      await wait(0);
    },
  };
  cleanup.push(() => shell.release?.());

  return { budget, firebase, shell, server, fake, locks, reload, canReload, cancelSearch, leave, went, tab, pageStorage };
}

const isOn = (server: FakeServer) => (server.rows.get(ROW) as { on: boolean } | undefined)?.on ?? null;

// ── Nobody is here ────────────────────────────────────────────────────────────

describe('nobody is here', () => {
  it('after ten minutes without a press the connection is given back, and the page says why', async () => {
    const { shell, server, fake, locks } = await browser();
    await shell.open();
    expect([fake.online, isOn(server), cover(), inert()]).toEqual([true, true, null, false]);

    await wait(10 * MIN - 2_000);
    expect(cover()).toBeNull();
    await wait(3_000);
    expect(cover()).toBe('resting');
    expect(title()).toBe('Offline to save server slots');
    expect(text()).toContain('10 minutes');
    expect(text()).toContain('Press a key or touch the screen to come back.');
    expect(inert()).toBe(true);
    await wait(5_000); // firebase.ts closes it after a moment
    expect([fake.online, isOn(server), locks.held]).toEqual([false, false, false]);
  });

  it.each(['pointerdown', 'pointermove', 'wheel', 'keydown'])('%s keeps it', async (type) => {
    const { shell, fake } = await browser();
    await shell.open();
    for (let i = 0; i < 3; i++) {
      await wait(9 * MIN);
      press(type);
    }
    await wait(9 * MIN);
    expect([fake.online, cover()]).toEqual([true, null]);
  });

  it.each([['a key', () => key('Space')], ['a touch', () => press()]])('%s brings it back, and does nothing else', async (_name, act) => {
    const { shell, server, fake } = await browser();
    const below = vi.fn();
    document.addEventListener('keydown', below);
    cleanup.push(() => document.removeEventListener('keydown', below));
    await shell.open();
    await wait(11 * MIN);
    act();
    expect(cover()).toBe('waking');
    expect(inert()).toBe(true);
    expect(below).not.toHaveBeenCalled();
    await wait(200);
    expect([fake.online, isOn(server)]).toEqual([true, true]);
    expect(cover()).toBe('waking'); // a click ends on what is under the finger: that is still the cover
    await wait(300);
    expect([cover(), inert()]).toEqual([null, false]);
    await wait(9 * MIN);
    expect(fake.online).toBe(true); // ten minutes from that press
  });

  it('a search or a match keeps the connection, and the ten minutes start after it', async () => {
    const { shell, firebase, fake } = await browser();
    await shell.open();
    const inMatch = firebase.retainOnline();
    await wait(30 * MIN);
    expect([fake.online, cover()]).toEqual([true, null]);
    inMatch();
    await wait(9 * MIN);
    expect(cover()).toBeNull();
    await wait(1 * MIN + 1_000);
    expect(cover()).toBe('resting');
  });

  it('in the background after five minutes; back in front it returns by itself', async () => {
    const { shell, server, fake, locks } = await browser();
    await shell.open();
    setHidden(true);
    await wait(5 * MIN - 2_000);
    expect(fake.online).toBe(true);
    await wait(10_000);
    expect([fake.online, isOn(server), locks.held]).toEqual([false, false, false]);
    setHidden(false);
    await wait(600);
    expect([fake.online, isOn(server), cover()]).toEqual([true, true, null]);
  });

  it('in the background for a moment now and then: nothing happens', async () => {
    const { shell, server, fake } = await browser();
    await shell.open();
    server.changes.length = 0;
    for (let i = 0; i < 4; i++) {
      setHidden(true);
      await wait(4 * MIN);
      setHidden(false);
      await wait(1_000);
    }
    expect([fake.online, cover(), server.changes]).toEqual([true, null, []]);
  });

  it('in the background during a match it stays, and five minutes after the match it goes', async () => {
    const { shell, firebase, fake } = await browser();
    await shell.open();
    const inMatch = firebase.retainOnline();
    setHidden(true);
    await wait(20 * MIN);
    expect(fake.online).toBe(true);
    inMatch();
    await wait(4 * MIN);
    expect(fake.online).toBe(true);
    await wait(1 * MIN + 5_000);
    expect(fake.online).toBe(false);
  });

  it('a page that comes back through another screen is no longer resting', async () => {
    const { shell, fake } = await browser();
    await shell.open();
    await wait(11 * MIN);
    expect([fake.online, cover()]).toEqual([false, 'resting']);
    await shell.willow();
    await wait(5_000);
    await shell.open();
    expect([fake.online, cover()]).toEqual([true, null]);
  });

  it('a page that is left before it has signed in gives the lock back soon', async () => {
    const { shell, locks } = await browser();
    shell.session = new Promise(() => {}); // the sign-in never ends: a network that swallows everything
    await shell.open();
    expect(locks.held).toBe(true);
    await shell.willow();
    await wait(8_000);
    expect(locks.held).toBe(true); // it may still be on its way
    await wait(4_000);
    expect(locks.held).toBe(false);
  });

  it('the start screen and a game against Willow are never covered, and need no lock', async () => {
    const { shell, fake, locks } = await browser();
    await shell.open();
    await shell.willow();
    await wait(5_000);
    expect([fake.online, locks.held]).toEqual([false, false]);
    await wait(20 * MIN);
    expect([cover(), inert()]).toEqual([null, false]);
    await shell.open();
    expect([fake.online, cover()]).toEqual([true, null]);
  });

  it('a game against Willow that was begun in the lobby stays online while somebody plays, and gives back and takes again without a word', async () => {
    const { shell, server, fake, locks } = await browser();
    await shell.open();
    await shell.beside();
    for (let i = 0; i < 3; i++) {
      await wait(9 * MIN);
      press();
    }
    expect([fake.online, isOn(server), locks.held, cover()]).toEqual([true, true, true, null]);
    await wait(11 * MIN);
    expect([fake.online, isOn(server), locks.held, cover(), inert()]).toEqual([false, false, false, null, false]);
    press();
    await wait(600);
    expect([fake.online, isOn(server), cover()]).toEqual([true, true, null]);
    setHidden(true);
    await wait(5 * MIN + 10_000);
    expect(fake.online).toBe(false);
    setHidden(false);
    await wait(600);
    expect([fake.online, cover()]).toEqual([true, null]);
    await shell.willow(); // the start page
    await wait(5_000);
    expect([fake.online, locks.held]).toEqual([false, false]);
  });

  it('from such a game back to an online page, also when the connection was given back there', async () => {
    const { shell, fake } = await browser();
    await shell.open();
    await shell.beside();
    await wait(11 * MIN);
    expect(fake.online).toBe(false);
    await shell.open(); // both have accepted a challenge, say: nobody has pressed anything here
    await wait(600);
    expect([fake.online, cover()]).toEqual([true, null]);
    await wait(11 * MIN);
    expect(cover()).toBe('resting'); // from here on it is an online page like the others
  });

  it('going to such a game from under a cover takes the cover down too', async () => {
    const { shell } = await browser();
    await shell.open();
    await wait(11 * MIN);
    expect(cover()).toBe('resting');
    await shell.beside();
    expect([cover(), inert()]).toEqual([null, false]);
  });

  it('going to Willow from under a cover takes the cover down', async () => {
    const { shell } = await browser();
    await shell.open();
    await wait(11 * MIN);
    expect(cover()).toBe('resting');
    await shell.willow();
    expect([cover(), inert()]).toEqual([null, false]);
  });
});

// ── No connection ─────────────────────────────────────────────────────────────

describe('no connection', () => {
  it('after fifteen seconds it says that the servers are out of reach, and what to do', async () => {
    const { shell, fake } = await browser();
    fake.refused = true;
    await shell.open();
    await wait(14_000);
    expect(cover()).toBeNull();
    await wait(2_000);
    expect(cover()).toBe('unreachable');
    expect(title()).toBe("Can't reach the servers");
    expect(text()).toContain('They may be full');
    expect(buttons()).toEqual(['Retry', 'Play Willow']);
    expect(document.activeElement?.id).toBe('btn-online-cover');
  });

  it('a connection that goes while the page is in use counts from then, and its return clears the page', async () => {
    const { shell, fake } = await browser();
    await shell.open();
    await wait(1 * MIN);
    fake.close();
    await wait(14_000);
    expect(cover()).toBeNull();
    await wait(2_000);
    expect(cover()).toBe('unreachable');
    fake.connect();
    await wait(100);
    expect([cover(), inert()]).toEqual([null, false]);
  });

  it('a match that is on the screen says it itself; one that is still opening does not', async () => {
    const { shell, budget, fake } = await browser();
    await shell.open();
    let board = false;
    const gone = budget.showingMatch(() => ({ live: true, board }));
    fake.close();
    await wait(16_000);
    expect(cover()).toBe('unreachable');
    board = true;
    await wait(1_000);
    expect(cover()).toBeNull();
    gone();
    await wait(1_000);
    expect(cover()).toBe('unreachable');
  });

  it('Retry: asks the servers again, and goes on when they answer', async () => {
    const { shell, fake, reload } = await browser();
    await shell.open();
    fake.refused = true;
    fake.close();
    await wait(16_000);
    fake.refused = false;
    $('#btn-online-cover')!.click();
    expect(text()).toBe('Trying again…');
    expect($('#btn-online-cover')).toHaveProperty('disabled', true);
    await wait(500);
    expect([cover(), fake.online]).toEqual([null, true]);
    await wait(10_000);
    expect(reload).not.toHaveBeenCalled();
  });

  it('Retry without an answer loads the page again: the SDK never comes back once the servers were full', async () => {
    const { shell, fake, reload } = await browser();
    fake.refused = true;
    await shell.open();
    await wait(16_000);
    $('#btn-online-cover')!.click();
    await wait(4_000);
    expect(reload).not.toHaveBeenCalled();
    await wait(2_000);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('Retry without a network never loads the page again: the player would be left with nothing', async () => {
    const { shell, fake, reload, canReload } = await browser();
    canReload.mockResolvedValue(false);
    fake.refused = true;
    await shell.open();
    await wait(16_000);
    $('#btn-online-cover')!.click();
    await wait(10_000);
    expect(reload).not.toHaveBeenCalled();
    expect([cover(), text()?.includes('They may be full'), buttons()]).toEqual(['unreachable', true, ['Retry', 'Play Willow']]);
    expect($('#btn-online-cover')).toHaveProperty('disabled', false);
  });

  it('Play Willow leaves it behind, and nothing reloads the game', async () => {
    const { shell, fake, reload, went } = await browser();
    fake.refused = true;
    await shell.open();
    await wait(16_000);
    $('#btn-online-cover-willow')!.click();
    await wait(1 * MIN);
    expect(went).toEqual([{ name: 'willow' }]);
    expect([cover(), inert()]).toEqual([null, false]);
    expect(reload).not.toHaveBeenCalled();
  });
});

// ── The keyboard ──────────────────────────────────────────────────────────────

it('under a cover Space and Enter reach only its buttons; the browser keeps its own shortcuts', async () => {
  const { shell, fake } = await browser();
  const below = vi.fn();
  document.addEventListener('keydown', below);
  cleanup.push(() => document.removeEventListener('keydown', below));
  fake.refused = true;
  await shell.open();
  await wait(16_000);
  expect(key('Space')).toBe(false); // Retry has the focus: the browser presses it
  (document.activeElement as HTMLElement).blur();
  below.mockClear();
  expect([key('Space'), key('Enter')]).toEqual([true, true]);
  expect(below).not.toHaveBeenCalled();
  expect(key('KeyR')).toBe(false);
  expect(below).toHaveBeenCalledTimes(1);
});

// ── The version ───────────────────────────────────────────────────────────────

describe('a page that is too old', () => {
  const tooOld = (server: FakeServer) => server.put(configPath(), { version: { engine: PROTOCOL_VERSION + 1 } }, 'the owner');

  it('says so on the lobby, stops the search, and loads the new one', async () => {
    const { shell, server, reload, cancelSearch } = await browser();
    await shell.open();
    expect([cover(), cancelSearch.mock.calls.length]).toEqual([null, 0]);
    tooOld(server);
    expect(cover()).toBe('outdated');
    expect(title()).toBe('There is a new version of Scape');
    expect(buttons()).toEqual(['Reload to update', 'Play Willow']);
    await wait(5_000);
    expect(cancelSearch).toHaveBeenCalledTimes(1);
    $('#btn-online-cover')!.click();
    expect(reload).toHaveBeenCalledTimes(1);
    await wait(1_000);
    expect(text()).toContain('This is still the old one.');
  });

  it.each(['beside', 'willow'] as const)('ends a search that goes on during a game against Willow, and back in the lobby it says why (%s)', async (there) => {
    const { shell, server, firebase, cancelSearch } = await browser();
    await shell.open();
    cleanup.push(firebase.retainOnline()); // the search's own hold
    await shell[there]();
    tooOld(server);
    expect([cover(), cancelSearch.mock.calls.length]).toEqual([null, 1]);
    await shell.open();
    expect(cover()).toBe('outdated');
  });

  it('leaves a running match and its result alone, and says it after them', async () => {
    const { shell, server, budget } = await browser();
    await shell.open();
    const view = { live: true, board: false };
    const gone = budget.showingMatch(() => view);
    tooOld(server);
    await wait(2_000);
    expect(cover()).toBeNull();
    view.board = true;
    view.live = false;
    await wait(2_000);
    expect(cover()).toBeNull();
    gone();
    await wait(1_000);
    expect(cover()).toBe('outdated');
  });

  /** The page in the installed app, whose update stands as `first`. */
  async function inApp(first?: AppUpdate) {
    const app = fakeApp(first);
    vi.stubGlobal('electronAPI', app.electronAPI);
    const all = await browser();
    await all.shell.open();
    return { ...all, app };
  }
  /** What the bar on the cover says, or null while there is none. */
  const bar = () => {
    const box = $('#online-cover .update-bar.is-on-cover > .update-box');
    return box && !box.hidden ? box.querySelector('.update-line')!.textContent!.trim() : null;
  };
  const READY: AppUpdate = { state: 'ready', version: '1.7.0' };

  it('the desktop app gets the new one itself: the cover says how that goes, with the bar, and it restarts by itself', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    const { server, reload, app } = await inApp();
    expect(app.update.look).not.toHaveBeenCalled();
    tooOld(server);
    expect(app.update.look).toHaveBeenCalled();
    expect([title(), bar(), buttons()]).toEqual(['There is a new version of Scape', null, ['Play Willow']]);
    expect(text()).toContain('looking for the new one');
    await wait(0);

    app.says({ state: 'failed' });
    expect(text()).toContain('Scape could not download the new one itself. Get it from scapecg.com');
    expect([bar(), buttons()]).toEqual([null, ['Open scapecg.com', 'Play Willow']]);
    $('#btn-online-cover')!.focus();
    $('#btn-online-cover')!.click();
    expect(open.mock.calls).toEqual([['https://scapecg.com']]);

    app.says({ state: 'looking' }); // by itself, some minutes later
    app.says({ state: 'loading', percent: 37, version: '1.7.0' });
    expect(text()).toContain('downloading the new one');
    expect([bar(), buttons()]).toEqual(['Updating Scape to 1.7.0 37%', ['Play Willow']]);
    expect(document.activeElement?.id).toBe('btn-online-cover-willow'); // the button that had the focus is gone

    app.says(READY);
    expect(text()).toBe('Once Scape has restarted, you can play online again.');
    expect([bar(), buttons()]).toEqual(['Scape 1.7.0 is ready. It restarts in 10 seconds.', ['Restart now', 'Later', 'Play Willow']]);
    await wait(9_000);
    expect([bar(), app.update.restart.mock.calls.length]).toEqual(['Scape 1.7.0 is ready. It restarts in 1 second.', 0]);
    await wait(1_000);
    expect(app.update.restart).toHaveBeenCalledTimes(1);
    expect(reload).not.toHaveBeenCalled();
  });

  it('"Later" there leaves the way to restart, because nothing else gets the player online again', async () => {
    const { server, app } = await inApp(READY);
    tooOld(server);
    await wait(2_000);
    const later = $('#online-cover .update-later')!;
    later.focus();
    later.click();
    expect([bar(), buttons()]).toEqual(['Scape 1.7.0 is ready. It is installed when you close Scape.', ['Restart now', 'Play Willow']]);
    expect(document.activeElement?.className).toContain('update-restart');
    await wait(60_000);
    expect(app.update.restart).not.toHaveBeenCalled();
    $('#online-cover .update-restart')!.click();
    expect(app.update.restart).toHaveBeenCalledTimes(1);
  });

  it('Play Willow during the notice: the game goes on, and back in the lobby it begins anew', async () => {
    const { server, app, shell } = await inApp(READY);
    tooOld(server);
    await wait(9_000);
    $('#btn-online-cover-willow')!.click();
    await wait(20 * MIN);
    expect([cover(), app.update.restart.mock.calls.length]).toEqual([null, 0]);
    await shell.open();
    expect(bar()).toBe('Scape 1.7.0 is ready. It restarts in 10 seconds.');
  });

  it('a match of theirs that still goes on: the app plays it to its end, so the way back comes first, and no restart by itself', async () => {
    const { server, app, shell, went } = await inApp(READY);
    vi.setSystemTime(pushIdTime(MID) + 60_000); // it began a minute ago
    localStorage.setItem(SECRET_STORAGE_PREFIX + MID, 'a'.repeat(64)); // kept until its result is seen
    tooOld(server);
    expect(text()).toBe('Your match still goes on with this one. After it you need the new one to play online.');
    expect([bar(), buttons()]).toEqual(['Scape 1.7.0 is ready. It waits until you are done.', ['Restart now', 'Return to match', 'Play Willow']]);
    await wait(60_000);
    expect(app.update.restart).not.toHaveBeenCalled();
    $('#btn-online-cover')!.click();
    expect(went).toEqual([{ name: 'match', mid: MID }]);

    localStorage.removeItem(SECRET_STORAGE_PREFIX + MID); // its result was seen
    await wait(1_000);
    await shell.open();
    expect([bar(), buttons()]).toEqual(['Scape 1.7.0 is ready. It restarts in 10 seconds.', ['Restart now', 'Later', 'Play Willow']]);
    await wait(10_000);
    expect(app.update.restart).toHaveBeenCalledTimes(1);
  });

  it('in a browser "Reload to update" leads back into the match: nothing else is said there', async () => {
    const { shell, server } = await browser();
    vi.setSystemTime(pushIdTime(MID) + 60_000);
    localStorage.setItem(SECRET_STORAGE_PREFIX + MID, 'a'.repeat(64));
    await shell.open();
    tooOld(server);
    expect(buttons()).toEqual(['Reload to update', 'Play Willow']);
  });

  it('while the new version is not out yet it does not say that there is one', async () => {
    const { server, app } = await inApp();
    tooOld(server);
    app.says({ state: 'none' });
    expect(title()).toBe('Scape is being updated');
    expect([text(), buttons()]).toEqual([expect.stringContaining("the new one isn't out yet"), ['Play Willow']]);
    app.says({ state: 'loading', percent: 3, version: '1.7.0' });
    expect(title()).toBe('There is a new version of Scape');
  });

  it('an app that can not be replaced where it is: the player gets the new one by hand, once', async () => {
    const { server, app } = await inApp();
    tooOld(server);
    app.says({ state: 'misplaced' });
    expect(text()).toContain('move it to your Applications folder');
    expect([bar(), buttons()]).toEqual([null, ['Open scapecg.com', 'Play Willow']]);
  });

  it('one that has restarted for it, and is still the old one, does not restart again: the player gets it by hand', async () => {
    localStorage.setItem('scape.update-restarted', '1.7.0');
    const { server, app } = await inApp();
    tooOld(server);
    for (const state of [{ state: 'loading', percent: 80, version: '1.7.0' }, READY] as const) {
      app.says(state);
      expect(text()).toContain('Close Scape, wait a few seconds and open it again.');
      expect([bar(), buttons()]).toEqual([null, ['Open scapecg.com', 'Play Willow']]);
    }
    await wait(60_000);
    expect(app.update.restart).not.toHaveBeenCalled();
  });

  it('the desktop app looks as soon as the servers say it, during a match too, and nothing is shown over the match', async () => {
    const { server, budget, app } = await inApp();
    const gone = budget.showingMatch(() => ({ live: true, board: true }));
    tooOld(server);
    expect(app.update.look).toHaveBeenCalledTimes(1);
    app.says(READY);
    await wait(60_000);
    expect([cover(), app.update.restart.mock.calls.length]).toEqual([null, 0]);
    gone();
    await wait(1_000);
    expect([cover(), bar()]).toEqual(['outdated', 'Scape 1.7.0 is ready. It restarts in 10 seconds.']);
  });
});

// ── Several tabs ──────────────────────────────────────────────────────────────

describe('another tab is online', () => {
  async function withOther() {
    const all = await browser();
    const other = all.tab();
    void other.ask();
    await wait(LAG_MS);
    expect(other.state).toBe('here');
    return { ...all, other };
  }

  it('asks the player before anything of this page goes online', async () => {
    const { shell } = await withOther();
    await shell.open();
    await wait(600);
    expect(cover()).toBe('elsewhere');
    expect(title()).toBe('Scape is open in another tab');
    expect(buttons()).toEqual(['Use here', 'Play Willow']);
    await wait(1 * MIN);
    expect(sdk.loaded).toBe(0);
  });

  it('goes on by itself once the other tab is closed or offline', async () => {
    const { shell, other, fake } = await withOther();
    await shell.open();
    await wait(1_000);
    other.giveBack();
    await wait(3_000);
    expect([cover(), fake.online]).toEqual([null, true]);
  });

  it('a tab in the background does not take the place that has become free', async () => {
    const { shell, other } = await withOther();
    await shell.open();
    await wait(1_000);
    setHidden(true);
    other.giveBack();
    await wait(1 * MIN);
    expect(sdk.loaded).toBe(0);
    setHidden(false);
    await wait(3_000);
    expect(cover()).toBeNull();
  });

  it('Use here: the other tab leaves, and this one goes on', async () => {
    const { shell, other, fake } = await withOther();
    await shell.open();
    await wait(1_000);
    $('#btn-online-cover')!.click();
    await wait(1_000);
    expect(other.state).toBe('left');
    expect([cover(), fake.online]).toEqual([null, true]);
  });

  it('taken over from: the page is offline for good, whatever is opened on it', async () => {
    const { shell, tab, fake, leave, reload, server } = await browser();
    await shell.open();
    const other = tab();
    void other.ask();
    await wait(1_000);
    expect(other.state).toBe('elsewhere');
    other.useHere();
    await wait(LAG_MS);
    expect(cover()).toBe('left');
    expect(title()).toBe('Opened in another tab');
    expect(buttons()).toEqual(['Use here', 'Play Willow']);
    void other.opened({ client: server.client('other').client, uid: ME, openMatch: () => {}, leave: () => {} });
    server.clients[1].connect();
    await wait(1_000);
    expect([fake.online, leave.mock.calls.length]).toEqual([false, 1]);

    await shell.willow();
    expect(cover()).toBeNull();
    await wait(20 * MIN);
    expect(reload).not.toHaveBeenCalled(); // the game against Willow goes on
    await shell.open();
    expect(reload).toHaveBeenCalledTimes(1); // only a fresh page may go online again
    await wait(1 * MIN);
    expect(fake.online).toBe(false);
  });

  it('taken over from during a game against Willow that stays online: the game goes on, and the page is offline for good', async () => {
    const { shell, tab, fake, leave, reload, server } = await browser();
    await shell.open();
    await shell.beside();
    const other = tab();
    void other.ask();
    await wait(1_000);
    expect(other.state).toBe('elsewhere');
    other.useHere();
    await wait(LAG_MS);
    void other.opened({ client: server.client('other').client, uid: ME, openMatch: () => {}, leave: () => {} });
    server.clients[1].connect();
    await wait(1_000);
    expect([fake.online, leave.mock.calls.length, cover()]).toEqual([false, 1, null]);
    press();
    await wait(20 * MIN);
    press();
    await wait(1_000);
    expect([fake.online, cover(), reload.mock.calls.length]).toEqual([false, null, 0]);
  });

  it('taken over from: the search here ends at once, while the page is still online, and only once', async () => {
    const { shell, tab, fake, cancelSearch, server } = await browser();
    await shell.open();
    const other = tab();
    void other.ask();
    await wait(1_000);
    expect(cancelSearch).not.toHaveBeenCalled();
    other.useHere();
    await wait(LAG_MS);
    expect(cover()).toBe('left');
    expect([cancelSearch.mock.calls.length, fake.online]).toEqual([1, true]);
    void other.opened({ client: server.client('other').client, uid: ME, openMatch: () => {}, leave: () => {} });
    server.clients[1].connect();
    await wait(1_000);
    expect([cancelSearch.mock.calls.length, fake.online]).toEqual([1, false]);
  });

  it('taken over from just after leaving the lobby: whatever asks for the connection later, it stays closed', async () => {
    const { shell, tab, fake, firebase, server } = await browser();
    await shell.open();
    const other = tab();
    void other.ask();
    await wait(1_000);
    await shell.willow(); // the lobby's hold is gone, and firebase.ts closes the connection in a moment
    other.useHere();
    await wait(LAG_MS);
    void other.opened({ client: server.client('other').client, uid: ME, openMatch: () => {}, leave: () => {} });
    server.clients[1].connect();
    await wait(10_000);
    const later = firebase.retainOnline(); // a screen of this page that is still there
    await wait(1_000);
    expect(fake.online).toBe(false);
    later();
  });

  it('a match that ran in the other tab opens here', async () => {
    const { shell, other, server, went } = await withOther();
    server.rows.set(`active/${ME}`, MID);
    server.rows.set(`matches/${MID}/meta`, { a: ME, b: 'u2' });
    void other;
    await shell.open();
    await wait(1_000);
    $('#btn-online-cover')!.click();
    await wait(1_000);
    expect(went).toEqual([{ name: 'match', mid: MID }]);
    expect(cover()).toBeNull();
  });
});

it('somebody else has signed in meanwhile: the page loads again instead of going on as the player before', async () => {
  const { shell, fake } = await browser();
  const loadAgain = vi.spyOn(window.location, 'reload').mockImplementation(() => {});
  await shell.open();
  await shell.willow();
  location.hash = '#/willow';
  await wait(5_000);
  sdk.userChanged({ uid: 'u9' }); // in another tab
  location.hash = '#/lobby';
  await shell.open();
  await wait(5_000);
  expect(fake.online).toBe(false);
  expect(loadAgain).toHaveBeenCalled();
});

// ── Loaded afresh, once ───────────────────────────────────────────────────────

describe('a page that another tab took over from loads afresh once, also when its player has changed since', () => {
  /** The page was online; another tab took over, and this one has handed over and is offline. */
  async function leftBehind() {
    const all = await browser();
    const byAuth = vi.spyOn(window.location, 'reload').mockImplementation(() => {});
    await all.shell.open();
    const other = all.tab();
    void other.ask();
    await wait(1_000);
    other.useHere();
    await wait(LAG_MS);
    void other.opened({ client: all.server.client('other').client, uid: ME, openMatch: () => {}, leave: () => {} });
    all.server.clients[1].connect();
    await wait(1_000);
    expect([cover(), all.fake.online]).toEqual(['left', false]);
    /** The page's loads so far: [budget.ts's own, auth.ts's for a new player]. */
    const loads = () => [all.reload.mock.calls.length, byAuth.mock.calls.length];
    return { ...all, loads };
  }

  it('the lobby opened from Willow after the other tab signed out: once, by auth.ts', async () => {
    const { shell, pageStorage, loads } = await leftBehind();
    await shell.willow();
    location.hash = '#/willow';
    await wait(0);
    sdk.userChanged(null); // the other tab signs out,
    await wait(2_000);
    sdk.userChanged({ uid: 'u9' }); // and is a new guest there
    await wait(1_000);
    expect(loads()).toEqual([0, 0]); // the game against Willow goes on
    location.hash = '#/lobby';
    await shell.open();
    await wait(5_000);
    expect(loads()).toEqual([0, 1]);
    expect(pageStorage.getItem(KEEP_KEY)).toBeNull(); // it was not the online tab
  });

  it.each([
    ['before', false],
    ['after', true],
  ])('"Use here" %s auth.ts has heard of the new player: once, and the page that comes next takes over', async (_when, heard) => {
    const { pageStorage, loads } = await leftBehind();
    sdk.userChanged(null); // the other tab signs out
    if (heard) sdk.userChanged({ uid: 'u9' });
    $('#btn-online-cover')!.click();
    if (!heard) sdk.userChanged({ uid: 'u9' });
    await wait(5_000);
    expect(loads()).toEqual([0, 1]);
    expect(pageStorage.getItem(USE_HERE_KEY)).toBe('1');
  });

  it('with the same player, "Use here" pressed as the next online route opens: once', async () => {
    const { shell, pageStorage, loads } = await leftBehind();
    await shell.open();
    $('#btn-online-cover')!.click();
    await wait(1_000);
    expect(loads()).toEqual([1, 0]);
    expect(pageStorage.getItem(USE_HERE_KEY)).toBe('1');
  });
});

// ── The player signs in or out ────────────────────────────────────────────────

describe('the player signs in or out', () => {
  /** The page has signed in; auth.ts's loads for a new player go here. */
  async function signedIn() {
    const all = await browser();
    const byAuth = vi.spyOn(window.location, 'reload').mockImplementation(() => {});
    await all.shell.open();
    return { ...all, byAuth };
  }

  it('in this page, the online one: it marks its tab as it loads again, so that its next page stays online', async () => {
    const { pageStorage, byAuth } = await signedIn();
    expect(cover()).toBeNull();
    sdk.userChanged({ uid: 'u9' }); // account.ts has changed the player here
    expect(byAuth).toHaveBeenCalledTimes(1);
    expect(Number(pageStorage.getItem(KEEP_KEY))).toBe(Date.now());
  });

  it('in another tab, while this page asks: it loads again, and marks nothing', async () => {
    const { shell, tab, pageStorage, byAuth } = await signedIn();
    await shell.willow(); // the lobby goes, and the connection and the lock after a moment
    location.hash = '#/willow';
    await wait(5_000);
    const other = tab();
    void other.ask();
    await wait(LAG_MS);
    expect(other.state).toBe('here');
    location.hash = '#/lobby';
    await shell.open();
    await wait(1_000);
    expect(cover()).toBe('elsewhere');
    sdk.userChanged({ uid: 'u9' }); // the other tab has signed in
    expect(byAuth).toHaveBeenCalledTimes(1);
    expect(pageStorage.getItem(KEEP_KEY)).toBeNull();
  });
});
