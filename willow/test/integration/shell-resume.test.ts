// @vitest-environment happy-dom
// Rejoin in the app shell (parts/online.ts, CONTRACT.md §6.10), with fakes for Firebase, sign-in,
// presence, the matchmaker, the match screen and match-resilience's readers: the lobby mount
// that signs the guest in goes straight to an unfinished match (resumeActiveMatch); later lobby
// mounts do not, and offer Return to match while watchActiveMatch reports one. The session starts
// the page's account and its achievements at once and, once the running match was looked for, the one resolver of an
// open ranked result (CONTRACT.md §6.12), which stops with the page.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { onlineLimits } from '../../src/net/limits';
import { MID } from '../screens/lobby-fakes';

const fakes = vi.hoisted(() => ({
  resumes: [] as Array<{ client: unknown; uid: string }>,
  /** What resumeActiveMatch resolves with. */
  resumeWith: null as { mid: string } | null,
  watchers: [] as Array<{ uid: string; listener: (mid: string | null) => void; active: boolean }>,
  matchScreens: [] as string[],
  /** The session's starts and stops, in order with the look for the running match. */
  steps: [] as string[],
  /** What each resolver of the ranked lock was started with. */
  resolvers: [] as Array<{ client: unknown; options: Record<string, unknown> }>,
}));

