// The season's board, lb/{season} (CONTRACT.md §4.12), and what staff look at behind one of its
// rows: the player's last games, the signs of farming, and the ranked ban (SOCIAL.md §4.8).
//
// The board is read, never followed: one get() of the best LB_QUERY_MAX rows, kept for a minute
// by the page. A listener would send every applied ranked game to everybody who looks, and the
// download is the one quota no rule can limit. Nobody can know a place below the top 100: the
// query can't produce one, so nothing here makes one up.
//
// The staff part reads one player at a time, and only when a row is opened: at most
// HISTORY_QUERY_MAX games, and the games count of each opponent of a win. Only the list of the
// ranked bans that run is followed while it is open, as every staff list (mod.ts).

import type { OnlineContext } from '../main';
import { configOf } from './config';
import {
  HISTORY_QUERY_MAX,
  HISTORY_WHYS,
  LB_QUERY_MAX,
  MATCH_ID_RE,
  historyPath,
  isUid,
  leaderboardPath,
  ratingPath,
  type HistoryWhy,
  type MatchId,
} from './contract';
import type { Uid } from '../game/actions/types';
import type { FirebaseClient } from './firebase';
import type { ListSource } from './mod';
import { MODLOG_ROOT, NOTE_MAX_LEN, RANKED_BANS_ROOT, SANCTION_FOREVER, rankedBanPath, rbanUpdate, unrbanUpdate } from './social-contract';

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

const field = (row: unknown, key: string): unknown =>
  row !== null && typeof row === 'object' && Object.hasOwn(row, key) ? (row as Record<string, unknown>)[key] : undefined;

/** Text order of uids, the same in every browser. */
const byUid = (x: string, y: string): number => (x < y ? -1 : x > y ? 1 : 0);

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
  rows.sort((x, y) => y.rating - x.rating || byUid(x.uid, y.uid));
  let place = 0;
  return rows.map((row, i) => {
    if (i === 0 || row.rating !== rows[i - 1].rating) place = i + 1;
    return { ...row, place };
  });
}

/** The children of a snapshot in the server's order, keys included (a val() of keys 0, 1, 2 is an array). */
function childrenOf(snap: { forEach(action: (child: { key: string | null; val(): unknown }) => boolean | void): boolean }): Array<[string, unknown]> {
  const out: Array<[string, unknown]> = [];
  snap.forEach((child) => {
    if (child.key !== null) out.push([child.key, child.val()]);
  });
  return out;
}

