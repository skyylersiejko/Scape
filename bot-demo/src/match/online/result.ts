// The result of a match, casual or ranked (CONTRACT.md §4.9 FINAL, §6.7), and
// the no-contest debug log (§9). Pure: the clock is a parameter.
import type { Uid } from '../../game/actions/types';
import {
  DISPUTE_WHYS, FORFEIT_WHYS, LIMITS, PROTOCOL_VERSION, finalAt, isDisputed, isRankedMeta, matchOutcome, otherPlayer,
  type ClaimWhy, type DisputeWhy, type HistoryWhy, type Limits, type MatchHead, type MatchId, type MatchMeta,
  type MatchPresenceValue, type MatchResult, type MatchSetup, type Outcome, type ResultClaim, type VoidWhy,
} from '../../net/contract';

/** True once the match has a claim, a void or a dispute: the log is frozen (§4.7). */
export function hasResult(result: MatchResult | null | undefined): boolean {
  return !!result?.claim || !!result?.void || isDisputed(result);
}

/** matchOutcome() with the session's limits (FINAL as the rules decide it, on the caller's server clock). */
export function outcomeAt(
  meta: Pick<MatchMeta, 'a' | 'b'> | null | undefined,
  result: MatchResult | null | undefined,
  now: number,
  limits: Pick<Limits, 'disputeWindowMs'> = LIMITS,
): Outcome {
  if (!meta) return { kind: 'open' };
  return matchOutcome(meta, result, now, limits);
}

/**
 * The server time at which a claimed (not yet final) result becomes final with
 * no further writes. Null when the outcome is not `claimed`. Only an `ok` or a
 * dispute can settle it sooner.
 */
export function nextFinalityAt(
  meta: Pick<MatchMeta, 'a' | 'b'>,
  result: MatchResult | null | undefined,
  now: number,
  limits: Pick<Limits, 'disputeWindowMs'> = LIMITS,
): number | null {
  return matchOutcome(meta, result, now, limits).kind === 'claimed' ? finalAt(result!.claim!, limits) : null;
}

// ── A ranked result, as a screen shows it (CONTRACT.md §6.12) ────────────────

/**
 * Where a ranked match's result stands. Times are server times (serverNow()).
 * The rating each player ends with (the floor applied) is in history/{uid}/{mid}.
 */
export type RankedResult =
  /** A casual match, or the meta has not been read. */
  | { readonly kind: 'unranked' }
  /** Ranked, and no claim, void or dispute yet. */
  | { readonly kind: 'open' }
  /** A claim that the claimer's opponent can still dispute until `until`, unless it confirms first. */
  | { readonly kind: 'confirming'; readonly w: Uid; readonly why: ClaimWhy; readonly until: number }
  /**
   * Final: both ratings change in a moment. `later`: this page tried and gave up for now
   * (retry-later); the next start (resolvePending) brings it home.
   */
  | { readonly kind: 'counting'; readonly w: Uid; readonly why: HistoryWhy; readonly later: boolean }
  /**
   * Applied, once: da and db are the changes of a and b (the meta's stakes, 0 in placement,
   * before the rating floor); mine and theirs the same for the viewer and its opponent (null
   * for an admin who watches). at: when.
   */
  | {
    readonly kind: 'applied'; readonly w: Uid; readonly why: HistoryWhy; readonly da: number; readonly db: number;
    readonly mine: number | null; readonly theirs: number | null; readonly placement: boolean; readonly at: number;
  }
  /** Disputed: no rating changes unless an admin's ruling names a winner. by: who disputed; since: the first one. */
  | { readonly kind: 'review'; readonly by: readonly Uid[]; readonly since: number }
  /** A no contest for good: a void, or a ruling that upheld the dispute ('ruled'). Nothing changes. */
  | { readonly kind: 'nocontest'; readonly why: VoidWhy | 'ruled' };

export interface RankedResultInput {
  readonly meta: MatchMeta | null;
  readonly result: MatchResult | null;
  readonly viewer: Uid;
  /** serverNow(). */
  readonly now: number;
  readonly limits: Pick<Limits, 'disputeWindowMs'>;
  /** How the page's last apply of the match ended (rankedActivity().last), or null. */
  readonly last?: string | null;
}

/** The ranked result of a match, from its meta and result node (pure). */
export function rankedResultOf(i: RankedResultInput): RankedResult {
  const { meta, result: r } = i;
  if (!isRankedMeta(meta)) return { kind: 'unranked' };
  const ruled = !!r?.ruling && r.ruling.w !== '';
  if (r?.applied) {
    const { w, da, db, at } = r.applied;
    const seat = i.viewer === meta.a ? 'a' : i.viewer === meta.b ? 'b' : null;
    return {
      kind: 'applied',
      w,
      why: ruled ? 'ruled' : (r.claim?.why ?? 'ruled'),
      da,
      db,
      mine: seat === 'a' ? da : seat === 'b' ? db : null,
      theirs: seat === 'a' ? db : seat === 'b' ? da : null,
      placement: meta.pl === true,
      at,
    };
  }
  if (r?.ruling) {
    return r.ruling.w === '' ? { kind: 'nocontest', why: 'ruled' } : { kind: 'counting', w: r.ruling.w, why: 'ruled', later: i.last === 'retry-later' };
  }
  if (isDisputed(r)) {
    const disputes = Object.entries(r!.dispute!);
    const since = Math.min(...disputes.map(([, d]) => (typeof d?.at === 'number' ? d.at : Number.POSITIVE_INFINITY)));
    return { kind: 'review', by: disputes.map(([uid]) => uid).sort(), since: Number.isFinite(since) ? since : 0 };
  }
  if (r?.void) return { kind: 'nocontest', why: r.void.why };
  const claim = r?.claim;
  if (!claim) return { kind: 'open' };
  if (matchOutcome(meta, r, i.now, i.limits).kind === 'final') {
    return { kind: 'counting', w: claim.w, why: claim.why, later: i.last === 'retry-later' };
  }
  return { kind: 'confirming', w: claim.w, why: claim.why, until: finalAt(claim, i.limits) };
}

/** A rule-checked forfeit (abandon, noreveal, noancient). Like a concede, it is final as soon as it is written. */
export function isForfeit(why: ClaimWhy): boolean {
  return (FORFEIT_WHYS as readonly ClaimWhy[]).includes(why);
}

/**
 * When `me` sends the rating change of a final claim (server time; 0: at once). The pages of both
 * players can, and the slower of two at the same moment would be refused, so they take turns: first
 * whoever claimed a forfeit (the other one is away, or missed a step of the setup) or won by a
 * concede, and both once the claimer's opponent has written ok; the other one from finalAt() on,
 * when the first may be gone.
 */
export function applyDueAt(
  meta: Pick<MatchMeta, 'a' | 'b'>,
  result: MatchResult & { readonly claim: ResultClaim },
  me: Uid,
  limits: Pick<Limits, 'disputeWindowMs'>,
): number {
  const { claim, ok } = result;
  const first = isForfeit(claim.why) ? claim.by : claim.why === 'concede' ? claim.w : '';
  return first === me || ok?.[otherPlayer(meta, claim.by)] !== undefined ? 0 : finalAt(claim, limits);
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
