import { describe, expect, it, vi } from 'vitest';
import {
  GUEST_NAME_STORAGE_KEY,
  GUEST_PICTURE_STORAGE_KEY,
  ensureGuest,
  generateGuestName,
  getGuestName,
  getGuestPicture,
  isGuestName,
  keepGuestPicture,
  renewGuestName,
} from '../../src/net/auth';
import type { FirebaseClient } from '../../src/net/firebase';
import { memoryStore } from './fakes';

describe('guest names', () => {
  it('are "Guest-NNNN" with NNNN in 1000-9999 (contract GUEST_NAME_RE)', () => {
    expect(generateGuestName(() => 0)).toBe('Guest-1000');
    expect(generateGuestName(() => 0.5)).toBe('Guest-5500');
    expect(generateGuestName(() => 0.9999999)).toBe('Guest-9999');
    expect(generateGuestName(() => 7)).toBe('Guest-9999');
    expect(generateGuestName(() => -1)).toBe('Guest-1000');
    expect(generateGuestName(() => Number.NaN)).toBe('Guest-1000');
    for (let i = 0; i < 200; i++) expect(isGuestName(generateGuestName())).toBe(true);
  });

  it('recognises only well-formed names', () => {
    expect(isGuestName('Guest-4821')).toBe(true);
    expect(isGuestName('Guest-7')).toBe(true);
    expect(isGuestName('Guest 4821')).toBe(false);
    expect(isGuestName('Guest-1234567')).toBe(false);
    expect(isGuestName('guest-4821')).toBe(false);
    expect(isGuestName('Guest-4821<script>')).toBe(false);
    expect(isGuestName(null)).toBe(false);
  });

  it('keeps a stored name', () => {
    const store = memoryStore({ [GUEST_NAME_STORAGE_KEY]: 'Guest-4821' });
    expect(getGuestName(store)).toBe('Guest-4821');
    expect(getGuestName(store)).toBe('Guest-4821');
  });

  it('creates and stores a name when none is stored, or the stored one is invalid', async () => {
    vi.resetModules();
    const fresh = await import('../../src/net/auth');
    const empty = memoryStore();
    const name = fresh.getGuestName(empty);
    expect(isGuestName(name)).toBe(true);
    expect(empty.data.get(GUEST_NAME_STORAGE_KEY)).toBe(name);
    const broken = memoryStore({ [GUEST_NAME_STORAGE_KEY]: '<b>hi</b>' });
    expect(fresh.getGuestName(broken)).toBe(name); // this page's name
    expect(broken.data.get(GUEST_NAME_STORAGE_KEY)).toBe(name);
  });

  it('stays stable when storage is missing or throws', async () => {
    vi.resetModules();
    const fresh = await import('../../src/net/auth');
    const failing = {
      getItem: () => { throw new Error('denied'); },
      setItem: () => { throw new Error('denied'); },
    };
    const a = fresh.getGuestName(failing);
    expect(isGuestName(a)).toBe(true);
    expect(fresh.getGuestName(failing)).toBe(a);
    expect(fresh.getGuestName(null)).toBe(a);
  });

  it('are new for the next guest after a sign-out: never the old one, kept for the next pages', () => {
    const store = memoryStore({ [GUEST_NAME_STORAGE_KEY]: 'Guest-4821' });
    const draws = [3821.5 / 9000, 0.5]; // the first draw gives Guest-4821 back
    expect(renewGuestName(store, () => draws.shift()!)).toBe('Guest-5500');
    expect(draws).toEqual([]);
    expect(store.data.get(GUEST_NAME_STORAGE_KEY)).toBe('Guest-5500');
    expect(getGuestName(store)).toBe('Guest-5500');
    for (let i = 0; i < 200; i++) {
      const before = store.data.get(GUEST_NAME_STORAGE_KEY);
      const after = renewGuestName(store);
      expect([isGuestName(after), after === before, store.data.get(GUEST_NAME_STORAGE_KEY)]).toEqual([true, false, after]);
    }
  });

  it('are new after a sign-out also without storage, for the rest of the page', async () => {
    vi.resetModules();
    const fresh = await import('../../src/net/auth');
    const failing = {
      getItem: () => { throw new Error('denied'); },
      setItem: () => { throw new Error('denied'); },
    };
    const old = fresh.getGuestName(failing);
    const next = fresh.renewGuestName(failing);
    expect([isGuestName(next), next === old]).toEqual([true, false]);
    expect(fresh.getGuestName(failing)).toBe(next);
    expect(fresh.getGuestName(null)).toBe(next);
  });
});

