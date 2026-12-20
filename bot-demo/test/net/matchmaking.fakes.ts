// Fakes for the matchmaker's unit tests, built on fb's call-recording fakeDatabase (fakes.ts).
// It adds what matchmaking.ts calls beyond presence: get, remove, push, a root ref,
// onDisconnect().remove(), startAt(), and update() outcomes that a test can hold or fail; and it
// answers the listeners on presence/{uid}/on by one list of who is online.
// A query with startAt(value, key) listens on its own path, ownWindowPath(value, key, root), so a
// test can answer it apart from the plain queue query on mm/q or mm/r.

import type { MatchmakerContext } from '../../src/net/matchmaking';
import type { PresenceHandle, PresenceStatus } from '../../src/net/presence';
import { deferred, fakeDatabase, snapshot, type Deferred, type FakeDatabase } from './fakes';

export interface MatchDatabase extends FakeDatabase {
  /** What get() returns per path; an Error rejects, a promise answers when it settles. Paths not listed read as null. */
  reads: Map<string, unknown>;
  /** Push ids handed out so far (20 characters, like RTDB push ids). */
  pushed: string[];
  /**
   * These players are online and nobody else: every listener on presence/{uid}/on gets to know it,
   * now and later. Before the first call such a listener isn't answered.
   */
  online(...uids: string[]): void;
  /** Makes the next update() wait for (or fail with) the given deferred. */
  holdNextUpdate(d: Deferred): void;
  /** Makes the next remove() wait for (or fail with) the given deferred. */
  holdNextRemove(d: Deferred): void;
  /** Makes the next onDisconnect().remove() wait for (or fail with) the given deferred. */
  holdNextArmRemove(d: Deferred): void;
}

type Target = { path: string };

const PRESENCE_ON = /^presence\/([^/]+)\/on$/;

/** Where the fake delivers a startAt(value, key) query on a queue (see the header). */
export function ownWindowPath(value: unknown, key?: string, root = 'mm/q'): string {
  return `${root}@${String(value)},${key ?? ''}`;
}

export function matchDatabase(): MatchDatabase {
  const fake = fakeDatabase();
  const database = fake.client.sdk.database as unknown as Record<string, unknown>;
  const base = {
    onDisconnect: database.onDisconnect as (r: Target) => Record<string, unknown>,
    onValue: database.onValue as (r: Target, cb: (snap: unknown) => void, err?: (e: Error) => void) => () => void,
  };
  const reads = new Map<string, unknown>();
  const pushed: string[] = [];
  const updateHolds: Deferred[] = [];
  const removeHolds: Deferred[] = [];
  const armRemoveHolds: Deferred[] = [];
  const followed = new Set<string>();
  let there: ReadonlySet<string> | null = null;
  const presenceOf = (uid: string): true | null => (there?.has(uid) ? true : null);

  Object.assign(database, {
    ref: (_db: unknown, path = '') => ({ path }),
    onValue: (r: Target, cb: (snap: unknown) => void, err?: (e: Error) => void) => {
      const off = base.onValue(r, cb, err);
      const uid = PRESENCE_ON.exec(r.path)?.[1];
      if (uid !== undefined) followed.add(uid);
      if (uid !== undefined && there) cb(snapshot(presenceOf(uid)));
      return off;
    },
    startAt: (value: unknown, key?: string) => ({ type: 'startAt', value, key }),
    query: (r: Target, ...constraints: Array<{ type?: string; value?: unknown; key?: string }>) => {
      const start = constraints.find((c) => c?.type === 'startAt');
      return { path: start ? ownWindowPath(start.value, start.key, r.path) : r.path, constraints, isQuery: true };
    },
    get: (r: Target) => {
      fake.calls.push(['get', r.path]);
      const value = reads.has(r.path) ? reads.get(r.path) : null;
      if (value instanceof Promise) return value.then((settled) => snapshot(settled));
      return value instanceof Error ? Promise.reject(value) : Promise.resolve(snapshot(value));
    },
    remove: (r: Target) => {
      fake.calls.push(['remove', r.path]);
      return removeHolds.shift()?.promise ?? Promise.resolve();
    },
    update: (r: Target, value: unknown) => {
      fake.calls.push(['update', r.path, value]);
      return updateHolds.shift()?.promise ?? Promise.resolve();
    },
    push: (r: Target) => {
      const key = `-Nmm${String(pushed.length + 1).padStart(16, '0')}`;
      fake.calls.push(['push', r.path]);
      pushed.push(key);
      return { key, path: `${r.path}/${key}` };
    },
    onDisconnect: (r: Target) => ({
      ...base.onDisconnect(r),
      remove: () => {
        fake.calls.push(['onDisconnect.remove', r.path]);
        return armRemoveHolds.shift()?.promise ?? Promise.resolve();
      },
    }),
  });

  return {
    ...fake,
    reads,
    pushed,
    online(...uids) {
      there = new Set(uids);
      for (const uid of followed) fake.emit(`presence/${uid}/on`, presenceOf(uid));
    },
    holdNextUpdate: (d) => { updateHolds.push(d); },
    holdNextRemove: (d) => { removeHolds.push(d); },
    holdNextArmRemove: (d) => { armRemoveHolds.push(d); },
  };
}

/** A PresenceHandle stand-in: records statuses, and the test drives the connection. */
export interface FakePresence extends PresenceHandle {
  readonly statuses: PresenceStatus[];
  setConnected(connected: boolean): void;
  /** Number of onConnectionChange listeners still registered. */
  connectionListeners(): number;
}

export function fakePresence(uid = 'u1', name = 'Guest-1111', connected = true): FakePresence {
  let online = connected;
  let status: PresenceStatus = 'lobby';
  const statuses: PresenceStatus[] = [];
  const listeners = new Set<(connected: boolean) => void>();
  return {
    uid,
    name,
    picture: null,
    statuses,
    isConnected: () => online,
    getStatus: () => status,
    setStatus(next) {
      status = next;
      statuses.push(next);
      return Promise.resolve();
    },
    onConnectionChange(listener) {
      listeners.add(listener);
      listener(online);
      return () => { listeners.delete(listener); };
    },
    stop: () => Promise.resolve(),
    setConnected(next) {
      if (next === online) return;
      online = next;
      for (const listener of [...listeners]) listener(next);
    },
    connectionListeners: () => listeners.size,
  };
}

/** Counts retainOnline()-style holds. */
export function holdCounter(): { retain: () => () => void; count: () => number } {
  let holds = 0;
  return {
    retain() {
      holds += 1;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        holds -= 1;
      };
    },
    count: () => holds,
  };
}

export function matchContext(db: MatchDatabase, presence: FakePresence, serverNow: () => number): MatchmakerContext {
  return { client: db.client, uid: presence.uid, presence, serverNow };
}

/** A PERMISSION_DENIED rejection shaped like the SDK's. */
export function permissionDenied(): Error {
  return Object.assign(new Error('PERMISSION_DENIED: Permission denied'), { code: 'PERMISSION_DENIED' });
}

export { deferred };
