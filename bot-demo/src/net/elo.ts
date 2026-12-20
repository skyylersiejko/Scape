// Ranked ratings: the Elo table and the numbers of a rating change.
//
// The rules can't compute a power, so the table lives in /config/elo/rows: 33
// rows of 25 rating points, each with the gain of a winner whose rating was that
// much above the loser's. A pairing looks up its two possible outcomes once and
// freezes them in the match's meta (qa, qb, sa, sb); an apply only adds what is
// frozen. So the table can change at any time without touching a match that is
// already being played.
//
// The arithmetic of one applied game (applyDeltas and the new rows) is in
// contract.ts, where applyUpdate() needs it, and is exported here again. The
// first rating, the floor and the number of placement games are /config values:
// read them there, never from a constant.
//
// Plain Node loads this file through type stripping (tools/config), so imports
// need their .ts ending and the rules at the top of contract.ts hold here too.
import type { Uid } from '../game/actions/types.ts';
import type { EloRow, EloRows, RankedMeta, RankedStakes } from './contract.ts';

export { applyDeltas, newPairRow, newRatingRow, newWalletRow } from './contract.ts';

/** The K-factor: a game between equals moves half of it. */
export const ELO_K = 32;
/** Rating points per row. */
export const ELO_BUCKET = 25;

/** Rows on each side of the even one: 33 in all, r00 to r32. */
const STEPS = 16;
/** The open ends of the first and the last row: no rating difference is this large. */
const OPEN_END = 1_000_000_000;

/**
 * What a winner gains who was `steps` buckets above the loser (negative: below):
 * K times the chance it had of losing, in whole points.
 */
export function eloGain(steps: number, K: number = ELO_K): number {
  return Math.round(K * (1 - 1 / (1 + 10 ** ((-ELO_BUCKET * steps) / 400))));
}

/**
 * The table, as config/elo/rows. Row r{k + 16} (k = -16 ... 16) holds every
 * difference d, the winner's rating minus the loser's, with lo <= d < hi: the
 * bucket of 25 around 25k. The first and the last row are open-ended.
 */
export function eloRows(K: number = ELO_K): EloRows {
  const rows: Record<string, EloRow> = {};
  for (let k = -STEPS; k <= STEPS; k++) {
    rows[`r${String(k + STEPS).padStart(2, '0')}`] = {
      lo: k === -STEPS ? -OPEN_END : ELO_BUCKET * k - 12,
      hi: k === STEPS ? OPEN_END : ELO_BUCKET * k + 13,
      g: eloGain(k, K),
    };
  }
  return rows;
}

/**
 * The row that holds the difference `d` and the gain it gives, or null when no
 * row does (a table that is missing or has a hole). The rules accept no other row.
 */
export function stakeFor(rows: EloRows | null | undefined, d: number): { q: string; s: number } | null {
  for (const [q, row] of Object.entries(rows ?? {})) {
    if (row.lo <= d && d < row.hi) return { q, s: row.g };
  }
  return null;
}

/**
 * What a pairing of `a` (rated ra) and `b` (rated rb) is about, for
 * rankedPairUpdate(): the winner gains its stake and the loser loses the same.
 * Null when the table has no row for them; then ranked is unavailable.
 */
export function rankedStakes(rows: EloRows | null | undefined, ra: number, rb: number): RankedStakes | null {
  const ifA = stakeFor(rows, ra - rb);
  const ifB = stakeFor(rows, rb - ra);
  return ifA && ifB && { qa: ifA.q, qb: ifB.q, sa: ifA.s, sb: ifB.s };
}

/** What a ranked match is about for this player, as its meta froze it at the pairing. */
export interface RankedTerms {
  /** Rating points gained by a win. */
  readonly win: number;
  /** Rating points lost by a loss, as a positive number; less just above config/elo/floor. */
  readonly lose: number;
  /** One of the two is in placement: neither rating moves, whatever `win` and `lose` say. */
  readonly placement: boolean;
}

/**
 * The terms of `me`, one of the two players (§6.12): `a` wins sa or loses sb, `b` wins sb or loses
 * sa. `floor` is config/elo/floor, below which no rating falls (§4.12): just above it, a loss costs
 * only what is left.
 */
export function termsOf(meta: RankedMeta, me: Uid, floor: number | undefined): RankedTerms {
  const isA = me === meta.a;
  const lose = isA ? meta.sb : meta.sa;
  const room = floor === undefined ? lose : Math.max(0, (isA ? meta.ra : meta.rb) - floor);
  return { win: isA ? meta.sa : meta.sb, lose: Math.min(lose, room), placement: meta.pl };
}

/** The terms in words, the same on every screen: "win +13 / lose −19" or "Placement game: no rating change". */
export function stakesOf(terms: RankedTerms): string {
  return terms.placement ? 'Placement game: no rating change' : `win +${terms.win} / lose ${terms.lose === 0 ? '0' : `−${terms.lose}`}`;
}
