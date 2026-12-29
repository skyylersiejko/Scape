// @vitest-environment happy-dom
// The online routes whose screens have files of their own (parts/online.ts: #/account, #/profile,
// #/leaderboard, #/friends, #/admin, and #/signin, Play Online's window: N20.11), with fakes for Firebase, sign-in, presence, the matchmaker and
// the screens: each opens its own screen on the page's one session; leaving at any moment, also
// while the connection or the screen's code is on its way, builds nothing and gives the
// connection hold back; and a screen that fails never takes the router with it. Also what the
// lobby and the match screen are given: the listed panels and chrome items.
// Without online config: routes-offline.test.ts. A part that can't be fetched: parts.test.ts.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Route, ShellContext } from '../../src/main';
import { MID, paired, type FakeMatchmaker, type FakePresence } from '../screens/lobby-fakes';

const fakes = vi.hoisted(() => {
  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((res) => { resolve = res; });
    return { promise, resolve };
  }

  const state = {
    /** Presence writes, and screens as they are built and destroyed. */
    log: [] as string[],
    holds: 0,
    mm: null as FakeMatchmaker | null,
    presence: null as FakePresence | null,
    /** What getFirebase() does. */
    connect: (async () => ({})) as () => Promise<unknown>,
    /** What fetching the friends screen's code waits for, or fails with. */
    friendsCode: (async () => {}) as () => Promise<void>,
    built: [] as Array<{ name: string; ctx: ShellContext; args: unknown[] }>,
    /** Run by the next screen while it is being built, and when it is destroyed. */
    onBuild: null as ((ctx: ShellContext) => void) | null,
    onDestroy: null as (() => void) | null,
    /** What the match screen was given after (ctx, mid, user). */
    chromeItems: undefined as unknown,
    /** Whose achievements the session follows. */
    achievementsOf: [] as string[],
    /** The page's account: a guest, or ('loading') an account whose token is being read. */
    accountStep: 'loading',
  };

  function screen(name: string) {
    return class {
      readonly root = document.createElement('div');
      private readonly onDestroy = state.onDestroy;
      constructor(ctx: ShellContext, ...args: unknown[]) {
        this.root.id = `fake-${name}`;
        state.built.push({ name, ctx, args });
        state.log.push(`build ${name}`);
        state.onBuild?.(ctx);
      }
      getElement() { return this.root; }
      destroy() {
        state.log.push(`destroy ${name}`);
        this.onDestroy?.();
      }
    };
  }
  return { state, deferred, screen };
});
const { state } = fakes;