/** Rejects after `ms` if `promise` hasn't settled by then. */
function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what}: no answer in ${ms} ms`)), ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/**
 * One read of the board: get() of lb/{season} by `r`, the last `size` rows, the only read the
 * rules allow there. Rejects as get() does, and after READ_TIMEOUT_MS without an answer.
 */
export async function readBoard(client: FirebaseClient, season: string, size: number = BOARD_SIZE): Promise<Board> {
  const { get, limitToLast, orderByChild, query, ref } = client.sdk.database;
  const snap = await within(get(query(ref(client.db, leaderboardPath(season)), orderByChild('r'), limitToLast(size))), READ_TIMEOUT_MS, 'the board');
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

// ── For staff: one player's games ─────────────────────────────────────────────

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
  return games.sort((x, y) => y.at - x.at || byUid(y.mid, x.mid));
}

/** A player's last HISTORY_QUERY_MAX games, the newest first: the bounded query the rules allow. Rejects as get() does. */
export async function readGames(client: FirebaseClient, uid: Uid): Promise<Game[]> {
  const { get, limitToLast, orderByChild, query, ref } = client.sdk.database;
  const snap = await within(get(query(ref(client.db, historyPath(uid)), orderByChild('at'), limitToLast(HISTORY_QUERY_MAX))), READ_TIMEOUT_MS, 'the games');
  return gamesOf(childrenOf(snap));
}

/**
 * How many ranked games each of these players has now (ratings/{uid}/g), one small read each.
 * A player without a ratings row has 0. Rejects when one of the reads fails.
 */
export async function readGamesPlayed(client: FirebaseClient, uids: Iterable<Uid>): Promise<Map<Uid, number>> {
  const { get, ref } = client.sdk.database;
  const distinct = [...new Set(uids)];
  const counts = await Promise.all(distinct.map(async (uid) => {
    const g: unknown = (await within(get(ref(client.db, `${ratingPath(uid)}/g`)), READ_TIMEOUT_MS, 'a games count')).val();
    return typeof g === 'number' && Number.isFinite(g) ? g : 0;
  }));
  return new Map(distinct.map((uid, i) => [uid, counts[i]]));
}

/** The plan's two signs of farming (PLAN §6.2, ranked draft §8): about this many opponents... */
export const FEW_OPPONENTS = 2;
/** ...or opponents with fewer ranked games than this. */
export const NEW_PLAYER_GAMES = 15;

export interface OpponentWins {
  readonly uid: Uid;
  /** The opponent's name in the newest of these games. */
  readonly name: string;
  readonly wins: number;
  /** The opponent's ranked games now; null when unknown. */
  readonly games: number | null;
}

export interface FarmingSigns {
  /** The games looked at, and the wins among them. */
  readonly games: number;
  readonly wins: number;
  /** Everyone a win was taken from, the most wins first. */
  readonly opponents: readonly OpponentWins[];
  /** The wins taken from the FEW_OPPONENTS opponents who gave the most. */
  readonly fromFew: number;
  /** The wins taken from opponents with fewer than NEW_PLAYER_GAMES ranked games, or with an unknown count. */
  readonly fromNew: number;
  /** More than half of the wins came from FEW_OPPONENTS opponents or fewer. */
  readonly fewOpponents: boolean;
  /** More than half of the wins came from opponents with fewer than NEW_PLAYER_GAMES ranked games. */
  readonly newOpponents: boolean;
}

/**
 * The two warnings of the Top 100 review over a player's games, with `played` from
 * readGamesPlayed() for the opponents of the wins. An opponent whose count is missing counts as
 * new: better a look too many than a farm that nobody sees.
 */
export function farmingSigns(games: readonly Game[], played: ReadonlyMap<Uid, number>): FarmingSigns {
  const byOpponent = new Map<Uid, { name: string; wins: number; newest: number }>();
  let wins = 0;
  for (const game of games) {
    if (!game.won) continue;
    wins += 1;
    const seen = byOpponent.get(game.opponent);
    if (!seen) byOpponent.set(game.opponent, { name: game.name, wins: 1, newest: game.at });
    else {
      seen.wins += 1;
      if (game.at > seen.newest) Object.assign(seen, { name: game.name, newest: game.at });
    }
  }
  const opponents = [...byOpponent].map(([uid, { name, wins: count }]) => ({ uid, name, wins: count, games: played.get(uid) ?? null }))
    .sort((x, y) => y.wins - x.wins || byUid(x.uid, y.uid));
  const fromFew = opponents.slice(0, FEW_OPPONENTS).reduce((sum, { wins: count }) => sum + count, 0);
  const fromNew = opponents.filter(({ games: count }) => count === null || count < NEW_PLAYER_GAMES).reduce((sum, { wins: count }) => sum + count, 0);
  return {
    games: games.length,
    wins,
    opponents,
    fromFew,
    fromNew,
    fewOpponents: 2 * fromFew > wins,
    newOpponents: 2 * fromNew > wins,
  };
}

// ── For admins: the ranked ban ────────────────────────────────────────────────

/** mod/rb/{uid}, as staff and the player itself may read it. */
export interface RankedBan {
  /** When it ends; SANCTION_FOREVER for good. A lifted ban ends at the moment it was lifted. */
  readonly until: number;
  /** null for none, as `at`: the console can write a ban with nothing but its end. */
  readonly why: string | null;
  readonly at: number | null;
}

/** A row of mod/rb. A ban counts by its end alone, for the rules too; a row without one is no ban. */
function banOf(row: unknown): RankedBan | null {
  const [until, why, at] = [field(row, 'until'), field(row, 'why'), field(row, 'at')];
  return typeof until === 'number' ? { until, why: typeof why === 'string' ? why : null, at: typeof at === 'number' ? at : null } : null;
}

/** The player's ranked ban, running or over; null when there was never one. Staff only. Rejects as get() does. */
export async function readRankedBan(client: FirebaseClient, uid: Uid): Promise<RankedBan | null> {
  const { get, ref } = client.sdk.database;
  return banOf((await within(get(ref(client.db, rankedBanPath(uid))), READ_TIMEOUT_MS, 'the ban')).val());
}

/** The ban keeps the player out of ranked now: it ends after `now`. */
export function banRuns(ban: Pick<RankedBan, 'until'> | null, now: number): boolean {
  return ban !== null && ban.until > now;
}

export interface PlayerBan extends RankedBan {
  readonly uid: Uid;
}

/** The bans of a query's val() that run at `now`, the newest first. */
export function bansOf(raw: unknown, now: number): PlayerBan[] {
  if (raw === null || typeof raw !== 'object') return [];
  const out: PlayerBan[] = [];
  for (const [uid, row] of Object.entries(raw)) {
    const ban = banOf(row);
    if (ban !== null && banRuns(ban, now)) out.push({ uid, ...ban });
  }
  return out.sort((x, y) => (y.at ?? 0) - (x.at ?? 0) || byUid(x.uid, y.uid));
}

/**
 * The bans that run, as MUTES_LIST of mod.ts: by `until`, from the server's now on (SOCIAL.md §6.7).
 * The rules let moderators read them too, but only an admin can lift one.
 */
export const BANS_LIST: ListSource<PlayerBan> = {
  minRole: 'admin',
  query: ({ orderByChild, query, ref, startAt }, { client, serverNow }) => query(ref(client.db, RANKED_BANS_ROOT), orderByChild('until'), startAt(serverNow())),
  rows: (raw, { serverNow }) => bansOf(raw, serverNow()),
};

export type StaffContext = Pick<OnlineContext, 'client' | 'uid' | 'presence' | 'serverNow'>;
export type StaffResult = { readonly ok: true } | { readonly ok: false; readonly text: string };

export const BAN_TEXT = {
  self: "You can't ban yourself.",
  reason: 'Write a reason. The player reads it.',
  long: `A reason has at most ${NOTE_MAX_LEN} characters.`,
  past: 'Pick a time in the future.',
  offline: 'No connection. Try again when it is back.',
  refused: 'That was refused. Only admins can ban from ranked or lift a ban.',
  failed: "That didn't work. Try again.",
} as const;

/** A rule said no: the SDK's PERMISSION_DENIED. */
function refused(error: unknown): boolean {
  const { code, message } = (typeof error === 'object' && error !== null ? error : {}) as { code?: unknown; message?: unknown };
  return (typeof code === 'string' && code.toUpperCase() === 'PERMISSION_DENIED')
    || (typeof message === 'string' && /permission[_ ]denied/i.test(message));
}

/** Writes one sanction update with a fresh log id, only while connected (SOCIAL.md §6.1). */
async function sanction(ctx: StaffContext, build: (log: string) => Record<string, unknown>): Promise<StaffResult> {
  if (!ctx.presence.isConnected()) return { ok: false, text: BAN_TEXT.offline };
  const { push, ref, update } = ctx.client.sdk.database;
  const log = push(ref(ctx.client.db, MODLOG_ROOT)).key;
  if (log === null) return { ok: false, text: BAN_TEXT.failed };
  try {
    await update(ref(ctx.client.db), build(log));
    return { ok: true };
  } catch (error) {
    if (refused(error)) return { ok: false, text: BAN_TEXT.refused };
    console.warn('[scape] a ranked ban could not be written:', error);
    return { ok: false, text: BAN_TEXT.failed };
  }
}

/**
 * Bans `uid` from ranked until `until` (ms, SANCTION_FOREVER for good) with a reason the player
 * reads, and its mod/log entry, in one update (rbanUpdate). Admins only; never the admin itself.
 * Never rejects.
 */
export function banFromRanked(ctx: StaffContext, uid: Uid, until: number, why: string): Promise<StaffResult> {
  const reason = why.trim();
  if (uid === ctx.uid) return Promise.resolve({ ok: false, text: BAN_TEXT.self });
  if (reason === '') return Promise.resolve({ ok: false, text: BAN_TEXT.reason });
  if (reason.length > NOTE_MAX_LEN) return Promise.resolve({ ok: false, text: BAN_TEXT.long });
  if (!Number.isSafeInteger(until) || until <= ctx.serverNow()) return Promise.resolve({ ok: false, text: BAN_TEXT.past });
  const end = Math.min(until, SANCTION_FOREVER);
  return sanction(ctx, (log) => rbanUpdate({ by: ctx.uid, uid, until: end, why: reason, log }, ctx.client.sdk.database.serverTimestamp()));
}

/**
 * Ends `uid`'s ranked ban now (unrbanUpdate: `until` is the server's now), with its mod/log entry
 * and an optional reason. Admins only. Never rejects.
 */
export function liftRankedBan(ctx: StaffContext, uid: Uid, why = ''): Promise<StaffResult> {
  const reason = why.trim();
  if (uid === ctx.uid) return Promise.resolve({ ok: false, text: BAN_TEXT.self });
  if (reason.length > NOTE_MAX_LEN) return Promise.resolve({ ok: false, text: BAN_TEXT.long });
  return sanction(ctx, (log) => unrbanUpdate({ by: ctx.uid, uid, why: reason, log }, ctx.client.sdk.database.serverTimestamp()));
}
