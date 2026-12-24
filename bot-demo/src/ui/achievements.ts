// The achievements as the player sees them: names, what to do for them, how far the player is, which
// one comes next, and which part of a card back each of them opens. What proves each row is in
// docs/multiplayer/CONTRACT.md §4.15; what the player has comes from net/achievements.ts (the record)
// and net/achievementRows.ts (the counts).

import { BIG_COMBAT } from '../match/observe';
import type { AchievementCounts } from '../net/achievementRows';
import { WILLOW_LESSONS, type AchievementRecord, type Proof } from '../net/achievements';
import {
  ANCIENT_IDS,
  CUP_BADGES,
  CUP_CROWN_MIN,
  GIANT_GAIN,
  NIGHTS_NEEDED,
  RATED_ACHIEVEMENTS,
  SKIN_LOCKS,
  isCupKey,
  type AchievementId,
  type ConfigElo,
  type SkinLock,
} from '../net/contract';
import { pushIdTime } from '../net/pushId';
import type { EmblemName } from './emblem';
import { partName } from './skin';

/** What progress is counted from. */
export interface Standing {
  readonly record: AchievementRecord;
  readonly counts: AchievementCounts;
  /** config/elo; null while it is not known. */
  readonly elo: ConfigElo | null;
}

/** `have` of `of`, where counting begins at `from`. Null for what can't be counted yet. */
type Count = (standing: Standing) => { readonly have: number; readonly of: number; readonly from?: number } | null;

export interface Achievement {
  /** Its rows in the record. It is unlocked once all of them are there. */
  readonly rows: readonly AchievementId[];
  readonly name: string;
  readonly how: string;
  readonly emblem: EmblemName;
  /** Who can unlock it: everybody online, with an account only (ranked games), or in any game, also against Willow. */
  readonly where: 'online' | 'ranked' | 'any';
  /** How hard it is among all of them, 1 the easiest: a profile shows the three hardest. */
  readonly rank: number;
  /** Left out where one time is enough. */
  readonly count?: Count;
}

const { win10, win50, run3, run5, expert, master } = RATED_ACHIEVEMENTS;
const wins = (of: number): Count => ({ counts }) => ({ have: counts.rating?.w ?? 0, of });
const inARow = (of: number): Count => ({ counts }) => ({ have: Math.max(0, counts.rating?.st ?? 0), of });
const inTheCup = (of: number): Count => ({ counts }) => ({ have: counts.cup, of });
/** From the rating that everybody starts with. */
const rating = (of: number): Count => ({ counts, elo }) => elo && { have: counts.rating?.r ?? elo.start, of, from: elo.start };

/** In the order of the tab. */
export const ACHIEVEMENTS: readonly Achievement[] = [
  { rows: ['first'], name: 'First steps', how: 'Finish your first online game.', emblem: 'leaf', where: 'online', rank: 1 },
  { rows: ['win1'], name: 'First blood', how: 'Win a ranked game.', emblem: 'sword', where: 'ranked', rank: 4 },
  { rows: ['win10'], name: 'Ten wins', how: `Win ${win10.min} ranked games.`, emblem: 'sword', where: 'ranked', rank: 7, count: wins(win10.min) },
  { rows: ['run3'], name: 'On a roll', how: `Win ${run3.min} ranked games in a row.`, emblem: 'star', where: 'ranked', rank: 6, count: inARow(run3.min) },
  // Games against other players only: placement games against Willow don't count here (N20.10).
  { rows: ['settled'], name: 'Settled', how: 'Finish your placement games against other players.', emblem: 'tree', where: 'ranked', rank: 5, count: ({ counts, elo }) => elo && { have: counts.rating ? counts.rating.w + counts.rating.l : 0, of: elo.place } },
  { rows: ['run5'], name: 'Unstoppable', how: `Win ${run5.min} ranked games in a row.`, emblem: 'star', where: 'ranked', rank: 18, count: inARow(run5.min) },
  { rows: ['bronze'], name: 'Cup player', how: `Score ${CUP_BADGES.bronze} points in a Saturday Cup.`, emblem: 'crown', where: 'ranked', rank: 8, count: inTheCup(CUP_BADGES.bronze) },
  { rows: ['silver'], name: 'Cup silver', how: `Score ${CUP_BADGES.silver} points in a Saturday Cup.`, emblem: 'crown', where: 'ranked', rank: 13, count: inTheCup(CUP_BADGES.silver) },
  { rows: ANCIENT_IDS, name: 'Five roads', how: 'Win a ranked game with each of the five Ancients.', emblem: 'eye', where: 'ranked', rank: 14, count: ({ record }) => ({ have: ANCIENT_IDS.filter((id) => record.got[id] !== undefined).length, of: ANCIENT_IDS.length }) },
  { rows: ['nights'], name: 'Night shift', how: `Win a ranked game on ${NIGHTS_NEEDED} different days.`, emblem: 'moon', where: 'ranked', rank: 15, count: ({ counts }) => ({ have: counts.nights, of: NIGHTS_NEEDED }) },
  { rows: ['giant'], name: 'Giant slayer', how: `Win ${GIANT_GAIN} rating points in one game.`, emblem: 'flame', where: 'ranked', rank: 16 },
  { rows: ['imagine'], name: 'Imagination', how: 'Win a ranked game by Field of Imagination.', emblem: 'eye', where: 'ranked', rank: 17 },
  { rows: ['expert'], name: 'Expert', how: `Reach a rating of ${expert.min}.`, emblem: 'tree', where: 'ranked', rank: 21, count: rating(expert.min) },
  { rows: ['master'], name: 'Master', how: `Reach a rating of ${master.min}.`, emblem: 'gem', where: 'ranked', rank: 24, count: rating(master.min) },
  { rows: ['win50'], name: 'Fifty wins', how: `Win ${win50.min} ranked games.`, emblem: 'sword', where: 'ranked', rank: 22, count: wins(win50.min) },
  { rows: ['gold'], name: 'Cup gold', how: `Score ${CUP_BADGES.gold} points in a Saturday Cup.`, emblem: 'crown', where: 'ranked', rank: 20, count: inTheCup(CUP_BADGES.gold) },
  { rows: ['champion'], name: 'Champion', how: `Win a Saturday Cup with at least ${CUP_CROWN_MIN} points.`, emblem: 'crown', where: 'ranked', rank: 23 },
  { rows: ['willow'], name: 'Willow bows', how: 'Beat Willow.', emblem: 'bug', where: 'any', rank: 2 },
  { rows: ['ritual'], name: 'Ritualist', how: 'Complete a ritual.', emblem: 'shroom', where: 'any', rank: 3 },
  { rows: ['above'], name: 'From above', how: 'Win with damage from flyers only.', emblem: 'wing', where: 'any', rank: 9 },
  { rows: ['times'], name: 'Multiplied', how: `Deal ${BIG_COMBAT} damage in one combat.`, emblem: 'gem', where: 'any', rank: 10, count: ({ record }) => ({ have: record.combat, of: BIG_COMBAT }) },
  { rows: ['teacher'], name: "Willow's teacher", how: `Beat Willow ${WILLOW_LESSONS} times.`, emblem: 'bug', where: 'any', rank: 19, count: ({ record }) => ({ have: record.willow, of: WILLOW_LESSONS }) },
  { rows: ['thread'], name: 'By a thread', how: 'Win with 1 WP left.', emblem: 'drop', where: 'any', rank: 11 },
  { rows: ['untouched'], name: 'Untouched', how: 'Win without losing a being.', emblem: 'leaf', where: 'any', rank: 12 },
];

