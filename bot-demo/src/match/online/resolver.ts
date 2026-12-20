// A ranked result that was left open comes home (CONTRACT.md §6.12). From the first
// online start on, the page follows its rk/pend/{me} lock and the match that it names:
// whatever state that match is in, this player's part of it gets done, without a match
// screen. The writes themselves are ranked.ts's, which a match's session makes too.
//
// Firebase is reached only through client.sdk (no static firebase imports).
import { errorText, isPermissionDenied } from '../../net/answers';
import {
  LIMITS, finalAt, isMatchId, isRankedMeta, isSettled, matchOutcome, metaPath, resultPath, rkPendPath,
  type Limits, type MatchId, type MatchMeta, type MatchResult,
} from '../../net/contract';
import type { FirebaseClient } from '../../net/firebase';
import { metaOf } from '../../net/matchRows';
import { isObject } from '../../net/rows';
import {
  NOT_FINAL_AGAIN_MS, applyRanked, clearPending, onRankedActivity, rankedActivity, settingsOf,
  type ApplyAnswer, type RankedOptions, type RankedSettings,
} from './ranked';
import { applyDueAt } from './result';
import { OnlineMatchSession } from './session';
import { isMatchOpen, onMatchSessions } from './openSessions';
import { DEADLINE_MARGIN_MS } from './times';

/** How long the resolver leaves an opponent's claim to a match screen that may be opening, before it checks it itself. */
export const PENDING_CHECK_AFTER_MS = 3_000;
/** After a delete of the lock that failed, the soonest the resolver tries again (with the match unchanged). */
export const CLEAR_AGAIN_MS = 5_000;

/** What resolvePending() is doing about the match in rk/pend/{me}. */
export type PendingState =
  /** Not read yet. */
  | { readonly kind: 'starting' }
  /** No lock: every ranked match of this player is settled. */
  | { readonly kind: 'idle' }
  /** Reading the match the lock names. */
  | { readonly kind: 'reading'; readonly mid: MatchId }
  /** No result yet: it is the match of active/{me}, which the screen resumes (§6.10). */
  | { readonly kind: 'playing'; readonly mid: MatchId }
  /**
   * Our own claim while it can still be disputed, or a final one that the other player applies
   * first: applied here when the opponent's ok is in, or at `until` (server time).
   */
  | { readonly kind: 'waiting'; readonly mid: MatchId; readonly until: number }
  /** The opponent's claim, not final: a session replays it, then confirms (with the apply) or disputes. */
  | { readonly kind: 'checking'; readonly mid: MatchId }
  /** Final: applying. */
  | { readonly kind: 'applying'; readonly mid: MatchId }
  /** Applied, void, disputed or gone: deleting the lock. */
  | { readonly kind: 'clearing'; readonly mid: MatchId }
  /** Every attempt failed: the next start tries again. */
  | { readonly kind: 'later'; readonly mid: MatchId }
  /** stop() was called. */
  | { readonly kind: 'stopped' };

export interface PendingOptions extends RankedOptions {
  /** The match timers and windows, for the session that checks an opponent's claim; LIMITS unless given. */
  readonly limits?: Limits;
  /** How long an opponent's claim is left to a match screen that may be opening; PENDING_CHECK_AFTER_MS unless given. */
  readonly checkAfterMs?: number;
  /**
   * Opens the session that replays an opponent's claim and confirms or disputes it.
   * Defaults to a headless OnlineMatchSession: no match presence, no lobby status.
   */
  readonly openCheck?: (mid: MatchId) => { dispose(): unknown };
}

export interface PendingResolver {
  readonly state: PendingState;
  /** Calls `listener` with every new state. Returns the function that stops it. */
  subscribe(listener: (state: PendingState) => void): () => void;
  /** Stops following the lock, and closes a session it opened. */
  stop(): void;
}

