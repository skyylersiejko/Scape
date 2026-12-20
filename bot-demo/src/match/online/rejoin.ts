// Reload and rejoin (CONTRACT.md §6.10, §6.11, §4.3).
// Owner during Phase 0: `match-resilience`.
//
// active/{me} names the player's match from the pairing until a result exists
// (each client deletes its own once it has seen a claim, a void or a dispute).
// While it is set the player cannot queue (the queue rule requires no active
// match), so the lobby offers "Return to match" instead of Play Online.
//
// Resuming is OnlineMatchSession.start(): it continues from whatever stage the
// match is in (the handshake with the stored secret, a replay of the log, or a
// result to confirm, after which it clears the lock and ends). This module only
// finds the mid. It also deletes a lock whose match no longer exists (§4.3: its
// owner may, once matches/{mid}/meta is gone), the one write it makes; the
// lobby's watcher also deletes one whose match is void (§4.3 again: there is
// nothing left to play or to confirm).
//
// A match that no longer exists cannot be read: the read rule on matches/{mid}
// needs the meta to name the reader. The pairing made the lock's owner a player
// of that match, so a refused read of the meta means the meta is gone. The
// delete's own rule decides in the end: it is refused while the meta exists.
import type { Uid } from '../../game/actions/types';
import type { FirebaseClient } from '../../net/firebase';
import { activePath, isMatchId, metaPath, voidPath, type MatchId } from '../../net/contract';
import { isPermissionDenied } from './session';
import { browserStore, forgetSecret, type KeyValueStore } from './storage';

/** Who is asking: integrate's OnlineContext has both. */
export interface RejoinContext {
  readonly client: FirebaseClient;
  /** The signed-in player (auth.uid). */
  readonly uid: Uid;
}

