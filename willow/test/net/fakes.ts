// In-memory stand-ins for the parts of the Firebase SDK the net layer calls.
// They record every call so tests can check order and arguments without a server.

import type { FirebaseClient } from '../../src/net/firebase';

export const SERVER_TS = { '.sv': 'timestamp' };

/** What the server makes of a written value: its own time, and the old number with something added to it. */
export function serverValue(value: unknown, old: unknown, now: number): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (!('.sv' in value)) return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, serverValue(inner, (old as Record<string, unknown> | null)?.[key], now)]));
  const what = value['.sv'] as 'timestamp' | { readonly increment: number };
  return what === 'timestamp' ? now : (typeof old === 'number' ? old : 0) + what.increment;
}

type Listener = { cb: (snap: FakeSnapshot) => void; err?: (e: Error) => void };

export interface FakeSnapshot {
  key: string | null;
  val(): unknown;
  forEach(action: (child: FakeSnapshot) => boolean | void): boolean;
}

export function snapshot(value: unknown, key: string | null = null): FakeSnapshot {
  return {
    key,
    val: () => value,
    forEach(action) {
      if (value === null || typeof value !== 'object') return false;
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (action(snapshot(v, k)) === true) return true;
      }
      return false;
    },
  };
}

export interface Deferred {
  promise: Promise<void>;
  resolve(): void;
  reject(error: unknown): void;
}

export function deferred(): Deferred {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

export type Call = [string, ...unknown[]];

export interface FakeDatabase {
  client: FirebaseClient;
  calls: Call[];
  /** Delivers `value` to every listener on `path` (a ref path or a query's path). */
  emit(path: string, value: unknown): void;
  /** Delivers an error to every listener on `path`. */
  fail(path: string, error: Error): void;
  listenerCount(path: string): number;
  /** Queries passed to onValue, with their constraints. */
  queries: Array<{ path: string; constraints: unknown[] }>;
  /** Makes the next onDisconnect().update() wait for (or fail with) the given deferred. */
  holdNextArm(d: Deferred): void;
  /** Makes the next set() wait for (or fail with) the given deferred. */
  holdNextSet(d: Deferred): void;
  /** What get() finds at a path; null where nothing is set. Reads are not in `calls`. */
  stored: Map<string, unknown>;
}

export function fakeDatabase(): FakeDatabase {
  const listeners = new Map<string, Set<Listener>>();
  const calls: Call[] = [];
  const queries: Array<{ path: string; constraints: unknown[] }> = [];
  const armHolds: Deferred[] = [];
  const setHolds: Deferred[] = [];
  const stored = new Map<string, unknown>();

  const database = {
    ref: (_db: unknown, path: string) => ({ path }),
    query: (r: { path: string }, ...constraints: unknown[]) => {
      const q = { path: r.path, constraints, isQuery: true };
      return q;
    },
    orderByChild: (key: string) => ({ type: 'orderByChild', key }),
    equalTo: (value: unknown) => ({ type: 'equalTo', value }),
    limitToFirst: (n: number) => ({ type: 'limitToFirst', n }),
    serverTimestamp: () => SERVER_TS,
    onValue: (target: { path: string; constraints?: unknown[]; isQuery?: boolean }, cb: Listener['cb'], err?: Listener['err']) => {
      if (target.isQuery) queries.push({ path: target.path, constraints: target.constraints ?? [] });
      const entry: Listener = { cb, err };
      let set = listeners.get(target.path);
      if (!set) listeners.set(target.path, (set = new Set()));
      set.add(entry);
      calls.push(['onValue', target.path]);
      return () => {
        set!.delete(entry);
        calls.push(['off', target.path]);
      };
    },
    onDisconnect: (r: { path: string }) => ({
      update: (value: unknown) => {
        calls.push(['onDisconnect.update', r.path, value]);
        return armHolds.shift()?.promise ?? Promise.resolve();
      },
      set: (value: unknown) => {
        calls.push(['onDisconnect.set', r.path, value]);
        return Promise.resolve();
      },
      cancel: () => {
        calls.push(['onDisconnect.cancel', r.path]);
        return Promise.resolve();
      },
    }),
    get: (r: { path: string }) => Promise.resolve(snapshot(stored.get(r.path) ?? null)),
    set: (r: { path: string }, value: unknown) => {
      calls.push(['set', r.path, value]);
      return setHolds.shift()?.promise ?? Promise.resolve();
    },
    update: (r: { path: string }, value: unknown) => {
      calls.push(['update', r.path, value]);
      return Promise.resolve();
    },
  };

  const client = { sdk: { database }, db: {}, auth: {}, app: {}, config: {} } as unknown as FirebaseClient;

  return {
    client,
    calls,
    queries,
    emit(path, value) {
      for (const l of [...(listeners.get(path) ?? [])]) l.cb(snapshot(value));
    },
    fail(path, error) {
      for (const l of [...(listeners.get(path) ?? [])]) l.err?.(error);
    },
    listenerCount: (path) => listeners.get(path)?.size ?? 0,
    holdNextArm: (d) => { armHolds.push(d); },
    holdNextSet: (d) => { setHolds.push(d); },
    stored,
  };
}

/** Lets pending promise callbacks run. */
export async function flush(times = 5): Promise<void> {
  for (let i = 0; i < times; i++) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
}

/** A Storage-like map for guest-name tests. */
export function memoryStore(initial: Record<string, string> = {}): Pick<Storage, 'getItem' | 'setItem'> & { data: Map<string, string> } {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => { data.set(k, v); },
  };
}