/**
 * Brings home the match in rk/pend/{me} (§6.12): start it at the first online
 * mount and stop it when the page goes. It follows the lock and that match's
 * result for as long as the page lives, so a claimer who left the match
 * screen still applies at the end of the window:
 *
 * | The match has                              | It                                           |
 * |--------------------------------------------|----------------------------------------------|
 * | applied, a void or a dispute, or no meta   | deletes the lock                             |
 * | a final claim                              | applies it when it is our turn (applyDueAt()) |
 * | the opponent's claim, not final            | replays it in a session, which confirms or disputes; even when active/{me} is gone |
 * | our own claim, not final                   | waits for the ok or finalAt(claim), then applies |
 * | no claim                                   | nothing: the screen resumes it (§6.10)       |
 *
 * While a match screen of this page has the match open, that screen's session checks and
 * applies it, and the resolver waits for it to close.
 */
export function resolvePending(client: FirebaseClient, options: PendingOptions = {}): PendingResolver {
  const settings = settingsOf(client, options);
  if (!settings) {
    // Nobody signed in: there is no lock to read.
    const idle: PendingState = { kind: 'idle' };
    return { state: idle, subscribe: () => () => {}, stop: () => {} };
  }
  const o: RankedSettings = settings;
  const limits = options.limits ?? LIMITS;
  const checkAfterMs = options.checkAfterMs ?? PENDING_CHECK_AFTER_MS;
  const listeners = new Set<(state: PendingState) => void>();
  let state: PendingState = { kind: 'starting' };
  let stopped = false;
  const me = o.uid;
  const db = client.sdk.database;
  const openCheck = options.openCheck ?? ((mid: MatchId) => {
    const session = new OnlineMatchSession({
      client, mid, uid: me, presence: null, serverNow: o.now, limits, logger: o.log, headless: true,
      ...(options.retain ? { retain: options.retain } : {}),
    });
    void session.start();
    return session;
  });

  /** The lock: undefined until read. */
  let pend: MatchId | null | undefined;
  /** Its match: undefined until read, null when gone. */
  let meta: MatchMeta | null | undefined;
  /** Its result: undefined until the listener's first value. */
  let result: MatchResult | null | undefined;
  let offResult: (() => void) | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let check: { readonly mid: MatchId; readonly handle: { dispose(): unknown } } | null = null;
  /** Since when an opponent's claim of this match waits for a check. */
  const checkSince = new Map<MatchId, number>();
  /** What the resolver's own apply of a match came to; not asked again unless 'not-final'. */
  const answers = new Map<MatchId, { answer: ApplyAnswer; at: number }>();
  /** The resolver's own applies that have not answered yet. */
  const asking = new Set<MatchId>();
  /** The last delete of each lock: the state of its match then, when it ended, and whether it still runs. */
  const cleared = new Map<MatchId, { key: string; at: number; pending: boolean }>();

  const setState = (next: PendingState) => {
    if (JSON.stringify(next) === JSON.stringify(state)) return;
    state = next;
    for (const l of [...listeners]) {
      try {
        l(state);
      } catch (e) {
        o.log.warn('[scape] a pending-lock listener threw:', errorText(e));
      }
    }
  };
  const wakeAt = (at: number) => {
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      decide();
    }, Math.max(10, Math.min(at - o.now(), 60_000)));
  };
  const closeCheck = () => {
    if (!check) return;
    const { handle } = check;
    check = null;
    try {
      void handle.dispose();
    } catch {
      // closed already
    }
  };
  /** Deletes the lock once per state of its match; a delete that failed is tried again after CLEAR_AGAIN_MS. */
  const clear = (mid: MatchId) => {
    setState({ kind: 'clearing', mid });
    const key = JSON.stringify([meta === null, result]);
    const tried = cleared.get(mid);
    if (tried?.key === key && (tried.pending || o.now() < tried.at + CLEAR_AGAIN_MS)) {
      if (!tried.pending) wakeAt(tried.at + CLEAR_AGAIN_MS);
      return;
    }
    const attempt = { key, at: o.now(), pending: true };
    cleared.set(mid, attempt);
    void clearPending(client, mid, { uid: me, logger: o.log }).then(() => {
      attempt.pending = false;
      attempt.at = o.now();
      decide();
    });
  };

  function follow(mid: MatchId | null): void {
    offResult?.();
    offResult = null;
    closeCheck();
    meta = undefined;
    result = undefined;
    if (mid === null) return;
    db.get(db.ref(client.db, metaPath(mid))).then(
      (snap) => {
        if (pend !== mid) return;
        meta = metaOf(snap.val());
        decide();
      },
      (e: unknown) => {
        if (pend !== mid) return;
        if (isPermissionDenied(e)) meta = null; // gone: nobody may read a match that is not there
        else o.log.warn(`[scape] reading the ranked match ${mid}:`, errorText(e));
        decide();
      },
    );
    offResult = db.onValue(db.ref(client.db, resultPath(mid)), (snap) => {
      if (pend !== mid) return;
      const v: unknown = snap.val();
      result = isObject(v) ? (v as MatchResult) : null;
      decide();
    }, (e: Error) => {
      if (pend !== mid) return;
      if (isPermissionDenied(e)) meta = null;
      result = null;
      decide();
    });
  }

  function decide(): void {
    if (stopped) return;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (pend === undefined) return;
    if (pend === null) {
      closeCheck();
      setState({ kind: 'idle' });
      return;
    }
    const mid = pend;
    if (meta === undefined || (meta !== null && result === undefined)) {
      setState({ kind: 'reading', mid });
      return;
    }
    const r = result ?? null;
    if (meta === null || !isRankedMeta(meta) || isSettled(r)) {
      closeCheck();
      clear(mid);
      return;
    }
    if (!r?.claim) {
      closeCheck();
      setState({ kind: 'playing', mid });
      return;
    }
    const now = o.now();
    const claim = r.claim;
    const until = finalAt(claim, limits);
    const final = matchOutcome(meta, r, now, limits).kind === 'final';
    if (final && now >= applyDueAt(meta, { ...r, claim }, me, limits)) {
      closeCheck();
      const mine = answers.get(mid);
      // Given up for now, here or by a session of this page: the next start tries again.
      if (mine?.answer === 'retry-later' || (!asking.has(mid) && rankedActivity(client, mid).last === 'retry-later')) {
        setState({ kind: 'later', mid });
        return;
      }
      if (mine?.answer === 'not-final' && now < mine.at + NOT_FINAL_AGAIN_MS) {
        setState({ kind: 'applying', mid });
        wakeAt(mine.at + NOT_FINAL_AGAIN_MS);
        return;
      }
      setState({ kind: 'applying', mid });
      // A match screen of this page applies it; the resolver does once that screen has closed.
      if (isMatchOpen(client, mid)) return;
      if (asking.has(mid) || rankedActivity(client, mid).applying || (mine && mine.answer !== 'not-final')) return;
      asking.add(mid);
      void applyRanked(client, mid, options).then((answer) => {
        asking.delete(mid);
        answers.set(mid, { answer, at: o.now() });
        decide();
      });
      return;
    }
    if (final || claim.by === me) {
      closeCheck();
      setState({ kind: 'waiting', mid, until });
      wakeAt(until + DEADLINE_MARGIN_MS);
      return;
    }
    // The opponent's claim: replayed by a session, which confirms (with the apply) or disputes.
    setState({ kind: 'checking', mid });
    if (!check && !isMatchOpen(client, mid)) {
      const since = checkSince.get(mid) ?? now;
      checkSince.set(mid, since);
      if (now >= since + checkAfterMs) {
        check = { mid, handle: openCheck(mid) };
      } else {
        wakeAt(since + checkAfterMs);
        return;
      }
    }
    wakeAt(until + DEADLINE_MARGIN_MS);
  }

  const offPend = db.onValue(db.ref(client.db, rkPendPath(me)), (snap) => {
    const v: unknown = snap.val();
    const next = isMatchId(v) ? v : null;
    if (next === pend) return;
    pend = next;
    follow(next);
    decide();
  }, (e: Error) => {
    o.log.warn('[scape] the ranked lock cannot be read:', e.message);
    pend = null;
    follow(null);
    decide();
  });
  const offActivity = onRankedActivity(client, (mid) => {
    if (mid === pend) decide();
  });
  const offSessions = onMatchSessions(client, (mid) => {
    if (mid === pend) decide();
  });

  return {
    get state() {
      return state;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    stop() {
      if (stopped) return;
      stopped = true;
      offPend();
      offResult?.();
      offActivity();
      offSessions();
      if (timer !== null) clearTimeout(timer);
      closeCheck();
      setState({ kind: 'stopped' });
      listeners.clear();
    },
  };
}
