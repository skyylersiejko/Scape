// @vitest-environment happy-dom
// Rejoin in the app shell (main.ts, CONTRACT.md §6.10), with fakes for Firebase, sign-in,
// presence, the matchmaker, the match screen and match-resilience's readers: the lobby mount
// that signs the guest in goes straight to an unfinished match (resumeActiveMatch); later lobby
// mounts do not, and offer Return to match while watchActiveMatch reports one.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { MID } from '../screens/lobby-fakes';

const fakes = vi.hoisted(() => ({
  resumes: [] as Array<{ client: unknown; uid: string }>,
  /** What resumeActiveMatch resolves with. */
  resumeWith: null as { mid: string } | null,
  watchers: [] as Array<{ uid: string; listener: (mid: string | null) => void; active: boolean }>,
  matchScreens: [] as string[],
}));

vi.mock('../../src/net/firebase', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/net/firebase')>()),
  onlineAvailable: () => true,
  getFirebase: async () => ({}),
  retainOnline: () => () => {},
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
vi.mock('../../src/match/online/resilience', () => ({
  resumeActiveMatch: async (ctx: { client: unknown; uid: string }) => {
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

describe('rejoin (main.ts)', () => {
  it('the lobby mount that signs the guest in goes to the unfinished match instead', async () => {
    await import('../../src/main');
    await vi.waitFor(() => expect($('#online-match')).not.toBeNull());
    expect(location.hash).toBe(`#/match/${MID}`);
    expect(fakes.matchScreens).toEqual([MID]);
    expect(fakes.resumes).toEqual([{ client: {}, uid: 'me1' }]);
    expect($('#lobby-screen')).toBeNull();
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
  });
});