/** The match to resume. */
export interface ActiveMatch {
  readonly mid: MatchId;
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** True when matches/{mid}/meta can be read; false when it is gone (or the read is refused). */
async function matchExists(ctx: RejoinContext, mid: MatchId): Promise<boolean> {
  const db = ctx.client.sdk.database;
  try {
    const snap = await db.get(db.ref(ctx.client.db, metaPath(mid)));
    return snap.val() !== null;
  } catch (e) {
    if (isPermissionDenied(e)) return false;
    throw e;
  }
}

/** Deletes active/{me}. False when the rules refuse it (the match still exists). */
async function clearLock(ctx: RejoinContext): Promise<boolean> {
  const db = ctx.client.sdk.database;
  try {
    await db.remove(db.ref(ctx.client.db, activePath(ctx.uid)));
    return true;
  } catch (e) {
    if (isPermissionDenied(e)) return false;
    throw e;
  }
}

/**
 * What a lock to `mid` comes to: `mid` while its match exists (live or ended:
 * the session settles an ended one), null once a lock to a match that is gone
 * has been deleted.
 */
async function settleLock(ctx: RejoinContext, mid: MatchId): Promise<MatchId | null> {
  if (await matchExists(ctx, mid)) return mid;
  return (await clearLock(ctx)) ? null : mid;
}

/**
 * Reads active/{me} once (§6.10 step 1) and returns the match to resume, or
 * null when there is none. A lock whose match is gone is deleted (§4.3) and
 * counts as none. A lock to a match with a result is returned too: the
 * session shows that result, confirms it if it should, and clears the lock.
 * Rejects on network errors.
 */
export async function readActiveMatch(ctx: RejoinContext): Promise<MatchId | null> {
  const db = ctx.client.sdk.database;
  const v: unknown = (await db.get(db.ref(ctx.client.db, activePath(ctx.uid)))).val();
  if (!isMatchId(v)) return null;
  return settleLock(ctx, v);
}

export interface WatchActiveOptions {
  /** Read or delete errors (the listener then gets the mid as read). */
  readonly onError?: (error: unknown) => void;
  /** Where this browser keeps match secrets (storage.ts); browserStore() when omitted. */
  readonly store?: KeyValueStore | null;
}

/**
 * For the lobby: calls `listener` with the player's match (or null) once
 * active/{me} has been read, and again whenever it changes, after the same
 * check as readActiveMatch(): a lock whose match is gone is deleted and
 * reported as null. While it reports a mid, offer "Return to match" instead of
 * Play Online. Reports only changes. Returns the unsubscribe function.
 *
 * A void match has nothing left to play or to confirm, and only the player's
 * own pages delete their lock (the opponent's session deletes its own). So it
 * also follows the void of the match it reports: once there is one, it deletes
 * the lock and then forgets that match's secret, as the match screen would have,
 * and reports null. A match that is void when it is read is not reported.
 */
export function watchActiveMatch(
  ctx: RejoinContext,
  listener: (mid: MatchId | null) => void,
  options: WatchActiveOptions = {},
): () => void {
  const db = ctx.client.sdk.database;
  const store = options.store === undefined ? browserStore() : options.store;
  let active = true;
  let reported: MatchId | null | undefined;
  let check = 0;
  /** Stops the listener on the void of the match that the lock names. */
  let offVoid: (() => void) | null = null;
  const report = (mid: MatchId | null) => {
    if (!active || mid === reported) return;
    reported = mid;
    listener(mid);
  };
  const stopVoid = () => {
    offVoid?.();
    offVoid = null;
  };
  /** Reports `mid` while its match has no void; deletes the lock once it has one. */
  const followVoid = (mid: MatchId, token: number) => {
    const current = () => active && token === check;
    const failed = (e: unknown) => {
      if (!current()) return;
      options.onError?.(e);
      report(mid);
    };
    offVoid = db.onValue(
      db.ref(ctx.client.db, voidPath(mid)),
      (snap) => {
        if (!current()) return;
        if (snap.val() === null) {
          report(mid);
          return;
        }
        // The lock's listener then reports null. The secret goes only once the server has let the lock
        // go: a void that this page wrote itself is heard before it is accepted, and can still be
        // refused (session.ts settle()). A refused delete leaves the match and its secret to its screen.
        clearLock(ctx).then((cleared) => {
          if (cleared) forgetSecret(store, mid);
          else if (current()) report(mid);
        }, failed);
      },
      failed,
    );
  };
  const off = db.onValue(
    db.ref(ctx.client.db, activePath(ctx.uid)),
    (snap) => {
      const v: unknown = snap.val();
      const token = ++check;
      stopVoid();
      if (!isMatchId(v)) {
        report(null);
        return;
      }
      settleLock(ctx, v).then(
        (mid) => {
          if (!active || token !== check) return;
          if (mid === null) report(null);
          else followVoid(mid, token);
        },
        (e: unknown) => {
          if (!active || token !== check) return;
          options.onError?.(e);
          report(v);
          followVoid(v, token);
        },
      );
    },
    (e: Error) => {
      if (active) options.onError?.(e);
    },
  );
  return () => {
    if (!active) return;
    active = false;
    off();
    stopVoid();
  };
}

export interface ResumeOptions {
  readonly logger?: Pick<Console, 'warn'>;
}

/**
 * After sign-in (§6.10 step 1): the match to mount instead of the lobby, or
 * null for the lobby. Never rejects: when active/{me} cannot be read it logs
 * and returns null, and the lobby's watchActiveMatch() offers the match once it
 * can be read.
 *
 * Mount the match route for the mid: its OnlineMatchSession's start() is the
 * resume (§6.10 steps 2-3), with attachResilience() on the session.
 */
export async function resumeActiveMatch(ctx: RejoinContext, options: ResumeOptions = {}): Promise<ActiveMatch | null> {
  try {
    const mid = await readActiveMatch(ctx);
    return mid === null ? null : { mid };
  } catch (e) {
    (options.logger ?? console).warn('[scape] could not read your active match:', errorText(e));
    return null;
  }
}
