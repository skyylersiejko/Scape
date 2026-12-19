// Who this page plays as: the Firebase user, and the name and picture the others see.
//
// Without an account that is a guest: an anonymous user plus a display name ("Guest-4821",
// contract.ts GUEST_NAME_RE) and perhaps a picture, kept in localStorage. With one it is the
// account's user and its profile (profiles/{uid}). Making, changing and leaving an account is
// account.ts.
//
// The user is persisted with browserLocalPersistence (see firebase.ts), so a reload keeps
// the same uid; rejoining a match depends on that. Tabs of one browser share the user and
// the name, so they are the same player, and a tab that signs in or out changes the player
// of all the others: see followSignIn().

import { USERNAME_RE, isGuestName, isPicture, profilePath } from './contract';
import type { FirebaseClient } from './firebase';

export interface OnlineIdentity {
  readonly uid: string;
  readonly name: string;
  /** The picture that the player chose (contract.ts PICTURE_RE), or null. */
  readonly picture: string | null;
}

/** The storage calls the guest's name and picture need; localStorage in the browser. */
export type NameStore = Pick<Storage, 'getItem' | 'setItem'>;

export const GUEST_NAME_STORAGE_KEY = 'scape_guest_name_v1';
export const GUEST_PICTURE_STORAGE_KEY = 'scape_guest_picture_v1';

/** "Guest-NNNN" with NNNN in 1000-9999. `random` returns a number in [0, 1). */
export function generateGuestName(random: () => number = secureRandom): string {
  const r = random();
  const unit = Number.isFinite(r) ? Math.min(Math.max(r, 0), 0.999999) : 0;
  return `Guest-${1000 + Math.floor(unit * 9000)}`;
}

/** contract.ts isGuestName: GUEST_NAME_RE. */
export { isGuestName };

// This page's name and picture, used when storage is missing, broken or holds nothing valid.
let pageName: string | null = null;
let pagePicture: string | null = null;

/**
 * This browser's guest name: the stored one if valid; otherwise this page's name
 * (generated once), which is stored for next time. Storage errors are ignored, so
 * the name stays stable for the page even without storage.
 */
export function getGuestName(store: NameStore | null = defaultStore()): string {
  const stored = read(store, GUEST_NAME_STORAGE_KEY, isGuestName);
  if (stored) {
    pageName = stored;
    return stored;
  }
  const name = pageName ?? generateGuestName();
  pageName = name;
  write(store, GUEST_NAME_STORAGE_KEY, name);
  return name;
}

/** The picture that this browser's guest chose, or null. */
export function getGuestPicture(store: NameStore | null = defaultStore()): string | null {
  return read(store, GUEST_PICTURE_STORAGE_KEY, isPicture) ?? pagePicture;
}

/** Keeps the guest's picture, for this page and the next ones. Null: there is none, or it is an account's from now on. */
export function keepGuestPicture(picture: string | null, store: NameStore | null = defaultStore()): void {
  pagePicture = picture;
  write(store, GUEST_PICTURE_STORAGE_KEY, picture ?? '');
}

/**
 * Gives this browser a new guest name, never the one it had, for its next guest, and returns it. That
 * guest has no picture yet.
 * For Sign out (account.ts): everybody in the lobby saw the old guest name turn into the account's
 * username, so the guests after it must not show under it. A draw that gives the old name back is
 * drawn again (at most 100 times, so a source that always gives the same number can't hang the page).
 */
export function renewGuestName(store: NameStore | null = defaultStore(), random: () => number = secureRandom): string {
  const old = read(store, GUEST_NAME_STORAGE_KEY, isGuestName) ?? pageName;
  let name = generateGuestName(random);
  for (let draws = 1; name === old && draws < 100; draws += 1) name = generateGuestName(random);
  pageName = name;
  write(store, GUEST_NAME_STORAGE_KEY, name);
  keepGuestPicture(null, store);
  return name;
}

function read(store: NameStore | null, key: string, valid: (value: unknown) => value is string): string | null {
  if (!store) return null;
  try {
    const value = store.getItem(key);
    return valid(value) ? value : null;
  } catch {
    return null; // Storage can throw (disabled, private mode).
  }
}

function write(store: NameStore | null, key: string, value: string): void {
  if (!store) return;
  try {
    store.setItem(key, value);
  } catch {
    // Not persisted; it still works for this page.
  }
}

export interface EnsureGuestOptions {
  /** Where the guest's name and picture live; localStorage when omitted, null for none. */
  readonly store?: NameStore | null;
  /** The page to load again when the player changes under it; this one when omitted, null for none. */
  readonly page?: PlayerPage | null;
}

/** How long a page waits for an account's profile before it goes on under the guest name. */
export const PROFILE_WAIT_MS = 5000;

const identities = new WeakMap<FirebaseClient, Promise<OnlineIdentity>>();

