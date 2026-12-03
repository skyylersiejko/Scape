// Guest identity for online play: anonymous Firebase sign-in plus a local display name.
//
// The anonymous user is persisted with browserLocalPersistence (see firebase.ts), so a
// reload keeps the same uid; rejoining a match depends on that. The display name
// ("Guest-4821", contract.ts GUEST_NAME_RE) is kept in localStorage and published in
// presence. Tabs of one browser share both, so they are the same player.

import type { FirebaseClient } from './firebase';

export interface OnlineIdentity {
  readonly uid: string;
  readonly name: string;
}

/** The storage calls the guest name needs; localStorage in the browser. */
export type NameStore = Pick<Storage, 'getItem' | 'setItem'>;

export const GUEST_NAME_STORAGE_KEY = 'scape_guest_name_v1';
/** Same as contract.ts GUEST_NAME_RE (Phase 0: every player is an anonymous guest). */
const GUEST_NAME = /^Guest-[0-9]{1,6}$/;

/** "Guest-NNNN" with NNNN in 1000-9999. `random` returns a number in [0, 1). */
export function generateGuestName(random: () => number = secureRandom): string {
  const r = random();
  const unit = Number.isFinite(r) ? Math.min(Math.max(r, 0), 0.999999) : 0;
  return `Guest-${1000 + Math.floor(unit * 9000)}`;
}

export function isGuestName(value: unknown): value is string {
  return typeof value === 'string' && GUEST_NAME.test(value);
}

// This page's name, used when storage is missing, broken or holds no valid name.
let pageName: string | null = null;

/**
 * This browser's guest name: the stored one if valid; otherwise this page's name
 * (generated once), which is stored for next time. Storage errors are ignored, so
 * the name stays stable for the page even without storage.
 */
export function getGuestName(store: NameStore | null = defaultStore()): string {
  const stored = readName(store);
  if (stored) {
    pageName = stored;
    return stored;
  }
  const name = pageName ?? generateGuestName();
  pageName = name;
  writeName(store, name);
  return name;
}

function readName(store: NameStore | null): string | null {
  if (!store) return null;
  try {
    const value = store.getItem(GUEST_NAME_STORAGE_KEY);
    return isGuestName(value) ? value : null;
  } catch {
    return null; // Storage can throw (disabled, private mode).
  }
}

function writeName(store: NameStore | null, name: string): void {
  if (!store) return;
  try {
    store.setItem(GUEST_NAME_STORAGE_KEY, name);
  } catch {
    // Not persisted; the name still works for this page.
  }
}

export interface EnsureGuestOptions {
  /** Where the guest name lives; localStorage when omitted, null for none. */
  readonly store?: NameStore | null;
}

const identities = new WeakMap<FirebaseClient, Promise<OnlineIdentity>>();

/**
 * Signs in anonymously on the first online visit and returns the player's uid and
 * guest name. A user restored from persistence is reused, so this never creates a
 * second account for the same browser. Concurrent calls share one sign-in.
 */
export function ensureGuest(client: FirebaseClient, options: EnsureGuestOptions = {}): Promise<OnlineIdentity> {
  let pending = identities.get(client);
  if (!pending) {
    const created = signInGuest(client, options);
    identities.set(client, created);
    created.catch(() => {
      if (identities.get(client) === created) identities.delete(client);
    });
    pending = created;
  }
  return pending;
}

async function signInGuest(client: FirebaseClient, options: EnsureGuestOptions): Promise<OnlineIdentity> {
  // Wait for the persisted user to be restored before deciding to sign in.
  await client.auth.authStateReady();
  let user = client.auth.currentUser;
  if (!user) {
    user = (await client.sdk.auth.signInAnonymously(client.auth)).user;
  }
  const store = options.store === undefined ? defaultStore() : options.store;
  return { uid: user.uid, name: getGuestName(store) };
}

function defaultStore(): NameStore | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

function secureRandom(): number {
  const c = globalThis.crypto;
  if (c && typeof c.getRandomValues === 'function') {
    return c.getRandomValues(new Uint32Array(1))[0] / 4294967296;
  }
  return Math.random();
}