// The settings, which the lobby's banner takes its news from: none.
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
// The page's guard (net/budget.ts) stands aside here: one tab, the right version, nobody idle. Its
// routes still hold the connection through the mocked retainOnline. Its own tests: test/net/budget*.
vi.mock('../../src/net/budget', async (importOriginal) => {
  const { retainOnline } = await import('../../src/net/firebase');
  return {
    ...(await importOriginal<typeof import('../../src/net/budget')>()),
    createOnlinePage: () => ({ hold: () => retainOnline(), admitted: async () => {}, opened: async () => {} }),
  };
});
// The page's account, its achievements, its Saturday Cup and the resolver of an open ranked result, which
// the session starts: stand-ins that say when. Their own tests: test/net/account*, test/net/achievementRows*,
// test/net/cup*, test/match/ranked/pending*.
vi.mock('../../src/net/account', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/net/account')>()),
  accountOf: (ctx: { uid: string }) => {
    fakes.steps.push(`account ${ctx.uid}`);
    return { state: { step: 'loading' }, subscribe: () => () => {} };
  },
}));
vi.mock('../../src/net/achievementRows', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/net/achievementRows')>()),
  accountAchievementsOf: (ctx: { uid: string }) => {
    fakes.steps.push(`achievements ${ctx.uid}`);
    return { counts: { rating: null, nights: 0 }, subscribe: () => () => {} };
  },
}));
vi.mock('../../src/net/lineageRows', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/net/lineageRows')>()),
  accountLineageOf: (ctx: { uid: string }) => {
    fakes.steps.push(`lineage ${ctx.uid}`);
    return { view: { ready: false, on: false, learned: 0, busy: false }, subscribe: () => () => {} };
  },
}));
vi.mock('../../src/net/cup', async (importOriginal) => {
  const { noCup } = await import('../screens/lobby-fakes');
  return {
    ...(await importOriginal<typeof import('../../src/net/cup')>()),
    cupOf: (ctx: { uid: string }) => {
      fakes.steps.push(`cup ${ctx.uid}`);
      return noCup();
    },
  };
});
vi.mock('../../src/net/cupSignUp', async (importOriginal) => {
  const { noSignUps } = await import('../screens/lobby-fakes');
  return { ...(await importOriginal<typeof import('../../src/net/cupSignUp')>()), cupSignUpOf: noSignUps };
});
vi.mock('../../src/match/online/resolver', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/match/online/resolver')>()),
  resolvePending: (client: unknown, options: Record<string, unknown>) => {
    fakes.steps.push('resolver');
    fakes.resolvers.push({ client, options });
    return { state: { kind: 'idle' }, subscribe: () => () => {}, stop: () => { fakes.steps.push('resolver stopped'); } };
  },
}));
// And the chat dock. Its own tests: test/ui/chat-dock.test.ts.
vi.mock('../../src/ui/ChatDock', () => ({
  mountChatDock: () => ({ element: document.createElement('div'), open() {}, sync() {}, destroy() {} }),
}));
vi.mock('../../src/net/auth', () => ({ ensureGuest: async () => ({ uid: 'me1', name: 'Guest-1314' }) }));
vi.mock('../../src/net/serverTime', () => ({ serverNow: () => Date.now(), watchServerTime: () => {} }));
vi.mock('../../src/net/presence', async (importOriginal) => {
  const { fakePresence } = await import('../screens/lobby-fakes');
  const presence = fakePresence();
  return {
    ...(await importOriginal<typeof import('../../src/net/presence')>()),
    startPresence: () => presence,
    subscribeOnline: () => () => {},
  };
});
vi.mock('../../src/net/matchmaking', async (importOriginal) => {
  const { FakeMatchmaker } = await import('../screens/lobby-fakes');
  return {
    ...(await importOriginal<typeof import('../../src/net/matchmaking')>()),
    createMatchmaker: () => new FakeMatchmaker({ phase: 'idle' }),
  };
});
vi.mock('../../src/net/challenge', async (importOriginal) => {
  const { FakeChallenges } = await import('../ui/challenge-fakes');
  return { ...(await importOriginal<typeof import('../../src/net/challenge')>()), createChallenges: () => new FakeChallenges() };
});
vi.mock('../../src/match/online/rejoin', () => ({
  resumeActiveMatch: async (ctx: { client: unknown; uid: string }) => {
    fakes.steps.push('look for the running match');
    fakes.resumes.push(ctx);
    return fakes.resumeWith;
  },
  watchActiveMatch: (ctx: { uid: string }, listener: (mid: string | null) => void) => {
    const watcher = { uid: ctx.uid, listener, active: true };
    fakes.watchers.push(watcher);
    return () => { watcher.active = false; };
  },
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

function setHash(hash: string): void {
  location.hash = hash;
  window.dispatchEvent(new HashChangeEvent('hashchange'));
}

beforeAll(() => {
  document.body.innerHTML = '<div id="app"></div>';
  fakes.resumeWith = { mid: MID };
  location.hash = '#/lobby'; // a reload of the lobby: the page boots on it
});

afterAll(() => {
  setHash('#/');
});

describe('rejoin', () => {
  it('the lobby mount that signs the guest in goes to the unfinished match instead', async () => {
    await import('../../src/main');
    await vi.waitFor(() => expect($('#online-match')).not.toBeNull(), { timeout: 4_000 }); // the online part loads first
    expect(location.hash).toBe(`#/match/${MID}`);
    expect(fakes.matchScreens).toEqual([MID]);
    expect(fakes.resumes).toEqual([{ client: {}, uid: 'me1' }]);
    expect($('#lobby-screen')).toBeNull();
  });

  it("the session starts the account, its achievements, Willow's lineage and its cup, and the resolver of an open ranked result after the look for the running match", () => {
    expect(fakes.steps).toEqual(['account me1', 'achievements me1', 'lineage me1', 'cup me1', 'look for the running match', 'resolver', 'account me1']); // the last for the match: the card back
    expect(fakes.resolvers).toHaveLength(1);
    const [{ client, options }] = fakes.resolvers;
    expect(client).toEqual({});
    expect(options).toEqual({ uid: 'me1', serverNow: expect.any(Function), limits: onlineLimits() });
  });

  it('later lobby mounts do not resume; they offer Return to match while the lock names one', async () => {
    setHash('#/lobby');
    await vi.waitFor(() => expect($('#lobby-screen')).not.toBeNull());
    expect(fakes.resumes).toHaveLength(1);
    expect(fakes.watchers).toHaveLength(1);
    const watcher = fakes.watchers[0];
    expect(watcher.uid).toBe('me1');

    watcher.listener(MID);
    expect($('#lobby-matchmaking')?.dataset.phase).toBe('active');
    $('#btn-lobby-return')!.click();
    expect(location.hash).toBe(`#/match/${MID}`);
    await vi.waitFor(() => expect($('#online-match')).not.toBeNull());
    expect(fakes.matchScreens).toEqual([MID, MID]);
    expect(watcher.active).toBe(false); // the lobby stopped watching when it went

    setHash('#/lobby');
    await vi.waitFor(() => expect($('#lobby-screen')).not.toBeNull());
    expect(fakes.resumes).toHaveLength(1);
    fakes.watchers[1].listener(null);
    expect($('#lobby-matchmaking')?.dataset.phase).toBe('idle');
    expect($('#btn-lobby-play')).not.toBeNull();
    // One resolver for the page, whatever opens later.
    expect(fakes.resolvers).toHaveLength(1);
  });

  it('the resolver stops when the page goes, not when it goes into the back/forward cache', () => {
    const pagehide = (persisted: boolean) => window.dispatchEvent(Object.assign(new Event('pagehide'), { persisted }));
    pagehide(true);
    expect(fakes.steps).not.toContain('resolver stopped');
    pagehide(false);
    pagehide(false);
    expect(fakes.steps.filter((step) => step === 'resolver stopped')).toHaveLength(1);
  });
});
