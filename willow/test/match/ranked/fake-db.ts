// A small stand-in for the Realtime Database, for the ranked unit tests (not a test file).
//
// One JSON tree, shared by every client made from it. Writes resolve the server values
// (serverTimestamp(), increment(1)) with the fake clock, apply all paths of an update at
// once and then call the listeners. `rules` decides each update: return true to refuse
// it, as the rules would (permission_denied). Reads may be held up or made to fail.
// A query at a match root with orderByKey().equalTo(key) gives that one child.
import type { FirebaseClient } from '../../../src/net/firebase';

export type Values = Record<string, unknown>;

export interface Sent {
  /** Server time it reached the "server". */
  readonly at: number;
  readonly by: string;
  /** As the client sent it, server values unresolved. */
  readonly values: Values;
  readonly refused: boolean;
}

export interface FakeDatabase {
  readonly tree: Values;
  /** Every update, set and remove, accepted or refused, in order. */
  readonly sent: Sent[];
  /** Returns true to refuse an update (the client's uid, its paths and values). */
  rules: (values: Values, by: string) => boolean;
  /** Called before each read; throw to make the read fail, or return a promise to hold it up. */
  onRead: (path: string, by: string) => void | Promise<void>;
  /** A client signed in as `uid`. `account`: an account (not a guest). */
  client(uid: string, account?: boolean): FirebaseClient;
  /** The value at `path` (a copy), or null. */
  read(path: string): unknown;
  /** The owner writes (no rules); listeners hear of it. */
  write(path: string, value: unknown): void;
  /** Only the accepted updates, of one client or all. */
  accepted(by?: string): Sent[];
}

const isObject = (v: unknown): v is Values => typeof v === 'object' && v !== null && !Array.isArray(v);

function split(path: string): string[] {
  return path.split('/').filter((p) => p !== '');
}

function copy<T>(v: T): T {
  return v === undefined ? (null as T) : (JSON.parse(JSON.stringify(v)) as T);
}

export function permissionDenied(): Error {
  return Object.assign(new Error('PERMISSION_DENIED: Permission denied'), { code: 'PERMISSION_DENIED' });
}

export function fakeDatabase(now: () => number = () => Date.now()): FakeDatabase {
  const tree: Values = {};
  const sent: Sent[] = [];
  const listeners = new Set<{ path: string; cb: (snap: Snap) => void }>();

  const get = (path: string): unknown => {
    let node: unknown = tree;
    for (const key of split(path)) {
      if (!isObject(node)) return null;
      node = node[key];
    }
    return node === undefined ? null : node;
  };
  const put = (path: string, value: unknown) => {
    const keys = split(path);
    if (keys.length === 0) throw new Error('fake db: no writes at the root');
    let node = tree;
    const parents: Array<[Values, string]> = [];
    for (const key of keys.slice(0, -1)) {
      if (!isObject(node[key])) node[key] = {};
      parents.push([node, key]);
      node = node[key] as Values;
    }
    const last = keys[keys.length - 1];
    if (value === null || value === undefined) delete node[last];
    else node[last] = copy(value);
    // Empty objects vanish, as in the database.
    for (const [parent, key] of parents.reverse()) {
      if (isObject(parent[key]) && Object.keys(parent[key] as Values).length === 0) delete parent[key];
    }
  };
  /** Server values resolved against the tree as it was. */
  const resolveValue = (path: string, v: unknown): unknown => {
    if (isObject(v) && '.sv' in v) {
      const sv = v['.sv'];
      if (sv === 'timestamp') return now();
      if (isObject(sv) && typeof sv.increment === 'number') {
        const old = get(path);
        return (typeof old === 'number' ? old : 0) + sv.increment;
      }
      throw new Error(`fake db: unknown server value ${JSON.stringify(v)}`);
    }
    if (isObject(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, resolveValue(`${path}/${k}`, x)]));
    return v;
  };
  const notify = () => {
    for (const l of [...listeners]) if (listeners.has(l)) l.cb(snap(l.path, get(l.path)));
  };

  interface Snap {
    readonly key: string | null;
    val(): unknown;
    exists(): boolean;
    child(key: string): Snap;
    forEach(fn: (child: Snap) => unknown): boolean;
  }
  const snap = (path: string, value: unknown): Snap => ({
    key: split(path).at(-1) ?? null,
    val: () => copy(value ?? null),
    exists: () => value !== null && value !== undefined,
    child: (key: string) => snap(`${path}/${key}`, isObject(value) ? (value[key] ?? null) : null),
    forEach: (fn) => {
      if (!isObject(value)) return false;
      for (const [k, x] of Object.entries(value)) if (fn(snap(`${path}/${k}`, x)) === true) return true;
      return false;
    },
  });

  const db: FakeDatabase = {
    tree,
    sent,
    rules: () => false,
    onRead: () => {},
    read: (path) => copy(get(path)),
    write: (path, value) => {
      put(path, value);
      notify();
    },
    accepted: (by) => sent.filter((s) => !s.refused && (by === undefined || s.by === by)),
    client(uid, account = true) {
      type Ref = { readonly path: string; readonly equalTo?: string };
      const update = async (target: Ref, values: Values): Promise<void> => {
        await Promise.resolve();
        const full: Values = Object.fromEntries(Object.entries(values).map(([p, v]) => [[target.path, p].filter(Boolean).join('/'), v]));
        const refused = db.rules(full, uid);
        sent.push({ at: now(), by: uid, values: full, refused });
        if (refused) throw permissionDenied();
        const resolved = Object.entries(full).map(([p, v]) => [p, resolveValue(p, v)] as const);
        for (const [p, v] of resolved) put(p, v);
        notify();
      };
      const database = {
        ref: (_db: unknown, path = ''): Ref => ({ path }),
        query: (ref: Ref, ...constraints: Array<{ equalTo?: string }>): Ref => {
          const eq = constraints.find((c) => c.equalTo !== undefined)?.equalTo;
          return eq === undefined ? { path: ref.path } : { path: ref.path, equalTo: eq };
        },
        orderByKey: () => ({}),
        equalTo: (key: string) => ({ equalTo: key }),
        startAt: () => ({}),
        serverTimestamp: () => ({ '.sv': 'timestamp' }),
        get: async (ref: Ref) => {
          await db.onRead(ref.equalTo === undefined ? ref.path : `${ref.path}/${ref.equalTo}`, uid);
          await Promise.resolve();
          if (ref.equalTo !== undefined) {
            const child = get(`${ref.path}/${ref.equalTo}`);
            return snap(ref.path, child === null ? null : { [ref.equalTo]: child });
          }
          return snap(ref.path, get(ref.path));
        },
        update,
        set: (ref: Ref, value: unknown) => update({ path: '' }, { [ref.path]: value }),
        remove: (ref: Ref) => update({ path: '' }, { [ref.path]: null }),
        onValue: (ref: Ref, cb: (s: Snap) => void) => {
          const entry = { path: ref.path, cb };
          listeners.add(entry);
          queueMicrotask(() => {
            if (listeners.has(entry)) cb(snap(ref.path, get(ref.path)));
          });
          return () => void listeners.delete(entry);
        },
        // The log listeners of a session: these tests have no moves.
        onChildAdded: () => () => {},
        onChildChanged: () => () => {},
        onChildRemoved: () => () => {},
        onDisconnect: () => ({ set: async () => {}, cancel: async () => {} }),
      };
      return {
        sdk: { database },
        db: {},
        auth: { currentUser: { uid, isAnonymous: !account } },
      } as unknown as FirebaseClient;
    },
  };
  return db;
}
