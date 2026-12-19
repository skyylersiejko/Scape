// auth.ts for accounts: the name and the picture a page starts with, and what a page does when the player
// changes under it (another tab signed in or out). Guests are covered by auth.test.ts; the
// same in real Chrome by test/e2e/accounts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GUEST_NAME_STORAGE_KEY,
  GUEST_PICTURE_STORAGE_KEY,
  PROFILE_WAIT_MS,
  beforePlayerReload,
  endPlayer,
  ensureGuest,
  playerChanged,
  type PlayerPage,
} from '../../src/net/auth';
import type { FirebaseClient } from '../../src/net/firebase';
import { memoryStore, snapshot } from './fakes';

interface FakeUser { readonly uid: string; readonly isAnonymous: boolean }
const GUEST: FakeUser = { uid: 'g1', isAnonymous: true };
const ACCOUNT: FakeUser = { uid: 'a1', isAnonymous: false };
const MATCH = `#/match/${'m'.repeat(20)}`;

/** A client whose user and profile the test sets. `log` has the order of the calls that matter. */
function fakeClient(user: FakeUser, readProfile: () => Promise<unknown> = () => Promise.resolve(null)) {
  const log: string[] = [];
  let listener: ((user: FakeUser | null) => void) | null = null;
  const client = {
    auth: { currentUser: user, authStateReady: () => Promise.resolve() },
    db: {},
    sdk: {
      auth: {
        onIdTokenChanged: (_auth: unknown, cb: (user: FakeUser | null) => void) => {
          log.push('listen');
          listener = cb;
          return () => {};
        },
      },
      database: {
        ref: (_db: unknown, path: string) => path,
        get: (path: string) => {
          log.push(`get ${path}`);
          return readProfile().then((row) => snapshot(row));
        },
        goOffline: () => { log.push('offline'); },
      },
    },
  } as unknown as FirebaseClient;
  return { client, log, emit: (next: FakeUser | null) => listener!(next) };
}

function fakePage(hash: string, visible = true) {
  const reloads: string[] = [];
  const listeners: Array<() => void> = [];
  const page: PlayerPage = {
    hash: () => hash,
    visible: () => visible,
    onChange: (listener) => { listeners.push(listener); },
    reload: (at) => { reloads.push(at); },
  };
  const change = () => { for (const listener of listeners) listener(); };
  return {
    page,
    reloads,
    go(next: string) { hash = next; change(); },
    show() { visible = true; change(); },
  };
}

const store = () => memoryStore({ [GUEST_NAME_STORAGE_KEY]: 'Guest-1234' });

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('the name and the picture a page starts with', () => {
  it('are those of the account\'s profile', async () => {
    const fake = fakeClient(ACCOUNT, () => Promise.resolve({ n: 'Fox_01', k: 'fox_ol', at: 1, i: 'c4' }));
    await expect(ensureGuest(fake.client, { store: store(), page: null })).resolves.toEqual({ uid: 'a1', name: 'Fox_01', picture: 'c4' });
    expect(fake.log).toEqual(['listen', 'get profiles/a1']);
    for (const i of [undefined, 'z9', 7]) {
      const none = fakeClient(ACCOUNT, () => Promise.resolve({ n: 'Fox_01', i }));
      await expect(ensureGuest(none.client, { store: store(), page: null })).resolves.toEqual({ uid: 'a1', name: 'Fox_01', picture: null });
    }
  });

  it('are the guest\'s while the account has no username', async () => {
    const fake = fakeClient(ACCOUNT);
    const kept = memoryStore({ [GUEST_NAME_STORAGE_KEY]: 'Guest-1234', [GUEST_PICTURE_STORAGE_KEY]: 'e2' });
    await expect(ensureGuest(fake.client, { store: kept, page: null })).resolves.toEqual({ uid: 'a1', name: 'Guest-1234', picture: 'e2' });
  });

  it('of a guest takes no read', async () => {
    const fake = fakeClient(GUEST);
    await expect(ensureGuest(fake.client, { store: store(), page: null })).resolves.toEqual({ uid: 'g1', name: 'Guest-1234', picture: null });
    expect(fake.log).toEqual(['listen']);
  });

  it('are the guest\'s when the profile cannot be read, or has no username', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const refused = fakeClient(ACCOUNT, () => Promise.reject(new Error('Permission denied')));
    await expect(ensureGuest(refused.client, { store: store(), page: null })).resolves.toEqual({ uid: 'a1', name: 'Guest-1234', picture: null });
    expect(warn).toHaveBeenCalledTimes(1);
    const odd = fakeClient(ACCOUNT, () => Promise.resolve({ n: '<b>Fox</b>', i: 'c4' }));
    await expect(ensureGuest(odd.client, { store: store(), page: null })).resolves.toEqual({ uid: 'a1', name: 'Guest-1234', picture: null });
  });

  it('are the guest\'s when no answer comes in time', async () => {
    vi.useFakeTimers();
    const fake = fakeClient(ACCOUNT, () => new Promise(() => {}));
    const me = ensureGuest(fake.client, { store: store(), page: null });
    await vi.advanceTimersByTimeAsync(PROFILE_WAIT_MS);
    await expect(me).resolves.toEqual({ uid: 'a1', name: 'Guest-1234', picture: null });
  });
});

