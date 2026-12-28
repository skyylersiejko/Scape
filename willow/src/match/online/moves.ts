// Turning a local decision into a move write (CONTRACT.md §6.5) and the two
// pure functions both peers use to describe a state: who acts next and why the
// game ended.
import type { GameState } from '../../types';
import { applyAction } from '../../game/reducer';
import { getPending } from '../../game/pending';
import { digest } from '../../game/digest';
import { encodeAction, parseAction } from '../../game/actions/parse';
import type { GameAction, Uid } from '../../game/actions/types';
import { claimWhyFor, type Limits, type LogWhy, type MatchId, type MoveWrite } from '../../net/contract';

/** Actions anyone may write whatever head.toAct says (the rules check their own windows). */
export const ANY_TIME_ACTIONS: ReadonlySet<GameAction['t']> = new Set(['concede', 'claimTimeout', 'claimAbandon']);

/**
 * The only player who may move next: '' once the state has a winner (or no
 * longer waits on anyone), otherwise the single pending actor. Never depends on
 * the clock (CONTRACT.md §7).
 */
export function toActOf(state: GameState): Uid | '' {
  if (state.winner) return '';
  const pending = getPending(state);
  return pending && pending.actors.length > 0 ? pending.actors[0] : '';
}

/** The claim reason for a finished state (claimWhyFor(endReason)); null without a winner. */
export function whyOf(state: GameState): LogWhy | null {
  if (!state.winner) return null;
  return claimWhyFor(state.endReason);
}

/**
 * From when on `me` may claim that the time of the player to act is up (§6.8): their own from the deadline on, the
 * other player's once the grace after it is over. Undefined for every other move. The log entry carries it (`due`),
 * and the rules refuse a claim that comes sooner, which is then sent again. Without it a page whose clock is ahead
 * of the server's would end its own player's time early, or claim the other's too early, where the replay would
 * find a move out of turn.
 */
export function claimDue(state: GameState, me: Uid, action: GameAction, { turnGraceMs }: Pick<Limits, 'turnGraceMs'>): number | undefined {
  if (action.t !== 'claimTimeout' || !state.deadline) return undefined;
  return state.deadline.at + (toActOf(state) === me ? 0 : turnGraceMs);
}

/** The timeless digest every head and log entry carries (§7). */
export function stateDigest(state: GameState): string {
  return digest(state, { timeless: true });
}

export interface PreparedMove {
  /** The normalised action (parseAction's copy). */
  readonly action: GameAction;
  /** The state after the local pre-check; the authoritative state comes from the log. */
  readonly next: GameState;
  /** The write for moveUpdate(). */
  readonly write: MoveWrite;
}

export type PrepareResult =
  | ({ readonly ok: true } & PreparedMove)
  | { readonly ok: false; readonly reason: string };

/**
 * Checks `raw` locally for `me` on `state` (`ctx.now` = the caller's serverNow())
 * and builds the move at `seq`: canonical payload, timeless digest, next actor,
 * and the claim when the move ends the game (§6.5 steps 2-3, §6.7). Pure.
 */
export function prepareMove(
  state: GameState,
  me: Uid,
  raw: unknown,
  at: { readonly mid: MatchId; readonly seq: number; readonly now: number },
): PrepareResult {
  const parsed = parseAction(raw);
  if (!parsed.ok) return { ok: false, reason: parsed.reason };
  const action = parsed.action;
  const applied = applyAction(state, me, action, { now: at.now, online: true });
  if (!applied.ok) return { ok: false, reason: applied.reason };
  const next = applied.state;
  if (next.aborted && !next.winner) return { ok: false, reason: 'an online game cannot end without a winner' };
  const toAct = toActOf(next);
  let claim: MoveWrite['claim'];
  if (next.winner) {
    const why = whyOf(next);
    if (!why) return { ok: false, reason: 'no claim reason for this ending' };
    claim = { w: next.winner, why };
  } else if (toAct === '') {
    return { ok: false, reason: 'nobody would act next' };
  }
  const write: MoveWrite = {
    mid: at.mid,
    seq: at.seq,
    by: me,
    a: encodeAction(action),
    h: stateDigest(next),
    toAct,
    ...(claim ? { claim } : {}),
  };
  return { ok: true, action, next, write };
}
