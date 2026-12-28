// Turn deadlines and the automatic claimTimeout (CONTRACT.md §6.8; rules §4.7
// rule 3).
//
// In play the game waits on one player at a time: head.toAct, the single actor
// of getPending(state). This watcher sends {t: 'claimTimeout'} through
// session.submit() when that wait runs out on the server clock:
//
//  - the viewer is pending: at the deadline that their screen counts down to
//    (state.deadline), so the kind's default applies (and counts toward the
//    viewer's AFK where the kind counts);
//  - the opponent is pending: once the rules let the waiting player claim, which
//    is turnMs after head.at, plus DEADLINE_MARGIN_MS. The idle player
//    gets the same default, and the claim that brings them to afkLimit ends the
//    game ('afk'; the session attaches the claim to the move).
//
// Both end earlier when the pending player's turn window does (§6.8): the rules
// count windowMs from head.ws, and the state's deadline has its shorter time in
// it already. From then on each further wait on that player is overdue at once,
// until the game asks the other one: then a new window starts. Such a timeout
// leaves the AFK count of a player who has acted in that window alone; one who
// has done nothing in it takes the strike (game/pending.ts, timeoutCountsTowardAfk).
//
// Both players stay on that AFK clock at all times, with one exception: while
// this client's abandon claim is pending (the opponent's match presence is off
// and this client will claim abandon, §6.9: see abandon.ts), the viewer's own
// claim that would END the match in the absent opponent's favour is held, so the
// abandon claim ends the match instead. Two claims do that: the one that brings
// the viewer's count to afkLimit (AFK), and the viewer's own claim in its
// final-blow window on an empty stack (kind 'finalBlow', at any count), whose
// default is the decline. The viewer's other claims still go out, the window's
// stack claims (kind 'stack') included, and strikes keep counting. If the opponent comes back first, the held claim
// goes out on the same head at its deadline, or at once if that has passed: no
// fresh window.
//
// A claim is decided on one head and sent with submit(action, {ifSeq}): when the
// match has moved on by the time the call reaches the front of the session's
// queue (the viewer's own move landed first), nothing is written. Claims wait
// while the session is disconnected or not in play, and stop at maxSeq (no move
// can follow it).
import type { GameState, PendingKind } from '../../types';
import type { Uid } from '../../game/actions/types';
import { endsByWindow, gameConfig, getPending, timeoutCountsTowardAfk, type Pending } from '../../game/pending';
import type { Limits, MatchHead, MatchResult } from '../../net/contract';
import type { AbandonWatch } from './abandon';
import { hasResult } from './result';
import { DEADLINE_MARGIN_MS } from './times';
import { Claimer, type ClaimSession } from './resilience/claimer';
import { watchTriggers } from './resilience/triggers';
import { ViewHub, serial, type WatchOptions, type Watcher } from './resilience/watch';
import type { SessionPhase } from './types';

/** The OnlineMatchSession members this watcher uses. */
export interface TurnDeadlineSession extends ClaimSession {
  readonly viewerUid: Uid;
  readonly limits: Limits;
  readonly phase: SessionPhase;
  readonly isConnected: boolean;
  state(): GameState | null;
  head(): MatchHead | null;
  result(): MatchResult | null;
  onChange(listener: () => void): () => void;
}

/** Why this client will send claimTimeout. */
export type AutoClaim =
  /** The viewer's own wait reached the shown deadline: its default applies. */
  | 'own'
  /** The opponent's wait passed turnMs: the waiting player claims it. */
  | 'waiting';

/** The running turn deadline, for the screen. Both false when none runs. */
export interface TurnDeadlineView {
  /** True when the game waits on the viewer. */
  readonly mine: boolean;
  /**
   * True when the pending player's turn window cuts this step short, so its
   * countdown starts below the usual turn time (turnWindowNotice says why).
   */
  readonly byWindow: boolean;
}

export const NO_TURN_DEADLINE: TurnDeadlineView = Object.freeze({ mine: false, byWindow: false });

export interface TurnDeadlineInput {
  readonly viewer: Uid;
  readonly limits: Pick<Limits, 'turnMs' | 'windowMs' | 'maxSeq'>;
  readonly phase: SessionPhase;
  readonly state: GameState | null;
  readonly head: MatchHead | null;
  readonly result: MatchResult | null;
  /**
   * True while this client's abandon claim is pending (AbandonView.willClaim):
   * the viewer's own claim that would end the match by AFK, or decline its final
   * blow, is then held. Default false.
   */
  readonly abandonPending?: boolean;
}