/**
 * Who plays on this page: the user restored from persistence, else a new guest (anonymous
 * sign-in), so a browser never gets a second user. Name and picture are those of an account's
 * profile, if it has one, and otherwise the guest's. Concurrent calls share one sign-in.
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
  const { uid } = user;
  // Before anything uses the database: see followSignIn.
  followSignIn(client, uid, options.page === undefined ? browserPage() : options.page);
  const store = options.store === undefined ? defaultStore() : options.store;
  const guest = { name: getGuestName(store), picture: getGuestPicture(store) };
  const own = user.isAnonymous === false ? await readOwnProfile(client, uid) : null;
  return { uid, ...(own ?? guest) };
}

/** The account's name and picture; null when it has no username, or when no answer came in time (account.ts then sets them later). */
async function readOwnProfile(client: FirebaseClient, uid: string): Promise<Omit<OnlineIdentity, 'uid'> | null> {
  const db = client.sdk.database;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), PROFILE_WAIT_MS); });
  try {
    const row = await Promise.race([
      db.get(db.ref(client.db, profilePath(uid))).then((snap) => snap.val() as { n?: unknown; i?: unknown } | null),
      late,
    ]);
    const name = row?.n;
    return typeof name === 'string' && USERNAME_RE.test(name) ? { name, picture: isPicture(row?.i) ? row.i : null } : null;
  } catch (error) {
    console.warn('[scape] your profile could not be read:', error);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// ── The player changes under a page ───────────────────────────────────────────

/** What followSignIn needs of the page. */
export interface PlayerPage {
  /** location.hash */
  hash(): string;
  /** False while the tab is in the background. */
  visible(): boolean;
  /** Calls `listener` after every change of the hash or the visibility. */
  onChange(listener: () => void): void;
  /** Loads the page again at this hash. */
  reload(hash: string): void;
}

/** The screens that work without a connection: the start screen and the game against Willow (main.ts). */
const LOCAL_HASH_RE = /^(?:#?\/?|#\/willow\/?)$/;

/** How long a page that was signed out by another tab waits for that tab's new guest. */
const NEXT_GUEST_WAIT_MS = 1500;

const changed = new WeakSet<FirebaseClient>();
const endings = new WeakMap<FirebaseClient, () => void>();
const beforeLoads = new WeakMap<FirebaseClient, () => void>();

/**
 * Calls `listener` just before this page loads again for a new player (followSignIn, endPlayer),
 * once. For budget.ts: the online tab, the one the player signs in or out with, marks itself so
 * that it stays the online one (tabLock.ts keep()).
 */
export function beforePlayerReload(client: FirebaseClient, listener: () => void): void {
  beforeLoads.set(client, listener);
}

/**
 * True once somebody else is signed in than the player this page was opened for. The page is
 * then offline for good, and loads again as soon as it may (followSignIn). Don't take such a
 * client online again: everything the page holds belongs to the player before.
 */
export function playerChanged(client: FirebaseClient): boolean {
  return changed.has(client);
}

/**
 * For the tab that signs in or out itself (account.ts), once the user has changed or may have:
 * this page is done with its player and loads again like the others, but without waiting for
 * another tab's guest.
 */
export function endPlayer(client: FirebaseClient): void {
  endings.get(client)?.();
}

/**
 * The sign-in belongs to the whole browser. When one tab signs in or out, the SDK changes the
 * user of every other tab too, and of their open database connections. Such a page still shows
 * the player before. It can't write that player's rows any more, and what it has armed on the
 * server (presence off, the queue entry's removal) would fire as the new user and be refused,
 * so the player before would stay online for good (CONTRACT.md §4.11, VERDICT-P1 B2).
 *
 * So the page goes offline the moment its player changes, before the database hears of it: the
 * connection then closes as the old player's, and everything armed fires. For that this must be
 * called before anything uses the database, because the SDK calls the listeners in the order in
 * which they were added, and the database adds its own on first use.
 *
 * After that the page loads again for the new player: at once on an online screen, when it is
 * looked at if it is in the background, and from the start screen or a game against Willow,
 * which go on undisturbed, at the next online screen. A match route opens the lobby instead:
 * the match was the other player's. After a sign-out the page first waits a moment for the
 * guest that the other tab becomes, so that the two don't make one each.
 */
function followSignIn(client: FirebaseClient, uid: string, page: PlayerPage | null): void {
  const { auth, database } = client.sdk;
  if (typeof auth.onIdTokenChanged !== 'function') return; // a unit test's client without it
  let loading = false;
  const reload = () => {
    if (loading || !page || LOCAL_HASH_RE.test(page.hash()) || !page.visible()) return;
    loading = true;
    database.goOffline(client.db); // the router may have asked for the connection again
    try {
      beforeLoads.get(client)?.();
    } catch (error) {
      console.warn('[scape] before loading again for the new player:', error); // and it loads all the same
    }
    page.reload(page.hash().startsWith('#/match/') ? '#/lobby' : page.hash());
  };
  const end = () => {
    if (changed.has(client)) return;
    changed.add(client);
    database.goOffline(client.db);
    page?.onChange(reload);
  };
  endings.set(client, () => {
    end();
    reload();
  });
  auth.onIdTokenChanged(client.auth, (user) => {
    if (user?.uid === uid && !changed.has(client)) return;
    end();
    if (user) reload();
    else setTimeout(reload, NEXT_GUEST_WAIT_MS);
  });
}

function browserPage(): PlayerPage | null {
  if (typeof window === 'undefined' || typeof document === 'undefined') return null;
  return {
    hash: () => window.location.hash,
    visible: () => document.visibilityState !== 'hidden',
    onChange(listener) {
      window.addEventListener('hashchange', listener);
      document.addEventListener('visibilitychange', listener);
    },
    reload(hash) {
      if (window.location.hash !== hash) window.history.replaceState(null, '', hash);
      window.location.reload();
    },
  };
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
