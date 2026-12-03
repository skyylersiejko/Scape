// What makes the resilience watchers look again besides the session's own
// changes (CONTRACT.md §6.8, §6.9): the page becoming visible (background tabs
// throttle timers, so an armed claim may be overdue) and a new server-time
// offset (serverNow() jumps, so a deadline may be due sooner or later).
// Owner during Phase 0: `match-resilience`.
//
// Nothing here disconnects anything: a hidden tab stays connected (the
// session's connection hold keeps the match online).
import type { FirebaseClient } from '../../../net/firebase';

/** `document` in the browser; tests pass a stand-in. */
export interface VisibilitySource {
  addEventListener(type: 'visibilitychange', listener: () => void): void;
  removeEventListener(type: 'visibilitychange', listener: () => void): void;
}

/** Subscribes to server-clock offset changes; returns the unsubscribe function. */
export type ClockChanges = (listener: () => void) => () => void;

export interface TriggerOptions {
  /**
   * The session's Firebase client: the watchers re-arm whenever
   * `.info/serverTimeOffset` reports a new offset (on every connect).
   */
  readonly client?: FirebaseClient | null;
  /** A custom source of clock changes (tests). Overrides `client`; null for none. */
  readonly clockChanges?: ClockChanges | null;
  /** Where `visibilitychange` is heard: `document` by default, null for none. */
  readonly visibility?: VisibilitySource | null;
}

/** The page's document, where there is one. */
export function defaultVisibility(): VisibilitySource | null {
  return typeof document !== 'undefined' && document !== null ? document : null;
}

/**
 * Clock changes from `.info/serverTimeOffset` on `client`, through the SDK the
 * client carries (no static firebase import). The listener runs on the next
 * task, so net/serverTime's own listener on the same path has stored the new
 * offset by then and serverNow() already includes it.
 */
export function serverClockChanges(client: FirebaseClient): ClockChanges {
  return (listener) => {
    const db = client.sdk.database;
    let active = true;
    const off = db.onValue(db.ref(client.db, '.info/serverTimeOffset'), () => {
      if (!active) return;
      setTimeout(() => {
        if (active) listener();
      }, 0);
    });
    return () => {
      active = false;
      off();
    };
  };
}

/** Calls `listener` on visibility and clock changes; returns one function that removes both. */
export function watchTriggers(options: TriggerOptions, listener: () => void): () => void {
  const offs: Array<() => void> = [];
  const visibility = options.visibility === undefined ? defaultVisibility() : options.visibility;
  if (visibility) {
    const onVisibility = () => listener();
    visibility.addEventListener('visibilitychange', onVisibility);
    offs.push(() => visibility.removeEventListener('visibilitychange', onVisibility));
  }
  const clock = options.clockChanges !== undefined
    ? options.clockChanges
    : (options.client ? serverClockChanges(options.client) : null);
  if (clock) offs.push(clock(listener));
  return () => {
    for (const off of offs.splice(0)) {
      try {
        off();
      } catch {
        // already removed
      }
    }
  };
}