vi.mock('../../src/net/firebase', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/net/firebase')>()),
  onlineAvailable: () => true,
  resolveOnlineConfig: () => ({ ok: true }),
  fetchSdk: async () => {},
  getFirebase: () => state.connect(),
  retainOnline: () => {
    state.holds += 1;
    let released = false;
    return () => {
      if (!released) state.holds -= 1;
      released = true;
    };
  },
}));
// No new version has taken the place of a file that can't be fetched.
vi.mock('../../src/net/version', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/net/version')>()),
  reloadForFiles: async () => false,
}));
// The page's guard (net/budget.ts) stands aside here: one tab, the right version, nobody idle. Its
// routes still hold the connection through the mocked retainOnline. Its own tests: test/net/budget*.
vi.mock('../../src/net/budget', async (importOriginal) => {
  const { retainOnline } = await import('../../src/net/firebase');
  return {
    ...(await importOriginal<typeof import('../../src/net/budget')>()),
    createOnlinePage: () => ({ hold: () => retainOnline(), admitted: async () => {}, opened: async () => {} }),
  };
});
// So do the page's account, its Saturday Cup and the resolver of an open ranked result, which the session
// starts (parts/online.ts): the fake client has no SDK. Their own tests: test/net/account*,
// test/net/cup*, test/match/ranked/pending*.
vi.mock('../../src/net/account', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/net/account')>()),
  accountOf: () => ({ state: { step: state.accountStep }, subscribe: () => () => {} }),
}));
vi.mock('../../src/net/cup', async (importOriginal) => {
  const { noCup } = await import('../screens/lobby-fakes');
  return { ...(await importOriginal<typeof import('../../src/net/cup')>()), cupOf: noCup };
});
vi.mock('../../src/net/cupSignUp', async (importOriginal) => {
  const { noSignUps } = await import('../screens/lobby-fakes');
  return { ...(await importOriginal<typeof import('../../src/net/cupSignUp')>()), cupSignUpOf: noSignUps };
});
vi.mock('../../src/net/achievementRows', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/net/achievementRows')>()),
  accountAchievementsOf: ({ uid }: { uid: string }) => { state.achievementsOf.push(uid); },
}));
// And the lobby's placement games against Willow (N20.10). Their own tests: test/net/willow-placement.test.ts.
vi.mock('../../src/net/willowPlacement', () => ({
  lobbyPlacement: () => ({ watch: () => () => {}, settle: async () => null, start: async () => 'refused' }),
}));
vi.mock('../../src/match/online/resolver', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/match/online/resolver')>()),
  resolvePending: () => ({ state: { kind: 'idle' }, subscribe: () => () => {}, stop: () => {} }),
}));
// And the chat dock. Its own tests: test/ui/chat-dock.test.ts.
vi.mock('../../src/ui/ChatDock', () => ({
  mountChatDock: () => ({ element: document.createElement('div'), open() {}, sync() {}, destroy() {} }),
}));
// The settings, which the lobby's banner takes its news from: none.
vi.mock('../../src/net/config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/net/config')>()),
  configOf: () => ({ value: { news: [] }, settled: true, subscribe: () => () => {} }),
}));
vi.mock('../../src/net/auth', () => ({ ensureGuest: async () => ({ uid: 'me1', name: 'Guest-1314' }) }));
vi.mock('../../src/net/serverTime', () => ({ serverNow: () => Date.now(), watchServerTime: () => {} }));
vi.mock('../../src/net/presence', async (importOriginal) => {
  const { fakePresence } = await import('../screens/lobby-fakes');
  return {
    ...(await importOriginal<typeof import('../../src/net/presence')>()),
    startPresence: () => {
      const presence = fakePresence();
      const setStatus = presence.setStatus;
      presence.setStatus = (status) => {
        state.log.push(`presence ${status}`);
        return setStatus(status);
      };
      state.presence = presence;
      return presence;
    },
    subscribeOnline: () => () => {},
  };
});
vi.mock('../../src/net/matchmaking', async (importOriginal) => {
  const { FakeMatchmaker } = await import('../screens/lobby-fakes');
  return {
    ...(await importOriginal<typeof import('../../src/net/matchmaking')>()),
    createMatchmaker: () => (state.mm = new FakeMatchmaker()),
  };
});
vi.mock('../../src/net/challenge', async (importOriginal) => {
  const { FakeChallenges } = await import('../ui/challenge-fakes');
  return { ...(await importOriginal<typeof import('../../src/net/challenge')>()), createChallenges: () => new FakeChallenges() };
});
vi.mock('../../src/match/online/rejoin', () => ({
  resumeActiveMatch: async () => null,
  watchActiveMatch: () => () => {},
}));
vi.mock('../../src/screens/OnlineMatchScreen', () => ({
  OnlineMatchScreen: class {
    private readonly root = document.createElement('div');
    constructor(_ctx: unknown, _mid: string, chromeItems: unknown) {
      this.root.id = 'online-match';
      state.chromeItems = chromeItems;
    }
    getElement() { return this.root; }
    destroy() {}
  },
}));

vi.mock('../../src/screens/AccountScreen', () => ({ AccountScreen: fakes.screen('account') }));
vi.mock('../../src/screens/ProfileScreen', () => ({ ProfileScreen: fakes.screen('profile') }));
vi.mock('../../src/screens/LeaderboardScreen', () => ({ LeaderboardScreen: fakes.screen('leaderboard') }));
vi.mock('../../src/screens/AdminScreen', () => ({ AdminScreen: fakes.screen('admin') }));
vi.mock('../../src/screens/FriendsScreen', async () => {
  await state.friendsCode();
  return { FriendsScreen: fakes.screen('friends') };
});
vi.mock('../../src/screens/lobby/panel-items', () => ({
  listed: { id: 'listed', place: 'chat', order: 1, mount: () => ({ el: document.createElement('section'), dispose() {} }) },
}));
vi.mock('../../src/screens/match/chrome-items', () => ({ listed: { id: 'a chrome item' } }));

type Main = typeof import('../../src/main');
let main: Main;

