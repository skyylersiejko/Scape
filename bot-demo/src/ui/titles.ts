// Rank titles: the word a rating carries, for every screen that shows a rating (the board, the
// ranked card, profiles). CONTRACT.md §4.14: the bands come from config/titles, and RANK_TITLES,
// the built-in copy, stands in when the database has none. During placement a player is
// "Provisional 4/10" instead. No rule reads titles: they are words, nothing more.
//
//   titleOf(configOf(client).value, { r: 1420, g: 37 }).text   // "Expert"
//   titleOf(config, { r: 1200, g: 4 }).text                    // "Provisional 4/10"
//   titleOf(config, { r: 1420 }).text                          // a row of the board: placed by the rules

import { RANK_TITLES, type ConfigTitle } from '../net/contract';
import type { ClientConfig } from '../net/config';

/** What a player is called while placement games are left. */
export const PROVISIONAL = 'Provisional';

/** What titleOf() reads of /config. CLOSED_CONFIG (nothing read yet) works too. */
export type TitleConfig = Pick<ClientConfig, 'titles' | 'elo'>;

export interface Placement {
  /** Ranked games played so far. */
  readonly played: number;
  /** Ranked games it takes: config/elo/place. */
  readonly of: number;
}

export interface RankTitle {
  /** The band's name, e.g. "Expert"; "Provisional" during placement. */
  readonly name: string;
  /** During placement, how far it is; null once placed, and when /config doesn't say how many games it takes. */
  readonly placement: Placement | null;
  /** What a screen shows: "Expert", or "Provisional 4/10". */
  readonly text: string;
}

/** The bands from the lowest up; equal lowest ratings by key, so the answer never depends on the database's order. */
function bands(titles: Readonly<Record<string, ConfigTitle>>): ConfigTitle[] {
  return Object.entries(titles)
    .filter(([, title]) => Number.isFinite(title.min) && title.name !== '')
    .sort(([kx, x], [ky, y]) => x.min - y.min || (kx < ky ? -1 : kx > ky ? 1 : 0))
    .map(([, title]) => title);
}

/**
 * The band of a rating: the title with the highest `min` at or below it, and the lowest band for
 * a rating below all of them. With no band at all, those of the built-in copy.
 */
export function bandOf(rating: number, titles: Readonly<Record<string, ConfigTitle>> = RANK_TITLES): ConfigTitle {
  const own = bands(titles);
  const list = own.length > 0 ? own : bands(RANK_TITLES);
  return list.findLast((title) => title.min <= rating) ?? list[0];
}

/**
 * The title of a player with rating `r` after `g` ranked games. Leave `g` out for a player who
 * is placed for sure, such as a row of the board (the rules take only placed players there).
 * While /config can't say how many games placement takes (config.elo is null), nobody is
 * called provisional: the band is all that can be known.
 */
export function titleOf(config: TitleConfig, player: { readonly r: number; readonly g?: number }): RankTitle {
  const place = config.elo?.place;
  const { g } = player;
  if (g !== undefined && place !== undefined && g < place) {
    const played = Math.max(0, Math.floor(g));
    return { name: PROVISIONAL, placement: { played, of: place }, text: `${PROVISIONAL} ${played}/${place}` };
  }
  const { name } = bandOf(player.r, config.titles);
  return { name, placement: null, text: name };
}
