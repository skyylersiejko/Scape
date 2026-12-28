// @vitest-environment happy-dom
// Leaving a searching lobby without its buttons (review finding C5, 3 Dec 2026): browser Back,
// an edited URL. The real main.ts router, LobbyScreen, Matchmaker and banner, over the
// matchmaker's fake database and presence. The player starts on the start screen, so #/lobby is
// a pushed history entry and browser Back is history.back() (happy-dom fires popstate and
// hashchange, as a browser does). Only "Play Willow while you wait" keeps the player queued.
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { ACCOUNT_MARK_KEY } from '../../src/net/accountMark';
import type { FakePresence, MatchDatabase } from '../net/matchmaking.fakes';

const h = vi.hoisted(() => ({
  holds: 0,
  db: null as MatchDatabase | null,
  presence: null as FakePresence | null,
}));

vi.mock('../../src/net/firebase', async (importOriginal) => {
  const { matchDatabase } = await import('../net/matchmaking.fakes');
  return {
    ...(await importOriginal<typeof import('../../src/net/firebase')>()),
    onlineAvailable: () => true,
    resolveOnlineConfig: () => ({ ok: true }),
    fetchSdk: async () => {},
    getFirebase: async () => {
      if (!h.db) h.db = matchDatabase();
      return h.db.client;
    },
    retainOnline: () => {
      h.holds += 1;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        h.holds -= 1;
      };
    },
  };
});
// The page's guard (net/budget.ts) stands aside here: one tab, the right version, nobody idle. Its
// routes still hold the connection through the mocked retainOnline. Its own tests: test/net/budget*.
vi.mock('../../src/net/budget', async (importOriginal) => {
  const { retainOnline } = await import('../../src/net/firebase');
  return {
    ...(await importOriginal<typeof import('../../src/net/budget')>()),
    createOnlinePage: () => ({ hold: () => retainOnline(), admitted: async () => {}, opened: async () => {} }),
  };
});
// So do the page's account and the resolver of an open ranked result, which the session starts
// (parts/online.ts): the fake client has no SDK. Their own tests: test/net/account*, test/match/ranked/pending*.
vi.mock('../../src/net/account', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/net/account')>()),
  accountOf: () => ({ state: { step: 'loading' }, subscribe: () => () => {} }),
}));
vi.mock('../../src/match/online/resolver', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/match/online/resolver')>()),
  resolvePending: () => ({ state: { kind: 'idle' }, subscribe: () => () => {}, stop: () => {} }),
}));
// And the chat dock. Its own tests: test/ui/chat-dock.test.ts.
vi.mock('../../src/ui/ChatDock', () => ({
  mountChatDock: () => ({ element: document.createElement('div'), open() {}, sync() {}, destroy() {} }),
}));
vi.mock('../../src/net/auth', () => ({ ensureGuest: async () => ({ uid: 'u1', name: 'Guest-1111' }) }));
vi.mock('../../src/net/serverTime', () => ({ serverNow: () => Date.now(), watchServerTime: () => () => {} }));
vi.mock('../../src/net/presence', async (importOriginal) => {
  const { fakePresence } = await import('../net/matchmaking.fakes');
  return {
    ...(await importOriginal<typeof import('../../src/net/presence')>()),
    startPresence: () => {
      if (!h.presence) h.presence = fakePresence('u1', 'Guest-1111', true);
      return h.presence;
    },
  };
});
vi.mock('../../src/match/online/rejoin', () => ({
  resumeActiveMatch: async () => null, // no unfinished match
  watchActiveMatch: () => () => {},
}));

const $ = (selector: string) => document.querySelector<HTMLElement>(selector);
/** The code of a screen is fetched when it opens: with all the test files running at once that can take longer than vi.waitFor's own second. */
const LOADED = { timeout: 15_000 };
vi.setConfig({ testTimeout: 30_000 });
const db = () => h.db!;
const presence = () => h.presence!;
/** The writes that take the player out of the queue: the entry's delete and its onDisconnect's cancel. */
const leaveCalls = () =>
  db().calls.filter((c) => c[1] === 'mm/q/u1' && (c[0] === 'remove' || c[0] === 'onDisconnect.cancel'));

