// A browser with several tabs and the database they talk to, for tabLock.test.ts and
// budget.test.ts. Not a test file. It keeps what a handover depends on:
// - the lock goes to one tab at a time, in the order of asking, and a stolen one is heard of;
// - a message reaches every other tab, but not at once;
// - each tab has a sessionStorage of its own, which a reload of that tab keeps;
// - the database answers after a moment, applies one connection's requests in order, runs what was
//   armed when a connection closes, and the SDK keeps what a page writes while it is offline and
//   sends it when that client goes online again.
import type { FirebaseClient } from '../../src/net/firebase';
import type { TabChannel, TabStorage } from '../../src/net/tabLock';
import { SERVER_TS, snapshot } from './fakes';

/** How long the fake browser and the fake server take to answer. */
export const LAG_MS = 20;
const lag = () => new Promise<void>((resolve) => setTimeout(resolve, LAG_MS));

// ── sessionStorage ────────────────────────────────────────────────────────────

/** One tab's sessionStorage: its own, and still there when that tab is loaded again. */
export function tabStorage(): TabStorage {
  const kept = new Map<string, string>();
  return {
    getItem: (key) => kept.get(key) ?? null,
    setItem: (key, value) => void kept.set(key, value),
    removeItem: (key) => void kept.delete(key),
  };
}

// ── navigator.locks ───────────────────────────────────────────────────────────

interface Request {
  readonly run: () => Promise<unknown>;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: unknown) => void;
}

/** The Web Locks API for one lock, as the tabs of one browser share it. */
export class FakeLocks {
  private holder: Request | null = null;
  private queue: Request[] = [];

  readonly request = ((_name: string, options: LockOptions, callback: () => Promise<unknown>) =>
    new Promise<unknown>((resolve, reject) => {
      const request: Request = { run: callback, resolve, reject };
      if (options.steal) {
        this.holder?.reject(new DOMException('The lock was stolen.', 'AbortError'));
        this.holder = null;
        this.queue.unshift(request);
      } else {
        this.queue.push(request);
        options.signal?.addEventListener('abort', () => {
          if (!this.queue.includes(request)) return; // granted: an abort changes nothing any more
          this.queue = this.queue.filter((other) => other !== request);
          reject(options.signal!.reason);
        });
      }
      void this.next();
    })) as LockManager['request'];

  get held(): boolean {
    return this.holder !== null;
  }

  private async next(): Promise<void> {
    if (this.holder) return;
    const request = this.queue.shift();
    if (!request) return;
    this.holder = request;
    await lag();
    await request.run().then(request.resolve, request.reject);
    if (this.holder === request) this.holder = null;
    void this.next();
  }
}

// ── BroadcastChannel ──────────────────────────────────────────────────────────

/** One channel of a browser; port() is what a tab opens. */
export class FakeChannels {
  /** Everything that was said, in order. */
  readonly said: unknown[] = [];
  private readonly ports = new Set<(data: unknown) => void>();

  port(): TabChannel & { close(): void } {
    const listeners = new Set<(event: MessageEvent) => void>();
    const hear = (data: unknown) => { for (const listener of [...listeners]) listener({ data } as MessageEvent); };
    this.ports.add(hear);
    return {
      postMessage: (data: unknown) => {
        this.said.push(data);
        for (const port of this.ports) if (port !== hear) setTimeout(() => this.ports.has(port) && port(structuredClone(data)), 1);
      },
      addEventListener: ((_type: string, listener: (event: MessageEvent) => void) => void listeners.add(listener)) as TabChannel['addEventListener'],
      /** The tab is gone. */
      close: () => void this.ports.delete(hear),
    };
  }
}

// ── The database ──────────────────────────────────────────────────────────────

export interface Change {
  readonly path: string;
  readonly value: unknown;
  /** The client whose write or lost connection made it. */
  readonly by: string;
}

/** The server's data and everybody who is connected. `changes` is what a watching opponent sees. */
export class FakeServer {
  readonly rows = new Map<string, unknown>();
  readonly changes: Change[] = [];
  readonly clients: FakeClient[] = [];

  client(name: string): FakeClient {
    const client = new FakeClient(this, name);
    this.clients.push(client);
    return client;
  }

