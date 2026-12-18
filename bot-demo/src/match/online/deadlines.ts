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
// Both limits end earlier when the pending player's turn window does (it started
// at head.ws, §6.8): windowShownMs after its start for the viewer's own wait,
// windowMs for the opponent's. From then on every further step is overdue at once,
// so a player who kept the turn that long loses the rest of it, step by step. Such
// a timeout leaves the AFK count of a player who has acted in that window alone; one
// who has done nothing in it takes the strike (game/pending.ts, timeoutCountsTowardAfk).
//
// Both players stay on that AFK clock at all times, with one exception: while
// this client's abandon claim is pending (the opponent's match presence is off
// and this client will claim abandon, §6.9: see abandon.ts), the viewer's own
// claim that would END the match in the absent opponent's favour is held, so the
// abandon claim ends the match instead. Two claims do that: the one that brings
// the viewer's count to afkLimit (AFK), and the viewer's own claim in its
// final-blow window on an empty stack (kind 'finalBlow', at any count), whose
// default is the decline (the owner's 0 WP rules, 3 Dec 2026). The viewer's
// other claims still go out, the window's stack claims (kind 'stack') included,
// and strikes keep counting. If the opponent comes back first, the held claim
// goes out on the same head at its deadline, or at once if that has passed: no
// fresh window.
//
// A claim is decided on one head and sent with submit(action, {ifSeq}): when the
// match has moved on by the time the call reaches the front of the session's
// queue (the viewer's own move landed first), nothing is written. Claims wait
// while the session is behind the head, disconnected, or not in play, and stop
// at maxSeq (no move can follow it).
import type { GameState, PendingKind } from '../../types';
import type { Uid } from '../../game/actions/types';
import { endsByWindow, gameConfig, getPending, timeoutCountsTowardAfk, type Pending } from '../../game/pending';
import type { Limits, MatchHead, MatchPresenceValue, MatchResult } from '../../net/contract';
import { planAbandon } from './abandon';
import { hasResult } from './result';
import { DEADLINE_MARGIN_MS } from './session';
import { Claimer, type ClaimSession } from './resilience/claimer';
import { watchTriggers } from './resilience/triggers';
import { ViewHub, serial, type WatchOptions, type Watcher } from './resilience/watch';
import type { SessionPhase } from './types';

/** The early auto-advance delay: EARLY_PHASE_AUTO_MS of Willow's driver (match/local/WillowDriver.ts), mirrored (not imported). */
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
  /** The opponent's match presence (whether this client's abandon claim is pending). */
  opponentPresence(): MatchPresenceValue | null;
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
  /** The deadline shown to players: head.at + turnShownMs, or head.ws + windowShownMs if that is earlier. */
  readonly shownAt: number | null;
  /** From then on the waiting player may claim the timeout: head.at + turnMs, or head.ws + windowMs if that is earlier. */
  readonly claimAt: number | null;
  /** When this client sends claimTimeout; null when it will not. */
  readonly autoClaimAt: number | null;
  readonly autoClaim: AutoClaim | null;
  /**
   * True while the viewer's own claim that would end the match in the opponent's
   * favour is held (autoClaimAt is then null): the one that would end it by AFK,
   * or the decline in the viewer's final-blow window (kind 'finalBlow'). The
   * opponent is away and this client's abandon claim is pending. It goes out if
   * the opponent comes back first.
   */
  readonly afkHeld: boolean;
  /**
   * True when the pending player's turn window cuts this step short, so its
   * countdown starts below the usual turn time (turnWindowNotice says why). Absent
   * otherwise.
   */
  readonly byWindow?: true;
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
  afkHeld: false,
});

export interface TurnDeadlineInput {
  readonly viewer: Uid;
  readonly limits: Pick<Limits, 'turnShownMs' | 'turnMs' | 'windowShownMs' | 'windowMs' | 'maxSeq'>;
  readonly phase: SessionPhase;
  readonly state: GameState | null;
  /** The seq of `state` (the session's seq()). */
  readonly seq: number;
  readonly head: MatchHead | null;
  readonly result: MatchResult | null;
  /**
   * True while this client's abandon claim is pending (planAbandon's willClaim,
   * with the abandon watcher running): the viewer's own claim that would end the
   * match by AFK, or decline its final blow, is then held. Default false.
   */
  readonly abandonPending?: boolean;
}

export interface TurnDeadlinePlan {
  readonly view: TurnDeadlineView;
  /** Identity of the head the claim is decided on; null when no deadline runs. */
  readonly key: string | null;
}

/**
 * Whether the viewer's own claimTimeout on `state` is held while this client's
 * abandon claim is pending, because it may end the match in the opponent's
 * favour. Two tests decide it:
 *  - by AFK: a timeout that counts and brings the viewer's consecutive
 *    timeouts to the game's afkLimit. One that only the turn window allows does
 *    not count for a viewer who has acted in that window, so it is never held by
 *    this test. The test sees only the wait and the count, not the state the
 *    default leaves, so it holds such a claim even where the reducer's afkForfeit
 *    would not forfeit: when the default itself ends the game, or, under plan R4
 *    (CONTRACT §6.8), while a final-blow window is open after the default, one the
 *    default just opened included. There the hold can only favour the player who
 *    stayed, with one exception.
 *    A default that ends the game ends it the same way once the opponent is
 *    back. In a window, the viewer's own 'stack' claim at afkLimit - 1 (2
 *    under LIMITS) arises only for the striker after the opponent's race (a
 *    blow resets the striker's count), a race that wins the window for the
 *    opponent unless the striker casts again, or for the opponent after the
 *    striker's pass, and then its pass, the default, resolves the stack at
 *    once. A window the default opens for the viewer waits on the viewer's
 *    'finalBlow' claim, held anyway (below). The exception is a default that
 *    opens the absent opponent's window. Unheld, the claim goes out at the
 *    shown deadline, and turnMs later the waiting claim declines that window:
 *    the player who stayed wins, which under LIMITS can be before the abandon
 *    claim falls due. Held, an opponent who comes back after that moment but
 *    before the abandon claim gets its window and may strike. This hold,
 *    wider than R4 needs, is kept on purpose, this exception included
 *    (main-session decision, 3 Dec 2026);
 *  - in the viewer's final-blow window on an empty stack (kind 'finalBlow'), at
 *    any count: its default is the decline, which ends the game, and there the
 *    opponent is always the one who wins it. Once the viewer has cast a blow,
 *    the window's stack is kind 'stack', whose default is a pass as on any
 *    stack: held only by the AFK test.
 * A held claim stays decided on its head: if the opponent comes back first, it
 * goes out on that head at its deadline, or at once if that has passed.
 */
