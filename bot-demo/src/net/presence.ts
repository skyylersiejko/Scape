// Global presence (D2 §2.2; contract.ts PresenceValue): presence/{uid} = { on, at, n, st }.
//
// While connected the row is { on: true, at: serverTimestamp(), n: name, st }. An
// onDisconnect handler, armed on the server before every online write and re-armed on
// every reconnect, merges { on: false, at: serverTimestamp() } when the connection
// drops, whether cleanly (goOffline, tab closed) or not, keeping n and st. Rows are
// never deleted. The API below says `name`; the stored field is `n`.
//
// Tabs of one browser share a uid. When one tab disconnects, its onDisconnect marks the
// shared row offline; any tab that is still connected sees that on its own row and
// writes it back online.
//
// The lobby reads who is online with the bounded query D2 allows:
// orderByChild('on').equalTo(true).limitToFirst(<= 200).

import type { DataSnapshot } from 'firebase/database';
import {
  LOBBY_QUERY_MAX,
  PRESENCE_ROOT,
  PRESENCE_STATUSES,
  isUid,
  presencePath,
  type PresenceStatus,
} from './contract';
import type { FirebaseClient } from './firebase';

/** contract.ts PRESENCE_ROOT. */
export const PRESENCE_PATH = PRESENCE_ROOT;
/** Upper bound for the online query: contract.ts LOBBY_QUERY_MAX, 200 (the rules allow no more). */
export const ONLINE_QUERY_LIMIT = LOBBY_QUERY_MAX;
/** Names longer than this are cut when read back. */
export const PRESENCE_NAME_MAX = 24;

// From contract.ts, re-exported for this module's importers:
// - PresenceStatus: where the player is: in the lobby, queued for a match, in a match,
//   or in a Willow game while still queued; PRESENCE_STATUSES lists them.
// - presencePath(uid): presence/{uid}. Throws on a malformed uid, so bad data cannot
//   address another node.
export { PRESENCE_STATUSES, presencePath, type PresenceStatus };

// ── Own presence ──────────────────────────────────────────────────────────────

export interface PresenceOptions {
  readonly uid: string;
  readonly name: string;
  /** Initial status; 'lobby' when omitted. */
  readonly status?: PresenceStatus;
  /** Called with write and listener errors; console.warn when omitted. */
  readonly onError?: (error: unknown) => void;
}

export interface PresenceHandle {
  readonly uid: string;
  /** The name in the row. Live: OwnPresence.setName changes it. */
  readonly name: string;
  /** Mirrors `.info/connected`. */
  isConnected(): boolean;
  getStatus(): PresenceStatus;
  /**
   * Sets `st`. Written at once when connected, otherwise on the next connect.
   * Resolves when the write is acknowledged, or straight away when offline.
   */
  setStatus(status: PresenceStatus): Promise<void>;
  /** Calls `listener` now and on every `.info/connected` change. Returns an unsubscribe. */
  onConnectionChange(listener: (connected: boolean) => void): () => void;
  /**
   * Stops listening. When connected it also cancels the onDisconnect handler and marks
   * the row offline itself. Leaving online play normally goes through the connection
   * hold in firebase.ts instead (goOffline fires onDisconnect).
   */
  stop(): Promise<void>;
}

/** The page's own presence, as startPresence returns it: its name can still change. */
export interface OwnPresence extends PresenceHandle {
  /**
   * Publishes another name: the username this player has just claimed, or the guest name
   * again when the account's profile is gone. The rules compare `n` with the profile as it
   * was before the write (CONTRACT.md §4.1), so claim the username first and call this
   * once that write is acknowledged. Written and resolved like setStatus.
   */
  setName(name: string): Promise<void>;
  /**
   * Stops like stop(), but leaves the row as it is: another tab of this browser goes on as the
   * same player and has announced them already (tabLock.ts). Resolves once the server has dropped
   * this connection's onDisconnect handler. Only then may the connection close, or the server
   * marks the player offline for everybody.
   */
  handOver(): Promise<void>;
}

const handles = new WeakMap<FirebaseClient, OwnPresence>();

