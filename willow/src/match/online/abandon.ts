// The abandon claim (CONTRACT.md §6.9; rules §4.7 rule 4).
//
// Once the opponent's match presence has been off for abandonMs on the server
// clock, counted from presence.at (the moment the server noticed the disconnect,
// or the opponent left the match screen), this client sends {t: 'claimAbandon'}
// through session.submit(); the session attaches claim {w: me, why: 'abandon'},
// which is final at once. A missing presence never allows a claim, and on: true
// again stops the clock.
//
// Claims wait for the start marker (phase 'playing': the reducer refuses
// claimAbandon before both picks) and for this client's own connection (offline,
// the opponent's row may be stale); they stop at maxSeq. Each claim is decided
// on one presence row and one head, and sent with {ifSeq}. After both picks the
// reducer accepts claimAbandon wherever it accepts concede, a forced discard owed
// by either player included. A claim refused all the same is retried as
// claimer.ts describes, and once its key is done it is sent again on the next
// head (the key names the head).
//
// While this claim is pending, deadlines.ts holds the viewer's own claim by
// which they would lose on time, or decline their final blow (kind finalBlow),
// so the countdown to claimAt holds. A held discard default does not stop this
// claim: the reducer accepts claimAbandon while the viewer owes a discard or is
// in a final-blow window.
import type { Limits, MatchHead, MatchPresenceValue, MatchResult } from '../../net/contract';
import { hasResult } from './result';
import { DEADLINE_MARGIN_MS } from './times';
import { Claimer, type ClaimPlan, type ClaimSession } from './resilience/claimer';
import { watchTriggers } from './resilience/triggers';
import { ViewHub, serial, type WatchOptions, type Watcher } from './resilience/watch';
import type { SessionPhase } from './types';

/** The OnlineMatchSession members this watcher uses. */
export interface AbandonSession extends ClaimSession {
  readonly limits: Limits;
  readonly phase: SessionPhase;
  readonly isConnected: boolean;
  head(): MatchHead | null;
  result(): MatchResult | null;
  opponentPresence(): MatchPresenceValue | null;
  onChange(listener: () => void): () => void;
}

/** The opponent's absence, for the screen and for the turn deadline's watcher. */
export interface AbandonView {
  /** The opponent's match presence is off (as last read). */
  readonly opponentOff: boolean;
  /** When this client sends claimAbandon, in server time: abandonMs and DEADLINE_MARGIN_MS after presence.at; null while present or unknown. */
  readonly claimAt: number | null;
  /** True when this client will claim at claimAt: the match is in play with no result and this client is connected. */
  readonly willClaim: boolean;
}

export const NO_ABANDON: AbandonView = Object.freeze({
  opponentOff: false,
  claimAt: null,
  willClaim: false,
});

export interface AbandonInput {
  readonly limits: Pick<Limits, 'abandonMs' | 'maxSeq'>;
  readonly phase: SessionPhase;
  /** This client's own connection (session.isConnected). */
  readonly connected: boolean;
  readonly head: MatchHead | null;
  readonly result: MatchResult | null;
  /** The opponent's match presence, or null when there is no row. */
  readonly presence: MatchPresenceValue | null;
}

export interface AbandonPlan {
  readonly view: AbandonView;
  /** The claim to send, decided on this presence row and this head; null when there is none. */
  readonly claim: ClaimPlan | null;
}

/** The opponent's absence and this client's abandon claim. Pure. */
export function planAbandon(input: AbandonInput): AbandonPlan {
  const { head, limits, presence } = input;
  if (!presence || presence.on !== false || typeof presence.at !== 'number' || !Number.isFinite(presence.at)) return { view: NO_ABANDON, claim: null };
  const claimAt = presence.at + limits.abandonMs + DEADLINE_MARGIN_MS;
  const claim: ClaimPlan | null = input.phase === 'playing' && input.connected && !hasResult(input.result)
    && head !== null && head.toAct !== '' && head.seq < limits.maxSeq
    ? { key: `${presence.at}:${head.seq}:${head.at}`, at: claimAt, action: { t: 'claimAbandon' }, ifSeq: head.seq }
    : null;
  return { view: { opponentOff: true, claimAt, willClaim: claim !== null }, claim };
}

export type AbandonWatch = Watcher<AbandonView>;

/**
 * Attaches the abandon watcher to a running session (CONTRACT.md §6.9). Pass
 * `client` (the session's FirebaseClient) so it re-arms when the server time
 * offset changes.
 */
export function watchAbandon(session: AbandonSession, options: WatchOptions = {}): AbandonWatch {
  const log = options.logger ?? console;
  const hub = new ViewHub<AbandonView>(NO_ABANDON, "the opponent's absence");
  let disposed = false;
  const evaluate = serial(() => {
    if (disposed) return;
    const plan = planAbandon({
      limits: session.limits,
      phase: session.phase,
      connected: session.isConnected,
      head: session.head(),
      result: session.result(),
      presence: session.opponentPresence(),
    });
    hub.set(plan.view);
    claimer.set(plan.claim);
  }, log);
  const claimer = new Claimer(session, () => evaluate(), log);
  const offs = [session.onChange(() => evaluate()), watchTriggers(options, () => evaluate())];
  evaluate();
  return {
    view: () => hub.get(),
    subscribe: (listener) => hub.subscribe(listener),
    dispose() {
      if (disposed) return;
      disposed = true;
      claimer.stop();
      for (const off of offs.splice(0)) off();
      hub.clear();
    },
  };
}