describe("a guest's picture", () => {
  it('is kept for the next pages, and for this one also without storage', () => {
    const store = memoryStore();
    expect(getGuestPicture(store)).toBeNull();
    keepGuestPicture('c3', store);
    expect([store.data.get(GUEST_PICTURE_STORAGE_KEY), getGuestPicture(store), getGuestPicture(null)]).toEqual(['c3', 'c3', 'c3']);
    keepGuestPicture(null, store);
    expect([getGuestPicture(store), getGuestPicture(null)]).toEqual([null, null]);
  });

  it('that is not one is none', () => {
    for (const odd of ['', 'c', 'c9', 'h1', 'C3', 'c3;x']) expect(getGuestPicture(memoryStore({ [GUEST_PICTURE_STORAGE_KEY]: odd })), odd).toBeNull();
  });

  it('is gone with the name: the next guest is somebody else', () => {
    const store = memoryStore({ [GUEST_NAME_STORAGE_KEY]: 'Guest-4821' });
    keepGuestPicture('c3', store);
    renewGuestName(store);
    expect(getGuestPicture(store)).toBeNull();
  });
});

function fakeAuthClient(options: { restoredUid?: string; signInError?: Error } = {}) {
  const order: string[] = [];
  let currentUser: { uid: string } | null = null;
  let ready: () => void = () => {};
  const readyPromise = new Promise<void>((r) => { ready = r; });
  const auth = {
    get currentUser() {
      order.push('currentUser');
      return currentUser;
    },
    authStateReady: () => {
      order.push('authStateReady');
      return readyPromise;
    },
  };
  const signInAnonymously = vi.fn(async () => {
    order.push('signInAnonymously');
    if (options.signInError) throw options.signInError;
    currentUser = { uid: 'anon-1' };
    return { user: currentUser };
  });
  const client = { auth, sdk: { auth: { signInAnonymously } } } as unknown as FirebaseClient;
  return {
    client,
    order,
    signInAnonymously,
    restore() {
      if (options.restoredUid) currentUser = { uid: options.restoredUid };
      ready();
    },
  };
}

describe('ensureGuest', () => {
  it('waits for the persisted user before deciding, and reuses it', async () => {
    const fake = fakeAuthClient({ restoredUid: 'kept-uid' });
    const store = memoryStore({ [GUEST_NAME_STORAGE_KEY]: 'Guest-1234' });
    const pending = ensureGuest(fake.client, { store });
    await Promise.resolve();
    expect(fake.order).toEqual(['authStateReady']);
    fake.restore();
    await expect(pending).resolves.toEqual({ uid: 'kept-uid', name: 'Guest-1234', picture: null });
    expect(fake.signInAnonymously).not.toHaveBeenCalled();
  });

  it('signs in anonymously when nobody is signed in', async () => {
    const fake = fakeAuthClient();
    fake.restore();
    const me = await ensureGuest(fake.client, { store: memoryStore({ [GUEST_NAME_STORAGE_KEY]: 'Guest-4321' }) });
    expect(me).toEqual({ uid: 'anon-1', name: 'Guest-4321', picture: null });
    expect(fake.order).toEqual(['authStateReady', 'currentUser', 'signInAnonymously']);
  });

  it('shares one sign-in between concurrent callers', async () => {
    const fake = fakeAuthClient();
    const store = memoryStore();
    const a = ensureGuest(fake.client, { store });
    const b = ensureGuest(fake.client, { store });
    fake.restore();
    const [ma, mb] = await Promise.all([a, b]);
    expect(ma).toBe(mb);
    expect(fake.signInAnonymously).toHaveBeenCalledTimes(1);
    expect(await ensureGuest(fake.client, { store })).toBe(ma);
  });

  it('tries again after a failed sign-in', async () => {
    const fake = fakeAuthClient({ signInError: new Error('auth/network-request-failed') });
    fake.restore();
    await expect(ensureGuest(fake.client, { store: null })).rejects.toThrow('network-request-failed');
    await expect(ensureGuest(fake.client, { store: null })).rejects.toThrow('network-request-failed');
    expect(fake.signInAnonymously).toHaveBeenCalledTimes(2);
  });
});
