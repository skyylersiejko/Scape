// @vitest-environment happy-dom
// The online part of the app (parts/online.ts) behind the real router, with fakes for Firebase,
// sign-in, presence, the matchmaker and the match screen: one online session per page whose ONE
// Matchmaker outlives the lobby screen (two for one uid would fight over mm/q/{uid}), the
// match-found banner mounted once, presence 'lobby' set before the lobby screen, the match route's
// OnlineMatchScreen built on the session, a challenge that both accepted opened wherever the player
// is, and the matchmaker and the challenges disposed only when the page really goes away. OnlineMatchScreen itself: test/screens/online-match.test.ts; resuming an active match
// after sign-in and Return to match: shell-resume.test.ts.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FakeMatchmaker, FakePresence } from '../screens/lobby-fakes';
import type { FakeChallenges } from '../ui/challenge-fakes';
import { MID, OTHER_MID, paired, searching } from '../screens/lobby-fakes';

const fakes = vi.hoisted(() => ({
  /** Presence status writes ('presence:<st>') and the calls of the matchmaker and the challenges, in order. */
  log: [] as string[],
  created: 0,
  holds: 0,
  mm: null as FakeMatchmaker | null,
  challenges: null as FakeChallenges | null,
  presence: null as FakePresence | null,
  /** What each OnlineMatchScreen was built with. */
  matchScreens: [] as Array<{ uid: string; mid: string }>,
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
  // Only what the challenges' popup reads a friend's picture with.
  getFirebase: async () => ({ db: {}, sdk: { database: { ref: () => ({}), get: async () => ({ val: () => null }) } } }),
  retainOnline: () => {
    fakes.holds += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      fakes.holds -= 1;
    };
  },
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
// starts: the fake client has no SDK. Their own tests: test/net/account*, test/net/cup*,
// test/match/ranked/pending*.
vi.mock('../../src/net/account', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/net/account')>()),
  accountOf: () => ({ state: { step: 'loading' }, subscribe: () => () => {} }),
}));
vi.mock('../../src/net/cup', async (importOriginal) => {
  const { noCup } = await import('../screens/lobby-fakes');
  return { ...(await importOriginal<typeof import('../../src/net/cup')>()), cupOf: noCup };
});
vi.mock('../../src/net/cupSignUp', async (importOriginal) => {
  const { noSignUps } = await import('../screens/lobby-fakes');
  return { ...(await importOriginal<typeof import('../../src/net/cupSignUp')>()), cupSignUpOf: noSignUps };
});
vi.mock('../../src/match/online/resolver', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/match/online/resolver')>()),
  resolvePending: () => ({ state: { kind: 'idle' }, subscribe: () => () => {}, stop: () => {} }),
}));
// And the chat dock. Its own tests: test/ui/chat-dock.test.ts.
vi.mock('../../src/ui/ChatDock', () => ({
  mountChatDock: () => ({ element: document.createElement('div'), open() {}, sync() {}, destroy() {} }),
}));
vi.mock('../../src/net/auth', () => ({ ensureGuest: async () => ({ uid: 'me1', name: 'Guest-1314' }) }));
vi.mock('../../src/net/serverTime', () => ({ serverNow: () => Date.now(), watchServerTime: () => {} }));
vi.mock('../../src/net/presence', async (importOriginal) => {
  const { fakePresence } = await import('../screens/lobby-fakes');
  return {
    ...(await importOriginal<typeof import('../../src/net/presence')>()),
    startPresence: () => {
      if (!fakes.presence) {
        const presence = fakePresence();
        const setStatus = presence.setStatus;
        presence.setStatus = (status) => {
          fakes.log.push(`presence:${status}`);
          return setStatus(status);
        };
        fakes.presence = presence;
      }
      return fakes.presence;
    },
    subscribeOnline: () => () => {},
  };
});
vi.mock('../../src/match/online/rejoin', () => ({
  resumeActiveMatch: async () => null, // no unfinished match
  watchActiveMatch: () => () => {},
}));
vi.mock('../../src/screens/OnlineMatchScreen', () => ({
  OnlineMatchScreen: class {
    private readonly root = document.createElement('div');
    constructor(ctx: { uid: string }, mid: string) {
      this.root.id = 'online-match';
      fakes.matchScreens.push({ uid: ctx.uid, mid });
    }
    getElement(): HTMLElement {
      return this.root;
    }
    destroy(): void {}
  },
}));
vi.mock('../../src/net/matchmaking', async (importOriginal) => {
  const { FakeMatchmaker } = await import('../screens/lobby-fakes');
  return {
    ...(await importOriginal<typeof import('../../src/net/matchmaking')>()),
    createMatchmaker: () => {
      fakes.created += 1;
      fakes.mm = new FakeMatchmaker({ phase: 'idle' }, fakes.log);
      return fakes.mm;
    },
  };
});

