// The list of achievements (ui/achievements.ts): that it has every row of the contract once, what is
// unlocked and since when, how far the player is, which three are the hardest, what comes next, and
// which part of a card back each opens.
import { describe, expect, it } from 'vitest';
import type { AchievementCounts } from '../../src/net/achievementRows';
import type { AchievementRecord } from '../../src/net/achievements';
import { ACHIEVEMENT_IDS, ANCIENT_IDS, CUP_ACHIEVEMENTS, RATED_ACHIEVEMENTS, REPORTED_ACHIEVEMENTS, SKIN_LOCKS, locksOf, type ConfigElo } from '../../src/net/contract';
import { pushIdTime } from '../../src/net/pushId';
import { ACHIEVEMENTS, bestOf, howToUnlock, isUnlocked, nextOf, partOf, progressOf, unlockedAt, unlockedBy, type Standing } from '../../src/ui/achievements';

/** Two match ids, the second from a later match. */
const MIDS = ['-OdAz---aaaaaaaaaaaa', '-OdB9---aaaaaaaaaaaa'];
const elo = { start: 1200, place: 10 } as ConfigElo;
const standing = (record: Partial<AchievementRecord> = {}, counts: Partial<AchievementCounts> = {}, known: ConfigElo | null = elo): Standing => ({
  record: { of: null, got: {}, willow: 0, willowGames: 0, willowPast: [], combat: 0, ...record }, counts: { rating: null, nights: 0, cup: 0, ...counts }, elo: known,
});
const named = (name: string) => ACHIEVEMENTS.find((achievement) => achievement.name === name)!;
const progress = (name: string, of: Standing) => {
  const { have, of: goal, share } = progressOf(named(name), of) ?? { have: null, of: null, share: null };
  return [have, goal, share];
};

describe('the list', () => {
  it('has every row of the contract once, every name once, and an order of rank', () => {
    expect(ACHIEVEMENTS.flatMap(({ rows }) => rows).sort()).toEqual([...ACHIEVEMENT_IDS].sort());
    expect(new Set(ACHIEVEMENTS.map(({ name }) => name)).size).toBe(ACHIEVEMENTS.length);
    expect(ACHIEVEMENTS.map(({ rank }) => rank).sort((a, b) => a - b)).toEqual(ACHIEVEMENTS.map((_, i) => i + 1));
  });

  it('says where each can be unlocked, as the contract has it', () => {
    const where = (is: string) => ACHIEVEMENTS.filter((achievement) => achievement.where === is).flatMap(({ rows }) => rows).sort();
    expect(where('any')).toEqual([...REPORTED_ACHIEVEMENTS].sort());
    expect(where('online')).toEqual(['first']); // a casual game is enough
    expect(where('ranked')).toEqual([...Object.keys(RATED_ACHIEVEMENTS), 'nights', 'giant', 'imagine', ...ANCIENT_IDS, ...CUP_ACHIEVEMENTS].filter((id) => id !== 'first').sort());
  });
});

describe('unlocked', () => {
  it('with its row; Five roads with all five of them', () => {
    expect([isUnlocked(named('First blood'), {}), isUnlocked(named('First blood'), { win1: 5 })]).toEqual([false, true]);
    const four = Object.fromEntries(ANCIENT_IDS.slice(0, 4).map((id) => [id, 5]));
    expect([isUnlocked(named('Five roads'), four), isUnlocked(named('Five roads'), { ...four, [ANCIENT_IDS[4]]: 6 })]).toEqual([false, true]);
  });

  it('since the time of the row, of the match that proves it, or of the last of several', () => {
    expect(unlockedAt(named('First blood'), { win1: 5 })).toBe(5);
    expect(unlockedAt(named('First blood'), {})).toBeNull();
    expect(unlockedAt(named('Giant slayer'), { giant: MIDS[0] })).toBe(pushIdTime(MIDS[0]));
    const roads = Object.fromEntries(ANCIENT_IDS.map((id, i) => [id, i === 2 ? MIDS[1] : MIDS[0]]));
    expect(unlockedAt(named('Five roads'), roads)).toBe(pushIdTime(MIDS[1]));
  });

  it('since the day of the cup that proves it', () => {
    expect(unlockedAt(named('Cup silver'), { silver: '2026-12-19' })).toBe(Date.UTC(2026, 11, 19, 20));
  });

  it('by new rows: what they complete, and not what they only bring closer', () => {
    const names = (fresh: Parameters<typeof unlockedBy>[0], got: AchievementRecord['got']) => unlockedBy(fresh, got).map(({ name }) => name);
    expect(names(['win1'], { win1: 5, ritual: 4 })).toEqual(['First blood']);
    expect(names([], { win1: 5 })).toEqual([]);
    const four = Object.fromEntries(ANCIENT_IDS.slice(0, 4).map((id) => [id, 5]));
    expect(names([ANCIENT_IDS[3]], four)).toEqual([]);
    expect(names([ANCIENT_IDS[4]], { ...four, [ANCIENT_IDS[4]]: 5 })).toEqual(['Five roads']);
  });

  it('the hardest first, three of them', () => {
    const got = { first: 1, willow: 1, win1: 1, giant: 1, master: 1 };
    expect(bestOf(got).map(({ name }) => name)).toEqual(['Master', 'Giant slayer', 'First blood']);
    expect(bestOf(got, 1)).toHaveLength(1);
    expect(bestOf({})).toEqual([]);
  });
});

