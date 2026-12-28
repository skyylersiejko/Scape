// The presence sweep, beside the prune: lobby presence rows that have said "online" for too long.
//
// A row says online until its onDisconnect handler sets it offline. A script can write its row
// online without arming one and leave, and the row stays online for good: only its owner may
// write it, and the rules never delete a row (CONTRACT.md §4.1). Such rows fill every player's
// list of who is online, and make the number of players online too high. The sweep sets
// {on: false, at} on each online row whose `at` is older than 12 hours, or than the hours it is
// given, as the owner, and touches nothing else: never the name `n`, never the status `st`.
//
// An honest client writes `at` whenever it goes online or changes its status, so its row is that
// old only after 12 hours connected without a change, and a client that is connected turns its own
// row back on a gap after it reads it offline (src/net/presence.ts, the self-heal). The sweep
// therefore doesn't read a row again before it writes: a player who wrote in between shows as
// offline for about 2 seconds.
import { isUid } from '../../../src/net/contract.ts';

export const HOUR_MS = 3_600_000;
/** A row that has said online for this long, without being written, is set offline. */
export const SWEEP_HOURS = 12;
/** Rows set offline in one update. */
const BATCH = 100;
/** The server's time, in a REST write. */
const SERVER_TIME = Object.freeze({ '.sv': 'timestamp' });

const obj = (x) => (x !== null && typeof x === 'object' && !Array.isArray(x) ? x : null);

/**
 * Whether the sweep sets this row offline: it says online, and its `at` is `maxAgeMs` old or more.
 * An online row without a usable time can't be anybody's honest row (the rules stamp every
 * write), so it counts as old.
 * @param {unknown} row presence/{uid} as stored
 * @param {number} now ms
 * @param {number} maxAgeMs
 */
export function isStale(row, now, maxAgeMs) {
  const r = obj(row);
  if (!r || r.on !== true) return false;
  return !(typeof r.at === 'number' && Number.isFinite(r.at)) || now - r.at >= maxAgeMs;
}

/**
 * The update that sets these rows offline: `on` false and `at` the server's time, nothing else.
 * @param {string[]} uids
 */
export function offlineUpdate(uids) {
  const out = {};
  for (const uid of uids) {
    if (!isUid(uid)) throw new Error(`sweep: not a player id: ${JSON.stringify(uid)}`);
    out[`presence/${uid}/on`] = false;
    out[`presence/${uid}/at`] = SERVER_TIME;
  }
  return out;
}

/**
 * @typedef {object} SweepOptions
 * @property {boolean} [apply] Write. Without it nothing is written: the run only counts.
 * @property {number} [hours] Instead of SWEEP_HOURS; 0 takes every row that says online.
 * @property {number} [now] The time to judge ages by (ms); default Date.now().
 * @property {() => boolean} [shouldStop] Asked before every update: true stops the run there.
 * @property {(event: SweepEvent) => void} [report] Hears each row that is set offline, or would be.
 */

/**
 * @typedef {object} SweepEvent
 * @property {'would' | 'swept'} kind would: goes offline with --apply; swept: set offline.
 * @property {string} uid
 * @property {number | null} age Ms since the row's `at`, null without one.
 */

/**
 * @typedef {object} SweepSummary
 * @property {number} online rows that say online
 * @property {number} stale those whose `at` is that old or more
 * @property {number} oldest the oldest of their ages (ms)
 * @property {number} swept rows set offline
 * @property {'stopped' | null} stoppedBy
 */

/**
 * Reads the rows that say online, in one query, and sets the old ones offline when `apply`.
 * @param {import('./db.mjs').Database} db
 * @param {SweepOptions} [options]
 * @returns {Promise<SweepSummary>}
 */
export async function sweep(db, options = {}) {
  const now = options.now ?? Date.now();
  const maxAgeMs = (options.hours ?? SWEEP_HOURS) * HOUR_MS;
  const report = options.report ?? (() => {});
  const shouldStop = options.shouldStop ?? (() => false);
  /** @type {SweepSummary} */
  const s = { online: 0, stale: 0, oldest: 0, swept: 0, stoppedBy: null };

  // The query the lobby's list uses (presence has its index on `on`), without its limit.
  const rows = obj(await db.get('presence', { query: { orderBy: '"on"', equalTo: 'true' } })) ?? {};
  const stale = [];
  for (const uid of Object.keys(rows).sort()) {
    const row = obj(rows[uid]);
    if (!isUid(uid) || !row || row.on !== true) continue;
    s.online += 1;
    if (!isStale(row, now, maxAgeMs)) continue;
    const age = typeof row.at === 'number' && Number.isFinite(row.at) ? now - row.at : null;
    s.stale += 1;
    s.oldest = Math.max(s.oldest, age ?? 0);
    stale.push({ uid, age });
    if (!options.apply) report({ kind: 'would', uid, age });
  }
  if (!options.apply) return s;

  for (let i = 0; i < stale.length; i += BATCH) {
    if (shouldStop()) {
      s.stoppedBy = 'stopped';
      break;
    }
    const batch = stale.slice(i, i + BATCH);
    await db.update(offlineUpdate(batch.map((x) => x.uid)));
    s.swept += batch.length;
    for (const x of batch) report({ kind: 'swept', uid: x.uid, age: x.age });
  }
  return s;
}