/** The presence running on `client`; null before startPresence and after stop(). */
export function ownPresence(client: FirebaseClient): OwnPresence | null {
  return handles.get(client) ?? null;
}

/**
 * Starts publishing the player's presence on `client`. One handle per client: a second
 * call for the same uid returns the running handle (applying `status` if given).
 */
export function startPresence(client: FirebaseClient, options: PresenceOptions): OwnPresence {
  const running = handles.get(client);
  if (running) {
    if (running.uid !== options.uid) {
      throw new Error('presence is already running for another user on this client');
    }
    if (options.status) void running.setStatus(options.status);
    return running;
  }
  const handle = createPresence(client, options);
  handles.set(client, handle);
  return handle;
}

interface Run {
  readonly epoch: number;
  readonly done: Promise<void>;
  readonly settle: () => void;
}

function createPresence(client: FirebaseClient, options: PresenceOptions): OwnPresence {
  const db = client.sdk.database;
  const { uid } = options;
  const report = options.onError ?? ((error: unknown) => console.warn('[scape] presence:', error));
  const rowRef = db.ref(client.db, presencePath(uid));
  const onRef = db.ref(client.db, `${presencePath(uid)}/on`);

  let name = options.name;
  let status: PresenceStatus = options.status ?? 'lobby';
  let connected = false;
  let stopped = false;
  let announced = false;
  // Bumped on every connect. A request that was in flight when the connection dropped
  // may never be answered (the SDK drops its callback), so each connection gets a fresh
  // run instead of queueing behind the old one.
  let epoch = 0;
  let run: Run | null = null;
  let rerun = false;
  const connectionListeners = new Set<(connected: boolean) => void>();

  function announce(): Promise<void> {
    if (stopped || !connected) return Promise.resolve();
    if (run && run.epoch === epoch) {
      rerun = true;
      return run.done;
    }
    const myEpoch = epoch;
    let settle: () => void = () => {};
    const done = new Promise<void>((resolve) => { settle = resolve; });
    const current: Run = { epoch: myEpoch, done, settle };
    run = current;
    void (async () => {
      try {
        do {
          rerun = false;
          // Arm first: if the connection drops between the two writes the server
          // still marks the row offline.
          await db.onDisconnect(rowRef).update({ on: false, at: db.serverTimestamp() });
          if (stopped || myEpoch !== epoch) return;
          await db.set(rowRef, { on: true, at: db.serverTimestamp(), n: name, st: status });
          if (myEpoch === epoch) announced = true;
        } while (rerun && !stopped && connected && myEpoch === epoch);
      } catch (error) {
        if (!stopped) report(error);
      } finally {
        current.settle();
        if (run === current) run = null;
      }
    })();
    return done;
  }

  const offConnected = db.onValue(
    db.ref(client.db, '.info/connected'),
    (snap) => {
      const now = snap.val() === true;
      if (stopped || now === connected) return;
      connected = now;
      if (connected) {
        epoch += 1;
        rerun = false;
        // Release anyone waiting on the previous connection's run.
        run?.settle();
        run = null;
        void announce();
      }
      for (const listener of [...connectionListeners]) listener(connected);
    },
    (error) => report(error),
  );

  // Heal the shared row when another tab's onDisconnect marked it offline.
  const offOwnRow = db.onValue(
    onRef,
    (snap) => {
      if (stopped || !connected || !announced) return;
      if (snap.val() === false) void announce();
    },
    (error) => report(error),
  );

  const handle: OwnPresence = {
    uid,
    get name() { return name; },
    isConnected: () => connected,
    getStatus: () => status,
    setStatus(next: PresenceStatus): Promise<void> {
      status = next;
      return announce();
    },
    setName(next: string): Promise<void> {
      name = next;
      return announce();
    },
    onConnectionChange(listener: (connected: boolean) => void): () => void {
      connectionListeners.add(listener);
      listener(connected);
      return () => { connectionListeners.delete(listener); };
    },
    async stop(): Promise<void> {
      if (stopped) return;
      stopped = true;
      offConnected();
      offOwnRow();
      run?.settle();
      run = null;
      connectionListeners.clear();
      if (handles.get(client) === handle) handles.delete(client);
      if (!connected) return;
      try {
        await db.onDisconnect(rowRef).cancel();
        await db.update(rowRef, { on: false, at: db.serverTimestamp() });
      } catch (error) {
        report(error);
      }
    },
    async handOver(): Promise<void> {
      if (stopped || !connected) return handle.stop(); // nothing is armed, and stop() writes nothing
      stopped = true;
      offConnected();
      offOwnRow();
      run?.settle();
      run = null;
      connectionListeners.clear();
      if (handles.get(client) === handle) handles.delete(client);
      try {
        await db.onDisconnect(rowRef).cancel();
      } catch (error) {
        report(error);
      }
    },
  };
  return handle;
}

