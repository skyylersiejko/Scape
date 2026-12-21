// The record of this browser's player as it is stored (docs/multiplayer/CONTRACT.md §9): the
// achievements, and the games against Willow. Only what reads it is here, so that the start page can
// show Willow's games and wins without loading anything of the game. achievements.ts writes it.

import type { AncientId, Uid } from '../game/actions/types';
import { ACHIEVEMENT_IDS, ANCIENT_IDS, PAST_RESULTS, PAST_RING, isCupKey, isMatchId, type AchievementId, type PastResult } from './contract';
import { field, isCount, isObject, textAt } from './rows';
import type { KeyValueStore } from './store';

/** What proves an achievement: the time it was unlocked, or the match or the cup that shows it, by its key. */
export type Proof = number | string;
export function isProof(v: unknown): v is Proof {
  return isCount(v) || isMatchId(v) || isCupKey(v);
}

/** One game against Willow, as the lists of past games show it next to the online ones (past/{uid}). */
export interface WillowGame {
  readonly r: PastResult;
  /** The Ancients the player and Willow began with. */
  readonly a?: AncientId;
  readonly b?: AncientId;
  /** Turns, and seconds from the start to the end. */
  readonly t: number;
  readonly l: number;
  readonly at: number;
}

/** In localStorage, as JSON. */
export const DEVICE_ACHIEVEMENTS_KEY = 'scape_achievements_v1';
export interface AchievementRecord {
  /** The account it belongs to; null while only guests have played here. */
  readonly of: Uid | null;
  readonly got: Readonly<Partial<Record<AchievementId, Proof>>>;
  /** Games won against Willow. */
  readonly willow: number;
  /** Games played against Willow to their end, won or lost. */
  readonly willowGames: number;
  /** The last PAST_RING of them, oldest first. */
  readonly willowPast: readonly WillowGame[];
  /** The most damage in one combat. */
  readonly combat: number;
}

export const EMPTY_RECORD: AchievementRecord = { of: null, got: {}, willow: 0, willowGames: 0, willowPast: [], combat: 0 };

/** The record as it is stored; whatever is not one counts as nothing. */
export function readRecord(store: KeyValueStore | null): AchievementRecord {
  let saved: unknown;
  try {
    saved = JSON.parse(store?.getItem(DEVICE_ACHIEVEMENTS_KEY) ?? 'null');
  } catch {
    return EMPTY_RECORD;
  }
  const proofs = ACHIEVEMENT_IDS.flatMap((id) => {
    const proof = field(field(saved, 'got'), id);
    return isProof(proof) ? [[id, proof] as const] : [];
  });
  const [willow, games, past, combat] = ['willow', 'willowGames', 'willowPast', 'combat'].map((key) => field(saved, key));
  const won = isCount(willow) ? willow : 0;
  return {
    of: textAt(saved, 'of'),
    got: Object.fromEntries(proofs),
    willow: won,
    // Wins were counted before games were: a record of then has its wins as its games.
    willowGames: Math.max(won, isCount(games) ? games : 0),
    willowPast: Array.isArray(past) ? past.flatMap((row) => willowGameOf(row) ?? []).slice(-PAST_RING) : [],
    combat: isCount(combat) ? combat : 0,
  };
}

function willowGameOf(raw: unknown): WillowGame | null {
  if (!isObject(raw)) return null;
  const { r, a, b, t, l, at } = raw;
  if (!(PAST_RESULTS as readonly unknown[]).includes(r) || !isCount(t) || !isCount(l) || !isCount(at)) return null;
  const ancient = (v: unknown) => (ANCIENT_IDS as readonly unknown[]).includes(v) ? v as AncientId : undefined;
  const [mine, theirs] = [ancient(a), ancient(b)];
  return { r: r as PastResult, ...(mine && { a: mine }), ...(theirs && { b: theirs }), t, l, at };
}

/** "Against Willow: 12 games, 5 wins"; null before the first game. */
export function willowLine({ willowGames, willow }: Pick<AchievementRecord, 'willowGames' | 'willow'>, lead = 'Against Willow'): string | null {
  if (willowGames === 0) return null;
  const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  return `${lead}: ${count(willowGames, 'game', 'games')}, ${count(willow, 'win', 'wins')}`;
}