function ownClaimEndsMatch(state: GameState, pending: Pending, viewer: Uid): boolean {
  if (pending.kind === 'finalBlow') return true;
  if (!timeoutCountsTowardAfk(state, pending, true)) return false;
  const limit = gameConfig(state, true).afkLimit;
  return limit > 0 && (state.timeouts?.[viewer] ?? 0) + 1 >= limit;
}

/**
 * The deadline running now and this client's claimTimeout, from what the
 * session has applied. Pure. Nothing runs unless the match is in play with no
 * result, the applied state is at the head (seq === head.seq), the head names a
 * player to act, that player is the state's single pending actor, and a move
 * can still follow (head.seq < maxSeq). While `abandonPending`, the viewer's own
 * claim that would end the match by AFK, or decline its final blow, is held; the
 * key stays the head's, so the same claim goes out if the hold ends on that head.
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
  // Each limit of the wait (from head.at) ends with the turn window (from head.ws) if that is earlier.
  const windowAt = typeof head.ws === 'number' && Number.isFinite(head.ws) ? head.ws : Infinity;
  const shown = (turn: number): number => Math.min(head.at + turn, windowAt + limits.windowShownMs);
  const claimAt = Math.min(head.at + limits.turnMs, windowAt + limits.windowMs);
  const afkHeld = mine && input.abandonPending === true && ownClaimEndsMatch(state, pending, input.viewer);
  const autoClaimAt = mine ? shown(early ? EARLY_AUTO_CLAIM_MS : limits.turnShownMs) : claimAt + DEADLINE_MARGIN_MS;
  return {
    view: {
      seq: head.seq,
      pending: head.toAct,
      kind: pending.kind,
      mine,
      shownAt: shown(limits.turnShownMs),
      claimAt,
      autoClaimAt: afkHeld ? null : autoClaimAt,
      autoClaim: afkHeld ? null : mine ? (early ? 'early' : 'own') : 'waiting',
      afkHeld,
      ...(endsByWindow(state, true) ? { byWindow: true } : {}),
    },
    key: `${head.seq}:${head.at}:${head.h}`,
  };
}

/**
 * Why the viewer's countdown is short, for the screen to show beside it, or null.
 * Not null from the moment a step gets less than its whole turn time because the
 * viewer has kept the turn for almost windowMs: the last turnShownMs of the window.
 */
export function turnWindowNotice(view: Pick<TurnDeadlineView, 'mine' | 'byWindow'>, limits: Pick<Limits, 'windowMs'>): string | null {
  if (!view.mine || view.byWindow !== true) return null;
  const seconds = Math.round(limits.windowMs / 1000);
  const length = seconds % 60 === 0 ? `${seconds / 60} minute${seconds === 60 ? '' : 's'}` : `${seconds} seconds`;
  return `You've had the turn for almost ${length}.`;
}

export type TurnDeadlines = Watcher<TurnDeadlineView>;

export interface TurnDeadlineOptions extends WatchOptions {
  /**
   * This client also sends the abandon claim (watchAbandon on the same session;
   * attachResilience sets this). While that claim is pending, the viewer's own
   * claim that would end the match by AFK, or decline its final blow, is held.
   * Default false: nothing is held.
   */
  readonly abandonClaims?: boolean;
}

/**
 * Attaches the turn-deadline watcher to a running session (CONTRACT.md §6.8).
 * Pass `client` (the session's FirebaseClient) so it re-arms when the server
 * time offset changes.
 */
export function watchTurnDeadlines(session: TurnDeadlineSession, options: TurnDeadlineOptions = {}): TurnDeadlines {
  const log = options.logger ?? console;
  const hub = new ViewHub<TurnDeadlineView>(NO_TURN_DEADLINE, log);
  let disposed = false;
  const evaluate = serial(() => {
    if (disposed) return;
    const phase = session.phase;
    const seq = session.seq();
    const head = session.head();
    const result = session.result();
    const abandonPending = options.abandonClaims === true && planAbandon({
      limits: session.limits,
      phase,
      connected: session.isConnected,
      seq,
      head,
      result,
      presence: session.opponentPresence(),
    }).view.willClaim;
    const plan = planTurnDeadline({
      viewer: session.viewerUid,
      limits: session.limits,
      phase,
      state: session.state(),
      seq,
      head,
      result,
      abandonPending,
    });
    hub.set(plan.view);
    const { autoClaimAt, seq: headSeq } = plan.view;
    claimer.set(
      plan.key !== null && autoClaimAt !== null && headSeq !== null && session.isConnected
        ? { key: plan.key, at: autoClaimAt, action: { t: 'claimTimeout' }, ifSeq: headSeq }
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
