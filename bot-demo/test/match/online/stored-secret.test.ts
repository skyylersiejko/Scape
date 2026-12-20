// The commit secret this device keeps (CONTRACT.md §6.4 step 1, §9) serves only the match it was
// made for. A match id can come back: once the prune has deleted a match, its old opponent can pair
// the player on the same id again, and a secret kept from the first match was revealed there. If
// the handshake committed it once more, that opponent would know it before choosing its own, and
// could steer the seed. So the secret is kept with the match's meta/at, and a new match under the
// same id gets a new one. The session here runs on a fake database that holds one match.
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';
import type { FirebaseClient } from '../../../src/net/firebase';
import { PROTOCOL_VERSION, SECRET_STORAGE_PREFIX, TEST_LIMITS, commitPath } from '../../../src/net/contract';
import { memoryStore, type KeyValueStore } from '../../../src/net/store';
import { commitFor } from '../../../src/match/online/handshake';
import { OnlineMatchSession } from '../../../src/match/online/session';
import { SECRET_AT_STORAGE_PREFIX, forgetSecret, loadSecret, saveSecret } from '../../../src/match/online/storage';
import { A, B, MID } from './fixtures';

/** What the earlier match under MID revealed, for everyone to see. */
const OLD = 'ab'.repeat(32);
/** The secret the session makes when it needs a new one. */
const FRESH = '07'.repeat(32);
const DAY = 24 * 60 * 60_000;

/** The match MID, paired at `at`, with this setup; what the session writes is kept in `sets`. */
function fakeMatch(at: number, setup: Record<string, unknown> = {}) {
  const sets: Array<{ readonly path: string; readonly value: unknown }> = [];
  const database = {
    ref: (_db: unknown, path = '') => ({ path }),
    query: (ref: { path: string }) => ({ path: ref.path }),
    orderByKey: () => ({}),
    startAt: () => ({}),
    serverTimestamp: () => ({ '.sv': 'timestamp' }),
    get: async (ref: { path: string }) => ({
      val: () => (ref.path === `matches/${MID}` ? { meta: { a: A, b: B, mode: 'casual', v: PROTOCOL_VERSION, at }, setup } : null),
      forEach: () => false,
    }),
    onValue: (ref: { path: string }, cb: (snap: { val: () => unknown }) => void) => {
      if (ref.path === '.info/connected') cb({ val: () => true });
      return () => {};
    },
    onChildAdded: () => () => {},
    onChildChanged: () => () => {},
    onChildRemoved: () => () => {},
    set: async (ref: { path: string }, value: unknown) => void sets.push({ path: ref.path, value }),
    update: async () => {},
    remove: async () => {},
    onDisconnect: () => ({ set: async () => {}, cancel: async () => {} }),
  };
  return { client: { sdk: { database }, db: {} } as unknown as FirebaseClient, sets };
}

const sessions: OnlineMatchSession[] = [];
afterEach(async () => {
  for (const s of sessions.splice(0)) await s.dispose();
});

/** A's session on that match, with this device's store. Resolves with the commit it wrote, if any. */
async function commitOf(match: ReturnType<typeof fakeMatch>, store: KeyValueStore): Promise<{ session: OnlineMatchSession; h: string | null }> {
  const session = new OnlineMatchSession({
    client: match.client, mid: MID, uid: A, limits: TEST_LIMITS, serverNow: () => Date.now(), store, retain: () => () => {},
    randomBytes: (n) => new Uint8Array(n).fill(7), digestProvider: null, presence: null, logger: { warn: () => {}, info: () => {} },
  });
  sessions.push(session);
  await session.start();
  for (let i = 0; i < 50 && !match.sets.some((s) => s.path === commitPath(MID, A)); i++) await sleep(10);
  const commit = match.sets.find((s) => s.path === commitPath(MID, A))?.value as { h: string } | undefined;
  return { session, h: commit?.h ?? null };
}

describe('a match id that comes back', () => {
  it('a secret kept from the earlier match under the same id is not committed again: the new match gets a new one', async () => {
    const now = Date.now();
    const store = memoryStore();
    expect(saveSecret(store, MID, OLD, now - 30 * DAY)).toBe(true); // the first match, paired a month ago
    const { h } = await commitOf(fakeMatch(now), store);
    expect(h).toBe(await commitFor(FRESH, null));
    expect(h).not.toBe(await commitFor(OLD, null));
    // Kept for the new match from now on, so that a reload before the reveal can still reveal.
    expect(loadSecret(store, MID, now)).toBe(FRESH);
    expect(store.getItem(SECRET_STORAGE_PREFIX + MID)).toBe(FRESH);
  });

  it('nor one kept without a time, by a version from before', async () => {
    const now = Date.now();
    const store = memoryStore({ [SECRET_STORAGE_PREFIX + MID]: OLD });
    const { h } = await commitOf(fakeMatch(now), store);
    expect(h).toBe(await commitFor(FRESH, null));
  });

  it('a secret kept for this very match is committed again (a reload before the commit landed)', async () => {
    const now = Date.now();
    const store = memoryStore();
    saveSecret(store, MID, OLD, now);
    const { h } = await commitOf(fakeMatch(now), store);
    expect(h).toBe(await commitFor(OLD, null));
  });

  it('once committed, the kept secret is checked against the commit alone, as before: also one kept without a time', async () => {
    const now = Date.now();
    const setup = { c: { [A]: { h: await commitFor(OLD, null), at: now } } };
    const { session, h } = await commitOf(fakeMatch(now, setup), memoryStore({ [SECRET_STORAGE_PREFIX + MID]: OLD }));
    expect(h).toBeNull(); // nothing is committed twice
    for (let i = 0; i < 50 && session.secretStatus === 'unknown'; i++) await sleep(10);
    expect(session.secretStatus).toBe('ok');
  });
});

describe('the store', () => {
  it('keeps the secret as it was (64 hex under SECRET_STORAGE_PREFIX + mid), and the time beside it', () => {
    const store = memoryStore();
    expect(saveSecret(store, MID, OLD, 1234)).toBe(true);
    expect(Object.fromEntries(store.data)).toEqual({ [SECRET_STORAGE_PREFIX + MID]: OLD, [SECRET_AT_STORAGE_PREFIX + MID]: '1234' });
    expect(SECRET_AT_STORAGE_PREFIX.startsWith(SECRET_STORAGE_PREFIX)).toBe(false); // the start screen lists only secrets
    expect([loadSecret(store, MID, 1234), loadSecret(store, MID, 1235), loadSecret(store, MID)]).toEqual([OLD, null, OLD]);
    forgetSecret(store, MID);
    expect(store.data.size).toBe(0);
  });

  it('a secret saved again without a time forgets the old time', () => {
    const store = memoryStore();
    saveSecret(store, MID, OLD, 1234);
    saveSecret(store, MID, FRESH);
    expect([loadSecret(store, MID, 1234), loadSecret(store, MID)]).toEqual([null, FRESH]);
  });
});