describe('progress', () => {
  const rating = { r: 1250, g: 5, w: 3, l: 1, st: 2 }; // one placement game against Willow: g - w - l

  it('counts what the player has of what is needed', () => {
    const now = standing({ got: { misty_isle: 5, nest_of_swarm: 5, cavern_of_the_see: 5 }, willow: 5, combat: 12 }, { rating, nights: 2 });
    expect(progress('Ten wins', now)).toEqual([3, 10, 0.3]);
    expect(progress('Fifty wins', now)).toEqual([3, 50, 0.06]);
    expect(progress('On a roll', now)).toEqual([2, 3, 2 / 3]);
    expect(progress('Unstoppable', now)).toEqual([2, 5, 0.4]);
    expect(progress('Settled', now)).toEqual([4, 10, 0.4]);
    expect(progress('Night shift', now)).toEqual([2, 7, 2 / 7]);
    expect(progress('Five roads', now)).toEqual([3, 5, 0.6]);
    expect(progress("Willow's teacher", now)).toEqual([5, 25, 0.2]);
    expect(progress('Multiplied', now)).toEqual([12, 20, 0.6]);
  });

  it('the points of the cup that is on, for each of its three badges; Champion has none to show', () => {
    const now = standing({}, { cup: 9 });
    expect([progress('Cup player', now), progress('Cup silver', now), progress('Cup gold', now)]).toEqual([[6, 6, 1], [9, 12, 0.75], [9, 20, 0.45]]);
    expect(progressOf(named('Champion'), now)).toBeNull();
  });

  it('a rating from where everybody starts', () => {
    const at = (r: number) => progress('Expert', standing({}, { rating: { ...rating, r } }));
    expect([at(1250), at(1200), at(1150), at(1400)]).toEqual([[1250, 1400, 0.25], [1200, 1400, 0], [1150, 1400, 0], [1400, 1400, 1]]);
    expect(progress('Master', standing({}, { rating }))).toEqual([1250, 1600, 0.125]);
    expect(progress('Master', standing())).toEqual([1200, 1600, 0]); // no ranked game yet
  });

  it('losses in a row are none of the wins needed', () => {
    expect(progress('On a roll', standing({}, { rating: { ...rating, st: -4 } }))).toEqual([0, 3, 0]);
  });

  it('nothing for what one time is enough for, and nothing while the settings are not known', () => {
    for (const name of ['First steps', 'First blood', 'Giant slayer', 'Willow bows', 'By a thread']) expect([name, progressOf(named(name), standing())]).toEqual([name, null]);
    for (const name of ['Settled', 'Expert', 'Master']) expect([name, progressOf(named(name), standing({}, { rating }, null))]).toEqual([name, null]);
  });
});

describe('what comes next', () => {
  it('the one that is closest; of several as close, the first of the list', () => {
    const now = standing({ got: { first: 5 }, willow: 5 }, { rating: { r: 1216, g: 1, w: 1, l: 0, st: 1 } });
    expect(nextOf(now, true)?.name).toBe('On a roll'); // a third
    expect(nextOf(standing({ got: { first: 5 } }), true)?.name).toBe('First blood');
    expect(nextOf(standing(), true)?.name).toBe('First steps');
  });

  it('for a guest only what a guest can unlock', () => {
    expect(nextOf(standing({ got: { first: 5 } }), false)?.name).toBe('Willow bows');
    expect(nextOf(standing({ got: { first: 5, willow: 5 }, willow: 3, combat: 1 }), false)?.name).toBe("Willow's teacher");
    const all = Object.fromEntries([...REPORTED_ACHIEVEMENTS, 'first'].map((id) => [id, 5]));
    expect(nextOf(standing({ got: all }), false)).toBeNull();
    expect(nextOf(standing({ got: all }), true)?.name).toBe('First blood');
  });

  it('nothing once everything is unlocked', () => {
    expect(nextOf(standing({ got: Object.fromEntries(ACHIEVEMENT_IDS.map((id) => [id, 5])) }), true)).toBeNull();
  });
});

describe('what they open of a card back', () => {
  it('every part that is earned opens with exactly one achievement, the one that names it', () => {
    const opening = ACHIEVEMENTS.filter((achievement) => partOf(achievement) !== null);
    const earned = SKIN_LOCKS.flatMap((lock) => ('rows' in lock ? [[...lock.rows]] : []));
    expect(opening.map(({ rows }) => [...rows]).sort()).toEqual(earned.sort());
    expect([partOf(named("Willow's teacher")), partOf(named('Imagination')), partOf(named('Five roads')), partOf(named('First blood'))])
      .toEqual(['Pattern: Waves', 'Color: Violet', 'Emblem: Eye', null]);
  });

  it('one sentence says how to open one or more of them', () => {
    expect(howToUnlock(locksOf('001f7'))).toBe('Win a ranked game with each of the five Ancients to unlock this.');
    expect(howToUnlock(locksOf('381fb'))).toBe('Complete a ritual and finish your placement games against other players and win with 1 WP left to unlock this.');
  });
});