const $ = (selector: string) => document.querySelector<HTMLElement>(selector);
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
/** The code of a screen is fetched when it opens: with all the test files running at once that can take longer than vi.waitFor's own second. */
const waitFor = (check: () => void) => vi.waitFor(check, { timeout: 15_000 });
vi.setConfig({ testTimeout: 30_000 });

function setHash(hash: string): void {
  location.hash = hash;
  window.dispatchEvent(new HashChangeEvent('hashchange'));
}

/** Opens a route and waits for its (fake) screen. */
async function open(hash: string, name: string): Promise<void> {
  setHash(hash);
  await waitFor(() => expect($(`#fake-${name}`)).not.toBeNull());
}

const onStart = () => $('#btn-play') !== null;

beforeAll(async () => {
  document.body.innerHTML = '<div id="app"></div>';
  main = await import('../../src/main');
});

beforeEach(() => {
  state.log.length = 0;
  state.built.length = 0;
  state.onBuild = null;
  state.onDestroy = null;
});

afterEach(() => {
  setHash('#/');
  expect(state.holds).toBe(0); // every route gave its hold back
  vi.restoreAllMocks();
});

describe('hashes', () => {
  it.each<[string, Route]>([
    ['#/account', { name: 'account' }],
    ['#/profile', { name: 'profile' }],
    ['#/profile/Ab3dEfGhIjKlMnOpQrStUvWxYz12', { name: 'profile', uid: 'Ab3dEfGhIjKlMnOpQrStUvWxYz12' }],
    ['#/leaderboard', { name: 'leaderboard' }],
    ['#/friends', { name: 'friends' }],
    ['#/admin', { name: 'admin' }],
    ['#/signin', { name: 'signin' }],
  ])('%s is a route', (hash, route) => {
    expect(main.parseRoute(hash)).toEqual(route);
    expect(main.routeHash(route)).toBe(hash);
  });

  it.each([
    '#/profile/not-a-uid', '#/profile/a/b', '#/profile/<img src=x>', '#/profile/%61', `#/profile/${'a'.repeat(129)}`,
    '#/account/x', '#/leaderboard?all', '#/friends/me1', '#/admin/reports', '#/ADMIN', '#account', '#/signin/x', '#/sign-in',
  ])('%s is none', (hash) => {
    expect(main.parseRoute(hash)).toBeNull();
  });
});

// These open the page's session, so they come first.
describe('while the page connects', () => {
  it('says when online play cannot be reached; Back leads to the start screen', async () => {
    const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});
    state.connect = () => Promise.reject(Object.assign(new Error('offline'), { code: 'auth/network-request-failed' }));
    setHash('#/account');
    expect($('#online-message')!.textContent).toBe('Connecting…');
    await waitFor(() => expect($('#online-message')!.textContent).toContain('auth/network-request-failed'));
    expect(state.built).toEqual([]);
    expect(warnings).toHaveBeenCalled();
    $('#btn-online-back')!.click();
    expect(location.hash).toBe('#/');
    expect(onStart()).toBe(true);
  });

  it('builds nothing for a player who has left meanwhile', async () => {
    const connection = fakes.deferred<unknown>();
    state.connect = () => connection.promise;
    setHash('#/account');
    expect(state.holds).toBe(1);
    await flush();
    setHash('#/');
    expect(state.holds).toBe(0);
    connection.resolve({});
    await waitFor(() => expect(state.mm).not.toBeNull()); // the session is open
    expect(state.achievementsOf).toEqual(['me1']); // whatever screen opens next
    await flush();
    expect(state.built).toEqual([]);
    expect(onStart()).toBe(true);
  });
});

// The friends screen's code is fetched once, so these come before any other test that opens it.
describe('while a screen\'s code is on its way', () => {
  it('says when it cannot be fetched; Back leads to the start screen', async () => {
    const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});
    state.friendsCode = () => Promise.reject(new TypeError('Failed to fetch dynamically imported module'));
    setHash('#/friends');
    await waitFor(() => expect($('#online-message')!.textContent).toContain('Reload the app and try again.'));
    expect($('#online-title')!.textContent).toBe('Friends');
    expect(warnings).toHaveBeenCalledTimes(1);
    $('#btn-online-back')!.click();
    expect(onStart()).toBe(true);
  });

  it('builds nothing for a player who has moved on, and leaves the screen they went to alone', async () => {
    const code = fakes.deferred<void>();
    state.friendsCode = () => code.promise;
    setHash('#/friends');
    await flush();
    expect($('#online-message')!.textContent).toBe('Connecting…');
    await open('#/account', 'account');
    expect(state.holds).toBe(1); // the account route's; the friends route gave its own back

    code.resolve();
    await flush();
    expect(state.log).toEqual(['build account']);
    expect($('#fake-account')).not.toBeNull();

    await open('#/friends', 'friends'); // and now it opens
  });
});

