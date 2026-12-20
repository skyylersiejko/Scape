// Match resilience in one call (CONTRACT.md §6.8–§6.11): the turn-deadline and
// abandon watchers on a running OnlineMatchSession, one read model for the UI,
// and one disposer. Rejoin lives in ../rejoin.ts.
// Owner during Phase 0: `match-resilience`.
//
//   const session = new OnlineMatchSession({ client, mid, uid, presence });
//   const resilience = attachResilience(session, { client });
//   await session.start();
//   ...
//   resilience.dispose();      // leaving the match screen
//   await session.dispose();
//
// Attach at any point after the session is constructed, before or after
// start(): the watchers follow the session's changes and act only while its
// phase is 'playing'. The result has dispose(), so `(s) => attachResilience(s,
// {client})` fits OnlineMatchController's attach option. While attached, these
// watchers send every online claimTimeout (the viewer's own, early steps
// included, and the waiting player's): no screen timer may send one too. They
// render nothing and never disconnect anything.
//
// The two work together. While the abandon claim is pending, the viewer's own
// claim that would end the match by AFK, or decline its final blow, is held
// (deadlines.ts), so a player who stays never loses by their own timeout to an
// opponent who left. And the abandon watcher runs first on every change, so
// when both claims are due at once (a resume, a reconnect), claimAbandon is
// queued ahead of the claimTimeout decided on the same head.
import { watchAbandon, NO_ABANDON, type AbandonSession, type AbandonView, type AbandonWatch } from '../abandon';
import {
  watchTurnDeadlines, NO_TURN_DEADLINE, type TurnDeadlineSession, type TurnDeadlineView, type TurnDeadlines,
} from '../deadlines';
import { ViewHub, type WatchOptions } from './watch';

/** The OnlineMatchSession members both watchers use. */
export type ResilienceSession = TurnDeadlineSession & AbandonSession;

export interface ResilienceOptions extends WatchOptions {
  /** The turn-deadline watcher and its automatic claimTimeout (default true). */
  readonly deadlines?: boolean;
  /** The abandon watcher and its automatic claimAbandon (default true). */
  readonly abandon?: boolean;
}

/** Both read models. */
export interface ResilienceView {
  readonly turn: TurnDeadlineView;
  readonly abandon: AbandonView;
}

export interface Resilience {
  /** The turn-deadline watcher, or null when turned off. */
  readonly deadlines: TurnDeadlines | null;
  /** The abandon watcher, or null when turned off. */
  readonly abandon: AbandonWatch | null;
  /** The current read model. */
  view(): ResilienceView;
  /** Called whenever either view changes (not at once: read view() first). Returns the unsubscribe function. */
  subscribe(listener: (view: ResilienceView) => void): () => void;
  /** Both watchers look again now. */
  refresh(): void;
  /**
   * The disposer: stops both watchers (the session keeps running; dispose it
   * separately). Idempotent; call it before or after session.dispose().
   */
  dispose(): void;
}

/**
 * Attaches the turn deadlines (§6.8) and the abandon claim (§6.9) to a
 * session. Safe at any point after the session is constructed, in any phase
 * (they act only in 'playing'), and harmless after the match ended or the
 * session was disposed. Pass `client`, the session's FirebaseClient, so the
 * watchers re-arm when the server time offset changes.
 */
export function attachResilience(session: ResilienceSession, options: ResilienceOptions = {}): Resilience {
  const log = options.logger ?? console;
  // The abandon watcher first: its listeners run first on every session,
  // visibility and clock change, so its claim is submitted first.
  const abandon = options.abandon === false ? null : watchAbandon(session, options);
  const deadlines = options.deadlines === false
    ? null
    : watchTurnDeadlines(session, { ...options, abandonClaims: abandon !== null });
  const read = (): ResilienceView => ({
    turn: deadlines ? deadlines.view() : NO_TURN_DEADLINE,
    abandon: abandon ? abandon.view() : NO_ABANDON,
  });
  const hub = new ViewHub<ResilienceView>(read(), log);
  const update = () => hub.set(read());
  const offs = [deadlines?.subscribe(update), abandon?.subscribe(update)];
  let disposed = false;
  return {
    deadlines,
    abandon,
    view: () => hub.get(),
    subscribe: (listener) => hub.subscribe(listener),
    refresh() {
      abandon?.refresh();
      deadlines?.refresh();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const off of offs.splice(0)) off?.();
      deadlines?.dispose();
      abandon?.dispose();
      hub.clear();
    },
  };
}

export {
  watchTurnDeadlines, planTurnDeadline, EARLY_AUTO_CLAIM_MS, NO_TURN_DEADLINE,
  type AutoClaim, type TurnDeadlineInput, type TurnDeadlineOptions, type TurnDeadlinePlan, type TurnDeadlineSession,
  type TurnDeadlineView, type TurnDeadlines,
} from '../deadlines';
export {
  watchAbandon, planAbandon, NO_ABANDON,
  type AbandonInput, type AbandonPlan, type AbandonSession, type AbandonView, type AbandonWatch,
} from '../abandon';
export {
  readActiveMatch, watchActiveMatch, resumeActiveMatch,
  type ActiveMatch, type RejoinContext, type ResumeOptions, type WatchActiveOptions,
} from '../rejoin';
export { RETRY_CODES, MAX_SLEEP_MS, type ClaimAttempt, type ClaimPlan } from './claimer';
export { defaultVisibility, serverClockChanges, type ClockChanges, type TriggerOptions, type VisibilitySource } from './triggers';
export type { WatchOptions, Watcher } from './watch';
