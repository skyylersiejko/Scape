// Match resilience in one call (CONTRACT.md §6.8, §6.9): the turn-deadline and
// abandon watchers on a running OnlineMatchSession, one read model for the UI,
// and one disposer.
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
import { watchAbandon, type AbandonSession, type AbandonView } from '../abandon';
import { watchTurnDeadlines, type TurnDeadlineSession, type TurnDeadlineView } from '../deadlines';
import type { WatchOptions } from './watch';

/** The OnlineMatchSession members both watchers use. */
export type ResilienceSession = TurnDeadlineSession & AbandonSession;

/** Both read models. */
export interface ResilienceView {
  readonly turn: TurnDeadlineView;
  readonly abandon: AbandonView;
}

export interface Resilience {
  /** The current read model. */
  view(): ResilienceView;
  /** Called whenever either view changes (not at once: read view() first). Returns the unsubscribe function. */
  subscribe(listener: () => void): () => void;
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
export function attachResilience(session: ResilienceSession, options: WatchOptions = {}): Resilience {
  // The abandon watcher first: its listeners run first on every session,
  // visibility and clock change, so its claim is submitted first, and the turn
  // deadline's watcher reads what it has just worked out.
  const abandon = watchAbandon(session, options);
  const turn = watchTurnDeadlines(session, abandon, options);
  return {
    view: () => ({ turn: turn.view(), abandon: abandon.view() }),
    subscribe(listener) {
      const offs = [abandon.subscribe(() => listener()), turn.subscribe(() => listener())];
      return () => {
        for (const off of offs) off();
      };
    },
    dispose() {
      turn.dispose();
      abandon.dispose();
    },
  };
}
