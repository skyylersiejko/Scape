// Turn deadlines and the automatic claimTimeout (CONTRACT.md §6.8; rules §4.7
// rule 3). Owner during Phase 0: `match-resilience`.
//
// In play the game waits on one player at a time: head.toAct, the single actor
// of getPending(state). This watcher sends {t: 'claimTimeout'} through
// session.submit() when that wait runs out on the server clock:
//
//  - the viewer is pending: at the shown deadline, head.at + turnShownMs, so the
//    kind's default applies (and counts toward the viewer's AFK where the kind
//    counts). In the replenish and draw steps (kind 'early') already
//    EARLY_AUTO_CLAIM_MS after head.at: today's early auto-advance, sent as a
//    claimTimeout, which leaves the AFK count alone (an advancePhase would reset
//    it). Without this an online game stalls in every replenish and draw step;
//  - the opponent is pending: once head.at + turnMs has passed (the rules'
//    window for the waiting player), plus DEADLINE_MARGIN_MS. The idle player
//    gets the same default, and the claim that brings them to afkLimit ends the
//    game ('afk'; the session attaches the claim to the move).
//
// A claim is decided on one head and sent with submit(action, {ifSeq}): when the
// match has moved on by the time the call reaches the front of the session's
// queue (the viewer's own move landed first), nothing is written. Claims wait
// while the session is behind the head, disconnected, or not in play, and stop
// at maxSeq (no move can follow it).
import type { GameState, PendingKind } from '../../types';
import type { Uid } from '../../game/actions/types';
import { getPending } from '../../game/pending';
import type { Limits, MatchHead, MatchResult } from '../../net/contract';
import { hasResult } from './result';
import { DEADLINE_MARGIN_MS } from './session';
import { Claimer, type ClaimSession } from './resilience/claimer';
import { watchTriggers } from './resilience/triggers';
import { ViewHub, serial, type WatchOptions, type Watcher } from './resilience/watch';
import type { SessionPhase } from './types';

/** The early auto-advance delay: BotGameScreen's EARLY_PHASE_AUTO_MS, mirrored (not imported). */
export const EARLY_AUTO_CLAIM_MS = 1000;

/** The OnlineMatchSession members this watcher uses. */
export interface TurnDeadlineSession extends ClaimSession {
  readonly viewerUid: Uid;
  readonly limits: Limits;
  readonly phase: SessionPhase;
  readonly isConnected: boolean;
  state(): GameState | null;
  seq(): number;
  head(): MatchHead | null;
  result(): MatchResult | null;
  onChange(listener: () => void): () => void;
}

/** Why this client will send claimTimeout. */
export type AutoClaim =
  /** The viewer's replenish or draw step: the early auto-advance. */
  | 'early'
  /** The viewer's own wait reached the shown deadline: its default applies. */
  | 'own'
  /** The opponent's wait passed turnMs: the waiting player claims it. */
  | 'waiting';

/** The running turn deadline, for the UI. Times are server time (serverNow()). */
export interface TurnDeadlineView {
  /** The head seq the deadline runs from; null when no deadline runs. */
  readonly seq: number | null;
  /** The player the game waits on; '' when no deadline runs. */
  readonly pending: Uid | '';
  readonly kind: PendingKind | null;
  /** True when the game waits on the viewer. */
  readonly mine: boolean;
  /** head.at + turnShownMs: the deadline shown to players. */
  readonly shownAt: number | null;
  /** head.at + turnMs: from then on the waiting player may claim the timeout. */
  readonly claimAt: number | null;
  /** When this client sends claimTimeout; null when it will not. */
  readonly autoClaimAt: number | null;
  readonly autoClaim: AutoClaim | null;
}

export const NO_TURN_DEADLINE: TurnDeadlineView = Object.freeze({
  seq: null,
  pending: '',
  kind: null,
  mine: false,
  shownAt: null,
  claimAt: null,
  autoClaimAt: null,
  autoClaim: null,
});