describe('each route', () => {
  it.each([
    ['#/account', 'account', []],
    ['#/profile', 'profile', ['me1']], // your own
    ['#/profile/opp1', 'profile', ['opp1']],
    ['#/leaderboard', 'leaderboard', []],
    ['#/friends', 'friends', []],
    ['#/admin', 'admin', []],
  ])('%s opens its screen on the page\'s session', async (hash, name, args) => {
    await open(hash, name);
    expect(state.built).toEqual([{ name, args, ctx: expect.objectContaining({ uid: 'me1', name: 'Guest-1314' }) }]);
    const { ctx } = state.built[0];
    expect(ctx.mm).toBe(state.mm);
    expect(ctx.presence).toBe(state.presence);
    expect(state.holds).toBe(1);

    setHash('#/');
    expect(state.log).toEqual([`build ${name}`, `destroy ${name}`]); // and presence was left alone
  });

  it.each(['#/account', '#/profile', '#/profile/opp1', '#/leaderboard', '#/friends', '#/admin', '#/lobby', `#/match/${MID}`, '#/'])('%s has one rulebook button', async (hash) => {
    const buttons = () => document.querySelectorAll('#btn-rulebook').length;
    setHash(hash);
    await flush();
    expect(buttons()).toBe(1); // while it connects, too
    await waitFor(() => expect($('#online-message')).toBeNull());
    await flush();
    expect(buttons()).toBe(1);
  });

  it('goes from one player\'s profile to another\'s with a screen of its own', async () => {
    await open('#/profile/opp1', 'profile');
    state.built[0].ctx.navigate({ name: 'profile', uid: 'opp2' });
    await waitFor(() => expect(state.built).toHaveLength(2));
    expect(state.built[1].args).toEqual(['opp2']);
    expect(state.log).toEqual(['build profile', 'destroy profile', 'build profile']);
    expect(state.holds).toBe(1);
  });

  it('shows "Opponent found" to a queued player', async () => {
    await open('#/friends', 'friends');
    state.mm!.set(paired('Guest-2042', MID));
    expect($('#match-found-banner')!.hidden).toBe(false);
    $('#btn-match-found-join')!.click();
    expect(location.hash).toBe(`#/match/${MID}`);
    await waitFor(() => expect($('#online-match')).not.toBeNull());
  });
});

describe('a screen that fails or leaves', () => {
  it('while being built gives way to a message, and the router goes on', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    state.onBuild = () => { throw new Error('boom'); };
    setHash('#/account');
    await waitFor(() => expect($('#online-message')!.textContent).toBe('This screen could not be opened.'));
    expect(errors).toHaveBeenCalledTimes(1);
    state.onBuild = null;
    await open('#/leaderboard', 'leaderboard');
  });

  it('when it is closed does not keep the next one from opening', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    state.onDestroy = () => { throw new Error('boom'); };
    await open('#/account', 'account');
    state.onDestroy = null;
    setHash('#/');
    expect(onStart()).toBe(true);
    expect(errors).toHaveBeenCalledTimes(1);
  });

  it('for another route while being built is closed, and the other route stays', async () => {
    state.onBuild = (ctx) => {
      state.onBuild = null;
      ctx.navigate({ name: 'leaderboard' }, { replace: true });
    };
    setHash('#/account');
    await waitFor(() => expect($('#fake-leaderboard')).not.toBeNull());
    expect(location.hash).toBe('#/leaderboard');
    expect($('#fake-account')).toBeNull();
    expect(state.log).toEqual(['build account', 'destroy account', 'build leaderboard']);
  });
});

it('the lobby gets the listed panels, the match screen the listed chrome items', async () => {
  setHash('#/lobby');
  await waitFor(() => expect($('#lobby-screen [data-item="listed"]')).not.toBeNull());
  setHash(`#/match/${MID}`);
  await waitFor(() => expect($('#online-match')).not.toBeNull());
  expect(state.chromeItems).toEqual([{ id: 'a chrome item' }]);
});

