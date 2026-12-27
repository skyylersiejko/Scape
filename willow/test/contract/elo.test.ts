// The Elo table and the arithmetic of one applied ranked game. The table and
// every row below were worked out by hand or copied from the plan, never from
// the code, because the rules recompute the same numbers and refuse any other.
import { describe, expect, it } from 'vitest';
import {
  ELO_BUCKET, ELO_K, applyDeltas, eloGain, eloRows, newPairRow, newRatingRow, newWalletRow, rankedStakes, stakeFor,
} from '../../src/net/elo';
import { ELO_ROW_RE, type EloRows } from '../../src/net/contract';

const OPEN = 1e9;
/** PLAN Appendix C: row, lo, hi, g. */
const TABLE: ReadonlyArray<readonly [string, number, number, number]> = [
  ['r00', -OPEN, -387, 29], ['r01', -387, -362, 29], ['r02', -362, -337, 28], ['r03', -337, -312, 28],
  ['r04', -312, -287, 27], ['r05', -287, -262, 27], ['r06', -262, -237, 26], ['r07', -237, -212, 25],
  ['r08', -212, -187, 24], ['r09', -187, -162, 23], ['r10', -162, -137, 23], ['r11', -137, -112, 22],
  ['r12', -112, -87, 20], ['r13', -87, -62, 19], ['r14', -62, -37, 18], ['r15', -37, -12, 17],
  ['r16', -12, 13, 16], ['r17', 13, 38, 15], ['r18', 38, 63, 14], ['r19', 63, 88, 13],
  ['r20', 88, 113, 12], ['r21', 113, 138, 10], ['r22', 138, 163, 9], ['r23', 163, 188, 9],
  ['r24', 188, 213, 8], ['r25', 213, 238, 7], ['r26', 238, 263, 6], ['r27', 263, 288, 5],
  ['r28', 288, 313, 5], ['r29', 313, 338, 4], ['r30', 338, 363, 4], ['r31', 363, 388, 3],
  ['r32', 388, OPEN, 3],
];
const rows = eloRows();

describe('the Elo table', () => {
  it('is the approved one, row for row', () => {
    expect(ELO_K).toBe(32);
    expect(ELO_BUCKET).toBe(25);
    expect(rows).toEqual(Object.fromEntries(TABLE.map(([key, lo, hi, g]) => [key, { lo, hi, g }])));
  });

  it('has 33 rows that cover every difference once: contiguous and half-open', () => {
    const keys = Object.keys(rows);
    expect(keys).toHaveLength(33);
    for (const key of keys) expect(key).toMatch(ELO_ROW_RE);
    const list = Object.values(rows);
    for (let i = 1; i < list.length; i++) expect(list[i].lo, keys[i]).toBe(list[i - 1].hi);
    for (let d = -1_000; d <= 1_000; d++) {
      expect(list.filter((r) => r.lo <= d && d < r.hi), String(d)).toHaveLength(1);
    }
  });

  it('is fair: what one side gains by winning and the other by winning always add up to K', () => {
    for (let k = -16; k <= 16; k++) expect(eloGain(k) + eloGain(-k), String(k)).toBe(32);
    for (let d = -1_000; d <= 1_000; d++) {
      const s = rankedStakes(rows, 1_500 + d, 1_500);
      expect(s && s.sa + s.sb, String(d)).toBe(32);
    }
  });

  it('has the spot values, and an upset never pays less than an expected win', () => {
    expect([0, 4, -4, 8, 16, -16].map((k) => eloGain(k))).toEqual([16, 12, 20, 8, 3, 29]);
    for (let k = -15; k <= 16; k++) expect(eloGain(k), String(k)).toBeLessThanOrEqual(eloGain(k - 1));
  });
});

describe('stakes', () => {
  it('finds the row on both sides of every edge', () => {
    for (const [key, lo, hi, g] of TABLE) {
      for (const d of [lo, hi - 1]) expect(stakeFor(rows, d), `${key} ${d}`).toEqual({ q: key, s: g });
    }
  });

  it('a pairing: 1250 against 1180', () => {
    expect(rankedStakes(rows, 1_250, 1_180)).toEqual({ qa: 'r19', sa: 13, qb: 'r13', sb: 19 });
    expect(rankedStakes(rows, 1_180, 1_250)).toEqual({ qa: 'r13', sa: 19, qb: 'r19', sb: 13 });
    expect(rankedStakes(rows, 1_200, 1_200)).toEqual({ qa: 'r16', sa: 16, qb: 'r16', sb: 16 });
    expect(rankedStakes(rows, 1_600, 1_200)).toEqual({ qa: 'r32', sa: 3, qb: 'r00', sb: 29 });
  });

  it('is null when the table is missing or has a hole, so a pairing is never built on a guess', () => {
    for (const table of [null, undefined, {}]) {
      expect(stakeFor(table, 0)).toBeNull();
      expect(rankedStakes(table, 1_200, 1_200)).toBeNull();
    }
    const { r13: _hole, ...rest } = rows;
    expect(rankedStakes(rest as EloRows, 1_250, 1_180)).toBeNull();
    expect(rankedStakes(rest as EloRows, 1_180, 1_250)).toBeNull();
    expect(rankedStakes(rest as EloRows, 1_200, 1_200)).not.toBeNull();
  });
});

