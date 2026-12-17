// The result of a match, casual or ranked (CONTRACT.md §4.9 FINAL, §6.7), and
// the no-contest debug log (§9). Pure: the clock is a parameter.
import type { Uid } from '../../game/actions/types';
import {
  DISPUTE_WHYS, FORFEIT_WHYS, LIMITS, PROTOCOL_VERSION, matchOutcome,
  type ClaimWhy, type DisputeWhy, type Limits, type MatchHead, type MatchId, type MatchMeta,
  type MatchPresenceValue, type MatchResult, type MatchSetup, type Outcome,
} from '../../net/contract';

/** True once the match has a claim, a void or a dispute: the log is frozen (§4.7). */
export function hasResult(result: MatchResult | null | undefined): boolean {
  if (!result) return false;
  return !!result.claim || !!result.void || (!!result.dispute && Object.keys(result.dispute).length > 0);
}

/** matchOutcome() with the session's limits (FINAL as the rules decide it, on the caller's server clock). */
export function outcomeAt(
  meta: Pick<MatchMeta, 'a' | 'b'> | null | undefined,
  result: MatchResult | null | undefined,
  presence: Record<Uid, MatchPresenceValue> | null | undefined,
  now: number,
  limits: Pick<Limits, 'disputeWindowMs'> = LIMITS,
): Outcome {
  if (!meta) return { kind: 'open' };
  return matchOutcome(meta, result, presence, now, limits);
}

/**
 * The server time at which a claimed (not yet final) result becomes final with
 * no further writes: disputeWindowMs after the claim. Null when the outcome is
 * not `claimed`. Only an `ok` or a dispute can settle it sooner; presence plays
 * no part (its parameter stays for the callers).
 */
export function nextFinalityAt(
  meta: Pick<MatchMeta, 'a' | 'b'>,
  result: MatchResult | null | undefined,
  presence: Record<Uid, MatchPresenceValue> | null | undefined,
  now: number,
  limits: Pick<Limits, 'disputeWindowMs'> = LIMITS,
): number | null {
  if (matchOutcome(meta, result, presence, now, limits).kind !== 'claimed') return null;
  const at = result?.claim?.at;
  return typeof at === 'number' ? at + limits.disputeWindowMs : null;
}

/** A rule-checked forfeit (abandon, noreveal, noancient). Like a concede, it is final as soon as it is written. */
export function isForfeit(why: ClaimWhy): boolean {
  return (FORFEIT_WHYS as readonly ClaimWhy[]).includes(why);
}

/** Clamps a seq into the dispute rule's range (an integer 0 … maxSeq). */
export function disputeSeq(seq: number, limits: Pick<Limits, 'maxSeq'>): number {
  if (!Number.isFinite(seq)) return 0;
  return Math.min(Math.max(0, Math.floor(seq)), limits.maxSeq);
}

export function isDisputeWhy(v: unknown): v is DisputeWhy {
  return typeof v === 'string' && (DISPUTE_WHYS as readonly string[]).includes(v);
}

/** The JSON saved under DEBUG_STORAGE_PREFIX + mid when a match ends as no contest (§9). */
export interface DebugLog {
  readonly v: number;
  readonly mid: MatchId;
  readonly me: Uid;
  /** Local ms (Date.now()); only used to keep the newest logs. */
  readonly savedAt: number;
  /** The dispute or void reason. */
  readonly why: string;
  /** The seq the no contest refers to. */
  readonly seq: number;
  /** What this client found, when it was the one that disputed. */
  readonly detail?: string;
  readonly meta: MatchMeta | null;
  readonly setup: MatchSetup | null;
  readonly head: MatchHead | null;
  /** The raw log as read, keyed by action key. */
  readonly actions: Record<string, unknown>;
  readonly presence: Record<Uid, MatchPresenceValue> | null;
  readonly result: MatchResult | null;
  /** This client's timeless digest per seq (index = seq; 0 is the start state). */
  readonly digests: readonly string[];
  readonly userAgent: string;
}

export function buildDebugLog(fields: Omit<DebugLog, 'v' | 'userAgent'> & { readonly userAgent?: string }): DebugLog {
  const ua = fields.userAgent
    ?? (typeof navigator !== 'undefined' && typeof navigator.userAgent === 'string' ? navigator.userAgent : 'unknown');
  return { v: PROTOCOL_VERSION, ...fields, userAgent: ua };
}