describe("Play Online's window (N20.11)", () => {
  const MARK = 'scape_account_v1';
  const inWindow = () => $('#signin-window');
  type Window = { readonly onContinue: () => void; readonly onClose: () => void };
  const windowOf = (built: (typeof state.built)[number]) => (built.args[1] as { readonly window: Window }).window;

  beforeEach(() => {
    state.accountStep = 'guest';
    localStorage.removeItem(MARK);
    setHash('#/');
  });
  afterEach(() => {
    state.accountStep = 'loading';
    localStorage.removeItem(MARK);
  });

  it('opens over the start screen at once for a browser without an account, then holds the account page', async () => {
    $('#btn-play-online')!.click();
    expect(location.hash).toBe('#/signin');
    // At once, while the page connects: it says so, and the way on works already.
    expect(inWindow()!.querySelector('#online-message')!.textContent).toBe('Connecting…');
    expect(inWindow()!.querySelector('#btn-signin-continue')!.textContent).toBe('Continue as guest');
    // The start screen behind it is a picture: out of reach, and without the real one's ids.
    const behind = $('.signin-behind')!;
    expect([behind.hasAttribute('inert'), behind.getAttribute('aria-hidden'), behind.querySelectorAll('.start-screen > button').length]).toEqual([true, 'true', 2]);
    expect([onStart(), $('#btn-play-online')]).toEqual([false, null]);

    await waitFor(() => expect($('#fake-account')).not.toBeNull());
    expect(state.built).toEqual([{ name: 'account', ctx: expect.objectContaining({ uid: 'me1' }), args: [undefined, { window: { onContinue: expect.any(Function), onClose: expect.any(Function) } }] }]);
    expect($('.signin-behind .start-screen')).not.toBeNull(); // the start screen is still behind it
    await flush();
    expect(document.querySelectorAll('#btn-rulebook')).toHaveLength(1);
    expect(state.holds).toBe(1);

    windowOf(state.built[0]).onContinue();
    expect(location.hash).toBe('#/lobby');
    await waitFor(() => expect($('#lobby-screen')).not.toBeNull());
    expect(state.log).toEqual(['build account', 'destroy account']);
  });

  it('Continue as guest works while the page connects, and the window is never built', async () => {
    $('#btn-play-online')!.click();
    $('#btn-signin-continue')!.click();
    expect(location.hash).toBe('#/lobby');
    await waitFor(() => expect($('#lobby-screen')).not.toBeNull());
    await flush();
    expect(state.built).toEqual([]);
  });

  it('Esc goes back to the start screen it was opened from, at once or from the account page', async () => {
    const back = vi.spyOn(history, 'back');
    $('#btn-play-online')!.click();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await waitFor(() => expect(inWindow()).toBeNull()); // history.back(): the entry it was opened from
    expect([location.hash, onStart()]).toEqual(['#/', true]);

    $('#btn-play-online')!.click();
    await waitFor(() => expect($('#fake-account')).not.toBeNull());
    windowOf(state.built[0]).onClose();
    await waitFor(() => expect($('#fake-account')).toBeNull());
    expect([location.hash, onStart(), back.mock.calls.length]).toEqual(['#/', true, 2]);
  });

  it('a window that was not opened from the start screen closes to a new one', async () => {
    const back = vi.spyOn(history, 'back');
    await open('#/signin', 'account');
    windowOf(state.built[0]).onClose();
    expect([location.hash, onStart(), back.mock.calls.length]).toEqual(['#/', true, 0]);
  });

  it('a browser signed in to an account goes from Play Online straight to the lobby', async () => {
    localStorage.setItem(MARK, '1');
    $('#btn-play-online')!.click();
    expect(location.hash).toBe('#/lobby');
    await waitFor(() => expect($('#lobby-screen')).not.toBeNull());
    expect(inWindow()).toBeNull();
  });

  it('an account that comes to the window goes on to the lobby: the page that loads again after signing in there', async () => {
    state.accountStep = 'loading';
    setHash('#/signin');
    await waitFor(() => expect(location.hash).toBe('#/lobby'));
    await waitFor(() => expect($('#lobby-screen')).not.toBeNull());
    expect(state.built).toEqual([]);
  });
});