  put(path: string, value: unknown, by: string): void {
    this.rows.set(path, value);
    this.changes.push({ path, value, by });
    for (const client of this.clients) client.hear(path);
  }

  /** The values a path has had, in order. */
  history(path: string): unknown[] {
    return this.changes.filter((change) => change.path === path).map((change) => change.value);
  }
}

type Operation = () => void;

/** One page's client: the parts of the SDK that presence.ts, config.ts, rejoin.ts and the handover call. */
export class FakeClient {
  readonly client: FirebaseClient;
  online = false;
  /** While true the server lets this client in no more: it is full, or the network is gone. */
  refused = false;
  /** goOffline() was the last word: no connection is opened. */
  private shut = false;
  /** Requests on their way, and those that wait for a connection. */
  private queue: Operation[] = [];
  private readonly armed = new Map<string, unknown>();
  private readonly listeners = new Set<{ readonly path: string; readonly cb: (snap: unknown) => void }>();

  constructor(private readonly server: FakeServer, readonly name: string) {
    this.client = { config: {}, app: {}, auth: {}, db: {}, sdk: { app: {}, auth: {}, database: this.database() } } as unknown as FirebaseClient;
  }

  /** The connection opens: what waited is sent, in order. */
  connect(): void {
    if (this.online || this.refused || this.shut) return;
    this.online = true;
    this.hear('.info/connected');
    const waited = this.queue.splice(0);
    for (const run of waited) this.send(run);
  }

  /** The connection closes: the server does what this client had armed. */
  close(): void {
    if (!this.online) return;
    this.online = false;
    this.hear('.info/connected');
    const armed = [...this.armed];
    this.armed.clear();
    for (const [path, value] of armed) this.server.put(path, value, `${this.name} lost`);
  }

  hear(path: string): void {
    for (const listener of [...this.listeners]) if (listener.path === path) listener.cb(snapshot(this.valueOf(path)));
  }

  /** What is armed for the end of this connection. */
  get armedPaths(): string[] {
    return [...this.armed.keys()];
  }

  private valueOf(path: string): unknown {
    if (path === '.info/connected') return this.online;
    return this.server.rows.get(path) ?? null;
  }

  /** Runs on the server after a moment if the connection is still there, else with the next one. */
  private send(run: Operation): void {
    if (!this.online) {
      this.queue.push(run);
      return;
    }
    setTimeout(() => (this.online ? run() : this.queue.push(run)), LAG_MS);
  }

  private ask<T>(run: () => T): Promise<T> {
    return new Promise((resolve) => this.send(() => resolve(run())));
  }

  private database() {
    type Ref = { path: string };
    const merge = (path: string, value: object) => ({ ...(this.server.rows.get(path) as object | undefined), ...value });
    return {
      ref: (_db: unknown, path: string): Ref => ({ path }),
      serverTimestamp: () => SERVER_TS,
      get: (ref: Ref) => this.ask(() => snapshot(this.valueOf(ref.path))),
      set: (ref: Ref, value: unknown) => this.ask(() => this.server.put(ref.path, value, this.name)),
      update: (ref: Ref, value: object) => this.ask(() => this.server.put(ref.path, merge(ref.path, value), this.name)),
      remove: (ref: Ref) => this.ask(() => this.server.put(ref.path, null, this.name)),
      onDisconnect: (ref: Ref) => ({
        set: (value: unknown) => this.ask(() => void this.armed.set(ref.path, value)),
        update: (value: object) => this.ask(() => void this.armed.set(ref.path, merge(ref.path, value))),
        cancel: () => this.ask(() => void this.armed.delete(ref.path)),
      }),
      onValue: (ref: Ref, cb: (snap: unknown) => void) => {
        const listener = { path: ref.path, cb };
        this.listeners.add(listener);
        setTimeout(() => this.listeners.has(listener) && cb(snapshot(this.valueOf(ref.path))), 1);
        return () => void this.listeners.delete(listener);
      },
      goOffline: () => {
        this.shut = true;
        this.close();
      },
      goOnline: () => {
        this.shut = false;
        setTimeout(() => this.connect(), LAG_MS);
      },
    };
  }
}