describe('applyDeltas', () => {
  const meta = { a: 'alice', b: 'bob', sa: 13, sb: 19, pl: false };

  it('the winner gains its own stake, the loser loses the same', () => {
    expect(applyDeltas(meta, 'alice')).toEqual({ da: 13, db: -13 });
    expect(applyDeltas(meta, 'bob')).toEqual({ da: -19, db: 19 });
  });

  it('moves nothing in a placement game, and refuses a winner who did not play', () => {
    expect(applyDeltas({ ...meta, pl: true }, 'alice')).toEqual({ da: 0, db: 0 });
    expect(applyDeltas({ ...meta, pl: true }, 'bob')).toEqual({ da: 0, db: 0 });
    expect(() => applyDeltas(meta, 'carol')).toThrow(/not in this match/);
    expect(() => applyDeltas({ ...meta, pl: true }, '')).toThrow(/not in this match/);
  });
});

describe('newRatingRow', () => {
  const D = 20_804;
  const FLOOR = 100;
  const alice = { r: 1_250, g: 14, w: 8, l: 6, st: 2, bs: 3, best: 1_262, dd: D, dn: 4 };
  const bob = { r: 1_180, g: 30, w: 15, l: 15, st: -1, bs: 4, best: 1_240, dd: D - 1, dn: 7 };

  it('a loss ends a winning streak; a win ends a losing one and starts the new day\'s count', () => {
    expect(newRatingRow(alice, -19, false, FLOOR, D)).toEqual({ r: 1_231, g: 15, w: 8, l: 7, st: -1, bs: 3, best: 1_262, dd: D, dn: 5 });
    expect(newRatingRow(bob, 19, true, FLOOR, D)).toEqual({ r: 1_199, g: 31, w: 16, l: 15, st: 1, bs: 4, best: 1_240, dd: D, dn: 1 });
  });

  it('streaks go on, and set the best streak and the best rating when they pass them', () => {
    expect(newRatingRow({ ...alice, st: 3 }, 13, true, FLOOR, D)).toEqual({ r: 1_263, g: 15, w: 9, l: 6, st: 4, bs: 4, best: 1_263, dd: D, dn: 5 });
    expect(newRatingRow(bob, -13, false, FLOOR, D)).toEqual({ r: 1_167, g: 31, w: 15, l: 16, st: -2, bs: 4, best: 1_240, dd: D, dn: 1 });
  });

  it('a first game starts every streak from 0', () => {
    const fresh = { r: 1_200, g: 0, w: 0, l: 0, st: 0, bs: 0, best: 1_200, dd: 0, dn: 0 };
    expect(newRatingRow(fresh, 0, true, FLOOR, D)).toEqual({ r: 1_200, g: 1, w: 1, l: 0, st: 1, bs: 1, best: 1_200, dd: D, dn: 1 });
    expect(newRatingRow(fresh, 0, false, FLOOR, D)).toEqual({ r: 1_200, g: 1, w: 0, l: 1, st: -1, bs: 0, best: 1_200, dd: D, dn: 1 });
  });

  it('stops at the floor', () => {
    expect(newRatingRow({ ...bob, r: 110 }, -16, false, FLOOR, D).r).toBe(100);
    expect(newRatingRow({ ...bob, r: 116 }, -16, false, FLOOR, D).r).toBe(100);
    expect(newRatingRow({ ...bob, r: 117 }, -16, false, FLOOR, D).r).toBe(101);
    expect(newRatingRow({ ...bob, r: 100 }, -16, false, FLOOR, D).r).toBe(100);
  });
});

describe('newWalletRow and newPairRow', () => {
  const D = 20_804;
  const M = '-NtestMatch000000001';
  const OLD = '-NtestMatch000000000';
  const sp = { game: 10, firstWin: 30 };

  it('SP: 10 a game, and 30 more for the first win of the UTC day', () => {
    expect(newWalletRow(null, false, D, sp, M)).toEqual({ sp: 10, fw: 0, m: M });
    expect(newWalletRow(null, true, D, sp, M)).toEqual({ sp: 40, fw: D, m: M });
    // A second win on the same day, a loss after a win, and the first win of the next day.
    expect(newWalletRow({ sp: 40, fw: D, m: OLD }, true, D, sp, M)).toEqual({ sp: 50, fw: D, m: M });
    expect(newWalletRow({ sp: 40, fw: D, m: OLD }, false, D, sp, M)).toEqual({ sp: 50, fw: D, m: M });
    expect(newWalletRow({ sp: 50, fw: D, m: OLD }, true, D + 1, sp, M)).toEqual({ sp: 90, fw: D + 1, m: M });
    // A loss on a new day keeps the old day, so that day's first win still pays.
    expect(newWalletRow({ sp: 50, fw: D, m: OLD }, false, D + 1, sp, M)).toEqual({ sp: 60, fw: D, m: M });
  });

  it('pair counters count one UTC day', () => {
    expect(newPairRow(null, D, M)).toEqual({ d: D, n: 1, m: M });
    expect(newPairRow({ d: D, n: 2, m: OLD }, D, M)).toEqual({ d: D, n: 3, m: M });
    expect(newPairRow({ d: D - 1, n: 6, m: OLD }, D, M)).toEqual({ d: D, n: 1, m: M });
  });
});
