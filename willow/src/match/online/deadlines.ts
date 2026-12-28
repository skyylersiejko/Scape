// The players' deadlines and the automatic claimTimeout (CONTRACT.md §6.8; rules §4.7
// rule 3).
//
// In play the game waits on one player at a time: head.toAct, the single actor
// of getPending(state). This watcher sends {t: 'claimTimeout'} through
// session.submit() when their time runs out on the server clock (state.deadline: the
// turn clock with its extra time, or the game clock, game/clock.ts):
//
//  - the viewer is pending: at the deadline, so the game answers for them, or they
//    lose on time;
//  - the opponent is pending: turnGraceMs later, plus DEADLINE_MARGIN_MS, when their own
//    client hasn't done it. The rules refuse a claim that comes sooner after the last
//    move, unless the opponent's game clock is over for that long.
//
// Either way the same thing comes of it (clock.ts, timeUp). A player with no time left in
// this turn is answered for at once, whatever else the game asks them.
//
// Both players' clocks run at all times, with one exception: while this client's
// abandon claim is pending (the opponent's match presence is off and this client
// will claim abandon, §6.9: see abandon.ts), the viewer's own claim that would END
// the match in the absent opponent's favour is held, so the abandon claim ends the
// match instead. Two claims do that: one by which the viewer loses on time, and the
// viewer's own claim in its final-blow window on an empty stack (kind 'finalBlow'),
// whose default is the decline. The viewer's other claims still go out, the window's
// stack claims (kind 'stack') included. If the opponent comes back first, the held
// claim goes out on the same head at its deadline, or at once if that has passed.
//
// A claim is decided on one head and sent with submit(action, {ifSeq}): when the
// match has moved on by the time the call reaches the front of the session's
// queue (the viewer's own move landed first), nothing is written. Claims wait
// while the session is disconnected or not in play, and stop at maxSeq (no move
// can follow it).
import type { GameState, PendingKind } from '../../types';
import type { Uid } from '../../game/actions/types';
import { timeUp } from '../../game/clock';
import { getPending, type Pending } from '../../game/pending';
import type { Limits, MatchHead, MatchResult } from '../../net/contract';
import type { AbandonWatch } from './abandon';
import { hasResult } from './result';
import { DEADLINE_MARGIN_MS } from './times';
import { Claimer, type ClaimSession } from './resilience/claimer';
import { watchTriggers } from './resilience/triggers';
import { serial, type WatchOptions } from './resilience/watch';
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
  /** The viewer's own time is up. */
  | 'own'
  /** The opponent's is, for longer than the grace: the waiting player claims it. */
  | 'waiting';

export interface TurnDeadlineInput {
  readonly viewer: Uid;
  readonly limits: Pick<Limits, 'turnGraceMs' | 'maxSeq'>;
  readonly phase: SessionPhase;
  readonly state: GameState | null;
  readonly head: MatchHead | null;
  readonly result: MatchResult | null;
  /**
   * True while this client's abandon claim is pending (AbandonView.willClaim):
   * the viewer's own claim by which they would lose on time, or decline their final
   * blow, is then held. Default false.
   */
  readonly abandonPending?: boolean;
}

/** The running turn deadline and this client's claim of it. Times are server time (serverNow()). */
export interface TurnDeadlinePlan {
  /** The head seq the deadline runs from. */
  readonly seq: number;
  /** The player the game waits on, and whether that is the viewer. */
  readonly pending: Uid;
  readonly mine: boolean;
  readonly kind: PendingKind;
  /** The deadline: the state's. */
  readonly shownAt: number;
  /** From then on the waiting player may claim the timeout: the grace is over, by the rules too. */
  readonly claimAt: number;
  /** When this client sends claimTimeout; null while its claim is held. */
  readonly autoClaimAt: number | null;
  readonly autoClaim: AutoClaim | null;
  /**
   * True while the viewer's own claim that would end the match in the opponent's
   * favour is held: a loss on time, or the decline in the viewer's final-blow window
   * (kind 'finalBlow'). The opponent is away and this client's abandon claim is
   * pending. It goes out if the opponent comes back first.
   */
  readonly held: boolean;
  /** Identity of the head the claim is decided on. */
  readonly key: string;
}

/**
 * Whether the viewer's own claimTimeout on `state` ends the match in the opponent's
 * favour, so that it is held while this client's abandon claim is pending:
 *  - they lose on time (timeUp): their game clock, or no answer for too long;
 *  - in their final-blow window on an empty stack (kind 'finalBlow') the default is
 *    the decline, and there the opponent is always the one who wins. Once the viewer
 *    has cast a blow, the window's stack is kind 'stack', whose default is a pass as on
 *    any stack.
 * A held claim stays decided on its head: if the opponent comes back first, it
 * goes out on that head at its deadline, or at once if that has passed.
 */
const ownClaimEndsMatch = (state: GameState, pending: Pending): boolean =>
  pending.kind === 'finalBlow' || timeUp(state, true) !== 'answer';

/**
 * The deadline running now and this client's claimTimeout, from what the
 * session has applied; null when none runs. Pure. One runs only while the match
 * is in play with no result, the head names a player to act, that player is the
 * state's single pending actor, and a move can still follow (head.seq < maxSeq).
 * While `abandonPending`, the viewer's own claim that would end the match in the
 * opponent's favour is held; the key stays the head's, so the same claim goes out
 * if the hold ends on that head.
 */
export function planTurnDeadline(input: TurnDeadlineInput): TurnDeadlinePlan | null {
  const { head, state, limits } = input;
  if (input.phase !== 'playing' || !state || !head || hasResult(input.result)) return null;
  if (head.toAct === '' || state.winner || !state.deadline || !(head.seq < limits.maxSeq)) return null;
  const pending = getPending(state);
  if (!pending || pending.actors.length !== 1 || pending.actors[0] !== head.toAct) return null;
  const mine = head.toAct === input.viewer;
  const shownAt = state.deadline.at;
  const claimAt = shownAt + limits.turnGraceMs;
  const held = mine && input.abandonPending === true && ownClaimEndsMatch(state, pending);
  const autoClaimAt = mine ? shownAt : claimAt + DEADLINE_MARGIN_MS;
  return {
    seq: head.seq,
    pending: head.toAct,
    kind: pending.kind,
    mine,
    shownAt,
    claimAt,
    autoClaimAt: held ? null : autoClaimAt,
    autoClaim: held ? null : mine ? 'own' : 'waiting',
    held,
    key: `${head.seq}:${head.at}:${head.h}`,
  };
}

/**
 * Attaches the turn-deadline watcher to a running session (CONTRACT.md §6.8).
 * `abandon` is the abandon watcher of the same session. It was attached before
 * this one, so at every change it has looked already, and its view says whether
 * its claim is pending. Pass `client` (the session's FirebaseClient) so this one
 * re-arms when the server time offset changes. There is nothing to show: the clocks
 * are the state's (game/clock.ts).
 */
export function watchTurnDeadlines(session: TurnDeadlineSession, abandon: Pick<AbandonWatch, 'view'>, options: WatchOptions = {}): Pick<AbandonWatch, 'dispose'> {
  const log = options.logger ?? console;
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
    dispose() {
      if (disposed) return;
      disposed = true;
      claimer.stop();
      for (const off of offs.splice(0)) off();
    },
  };
}