beforeAll(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'info').mockImplementation(() => {});
  // This browser is signed in to an account (as accountOf above has it), so Play Online goes straight to
  // the lobby, without the sign-in window that a guest gets (N20.11: test/shell/routes.test.ts).
  localStorage.setItem(ACCOUNT_MARK_KEY, '1');
  document.body.innerHTML = '<div id="app"></div>';
  location.hash = '#/';
  await import('../../src/main');
});

/** Start screen → Play Online (a pushed #/lobby entry) → Play Online in the lobby → searching. */
async function searchFromStart(): Promise<void> {
  await vi.waitFor(() => expect($('#btn-play-online')).not.toBeNull(), LOADED);
  $('#btn-play-online')!.click();
  await vi.waitFor(() => expect($('#lobby-screen')).not.toBeNull(), LOADED);
  $('#btn-lobby-play')!.click();
  // Up to QUEUE_JOIN_GAP_MS (2 s) later than the click: the test before this one has just searched.
  await vi.waitFor(() => expect($('#lobby-matchmaking')?.dataset.phase).toBe('searching'), { timeout: 4_000 });
  expect(h.holds).toBe(2); // the lobby route's and the matchmaker's
  expect(presence().getStatus()).toBe('queue');
}

describe('leaving a searching lobby (main.ts router)', () => {
  it('control: Play Willow while you wait keeps the player queued, and the connection held', async () => {
    await searchFromStart();
    const before = leaveCalls().length;
    $('#btn-lobby-willow-wait')!.click();
    await vi.waitFor(() => expect($('.game-screen')).not.toBeNull(), LOADED);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(location.hash).toBe('#/willow');
    expect(h.holds).toBe(1); // the matchmaker's
    expect(leaveCalls().slice(before)).toEqual([]);
    expect(presence().getStatus()).toBe('willow');
    expect(db().listenerCount('active/u1')).toBe(1);

    // Back in the lobby, Cancel ends the search.
    location.hash = '#/lobby';
    await vi.waitFor(() => expect($('#btn-lobby-cancel')).not.toBeNull());
    $('#btn-lobby-cancel')!.click();
    await vi.waitFor(() => expect($('#btn-lobby-play')).not.toBeNull());
    await vi.waitFor(() => expect(h.holds).toBe(1)); // the lobby route's
  });

  it('browser Back leaves the queue: entry and onDisconnect gone, presence lobby, no hold left', async () => {
    location.hash = '#/';
    await searchFromStart();
    const before = leaveCalls().length;
    history.back();
    await vi.waitFor(() => expect($('#btn-play')).not.toBeNull());
    await vi.waitFor(() => expect(h.holds).toBe(0));
    expect(location.hash).toBe('#/');
    expect(leaveCalls().slice(before)).toEqual([['remove', 'mm/q/u1'], ['onDisconnect.cancel', 'mm/q/u1']]);
    expect(presence().getStatus()).toBe('lobby');
    expect(db().listenerCount('active/u1')).toBe(0);

    // An ordinary Willow game from the start screen is not interrupted by a pairing any more.
    $('#btn-play')!.click();
    await vi.waitFor(() => expect($('.game-screen')).not.toBeNull(), LOADED);
    db().emit('active/u1', '-NmmMatch00000000001');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect($('#match-found-banner')?.hidden).toBe(true);
    expect(location.hash).toBe('#/willow');
  });

  it('an edited URL (#/willow typed in) leaves the queue too', async () => {
    location.hash = '#/';
    await searchFromStart();
    const before = leaveCalls().length;
    location.hash = '#/willow';
    await vi.waitFor(() => expect($('.game-screen')).not.toBeNull(), LOADED);
    await vi.waitFor(() => expect(h.holds).toBe(0));
    expect(leaveCalls().slice(before)).toEqual([['remove', 'mm/q/u1'], ['onDisconnect.cancel', 'mm/q/u1']]);
    expect(presence().getStatus()).toBe('lobby');
  });
});
