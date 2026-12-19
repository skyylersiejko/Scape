// The news of the lobby's banner (config/news, CONTRACT.md §4.14), as a client may use them.
// They come with /config, which every page follows anyway (config.ts calls readNews), so a new
// piece is on every open page at once and costs no read of its own.
//
// Pure: the raw value in, checked items out. A malformed slot is an empty one.

import { NEWS_PLACES, NEWS_SLOTS, NEWS_TEXT_MAX, NEWS_TITLE_MAX, type NewsPlace, type NewsSlot } from './contract';

/** One piece of news, shown from `from` until `end` (server time). Title and text are plain text. */
export interface NewsItem {
  readonly slot: NewsSlot;
  readonly title: string;
  readonly text: string;
  /** Where it leads; null: nowhere, or to a place that this build doesn't know. */
  readonly go: NewsPlace | null;
  readonly from: number;
  readonly end: number;
}

/** What the button of a piece says, by the place it leads to. */
export const NEWS_GO: Readonly<Record<NewsPlace, string>> = {
  play: 'Play',
  cup: 'See the cup',
  profile: 'Open your profile',
  achievements: 'See the achievements',
  skins: 'Open the skin maker',
  leaderboard: 'See the leaderboard',
  friends: 'See your friends',
};

const field = (row: object, key: string): unknown => (Object.hasOwn(row, key) ? (row as Record<string, unknown>)[key] : undefined);
const isText = (v: unknown, max: number): v is string => typeof v === 'string' && v.length <= max;
const isTime = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** Every slot that holds a well-formed piece, in the order of the slots, whatever its time. */
export function readNews(raw: unknown): readonly NewsItem[] {
  if (raw === null || typeof raw !== 'object') return [];
  return NEWS_SLOTS.flatMap((slot) => {
    const row = field(raw, slot);
    if (row === null || typeof row !== 'object') return [];
    const [title, text, go, from, end] = ['t', 'b', 'go', 'from', 'end'].map((key) => field(row, key));
    if (!isText(title, NEWS_TITLE_MAX) || title.trim() === '' || !isText(text, NEWS_TEXT_MAX) || !isTime(from) || !isTime(end)) return [];
    return [{ slot, title, text, go: (NEWS_PLACES as readonly unknown[]).includes(go) ? (go as NewsPlace) : null, from, end }];
  });
}

/** What the banner shows at server time `now`. */
export function newsAt(items: readonly NewsItem[], now: number): NewsItem[] {
  return items.filter(({ from, end }) => from <= now && now < end);
}

/** When that changes next without a new write: a piece starts or ends. Null: never. */
export function nextNewsChange(items: readonly NewsItem[], now: number): number | null {
  const times = items.flatMap(({ from, end }) => (from < end ? [from, end] : [])).filter((at) => at > now);
  return times.length > 0 ? Math.min(...times) : null;
}
