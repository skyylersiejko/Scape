// Placement games against Willow in the contract (N20.10; CONTRACT.md §4.12): the ticket, the update that starts such
// a game, the one that counts it, and what the achievements about ranked games count. The rules hold the same
// (test/rules/willow-placement.test.ts).
import { describe, expect, it } from 'vitest';
import {
  RATED_ACHIEVEMENTS,
  leaderboardRowPath,
  rankedQueueEntryPath,
  ratedCount,
  ratingPath,
  rkWtPath,
  willowPlacementUpdate,
  willowTicketUpdate,
  type RatingRow,
} from '../../src/net/contract';

const TS = { '.sv': 'timestamp' };
const ME = 'u'.repeat(28);
const DAY = 20_811;
const ROW: RatingRow = { r: 1216, g: 3, w: 1, l: 1, st: -1, bs: 1, best: 1232, dd: DAY - 1, dn: 4, at: 5, m: '-Nabcdefghijklmnopqr' };

describe('placement games against Willow in the contract', () => {
  it('the ticket is rk/wt/{uid}, made in the update that ends the ranked search', () => {
    expect(rkWtPath(ME)).toBe(`rk/wt/${ME}`);
    expect(() => rkWtPath('a/b')).toThrow();
    expect(willowTicketUpdate(ME, TS)).toEqual({ [rankedQueueEntryPath(ME)]: null, [`rk/wt/${ME}`]: { at: TS } });
  });

  it('the count: one game more and the day\'s count, nothing else, no match; the ticket goes', () => {
    const update = willowPlacementUpdate(ME, ROW, DAY, TS, { place: 10, board: { season: 'S1', name: 'alice' } });
    const { m, at, ...numbers } = ROW;
    expect(update).toEqual({ [ratingPath(ME)]: { ...numbers, g: 4, dd: DAY, dn: 1, at: TS }, [rkWtPath(ME)]: null });
    // The same day counts on.
    expect(willowPlacementUpdate(ME, { ...ROW, dd: DAY }, DAY, TS, { place: 10, board: null })[ratingPath(ME)]).toMatchObject({ g: 4, dd: DAY, dn: 5 });
  });

  it('the game that places goes on the board at the rating the player has; a banned player (no board) does not', () => {
    const placing = { ...ROW, g: 9 };
    const board = { season: 'S1', name: 'alice' };
    expect(willowPlacementUpdate(ME, placing, DAY, TS, { place: 10, board })).toMatchObject({ [leaderboardRowPath('S1', ME)]: { r: 1216, n: 'alice' } });
    expect(Object.keys(willowPlacementUpdate(ME, placing, DAY, TS, { place: 10, board: null }))).toEqual([ratingPath(ME), rkWtPath(ME)]);
    expect(Object.keys(willowPlacementUpdate(ME, ROW, DAY, TS, { place: 10, board }))).toEqual([ratingPath(ME), rkWtPath(ME)]); // not placed yet
  });

  it('achievements about ranked games count the games against real opponents: w + l, not g', () => {
    expect(RATED_ACHIEVEMENTS.first).toEqual({ f: 'wl', min: 1 });
    expect(RATED_ACHIEVEMENTS.settled).toEqual({ f: 'wl', min: 'place' });
    const willowOnly = { g: 10, w: 0, l: 0, bs: 0, best: 1200 };
    expect(ratedCount(willowOnly, 'wl')).toBe(0);
    expect(ratedCount(willowOnly, 'g')).toBe(10);
    expect(ratedCount({ ...willowOnly, w: 2, l: 3 }, 'wl')).toBe(5);
    expect(ratedCount({ ...willowOnly, w: 2, l: 3 }, 'w')).toBe(2);
  });
});
