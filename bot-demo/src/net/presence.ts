// Global presence (D2 §2.2; contract.ts PresenceValue): presence/{uid} = { on, at, n, st, i? }.
//
// While connected the row is { on: true, at: serverTimestamp(), n: name, st, i: picture }. An
// onDisconnect handler, armed on the server once per connection before its first online
// write, merges { on: false, at: serverTimestamp() } when the connection drops, whether
// cleanly (goOffline, tab closed) or not, keeping the rest. Rows are never deleted. The API
// below says `name` and `picture`; the stored fields are `n` and `i`.
//
// The rules refuse a write that leaves the row online sooner than PRESENCE_GAP_MS after
// the row's last `at` (review quota Q1): each such write reaches everybody who has the
// list on screen. So the page writes at most once a gap: status, name and picture changes made
// meanwhile go out together, in one write, once it has passed. The row may be younger than a
// gap when a connection starts (the page before a reload just left it), so each connection
// reads its `at` first. A write or an arm that is refused all the same (another tab, device
// or connection wrote the row in the meantime) is tried again a gap later.
//
// Tabs of one browser share a uid. When one tab disconnects, its onDisconnect marks the
// shared row offline; any tab that is still connected sees that on its own row and
// writes it back online. A tab that another one has taken over from writes it no more
// (quiet), and leaves without a word once that one has arrived (handOver; tabLock.ts).
//
// The lobby reads who is online with the bounded query D2 allows:
// orderByChild('on').equalTo(true).limitToFirst(<= 200).

import type { DataSnapshot } from 'firebase/database';
import {
  LOBBY_QUERY_MAX,
  PRESENCE_ROOT,
  PRESENCE_STATUSES,
  isPicture,
  isUid,
  presencePath,
  type PresenceStatus,
} from './contract';
import type { FirebaseClient } from './firebase';
import { serverNow } from './serverTime';

/** contract.ts PRESENCE_ROOT. */
export const PRESENCE_PATH = PRESENCE_ROOT;
/** Upper bound for the online query: contract.ts LOBBY_QUERY_MAX, 200 (the rules allow no more). */
export const ONLINE_QUERY_LIMIT = LOBBY_QUERY_MAX;
/** Names longer than this are cut when read back. */
export const PRESENCE_NAME_MAX = 24;
/**
 * The shortest time between two writes that leave the row online: the rules' PRESENCE_GAP_MS
 * (tools/rules/lib/lobby.mjs; a test keeps the two equal). Counted on this page's clock from
 * the answer to its last write, which the server sent after it had stamped `at`.
 */
export const PRESENCE_GAP_MS = 2_000;
/** Added to every wait for the gap, against timers that fire a little early. */
const GAP_MARGIN_MS = 100;
/** Tries of a refused arm or online write, one gap apart, before the refusal is reported. */
export const PRESENCE_REFUSED_TRIES = 3;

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
  /** The picture that the player chose (contract.ts PICTURE_RE); none when omitted. */
  readonly picture?: string | null;
  /** Initial status; 'lobby' when omitted. */
  readonly status?: PresenceStatus;
  /** Called with write and listener errors; console.warn when omitted. */
  readonly onError?: (error: unknown) => void;
}