type Got = AchievementRecord['got'];

export function isUnlocked({ rows }: Achievement, got: Got): boolean {
  return rows.every((id) => got[id] !== undefined);
}

/** A cup's key is its day, and its first hour is 20:00 UTC, or 19:00 in summer. */
const timeOf = (proof: Proof): number => (typeof proof === 'number' ? proof : isCupKey(proof) ? Date.parse(`${proof}T20:00Z`) : pushIdTime(proof));

/** The part of a card back that it opens, "Pattern: Waves"; null for none. */
export function partOf({ rows }: Achievement): string | null {
  const lock = SKIN_LOCKS.find((lock) => 'rows' in lock && lock.rows[0] === rows[0]);
  return lock ? partName(lock.part, lock.code) : null;
}

/** What opens these parts: "Complete a ritual and beat Willow to unlock this." Parts that are bought say nothing. */
export function howToUnlock(locks: readonly SkinLock[]): string {
  const hows = locks.flatMap((lock) => ('rows' in lock ? ACHIEVEMENTS.filter(({ rows }) => rows.includes(lock.rows[0])) : []))
    .map(({ how }, i) => (i === 0 ? how[0] : how[0].toLowerCase()) + how.slice(1, -1));
  return `${hows.join(' and ')} to unlock this.`;
}

/** When it was unlocked, with the last of its rows; null while it isn't. */
export function unlockedAt(achievement: Achievement, got: Got): number | null {
  return isUnlocked(achievement, got) ? Math.max(...achievement.rows.map((id) => timeOf(got[id]!))) : null;
}

/** What these new rows have unlocked. */
export function unlockedBy(fresh: readonly AchievementId[], got: Got): Achievement[] {
  return ACHIEVEMENTS.filter((achievement) => achievement.rows.some((id) => fresh.includes(id)) && isUnlocked(achievement, got));
}

/** The hardest ones that are unlocked, the hardest first. */
export function bestOf(got: Got, most = 3): Achievement[] {
  return ACHIEVEMENTS.filter((achievement) => isUnlocked(achievement, got)).sort((a, b) => b.rank - a.rank).slice(0, most);
}

export interface Progress {
  readonly have: number;
  readonly of: number;
  /** The part that is done, from 0 to 1. */
  readonly share: number;
}

/** How far the player is; null where there is nothing to count. */
export function progressOf({ count }: Achievement, standing: Standing): Progress | null {
  const counted = count?.(standing);
  if (!counted) return null;
  const { have, of, from = 0 } = counted;
  return { have: Math.min(have, of), of, share: Math.min(1, Math.max(0, (have - from) / (of - from))) };
}

/** The one that the player has come closest to, of those open to them; null when there is none left. */
export function nextOf(standing: Standing, hasAccount: boolean): Achievement | null {
  const share = (achievement: Achievement) => progressOf(achievement, standing)?.share ?? 0;
  return ACHIEVEMENTS
    .filter((achievement) => !isUnlocked(achievement, standing.record.got) && (hasAccount || achievement.where !== 'ranked'))
    .reduce<Achievement | null>((best, next) => (best === null || share(next) > share(best) ? next : best), null);
}
