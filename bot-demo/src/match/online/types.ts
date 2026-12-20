// Public types of the online match client (CONTRACT.md §6.3–§6.7).
// Owner during Phase 0: `match-core`. match-resilience, integrate and the
// e2e suites build on these names: add members, never rename them.
import type { GameState } from '../../types';
import type { AncientId, GameAction, Uid } from '../../game/actions/types';
import type { GameEvent } from '../../game/events';
import type { DisputeWhy, Limits, MatchId, MatchMeta } from '../../net/contract';

/**
 * Where the session is:
 * - `joining`: reading the match and announcing match presence;
 * - `handshake`: commit and reveal, until the joint seed is known;
 * - `picking`: the Ancient picks, until the start marker exists and checks out;
 * - `playing`: moves;
 * - `ended`: the match has a result (claim, void or dispute), the session
 *   could not join (see `error`), or it was disposed (the player left: then
 *   `error` is null and the outcome stays `open` unless a result had come).
 *   The outcome may still be `claimed` (waiting for confirmation) while the
 *   phase is `ended`.
 */
export type SessionPhase = 'joining' | 'handshake' | 'picking' | 'playing' | 'ended';

/** One log entry this client applied. `at` is the entry's server time (its `ctx.now`). */
export interface AppliedMove {
  readonly seq: number;
  readonly by: Uid;
  readonly action: GameAction;
  readonly at: number;
}

/**
 * One change of the game state. Each log seq is notified exactly once, in seq
 * order, the viewer's own moves included. `move` is null for a snapshot: the
 * genesis (seed known), the viewer's own Ancient pick, the start state S0, or a
 * state rebuilt in one go when the session resumes a log that already had moves.
 */
export interface SessionUpdate {
  readonly state: GameState;
  /** The reducer's events for this move (log, popup, timeout, gameOver); empty for a snapshot. */
  readonly events: readonly GameEvent[];
  readonly move: AppliedMove | null;
}

export type SessionListener = (update: SessionUpdate) => void;

/** Why submit() wrote nothing, or what became of the write. */
export type SubmitFailure =
  /** No start state yet, the match has a result, or the session is not running. */
  | 'not-playing'
  /** The rules allow only head.toAct to move, except concede, claimTimeout and claimAbandon. */
  | 'not-your-turn'
  /** The reducer refused the action (`reason` says why). Nothing was written. */
  | 'illegal'
  /** The viewer has written all maxActsPerPlayer moves of the match: only concede and the timeouts are left. Nothing was written. */
  | 'budget'
  /** The head is ahead of the replayed state and catching up did not close the gap. */
  | 'behind'
  /** The server refused the write (permission denied): the slot was taken, the head moved, a result appeared, or a rules window was not open yet. The session catches up from the log. */
  | 'refused'
  /** Any other write error. */
  | 'error'
  /** dispose() was called. */
  | 'disposed'
  /** `ifSeq` was given and the applied seq or the head had moved on when the call reached the front of the queue. Nothing was checked or written. */
  | 'stale';

export interface SubmitOptions {
  /**
   * Write only if the applied seq and the head seq both still equal this when
   * the call reaches the front of the queue; otherwise resolve `stale`.
   */
  readonly ifSeq?: number;
}

export type SubmitResult =
  | { readonly ok: true; readonly seq: number; readonly state: GameState; readonly events: readonly GameEvent[] }
  | { readonly ok: false; readonly code: SubmitFailure; readonly reason: string };

export type SimpleResult = { readonly ok: true } | { readonly ok: false; readonly reason: string };

/** A mismatch this client found while checking the peer (it disputes with it, §6.6). */
export interface Finding {
  readonly seq: number;
  readonly why: DisputeWhy;
  readonly detail: string;
}

/**
 * The commit secret of this client (§6.4, §6.10):
 * `unknown` before it is needed, `ok` when held (and matching any commit),
 * `missing` when this player committed but the secret is gone (cannot reveal:
 * the opponent may claim `noreveal`), `mismatch` when the stored secret does not
 * hash to this player's commit.
 */
export type SecretStatus = 'unknown' | 'ok' | 'missing' | 'mismatch';

export interface OpponentInfo {
  /** '' until the match meta has been read. */
  readonly uid: Uid;
  /** The guest name from lobby presence; null until read (or unreadable). Untrusted text. */
  readonly name: string | null;
}

/** The two Ancient picks as the honest UI may show them (the opponent's only once both exist). */
export interface PickView {
  readonly mine: AncientId | null;
  readonly theirs: AncientId | null;
}

/** Inputs of the start state S0 (CONTRACT.md §7), all read from the match. */
export interface GenesisInputs {
  readonly mid: MatchId;
  readonly meta: Pick<MatchMeta, 'a' | 'b' | 'at'>;
  /** The joint seed (deriveSeed): 32 lowercase hex characters. */
  readonly seed: string;
  /** Both Ancient picks, keyed by uid, with their server times. */
  readonly picks: Readonly<Record<Uid, { readonly d: AncientId; readonly at: number }>>;
  /** Defaults to LIMITS; tests pass TEST_LIMITS (the timers are part of the state and its digest). */
  readonly limits?: Limits;
}