export interface PresenceHandle {
  readonly uid: string;
  /** The name in the row. Live: OwnPresence.setName changes it. */
  readonly name: string;
  /** The picture in the row, null when none was chosen. Live: OwnPresence.setPicture changes it. */
  readonly picture: string | null;
  /** Mirrors `.info/connected`. */
  isConnected(): boolean;
  getStatus(): PresenceStatus;
  /**
   * Sets `st`. Written at once when connected and the last write is PRESENCE_GAP_MS old,
   * once it is otherwise, and on the next connect when offline. Resolves when the write is
   * acknowledged, or as soon as it has to wait (for the gap, a running write or a connection).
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

/** The page's own presence, as startPresence returns it: its name and picture can still change. */
export interface OwnPresence extends PresenceHandle {
  /**
   * Publishes another name: the username this player has just claimed, or the guest name
   * again when the account's profile is gone. The rules compare `n` with the profile as it
   * was before the write (CONTRACT.md §4.1), so claim the username first and call this
   * once that write is acknowledged. Written and resolved like setStatus.
   */
  setName(name: string): Promise<void>;
  /** Publishes another picture, or none. Written and resolved like setStatus. */
  setPicture(picture: string | null): Promise<void>;
  /**
   * Another tab of this browser goes on as the same player (tabLock.ts): this page writes no more
   * online rows. Not for a status, a name or a picture, which resolve at once from now on, not after a
   * reconnect, and not when the row is marked offline. Its onDisconnect handler stays armed, so if
   * the other tab never arrives, the end of this connection still marks the player offline.
   * handOver() and stop() work as before.
   */
  quiet(): void;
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
  /** Its first online write went out: a change made from now on needs another one. */
  sent: boolean;
}

function createPresence(client: FirebaseClient, options: PresenceOptions): OwnPresence {
  const db = client.sdk.database;
  const { uid } = options;
  const report = options.onError ?? ((error: unknown) => console.warn('[scape] presence:', error));
  const rowRef = db.ref(client.db, presencePath(uid));
  const onRef = db.ref(client.db, `${presencePath(uid)}/on`);
  const atRef = db.ref(client.db, `${presencePath(uid)}/at`);

  let name = options.name;
  let picture = options.picture ?? null;
  let status: PresenceStatus = options.status ?? 'lobby';
  let connected = false;
  let stopped = false;
  /** Another tab goes on as this player: no more online rows from here (quiet). */
  let quieted = false;
  let announced = false;
  // Bumped on every connect. A request that was in flight when the connection dropped
  // may never be answered (the SDK drops its callback), so each connection gets a fresh
  // run instead of queueing behind the old one.
  let epoch = 0;
  let run: Run | null = null;
  /** Something changed after the run's last write went out: the run writes again. */
  let rerun = false;
  /** The connection whose onDisconnect is armed (epochs start at 1). */
  let armed = 0;
  /** This page's time from which the next online write may go: a gap after the last `at` it knows of. */
  let nextWriteAt = 0;
  /** Ends the current wait for the gap at once (stop, hand-over, a connection change). */
  let endWait: (() => void) | null = null;
  const connectionListeners = new Set<(connected: boolean) => void>();

  const gapFromNow = (): void => {
    nextWriteAt = Math.max(nextWriteAt, Date.now() + PRESENCE_GAP_MS + GAP_MARGIN_MS);
  };
  const mustWait = (): boolean => Date.now() < nextWriteAt;
  const over = (myEpoch: number): boolean => stopped || quieted || !connected || myEpoch !== epoch;

  /** Waits until the next online write may go; ends early when the run is over. */
  async function waitForGap(myEpoch: number): Promise<void> {
    while (mustWait() && !over(myEpoch)) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(finish, nextWriteAt - Date.now());
        function finish(): void {
          clearTimeout(timer);
          if (endWait === finish) endWait = null;
          resolve();
        }
        endWait = finish;
      });
    }
  }

  /**
   * One write of the run. A refusal may be the gap, when somebody else wrote the row just
   * before (another tab, device or connection of this player), so it is tried again a gap
   * later, PRESENCE_REFUSED_TRIES times in all. False when the run is over.
   */
  async function write(myEpoch: number, send: () => Promise<void>): Promise<boolean> {
    for (let tries = 1; ; tries += 1) {
      try {
        await send();
        return !over(myEpoch);
      } catch (error) {
        if (over(myEpoch)) return false;
        if (tries >= PRESENCE_REFUSED_TRIES || !isPermissionDenied(error)) throw error;
      }
      if (run?.epoch === myEpoch) run.settle(); // nobody is held up by the gap
      gapFromNow();
      await waitForGap(myEpoch);
      if (over(myEpoch)) return false;
    }
  }

  /**
   * A new connection doesn't know when the row was last written: the page before a reload, or
   * the tab that handed over, may have done it a moment ago. Reads `at`, so the first write waits
   * for the rest of that gap instead of being refused. Never longer than a gap, whatever the clocks say.
   */
  async function learnGap(): Promise<void> {
    let at: unknown;
    try {
      at = (await db.get(atRef)).val();
    } catch {
      return; // the write finds out
    }
    if (typeof at !== 'number') return; // no row yet
    const left = Math.min(at + PRESENCE_GAP_MS - serverNow(), PRESENCE_GAP_MS);
    if (left > 0) nextWriteAt = Math.max(nextWriteAt, Date.now() + left + GAP_MARGIN_MS);
  }

  // Checked child by child, the armed update's `at` leaves an online row online, so the gap
  // applies to it too.
  const arm = (): Promise<void> => db.onDisconnect(rowRef).update({ on: false, at: db.serverTimestamp() });
  const sendRow = async (): Promise<void> => {
    rerun = false; // this write carries every change made so far
    await db.set(rowRef, { on: true, at: db.serverTimestamp(), n: name, st: status, ...(picture === null ? {} : { i: picture }) });
    announced = true;
    gapFromNow();
  };

  function announce(): Promise<void> {
    if (stopped || quieted || !connected) return Promise.resolve();
    if (run && run.epoch === epoch) {
      rerun = true; // the run writes it: with its first write, or else a gap after its last
      return run.sent ? Promise.resolve() : run.done;
    }
    const myEpoch = epoch;
    let settle: () => void = () => {};
    const done = new Promise<void>((resolve) => { settle = resolve; });
    const current: Run = { epoch: myEpoch, done, settle, sent: false };
    run = current;
    void (async () => {
      try {
        do {
          if (armed !== myEpoch) await learnGap();
          if (mustWait()) current.settle(); // nobody is held up by the gap
          await waitForGap(myEpoch);
          if (over(myEpoch)) return;
          // Arm first, once per connection: should the connection drop between the two
          // writes, the server still marks the row offline.
          if (armed !== myEpoch) {
            if (!(await write(myEpoch, arm))) return;
            armed = myEpoch;
          }
          current.sent = true;
          if (!(await write(myEpoch, sendRow))) return;
        } while (rerun && !over(myEpoch));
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
      endWait?.(); // a run waiting for the gap belonged to the connection that ended
      // The server marks the row offline about now, and may move `at` with it.
      if (!connected) gapFromNow();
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

  // Heal the shared row when another tab's onDisconnect marked it offline. That write may
  // have moved `at` to now, so the row goes back online a gap after the news of it.
  const offOwnRow = db.onValue(
    onRef,
    (snap) => {
      if (stopped || !connected || !announced || snap.val() !== false) return;
      gapFromNow();
      if (run && run.epoch === epoch) return; // the running run's next write puts it back
      void announce();
    },
    (error) => report(error),
  );

  /** Drops the run under way: nothing it has not sent yet is written, and nobody waits for it. */
  function dropRun(): void {
    endWait?.();
    run?.settle();
    run = null;
  }

  /** What stop() and handOver() share: no more writes, listeners or waits. */
  function halt(): void {
    stopped = true;
    dropRun();
    offConnected();
    offOwnRow();
    connectionListeners.clear();
    if (handles.get(client) === handle) handles.delete(client);
  }

  const handle: OwnPresence = {
    uid,
    get name() { return name; },
    get picture() { return picture; },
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
    setPicture(next: string | null): Promise<void> {
      picture = next;
      return announce();
    },
    onConnectionChange(listener: (connected: boolean) => void): () => void {
      connectionListeners.add(listener);
      listener(connected);
      return () => { connectionListeners.delete(listener); };
    },
    async stop(): Promise<void> {
      if (stopped) return;
      halt();
      if (!connected) return;
      try {
        await db.onDisconnect(rowRef).cancel();
        // Offline: the gap does not apply.
        await db.update(rowRef, { on: false, at: db.serverTimestamp() });
      } catch (error) {
        report(error);
      }
    },
    quiet(): void {
      quieted = true;
      dropRun();
    },
    async handOver(): Promise<void> {
      if (stopped || !connected) return handle.stop(); // nothing is armed, and stop() writes nothing
      halt();
      try {
        await db.onDisconnect(rowRef).cancel();
      } catch (error) {
        report(error);
      }
    },
  };
  return handle;
}

/** A refusal by the rules: the SDK's PERMISSION_DENIED (matchmaking.ts has the same test). */
function isPermissionDenied(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const { code, message } = error as { code?: unknown; message?: unknown };
  if (typeof code === 'string' && code.toUpperCase() === 'PERMISSION_DENIED') return true;
  return typeof message === 'string' && /permission[_ ]denied/i.test(message);
}

// ── Who is online ─────────────────────────────────────────────────────────────

export interface OnlineUser {
  readonly uid: string;
  readonly name: string;
  /** null when the row has no recognised status. */
  readonly st: PresenceStatus | null;
  /** The picture that the player chose, or null. */
  readonly picture: string | null;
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
      picture: isPicture(row.i) ? row.i : null,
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