// ── Who is online ─────────────────────────────────────────────────────────────

export interface OnlineUser {
  readonly uid: string;
  readonly name: string;
  /** null when the row has no recognised status. */
  readonly st: PresenceStatus | null;
  /** Server time of the row's last online write; null if missing. */
  readonly at: number | null;
}

export interface OnlineSnapshot {
  /** Players with on === true, at most `limit`. */
  readonly count: number;
  /** In query order (by uid). Names are untrusted text: render with textContent. */
  readonly users: readonly OnlineUser[];
  /** True when the query hit its limit, so more players may be online. */
  readonly capped: boolean;
  readonly limit: number;
}

export interface SubscribeOnlineOptions {
  /** Query limit, 1-200 (default 200). */
  readonly limit?: number;
  readonly onError?: (error: Error) => void;
}

/**
 * Live list and count of online players. Calls `listener` with a fresh snapshot on
 * every change. Returns a function that removes the listener (safe to call twice).
 */
export function subscribeOnline(
  client: FirebaseClient,
  listener: (snapshot: OnlineSnapshot) => void,
  options: SubscribeOnlineOptions = {},
): () => void {
  const db = client.sdk.database;
  const limit = clampLimit(options.limit);
  const onlineQuery = db.query(
    db.ref(client.db, PRESENCE_PATH),
    db.orderByChild('on'),
    db.equalTo(true),
    db.limitToFirst(limit),
  );
  let active = true;
  const off = db.onValue(
    onlineQuery,
    (snap) => {
      if (active) listener(readOnlineSnapshot(snap, limit));
    },
    (error) => {
      if (active) options.onError?.(error);
    },
  );
  return () => {
    if (!active) return;
    active = false;
    off();
  };
}

export function clampLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return ONLINE_QUERY_LIMIT;
  return Math.min(ONLINE_QUERY_LIMIT, Math.max(1, Math.floor(limit)));
}

function readOnlineSnapshot(snap: DataSnapshot, limit: number): OnlineSnapshot {
  const rows: Array<readonly [string, unknown]> = [];
  snap.forEach((child) => {
    if (child.key !== null) rows.push([child.key, child.val()]);
  });
  return parseOnlineRows(rows, limit);
}

/** Builds a snapshot from raw [uid, row] pairs, ignoring malformed rows. */
export function parseOnlineRows(rows: ReadonlyArray<readonly [string, unknown]>, limit: number): OnlineSnapshot {
  const users: OnlineUser[] = [];
  for (const [uid, row] of rows) {
    if (!isUid(uid) || !isRecord(row) || row.on !== true) continue;
    users.push({
      uid,
      name: cleanName(row.n),
      st: isPresenceStatus(row.st) ? row.st : null,
      at: typeof row.at === 'number' && Number.isFinite(row.at) ? row.at : null,
    });
  }
  return { count: users.length, users, capped: rows.length >= limit, limit };
}

export function isPresenceStatus(value: unknown): value is PresenceStatus {
  return typeof value === 'string' && (PRESENCE_STATUSES as readonly string[]).includes(value);
}

function cleanName(value: unknown): string {
  if (typeof value !== 'string') return 'Guest';
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, PRESENCE_NAME_MAX);
  return cleaned === '' ? 'Guest' : cleaned;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
