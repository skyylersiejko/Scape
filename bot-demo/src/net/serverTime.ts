// Server clock for online play: Date.now() corrected by `.info/serverTimeOffset`.
//
// Deadlines and countdowns that the rules check against `now` must use serverNow(),
// never Date.now() alone. Until the first offset arrives the offset is 0, so
// serverNow() equals Date.now(); isServerTimeKnown() tells the two cases apart.

import type { FirebaseClient } from './firebase';

let offsetMs = 0;
let known = false;

/** Estimated server time in ms since the epoch. */
export function serverNow(): number {
  return Date.now() + offsetMs;
}

/** Last offset reported by the server (server time minus local time), in ms. */
export function serverTimeOffset(): number {
  return offsetMs;
}

/** True once the server has reported an offset in this page. */
export function isServerTimeKnown(): boolean {
  return known;
}

/**
 * Follows `.info/serverTimeOffset` on the client's database and feeds serverNow().
 * The SDK reports a new offset on every (re)connect. Returns a function that stops
 * listening; the last offset stays in use.
 */
export function watchServerTime(client: FirebaseClient): () => void {
  const { onValue, ref } = client.sdk.database;
  let active = true;
  const off = onValue(ref(client.db, '.info/serverTimeOffset'), (snap) => {
    if (!active) return;
    const value: unknown = snap.val();
    if (typeof value === 'number' && Number.isFinite(value)) {
      offsetMs = value;
      known = true;
    }
  });
  return () => {
    if (!active) return;
    active = false;
    off();
  };
}
