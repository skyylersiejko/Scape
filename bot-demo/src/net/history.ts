// A player's ranked games, history/{uid} (CONTRACT.md §4.12): what a profile shows, what achievements
// rest on, and what staff look at.

import type { Uid } from '../game/actions/types';
import { HISTORY_WHYS, MATCH_ID_RE, isUid, type HistoryWhy, type MatchId } from './contract';
import { byText, field } from './rows';

/** One ranked game as the player saw it, from history/{uid}/{mid}. */
export interface Game {
  readonly mid: MatchId;
  readonly opponent: Uid;
  /** The opponent's username then, as stored. Show it with displayText(), as text. */
  readonly name: string;
  readonly won: boolean;
  /** How the rating changed: 0 in placement, less than the stake at the floor. */
  readonly change: number;
  /** The rating after the game. */
  readonly rating: number;
  readonly why: HistoryWhy;
  readonly at: number;
}

/** Games from history rows as [mid, value] pairs, the newest first. A malformed row is left out. */
export function gamesOf(entries: Iterable<readonly [string, unknown]>): Game[] {
  const games: Game[] = [];
  for (const [mid, row] of entries) {
    const [o, n, w, d, r, why, at] = ['o', 'n', 'w', 'd', 'r', 'why', 'at'].map((key) => field(row, key));
    if (!MATCH_ID_RE.test(mid) || !isUid(o) || typeof n !== 'string' || typeof w !== 'boolean') continue;
    if (![d, r, at].every((x) => typeof x === 'number' && Number.isFinite(x))) continue;
    if (!(HISTORY_WHYS as readonly unknown[]).includes(why)) continue;
    games.push({ mid, opponent: o, name: n, won: w, change: d as number, rating: r as number, why: why as HistoryWhy, at: at as number });
  }
  return games.sort((x, y) => y.at - x.at || byText(y.mid, x.mid));
}