describe('when the player changes under a page', () => {
  beforeEach(() => { vi.useFakeTimers(); });

  async function open(hash: string, visible = true) {
    const fake = fakeClient(ACCOUNT, () => Promise.resolve({ n: 'Fox' }));
    const page = fakePage(hash, visible);
    await ensureGuest(fake.client, { store: store(), page: page.page });
    fake.log.length = 0;
    return { ...fake, ...page };
  }

  it('it listens before the database is used, or the database would hear of it first', async () => {
    const fake = fakeClient(ACCOUNT);
    await ensureGuest(fake.client, { store: store(), page: null });
    expect(fake.log[0]).toBe('listen');
  });

  it('a new token of the same player changes nothing', async () => {
    const t = await open('#/lobby');
    t.emit(ACCOUNT);
    t.emit({ uid: 'a1', isAnonymous: true });
    expect(t.log).toEqual([]);
    expect(t.reloads).toEqual([]);
    expect(playerChanged(t.client)).toBe(false);
  });

  it('on an online screen the page goes offline first and then loads again', async () => {
    const t = await open('#/friends');
    t.emit(GUEST);
    expect(t.log[0]).toBe('offline');
    expect(t.reloads).toEqual(['#/friends']);
    expect(playerChanged(t.client)).toBe(true);
  });

  it('from a match it opens the lobby: the match was the other player\'s', async () => {
    const t = await open(MATCH);
    t.emit(GUEST);
    expect(t.reloads).toEqual(['#/lobby']);
  });

  it('in the background it goes offline at once, and loads again when it is looked at', async () => {
    const t = await open('#/lobby', false);
    t.emit(GUEST);
    expect(t.log).toEqual(['offline']);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.reloads).toEqual([]);
    t.show();
    expect(t.reloads).toEqual(['#/lobby']);
  });

  it.each(['', '#/', '#/willow'])('a page at "%s" goes on, offline, and loads again at the next online screen', async (hash) => {
    const t = await open(hash);
    t.emit(GUEST);
    expect(t.log).toEqual(['offline']);
    t.go('#/willow');
    expect(t.reloads).toEqual([]);
    t.log.length = 0; // the router has asked for the connection again by now
    t.go('#/lobby');
    expect(t.log).toEqual(['offline']);
    expect(t.reloads).toEqual(['#/lobby']);
  });

  it('after a sign-out it waits for the guest of the other tab', async () => {
    const t = await open('#/lobby');
    t.emit(null);
    expect(t.log).toEqual(['offline']);
    await vi.advanceTimersByTimeAsync(400);
    expect(t.reloads).toEqual([]);
    t.emit({ uid: 'g2', isAnonymous: true });
    expect(t.reloads).toEqual(['#/lobby']);
  });

  it('after a sign-out with no other tab it does not wait for ever', async () => {
    const t = await open('#/lobby');
    t.emit(null);
    await vi.advanceTimersByTimeAsync(1500);
    expect(t.reloads).toEqual(['#/lobby']);
  });

  it('the tab that signs out itself does not wait for another one, and no page loads twice', async () => {
    const t = await open('#/account');
    t.emit(null); // the guard starts to wait
    endPlayer(t.client);
    expect(t.reloads).toEqual(['#/account']);
    t.emit({ uid: 'g2', isAnonymous: true });
    t.go('#/lobby');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.reloads).toEqual(['#/account']);
  });

  it('a page that had to let go of its player loads again even if the sign-in failed after all', async () => {
    const t = await open('#/willow'); // the player did not wait for it
    endPlayer(t.client);
    expect(playerChanged(t.client)).toBe(true);
    expect(t.log).toEqual(['offline']);
    expect(t.reloads).toEqual([]);
    t.go('#/lobby');
    expect(t.reloads).toEqual(['#/lobby']);
  });

  it('the same player signed in again is still a change: the page was signed out in between', async () => {
    const t = await open('#/lobby', false);
    t.emit(null);
    t.emit(ACCOUNT);
    t.show();
    expect(t.reloads).toEqual(['#/lobby']);
  });

  it('just before it loads again, and only then, it tells budget.ts, once (so the online tab stays so)', async () => {
    const t = await open('#/willow');
    const told: number[] = [];
    beforePlayerReload(t.client, () => told.push(t.reloads.length));
    t.emit(GUEST);
    expect(told).toEqual([]); // the game against Willow goes on
    t.go('#/lobby');
    t.go('#/friends');
    expect([told, t.reloads]).toEqual([[0], ['#/lobby']]);
  });

  it('a listener that fails does not keep the page from loading again', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const t = await open('#/account');
    beforePlayerReload(t.client, () => { throw new Error('no storage'); });
    endPlayer(t.client);
    expect(t.reloads).toEqual(['#/account']);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
