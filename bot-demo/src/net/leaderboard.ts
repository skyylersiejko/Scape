// The season's board, lb/{season} (CONTRACT.md §4.12). It is read, never followed: one get() of the
// best LB_QUERY_MAX rows, kept for a minute by the page. A listener would send every applied ranked
// game to everybody who looks, and the download is the one quota no rule can limit. Nobody can know a
// place below the top 100: the query can't produce one, so nothing here makes one up.

import type { Uid } from '../game/actions/types';
import { configOf } from './config';
import { LB_QUERY_MAX, isUid, leaderboardPath } from './contract';
import type { FirebaseClient } from './firebase';
import { byText, childrenOf, field } from './rows';
import { answered } from './waiting';

/** Rows of one read: the most the rules allow. */
export const BOARD_SIZE = LB_QUERY_MAX;
/** How long the page keeps a board before it reads it again. */
export const BOARD_KEEP_MS = 60_000;
/** A read without an answer for this long counts as failed. */
export const READ_TIMEOUT_MS = 15_000;

// ── The board ─────────────────────────────────────────────────────────────────

export interface BoardRow {
  readonly uid: Uid;
  /** The username as stored. Show it with displayText(), as text. */
  readonly name: string;
  readonly rating: number;
  /** 1 for the best. Equal ratings share a place, and the next place counts them all: 1, 2, 2, 4. */
  readonly place: number;
}

export interface Board {
  /** The season it belongs to, config/season/k at the time of the read. */
  readonly season: string;
  /** The best first; equal ratings in the order of their uids. */
  readonly rows: readonly BoardRow[];
  /** The read came back with BOARD_SIZE rows: there may be more players below the last one. */
  readonly full: boolean;
  /** Date.now() when the answer came. */
  readonly at: number;
}

/** The rating at which the top 100 starts: the last row of a full board. Null while every placed player fits. */
export function topStartsAt(board: Pick<Board, 'rows' | 'full'>): number | null {
  return board.full ? (board.rows.at(-1)?.rating ?? null) : null;
}

/**
 * The rows of the board from what the query returned, as [uid, value] pairs: the best first, with
 * their places. A row that isn't `{r, n}` under a uid is left out (only the console can write one).
 */
export function rankRows(entries: Iterable<readonly [string, unknown]>): BoardRow[] {
  const rows: Array<Omit<BoardRow, 'place'>> = [];
  for (const [uid, value] of entries) {
    const [rating, name] = [field(value, 'r'), field(value, 'n')];
    if (isUid(uid) && typeof rating === 'number' && Number.isFinite(rating) && typeof name === 'string') rows.push({ uid, name, rating });
  }
  rows.sort((x, y) => y.rating - x.rating || byText(x.uid, y.uid));
  let place = 0;
  return rows.map((row, i) => {
    if (i === 0 || row.rating !== rows[i - 1].rating) place = i + 1;
    return { ...row, place };
  });
}

/**
 * One read of the board: get() of lb/{season} by `r`, the last `size` rows, the only read the
 * rules allow there. Rejects as get() does, and after READ_TIMEOUT_MS without an answer.
 */
export async function readBoard(client: FirebaseClient, season: string, size: number = BOARD_SIZE): Promise<Board> {
  const { get, limitToLast, orderByChild, query, ref } = client.sdk.database;
  const snap = await answered(get(query(ref(client.db, leaderboardPath(season)), orderByChild('r'), limitToLast(size))), READ_TIMEOUT_MS, 'the board');
  const entries = childrenOf(snap);
  return { season, rows: rankRows(entries), full: entries.length >= size, at: Date.now() };
}

export type BoardLoad =
  | { readonly ok: true; readonly board: Board }
  /** closed: /config names no season (or can't be read), so there is no board to read. failed: the read went wrong. */
  | { readonly ok: false; readonly why: 'closed' | 'failed' };

/** The page's board: read at most once in BOARD_KEEP_MS, by whichever screen asks first. */
export interface Leaderboard {
  /** The last board read on this page, of any age; null before the first. */
  readonly board: Board | null;
  /** From when load() reads again; 0 before the first read. */
  readonly nextReadAt: number;
  /**
   * The board of the season /config names: the page's copy while it is younger than
   * BOARD_KEEP_MS, else one new read. Calls while a read runs share it. Never rejects.
   */
  load(): Promise<BoardLoad>;
}

class PageBoard implements Leaderboard {
  private copy: Board | null = null;
  private reading: Promise<BoardLoad> | null = null;

  constructor(private readonly client: FirebaseClient) {}

  get board(): Board | null {
    return this.copy;
  }

  get nextReadAt(): number {
    return this.copy === null ? 0 : this.copy.at + BOARD_KEEP_MS;
  }

  load(): Promise<BoardLoad> {
    this.reading ??= this.read().finally(() => {
      this.reading = null;
    });
    return this.reading;
  }

  private async read(): Promise<BoardLoad> {
    const season = (await configOf(this.client).first()).season?.k ?? null;
    if (season === null) return { ok: false, why: 'closed' };
    const copy = this.copy;
    if (copy !== null && copy.season === season && Date.now() < copy.at + BOARD_KEEP_MS) return { ok: true, board: copy };
    try {
      this.copy = await readBoard(this.client, season);
      return { ok: true, board: this.copy };
    } catch (error) {
      console.warn('[scape] the leaderboard could not be read:', error);
      return { ok: false, why: 'failed' };
    }
  }
}

const boards = new WeakMap<FirebaseClient, Leaderboard>();

/** The page's one board: every screen with the same client shares its copy. */
export function leaderboardOf(client: FirebaseClient): Leaderboard {
  let board = boards.get(client);
  if (!board) boards.set(client, (board = new PageBoard(client)));
  return board;
}