export interface TurnDeadlineInput {
  readonly viewer: Uid;
  readonly limits: Pick<Limits, 'turnShownMs' | 'turnMs' | 'maxSeq'>;
  readonly phase: SessionPhase;
  readonly state: GameState | null;
  /** The seq of `state` (the session's seq()). */
  readonly seq: number;
  readonly head: MatchHead | null;
  readonly result: MatchResult | null;
}

export interface TurnDeadlinePlan {
  readonly view: TurnDeadlineView;
  /** Identity of the head the claim is decided on; null when no deadline runs. */
  readonly key: string | null;
}

/**
 * The deadline running now and this client's claimTimeout, from what the
 * session has applied. Pure. Nothing runs unless the match is in play with no
 * result, the applied state is at the head (seq === head.seq), the head names a
 * player to act, that player is the state's single pending actor, and a move
 * can still follow (head.seq < maxSeq).
 */
export function planTurnDeadline(input: TurnDeadlineInput): TurnDeadlinePlan {
  const none: TurnDeadlinePlan = { view: NO_TURN_DEADLINE, key: null };
  const { head, state, limits } = input;
  if (input.phase !== 'playing' || !state || !head || hasResult(input.result)) return none;
  if (head.seq !== input.seq || head.toAct === '' || state.winner) return none;
  if (typeof head.at !== 'number' || !Number.isFinite(head.at) || !(head.seq < limits.maxSeq)) return none;
  const pending = getPending(state);
  if (!pending || pending.actors.length !== 1 || pending.actors[0] !== head.toAct) return none;
  const mine = head.toAct === input.viewer;
  const early = pending.kind === 'early';
  const claimAt = head.at + limits.turnMs;
  return {
    view: {
      seq: head.seq,
      pending: head.toAct,
      kind: pending.kind,
      mine,
      shownAt: head.at + limits.turnShownMs,
      claimAt,
      autoClaimAt: mine ? head.at + (early ? EARLY_AUTO_CLAIM_MS : limits.turnShownMs) : claimAt + DEADLINE_MARGIN_MS,
      autoClaim: mine ? (early ? 'early' : 'own') : 'waiting',
    },
    key: `${head.seq}:${head.at}:${head.h}`,
  };
}

export type TurnDeadlines = Watcher<TurnDeadlineView>;

/**
 * Attaches the turn-deadline watcher to a running session (CONTRACT.md §6.8).
 * Pass `client` (the session's FirebaseClient) so it re-arms when the server
 * time offset changes.
 */
export function watchTurnDeadlines(session: TurnDeadlineSession, options: WatchOptions = {}): TurnDeadlines {
  const log = options.logger ?? console;
  const hub = new ViewHub<TurnDeadlineView>(NO_TURN_DEADLINE, log);
  let disposed = false;
  const evaluate = serial(() => {
    if (disposed) return;
    const plan = planTurnDeadline({
      viewer: session.viewerUid,
      limits: session.limits,
      phase: session.phase,
      state: session.state(),
      seq: session.seq(),
      head: session.head(),
      result: session.result(),
    });
    hub.set(plan.view);
    const { autoClaimAt, seq } = plan.view;
    claimer.set(
      plan.key !== null && autoClaimAt !== null && seq !== null && session.isConnected
        ? { key: plan.key, at: autoClaimAt, action: { t: 'claimTimeout' }, ifSeq: seq }
        : null,
    );
  }, log);
  const claimer = new Claimer(session, () => evaluate(), { log, onAttempt: options.onAttempt });
  const offs = [session.onChange(() => evaluate()), watchTriggers(options, () => evaluate())];
  evaluate();
  return {
    view: () => hub.get(),
    subscribe: (listener) => hub.subscribe(listener),
    refresh: () => evaluate(),
    dispose() {
      if (disposed) return;
      disposed = true;
      claimer.stop();
      for (const off of offs.splice(0)) off();
      hub.clear();
    },
  };
}
