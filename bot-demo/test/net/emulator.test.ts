// Net layer against the Firebase emulators: anonymous sign-in, server time and presence
// (including onDisconnect firing on goOffline and being re-armed after a reconnect).
//
// Skipped unless FIREBASE_DATABASE_EMULATOR_HOST is set, e.g. from bot-demo/:
//   FIREBASE_DATABASE_EMULATOR_HOST=127.0.0.1:9100 FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9199 \
//     nice -n 19 npx vitest run --maxWorkers=4 test/net
// Uses project demo-scape-fb, or NET_PROJECT_ID=demo-scape-<id> so that a worktree can run it
// in a namespace of its own, and clears presence/ in its namespace first. Every test here
// shares two clients, so they run in order within this one file.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createFirebaseClient,
  deleteFirebaseClient,
  resolveOnlineConfig,
  type FirebaseClient,
  type EmulatorConfig,
} from '../../src/net/firebase';
import { PRESENCE_GAP_MS } from '../../src/net/contract';
import { ensureGuest, isGuestName, type OnlineIdentity } from '../../src/net/auth';
import { isServerTimeKnown, serverNow, watchServerTime } from '../../src/net/serverTime';
import { startPresence, subscribeOnline, type OnlineSnapshot, type OwnPresence } from '../../src/net/presence';
import { memoryStore } from './fakes';

const DB_HOST = process.env.FIREBASE_DATABASE_EMULATOR_HOST;
const AUTH_HOST = process.env.FIREBASE_AUTH_EMULATOR_HOST ?? '127.0.0.1:9199';
const PROJECT_ID = process.env.NET_PROJECT_ID || 'demo-scape-fb';
if (!PROJECT_ID.startsWith('demo-scape-')) throw new Error(`NET_PROJECT_ID must start with demo-scape-, not ${PROJECT_ID}`);

function emulatorConfig(): EmulatorConfig {
  const [dbHost, dbPort] = (DB_HOST ?? '').split(':');
  const [authHost, authPort] = AUTH_HOST.split(':');
  if (dbHost !== authHost) throw new Error('auth and database emulators must share a host for these tests');
  const resolved = resolveOnlineConfig({
    VITE_FB_MODE: 'emulator',
    VITE_FB_PROJECT_ID: PROJECT_ID,
    VITE_FB_EMULATOR_HOST: dbHost,
    VITE_FB_DATABASE_PORT: dbPort,
    VITE_FB_AUTH_PORT: authPort,
  });
  if (!resolved.ok) throw new Error(resolved.reason);
  if (resolved.config.mode !== 'emulator') throw new Error('these tests need the emulators');
  return resolved.config;
}

async function until<T>(what: string, read: () => T | Promise<T>, accept: (value: T) => boolean, timeoutMs = 10000): Promise<T> {
  const stopAt = Date.now() + timeoutMs;
  let value = await read();
  while (!accept(value)) {
    if (Date.now() > stopAt) throw new Error(`timed out waiting for ${what}; last value ${JSON.stringify(value)}`);
    await new Promise((r) => setTimeout(r, 50));
    value = await read();
  }
  return value;
}