vi.mock('../../src/net/challenge', async (importOriginal) => {
  const { FakeChallenges } = await import('../ui/challenge-fakes');
  return {
    ...(await importOriginal<typeof import('../../src/net/challenge')>()),
    createChallenges: () => (fakes.challenges = new FakeChallenges(Date.now, null, fakes.log)),
  };
});

function $(selector: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(selector);
}

function setHash(hash: string): void {
  location.hash = hash;
  window.dispatchEvent(new HashChangeEvent('hashchange'));
}

function pagehide(persisted: boolean): void {
  window.dispatchEvent(Object.assign(new Event('pagehide'), { persisted }));
}

const banners = () => document.querySelectorAll('#match-found-banner').length;

beforeAll(async () => {
  document.body.innerHTML = '<div id="app"></div>';
  await import('../../src/main');
});

afterAll(() => {
  setHash('#/'); // tears down whatever is mounted
});

describe('the online session', () => {
  it('#/lobby opens one session: LobbyScreen on the matchmaker, the banner on the body', async () => {
    setHash('#/lobby');
    await vi.waitFor(() => expect($('#lobby-screen')).not.toBeNull(), { timeout: 4_000 }); // the online part loads first
    expect(fakes.created).toBe(1);
    expect(banners()).toBe(1);
    expect(fakes.presence?.getStatus()).toBe('lobby');
    expect(fakes.holds).toBe(1); // the lobby route's
  });

  it('keeps that matchmaker through Willow while you wait; back in the lobby, lobby comes first', async () => {
    const mm = fakes.mm!;
    mm.set(searching(Date.now()));
    $('#btn-lobby-willow-wait')!.click();
    expect(location.hash).toBe('#/willow');
    expect($('#lobby-screen')).toBeNull();
    await fakes.presence!.setStatus('queue'); // what mm does for as long as it searches
    expect(fakes.log).not.toContain('dispose');

    fakes.log.length = 0;
    setHash('#/lobby');
    await vi.waitFor(() => expect($('#lobby-screen')).not.toBeNull());
    // The router sets 'lobby' before it builds the screen; the screen then puts the queued
    // player back to 'queue' through mm.
    expect(fakes.log).toEqual(['presence:lobby', 'setWillow:false']);
    expect(fakes.created).toBe(1);
    expect(fakes.mm).toBe(mm);
    expect(banners()).toBe(1);
    await mm.cancel();
  });

  it('the banner opens a match for a pairing away from the lobby; the status is left to its session', async () => {
    setHash('#/willow');
    const mm = fakes.mm!;
    fakes.log.length = 0;
    mm.set(paired('Guest-2042', MID));
    expect($('#match-found-banner')?.hidden).toBe(false);
    expect($('#match-found-name')?.textContent).toBe('Guest-2042');
    $('#btn-match-found-join')!.click();
    expect(fakes.log).toContain('reset');
    expect(location.hash).toBe(`#/match/${MID}`);
    await vi.waitFor(() => expect($('#online-match')).not.toBeNull());
    expect(fakes.matchScreens).toEqual([{ uid: 'me1', mid: MID }]);
    expect(fakes.log.filter((entry) => entry.startsWith('presence:'))).toEqual([]);
    expect($('#match-found-banner')?.hidden).toBe(true);
    expect(fakes.holds).toBe(1); // the match route's
    expect(fakes.created).toBe(1);
  });

  it('a challenge that both have accepted opens the match from another page, and only then', async () => {
    setHash('#/willow');
    const challenges = fakes.challenges!;
    const friend = { uid: 'friend1', name: 'Fern' };
    challenges.set({ phase: 'waiting', to: friend, until: Date.now() + 60_000 });
    challenges.set({ phase: 'ended', with: friend, why: 'declined', mine: true });
    expect(location.hash).toBe('#/willow');
    fakes.log.length = 0;
    challenges.set({ phase: 'starting', with: friend, mid: OTHER_MID });
    expect(location.hash).toBe('#/willow'); // first the two marks (ui/ChallengePopup.ts)
    expect(document.querySelectorAll('#challenge-both .is-in')).toHaveLength(2);
    await vi.waitFor(() => expect(location.hash).toBe(`#/match/${OTHER_MID}`), { timeout: 3_000 });
    expect(fakes.log).toEqual(['challenges:reset']);
    await vi.waitFor(() => expect(fakes.matchScreens.at(-1)).toEqual({ uid: 'me1', mid: OTHER_MID }));
  });

  it('disposes the matchmaker and the challenges and removes the banner only when the page goes away', () => {
    pagehide(true); // into the back/forward cache: the page may come back
    expect(fakes.log).not.toContain('dispose');
    expect(fakes.log).not.toContain('challenges:dispose');
    expect(banners()).toBe(1);
    pagehide(false);
    expect(fakes.log).toContain('dispose');
    expect(fakes.log).toContain('challenges:dispose');
    expect(banners()).toBe(0);
  });
});
