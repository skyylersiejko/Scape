// @vitest-environment happy-dom
// Play Online's window (#/signin, N20.11) as the first online route of the page: it signs the guest in
// as the first lobby does, and so it resumes an unfinished match as that lobby would (CONTRACT.md
// §6.10 step 1). Later lobbies offer Return to match instead (shell-resume.test.ts). The same fakes as
// there for Firebase, sign-in, presence, the matchmaker and the match screen.
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { MID } from '../screens/lobby-fakes';

const fakes = vi.hoisted(() => ({
  resumes: [] as string[],
  matchScreens: [] as string[],
  accounts: 0,
}));

vi.mock('../../src/net/config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/net/config')>()),
  configOf: () => ({ value: { news: [] }, settled: true, subscribe: () => () => {} }),
}));
vi.mock('../../src/net/firebase', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/net/firebase')>()),
  onlineAvailable: () => true,
  resolveOnlineConfig: () => ({ ok: true }),
  fetchSdk: async () => {},
  getFirebase: async () => ({}),
  retainOnline: () => () => {},
}));
vi.mock('../../src/net/budget', async (importOriginal) => {
  const { retainOnline } = await import('../../src/net/firebase');
  return {
    ...(await importOriginal<typeof import('../../src/net/budget')>()),
    createOnlinePage: () => ({ hold: () => retainOnline(), admitted: async () => {}, opened: async () => {} }),
  };
});
// A guest: the window is theirs.
vi.mock('../../src/net/account', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/net/account')>()),
  accountOf: () => {
    fakes.accounts += 1;
    return { state: { step: 'guest' }, subscribe: () => () => {} };
  },
}));
vi.mock('../../src/net/achievementRows', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/net/achievementRows')>()),
  accountAchievementsOf: () => ({ counts: { rating: null, nights: 0 }, subscribe: () => () => {} }),
}));
vi.mock('../../src/net/lineageRows', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/net/lineageRows')>()),
  accountLineageOf: () => ({ view: { ready: false, on: false, learned: 0, busy: false }, subscribe: () => () => {} }),
}));
vi.mock('../../src/net/cup', async (importOriginal) => {
  const { noCup } = await import('../screens/lobby-fakes');
  return { ...(await importOriginal<typeof import('../../src/net/cup')>()), cupOf: noCup };
});
vi.mock('../../src/match/online/resolver', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/match/online/resolver')>()),
  resolvePending: () => ({ state: { kind: 'idle' }, subscribe: () => () => {}, stop: () => {} }),
}));
vi.mock('../../src/ui/ChatDock', () => ({
  mountChatDock: () => ({ element: document.createElement('div'), open() {}, sync() {}, destroy() {} }),
}));
vi.mock('../../src/net/auth', () => ({ ensureGuest: async () => ({ uid: 'me1', name: 'Guest-1314' }) }));
vi.mock('../../src/net/serverTime', () => ({ serverNow: () => Date.now(), watchServerTime: () => {} }));
vi.mock('../../src/net/presence', async (importOriginal) => {
  const { fakePresence } = await import('../screens/lobby-fakes');
  const presence = fakePresence();
  return { ...(await importOriginal<typeof import('../../src/net/presence')>()), startPresence: () => presence, subscribeOnline: () => () => {} };
});
vi.mock('../../src/net/matchmaking', async (importOriginal) => {
  const { FakeMatchmaker } = await import('../screens/lobby-fakes');
  return { ...(await importOriginal<typeof import('../../src/net/matchmaking')>()), createMatchmaker: () => new FakeMatchmaker({ phase: 'idle' }) };
});
vi.mock('../../src/net/challenge', async (importOriginal) => {
  const { FakeChallenges } = await import('../ui/challenge-fakes');
  return { ...(await importOriginal<typeof import('../../src/net/challenge')>()), createChallenges: () => new FakeChallenges() };
});
vi.mock('../../src/match/online/rejoin', () => ({
  resumeActiveMatch: async (ctx: { uid: string }) => {
    fakes.resumes.push(ctx.uid);
    return { mid: MID };
  },
  watchActiveMatch: () => () => {},
}));
vi.mock('../../src/screens/OnlineMatchScreen', () => ({
  OnlineMatchScreen: class {
    private readonly root = document.createElement('div');
    constructor(_ctx: unknown, mid: string) {
      this.root.id = 'online-match';
      fakes.matchScreens.push(mid);
    }
    getElement(): HTMLElement {
      return this.root;
    }
    destroy(): void {}
  },
}));

const $ = (selector: string) => document.querySelector<HTMLElement>(selector);

beforeAll(() => {
  document.body.innerHTML = '<div id="app"></div>';
  location.hash = '#/';
});

afterAll(() => {
  location.hash = '#/';
  window.dispatchEvent(new HashChangeEvent('hashchange'));
});

it('Play Online that signs the guest in goes to the unfinished match instead of the window', async () => {
  await import('../../src/main');
  await vi.waitFor(() => expect($('#btn-play-online')).not.toBeNull());
  $('#btn-play-online')!.click();
  expect(location.hash).toBe('#/signin');
  expect($('#signin-window')).not.toBeNull(); // "Connecting…"
  await vi.waitFor(() => expect($('#online-match')).not.toBeNull(), { timeout: 4_000 }); // the online part loads first
  expect(location.hash).toBe(`#/match/${MID}`);
  expect([fakes.resumes, fakes.matchScreens]).toEqual([['me1'], [MID]]);
  expect([$('#signin-window'), $('#account-screen')]).toEqual([null, null]);
});