describe.skipIf(!DB_HOST)(`net layer on the emulators (${PROJECT_ID})`, () => {
  let config: EmulatorConfig;
  let a: FirebaseClient;
  let b: FirebaseClient;
  let me: OnlineIdentity;
  let other: OnlineIdentity;
  let presenceA: OwnPresence;
  let presenceB: OwnPresence;
  let latest: OnlineSnapshot | null = null;
  let snapshots = 0;
  let unsubscribe: () => void = () => {};
  let stopClock: () => void = () => {};

  /** Owner access to this file's namespace, for setup and for checking stored rows. */
  async function rest(path: string, method = 'GET', body?: unknown): Promise<unknown> {
    const res = await fetch(`http://${DB_HOST}/${path}.json?ns=${config.namespace}`, {
      method,
      headers: { Authorization: 'Bearer owner' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`${method} ${path}: HTTP ${res.status}`);
    return res.json();
  }

  const row = (uid: string) => rest(`presence/${uid}`) as Promise<{ on?: boolean; at?: number; st?: string; n?: string } | null>;
  const onlineUids = () => (latest?.users ?? []).map((u) => u.uid).sort();

  beforeAll(async () => {
    config = emulatorConfig();
    await rest('presence', 'DELETE');
    a = await createFirebaseClient(config, { name: 'fb-emulator-a', persistence: 'memory' });
    b = await createFirebaseClient(config, { name: 'fb-emulator-b', persistence: 'memory' });
  });

  afterAll(async () => {
    unsubscribe();
    stopClock();
    await presenceA?.stop();
    await presenceB?.stop();
    if (a) await deleteFirebaseClient(a);
    if (b) await deleteFirebaseClient(b);
  });

  it('signs in anonymously once and keeps the uid', async () => {
    me = await ensureGuest(a, { store: memoryStore() });
    expect(me.uid).toMatch(/^\w{10,}$/);
    expect(isGuestName(me.name)).toBe(true);
    expect(a.auth.currentUser?.uid).toBe(me.uid);
    expect(a.auth.currentUser?.isAnonymous).toBe(true);
    expect(await ensureGuest(a)).toBe(me);
    expect(a.auth.currentUser?.uid).toBe(me.uid);

    other = await ensureGuest(b, { store: memoryStore() });
    expect(other.uid).not.toBe(me.uid);
  });

  it('serverNow() tracks the server clock', async () => {
    stopClock = watchServerTime(a);
    const { ref, set, get, serverTimestamp } = a.sdk.database;
    const stamp = ref(a.db, `fbtest/clock/${me.uid}`);
    await set(stamp, serverTimestamp());
    await until('a server time offset', () => isServerTimeKnown(), Boolean);
    const written = (await get(stamp)).val() as number;
    const now = serverNow();
    expect(typeof written).toBe('number');
    expect(Math.abs(now - written)).toBeLessThan(2000);
    await rest('fbtest', 'DELETE');
  });

  it('publishes {on, at, n, st} and both players see "2 online"', async () => {
    unsubscribe = subscribeOnline(b, (snap) => {
      latest = snap;
      snapshots += 1;
    });
    presenceA = startPresence(a, { uid: me.uid, name: me.name });
    presenceB = startPresence(b, { uid: other.uid, name: other.name });
    await until('2 online', () => latest?.count, (n) => n === 2);
    expect(onlineUids()).toEqual([me.uid, other.uid].sort());
    expect(latest!.users.find((u) => u.uid === me.uid)).toMatchObject({ name: me.name, st: 'lobby' });

    const stored = await row(me.uid);
    expect(stored).toMatchObject({ on: true, st: 'lobby', n: me.name });
    expect(Math.abs((stored!.at as number) - serverNow())).toBeLessThan(5000);
    expect(presenceA.isConnected()).toBe(true);
  });

  it('onDisconnect marks the player offline when the connection drops (goOffline)', async () => {
    const before = (await row(me.uid))!.at as number;
    a.sdk.database.goOffline(a.db);
    await until('A gone from the online list', onlineUids, (uids) => !uids.includes(me.uid));
    const stored = await row(me.uid);
    expect(stored).toMatchObject({ on: false, st: 'lobby', n: me.name });
    expect(stored!.at).toBeGreaterThanOrEqual(before);
    expect(latest!.count).toBe(1);
  });

  it('a reconnect re-announces and re-arms onDisconnect', async () => {
    a.sdk.database.goOnline(a.db);
    await until('A back online', onlineUids, (uids) => uids.includes(me.uid));
    expect((await row(me.uid))?.on).toBe(true);
    // Only a re-armed handler can take A offline again.
    a.sdk.database.goOffline(a.db);
    await until('A offline again', onlineUids, (uids) => !uids.includes(me.uid));
    expect((await row(me.uid))?.on).toBe(false);
    a.sdk.database.goOnline(a.db);
    await until('A back again', onlineUids, (uids) => uids.includes(me.uid));
  });

  it('setStatus updates st, PRESENCE_GAP_MS after the last write at the soonest', async () => {
    await presenceA.setStatus('queue'); // A came back online just now: this one waits for the gap
    const stored = await until('st queue', () => row(me.uid), (r) => r?.st === 'queue');
    expect(stored).toMatchObject({ on: true, st: 'queue' });
    await until('the list shows queue', () => latest?.users.find((u) => u.uid === me.uid)?.st, (st) => st === 'queue');
    await presenceA.setStatus('lobby');
    await until('st lobby', () => row(me.uid), (r) => r?.st === 'lobby');
  });

  it('a row marked offline by another tab of the same player is written back', async () => {
    await rest(`presence/${me.uid}/on`, 'PUT', false); // what that tab's onDisconnect does
    await until('A healed', () => row(me.uid), (r) => r?.on === true);
    await until('A listed again', onlineUids, (uids) => uids.includes(me.uid));
  });

  it('the count query is bounded by limitToFirst', async () => {
    let capped: OnlineSnapshot | null = null;
    const off = subscribeOnline(b, (snap) => { capped = snap; }, { limit: 1 });
    await until('a limited snapshot', () => capped, (s) => s !== null && s.count === 1);
    expect(capped!).toMatchObject({ count: 1, capped: true, limit: 1 });
    off();
  });

  it('stop() marks the player offline and unsubscribing stops the updates', async () => {
    await presenceA.stop();
    expect((await row(me.uid))?.on).toBe(false);
    await until('A gone', onlineUids, (uids) => !uids.includes(me.uid));
    // Stopped: nothing heals the row any more.
    await rest(`presence/${me.uid}/on`, 'PUT', false);
    await new Promise((r) => setTimeout(r, 500));
    expect((await row(me.uid))?.on).toBe(false);

    unsubscribe();
    const seen = snapshots;
    await presenceB.setStatus('match');
    await new Promise((r) => setTimeout(r, 500));
    expect(snapshots).toBe(seen);
  });

  it('quiet() writes no online row any more, and the end of the connection still marks the player offline', async () => {
    const stored = await until('B in a match', () => row(other.uid), (r) => r?.st === 'match');
    await new Promise((r) => setTimeout(r, PRESENCE_GAP_MS + 200)); // the next change would go out at once
    presenceB.quiet();
    await presenceB.setStatus('lobby');
    await new Promise((r) => setTimeout(r, 500));
    expect(await row(other.uid)).toEqual(stored);

    b.sdk.database.goOffline(b.db);
    await until('B offline', () => row(other.uid), (r) => r?.on === false);
    b.sdk.database.goOnline(b.db);
    await until('B connected again', () => presenceB.isConnected(), Boolean);
    await new Promise((r) => setTimeout(r, PRESENCE_GAP_MS + 500));
    expect(await row(other.uid)).toMatchObject({ on: false, st: 'match' });
  }, 20_000); // it waits out the gap twice
});