/** The running turn deadline and this client's claim of it. Times are server time (serverNow()). */
export interface TurnDeadlinePlan extends TurnDeadlineView {
  /** The head seq the deadline runs from. */
  readonly seq: number;
  /** The player the game waits on. */
  readonly pending: Uid;
  readonly kind: PendingKind;
  /** The deadline that both players see counted down: the state's. */
  readonly shownAt: number;
  /** From then on the rules let the waiting player claim the timeout: head.at + turnMs, or head.ws + windowMs if that is earlier. */
  readonly claimAt: number;
  /** When this client sends claimTimeout; null while its claim is held. */
  readonly autoClaimAt: number | null;
  readonly autoClaim: AutoClaim | null;
  /**
   * True while the viewer's own claim that would end the match in the opponent's
   * favour is held: the one that would end it by AFK, or the decline in the
   * viewer's final-blow window (kind 'finalBlow'). The opponent is away and this
   * client's abandon claim is pending. It goes out if the opponent comes back first.
   */
  readonly afkHeld: boolean;
  /** Identity of the head the claim is decided on. */
  readonly key: string;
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
 *    would not forfeit: when the default itself ends the game, or while a
 *    final-blow window is open after the default (CONTRACT.md §6.8), one the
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
 *    before the abandon claim gets its window and may strike. The hold is this
 *    wide on purpose, the exception included;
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
  const limit = gameConfig(state).afkLimit;
  return limit > 0 && (state.timeouts?.[viewer] ?? 0) + 1 >= limit;
}

/**
 * The deadline running now and this client's claimTimeout, from what the
 * session has applied; null when none runs. Pure. One runs only while the match
 * is in play with no result, the head names a player to act, that player is the
 * state's single pending actor, and a move can still follow (head.seq < maxSeq).
 * While `abandonPending`, the viewer's own claim that would end the match by AFK,
 * or decline its final blow, is held; the key stays the head's, so the same claim
 * goes out if the hold ends on that head.
 */
export function planTurnDeadline(input: TurnDeadlineInput): TurnDeadlinePlan | null {
  const { head, state, limits } = input;
  if (input.phase !== 'playing' || !state || !head || hasResult(input.result)) return null;
  if (head.toAct === '' || state.winner || !state.deadline || !(head.seq < limits.maxSeq)) return null;
  const pending = getPending(state);
  if (!pending || pending.actors.length !== 1 || pending.actors[0] !== head.toAct) return null;
  const mine = head.toAct === input.viewer;
  const shownAt = state.deadline.at;
  const claimAt = Math.min(head.at + limits.turnMs, head.ws + limits.windowMs);
  const afkHeld = mine && input.abandonPending === true && ownClaimEndsMatch(state, pending, input.viewer);
  const autoClaimAt = mine ? shownAt : claimAt + DEADLINE_MARGIN_MS;
  return {
    seq: head.seq,
    pending: head.toAct,
    kind: pending.kind,
    mine,
    byWindow: endsByWindow(state, true),
    shownAt,
    claimAt,
    autoClaimAt: afkHeld ? null : autoClaimAt,
    autoClaim: afkHeld ? null : mine ? 'own' : 'waiting',
    afkHeld,
    key: `${head.seq}:${head.at}:${head.h}`,
  };
}

/**
 * Why the viewer's countdown is short, for the screen to show beside it, or null.
 * Not null from the moment a step gets less than its whole turn time because the
 * game has waited for the viewer alone for almost windowMs: the last turnShownMs of the window.
 */
export function turnWindowNotice(view: TurnDeadlineView, limits: Pick<Limits, 'windowMs'>): string | null {
  if (!view.mine || !view.byWindow) return null;
  const seconds = Math.round(limits.windowMs / 1000);
  const length = seconds % 60 === 0 ? `${seconds / 60} minute${seconds === 60 ? '' : 's'}` : `${seconds} seconds`;
  return `The game has waited for you for almost ${length}.`;
}

export type TurnDeadlines = Watcher<TurnDeadlineView>;

/**
 * Attaches the turn-deadline watcher to a running session (CONTRACT.md §6.8).
 * `abandon` is the abandon watcher of the same session. It was attached before
 * this one, so at every change it has looked already, and its view says whether
 * its claim is pending. Pass `client` (the session's FirebaseClient) so this one
 * re-arms when the server time offset changes.
 */
export function watchTurnDeadlines(session: TurnDeadlineSession, abandon: Pick<AbandonWatch, 'view'>, options: WatchOptions = {}): TurnDeadlines {
  const log = options.logger ?? console;
  const hub = new ViewHub<TurnDeadlineView>(NO_TURN_DEADLINE, 'the turn deadline');
  let disposed = false;
  const evaluate = serial(() => {
    if (disposed) return;
    const plan = planTurnDeadline({
      viewer: session.viewerUid,
      limits: session.limits,
      phase: session.phase,
      state: session.state(),
      head: session.head(),
      result: session.result(),
      abandonPending: abandon.view().willClaim,
    });
    hub.set(plan ? { mine: plan.mine, byWindow: plan.byWindow } : NO_TURN_DEADLINE);
    claimer.set(
      plan && plan.autoClaimAt !== null && session.isConnected
        ? { key: plan.key, at: plan.autoClaimAt, action: { t: 'claimTimeout' }, ifSeq: plan.seq }
        : null,
    );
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
