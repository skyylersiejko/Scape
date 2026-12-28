// What only staff need, behind the staff page (admin/, SOCIAL.md §4.8-§4.12 and §6.7): the lists, one
// player's games with the signs of farming, the ranked ban, premium, and the acts that only the tabs offer.
// Everybody else never downloads it. What a moderator can do beside a message is in mod.ts.
//
// Staff lists are queries. When the role that allows them is taken away, the server ends them and
// tells nobody (VERDICT-P1 B4), so every list here listens to the player's own admins/{me} and
// mods/{me}, ends its query at every change, and starts it again only while the role still
// allows it. The rules decide what is allowed; the role read here only chooses what is offered.
//
// One player's games are read only when their row is opened: at most HISTORY_QUERY_MAX games, and the
// games count of each opponent of a win.

import type { Uid } from '../game/actions/types';
import {
  HISTORY_QUERY_MAX,
  configFlagUpdate,
  historyPath,
  isPlayerName,
  isUid,
  isUsername,
  newsUpdate,
  presencePath,
  profilePath,
  ratingPath,
  usernameKey,
  usernamePath,
  type ConfigFlag,
  type ConfigFlags,
  type MatchId,
  type NewsRow,
  type NewsSlot,
} from './contract';
import type { FirebaseClient } from './firebase';
import { gamesOf, type Game } from './history';
import { Listeners } from './listeners';
import { MOD_TEXT, reasonFor, watchRole, write, type ModContext, type ModResult, type RoleWatch, type StaffRole } from './mod';
import { premiumOf, premiumRuns, type Premium } from './premium';
import { byText, childrenOf, field, isNumber, isObject, numberAt, textAt } from './rows';
import {
  MODLOG_QUERY_MAX,
  MODLOG_ROOT,
  MOD_ACTS,
  MUTES_ROOT,
  NOTE_MAX_LEN,
  PREMIUM_ROOT,
  RANKED_BANS_ROOT,
  REPORTS_QUERY_MAX,
  REPORTS_ROOT,
  REPORT_KINDS,
  REPORT_RESULTS,
  REPORT_WHYS,
  SANCTION_FOREVER,
  endPremiumUpdate,
  premiumPath,
  premiumUpdate,
  rankedBanPath,
  rbanUpdate,
  reportDoneUpdate,
  unrbanUpdate,
  type ModAct,
  type ReportKind,
  type ReportResult,
  type ReportWhy,
} from './social-contract';
import { answered } from './waiting';

/** The role allows what `minRole` asks for. */
export function roleAllows(role: StaffRole | null | undefined, minRole: StaffRole): boolean {
  return role === 'admin' || (role === 'mod' && minRole === 'mod');
}

// ── Staff lists ───────────────────────────────────────────────────────────────

type Raw = Record<string, unknown>;

/**
 * - `loading`: the role or the list has not answered yet
 * - `open`: here are the rows
 * - `failed`: the list can't be read; retry() tries again
 * - `gone`: the role that the list needs has been taken away
 */
export type ListReading = 'loading' | 'open' | 'failed' | 'gone';

export interface ListView<T> {
  readonly reading: ListReading;
  /** Empty unless `open`. */
  readonly rows: readonly T[];
}

/**
 * Whether loadOlder() has something to load, as the chat's "Load more" says it:
 * - `none`: the list is here to its end, or it does not page
 * - `some`: older rows may be there
 * - `loading`: a page of them is on its way
 * - `failed`: they could not be read; loadOlder() tries again
 */
export type OlderReading = 'none' | 'some' | 'loading' | 'failed';

/** A row's place in a list ordered by one child: that child's value, then the key. */
export interface ListCursor {
  readonly at: number;
  readonly key: string;
}

type Database = FirebaseClient['sdk']['database'];
type Query = ReturnType<Database['query']>;

export interface ListSource<T> {
  /** The least role that may read it. */
  readonly minRole: StaffRole;
  /** The query, built when it starts: a list of running mutes starts at the server's now. */
  query(database: Database, ctx: ModContext): Query;
  /** The rows in the order to show, from the query's val(). Never throws. */
  rows(raw: unknown, ctx: ModContext): T[];
  /**
   * A list that query() reads only the newest `page` rows of, ordered by child `by`, pages back:
   * `query` gives the `size` rows that end at `cursor`, the row at the cursor included. Without
   * it the list does not page.
   */
  readonly older?: {
    readonly by: string;
    readonly page: number;
    query(database: Database, ctx: ModContext, cursor: ListCursor, size: number): Query;
  };
}

/** One query of a list, followed until end(): its rows as last heard, null before the first answer. */
interface Part {
  raw: Raw | null;
  end: () => void;
}

/** `x` comes after `y` in a list's order. */
const after = (x: ListCursor, y: ListCursor): boolean => x.at > y.at || (x.at === y.at && x.key > y.key);

/**
 * One staff list, live while it is open: the rows of a query that only staff may read. It ends
 * the query at every change of the role, and starts it again while the role allows it.
 *
 * A list that pages (ListSource.older) reads its newest page first, and one page more at each
 * loadOlder(): every page is followed like the newest one, so a row that changes there (a report
 * closed, a dispute reviewed) changes on screen too. A row that newer ones push out of the newest
 * page while older pages are here is followed alone, so no row goes between the pages. A change of
 * the role starts again from the newest page.
 */
export class StaffList<T> {
  private readonly listeners = new Listeners('a staff list');
  /** Null until watchRole() has returned: its first answer may come before that. */
  private readonly role: RoleWatch | null = null;
  /** The query of source.query(): its val() as last heard (`heard` once it has answered). */
  private newest: { val: unknown; heard: boolean; end: () => void } | null = null;
  /** The pages of loadOlder(), the newest first, each with the place it ends at. */
  private pages: Array<Part & { readonly cursor: ListCursor }> = [];
  /** Rows pushed out of the newest page while older pages are here, each followed alone, by key. */
  private readonly kept = new Map<string, Part>();
  private olderFailed = false;
  private state: ListView<T> = { reading: 'loading', rows: [] };
  private disposed = false;

  constructor(private readonly ctx: ModContext, private readonly source: ListSource<T>) {
    this.role = watchRole(ctx, () => this.restart());
    this.restart();
  }

  get view(): ListView<T> {
    return this.state;
  }

  /** The role as last heard: undefined while unknown. */
  get staffRole(): StaffRole | null | undefined {
    return this.role?.role;
  }

  /** Whether loadOlder() has something to load: 'none' unless the list is open and pages. */
  get older(): OlderReading {
    const older = this.source.older;
    if (!older || this.state.reading !== 'open') return 'none';
    if (this.olderFailed) return 'failed';
    const last = this.pages[this.pages.length - 1];
    if (last && last.raw === null) return 'loading';
    const raw = last ? last.raw : this.newest?.val;
    // A page that came back short holds the first row of the list.
    return isObject(raw) && Object.keys(raw).length >= older.page && this.oldest() !== null ? 'some' : 'none';
  }

  /** Calls `listener` after every change of the view, or of `older`. Returns the function that stops it. */
  subscribe(listener: () => void): () => void {
    return this.listeners.add(listener);
  }

  /** Starts the query again after `failed`. */
  retry(): void {
    if (this.state.reading === 'failed') this.restart();
  }

  /**
   * Reads the page that ends at the oldest row here, by its place (that row comes again), and
   * follows it. One page at a time: only while `older` is 'some' or 'failed'.
   */
  loadOlder(): void {
    const older = this.source.older;
    const now = this.older;
    const cursor = this.oldest();
    if (!older || (now !== 'some' && now !== 'failed') || cursor === null) return;
    this.olderFailed = false;
    const page: Part & { readonly cursor: ListCursor } = { cursor, raw: null, end: () => {} };
    this.pages.push(page);
    this.set(this.state); // loading
    page.end = this.follow(older.query(this.ctx.client.sdk.database, this.ctx, cursor, older.page), (val) => {
      page.raw = isObject(val) ? val : {};
      this.show();
    }, (error) => this.lostOlder(error));
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.listeners.clear();
    this.end();
    this.role?.stop();
  }

  private restart(): void {
    if (this.disposed) return;
    this.end();
    const role = this.staffRole;
    if (!roleAllows(role, this.source.minRole)) {
      this.set({ reading: role === undefined ? 'loading' : 'gone', rows: [] });
      return;
    }
    this.set({ reading: 'loading', rows: [] });
    const newest: { val: unknown; heard: boolean; end: () => void } = { val: null, heard: false, end: () => {} };
    this.newest = newest;
    newest.end = this.follow(this.source.query(this.ctx.client.sdk.database, this.ctx), (val) => {
      const before = newest.heard ? newest.val : null;
      newest.val = val;
      newest.heard = true;
      this.keep(before, val);
      this.show();
    }, (error) => {
      console.warn('[scape] a staff list could not be read:', error);
      this.end();
      this.set({ reading: 'failed', rows: [] });
    });
  }

  /** Listens to `query` until the function it returns is called. `failed` once, when the SDK drops it. */
  private follow(query: Query, heard: (val: unknown) => void, failed: (error: Error) => void): () => void {
    let on = true;
    const off = this.ctx.client.sdk.database.onValue(query, (snap) => {
      if (on) heard(snap.val());
    }, (error) => {
      if (!on) return;
      on = false; // the SDK has dropped the listener
      failed(error);
    });
    return () => {
      on = false;
      off();
    };
  }

  /** While older pages are here, every row that has left the newest page above them is followed alone. */
  private keep(before: unknown, now: unknown): void {
    const older = this.source.older;
    const floor = this.pages[0]?.cursor; // the first older page holds its cursor row and all below it
    if (!older || !floor || !isObject(before)) return;
    const still = isObject(now) ? now : {};
    for (const [key, row] of Object.entries(before)) {
      const at = numberAt(row, older.by);
      if (Object.hasOwn(still, key) || this.kept.has(key) || at === null || !after({ at, key }, floor)) continue;
      const part: Part = { raw: { [key]: row }, end: () => {} }; // its last copy, until it answers
      this.kept.set(key, part);
      part.end = this.follow(older.query(this.ctx.client.sdk.database, this.ctx, { at, key }, 1), (val) => {
        part.raw = isObject(val) ? val : {};
        this.show();
      }, (error) => this.lostOlder(error));
    }
  }

  /** An older page or a kept row can't be read: the newest page stays, and loadOlder() tries again. */
  private lostOlder(error: Error): void {
    console.warn('[scape] older rows of a staff list could not be read:', error);
    this.endOlder();
    this.olderFailed = true;
    this.show();
  }

  /** The place of the oldest row here; null when no row has one. */
  private oldest(): ListCursor | null {
    const by = this.source.older?.by;
    if (by === undefined) return null;
    let found: ListCursor | null = null;
    for (const raw of [this.newest?.val, ...[...this.kept.values()].map(({ raw }) => raw), ...this.pages.map(({ raw }) => raw)]) {
      if (!isObject(raw)) continue;
      for (const [key, row] of Object.entries(raw)) {
        const at = numberAt(row, by);
        if (at !== null && (found === null || after(found, { at, key }))) found = { at, key };
      }
    }
    return found;
  }

  /** The rows of every part, as the newest page has them where they meet. */
  private show(): void {
    const newest = this.newest;
    if (!newest?.heard) return;
    let raw: unknown = newest.val;
    if (this.pages.length > 0 || this.kept.size > 0) {
      const all: Raw = {};
      for (const page of [...this.pages].reverse()) Object.assign(all, page.raw);
      for (const part of this.kept.values()) Object.assign(all, part.raw);
      raw = Object.assign(all, isObject(newest.val) ? newest.val : {});
    }
    this.set({ reading: 'open', rows: this.source.rows(raw, this.ctx) });
  }

  private endOlder(): void {
    for (const part of [...this.pages, ...this.kept.values()]) part.end();
    this.pages = [];
    this.kept.clear();
  }

  private end(): void {
    this.newest?.end();
    this.newest = null;
    this.endOlder();
    this.olderFailed = false;
  }

  private set(view: ListView<T>): void {
    this.state = view;
    this.listeners.tell();
  }
}

// ── What the lists hold ───────────────────────────────────────────────────────

/** mod/reports/{id}, as staff read it: the evidence of its kind, and how it was closed. */
export interface Report {
  readonly id: string;
  /** The reporter. */
  readonly by: Uid;
  readonly k: ReportKind;
  /** The reported player. */
  readonly tgt: Uid;
  readonly why: ReportWhy;
  /** The reporter's own words: nothing checked them. */
  readonly note: string | null;
  readonly at: number;
  /** The quoted text (the rules compared it with the stored one), or for `name` the username. */
  readonly q: string | null;
  readonly s: number | null;
  readonly mid: MatchId | null;
  readonly done: { readonly by: Uid; readonly r: ReportResult; readonly at: number } | null;
}

/** The reports of a query's val(): open ones first, then closed ones, each newest first. Malformed rows are left out. */
export function reportsOf(raw: unknown): Report[] {
  if (!isObject(raw)) return [];
  const out: Report[] = [];
  for (const [id, row] of Object.entries(raw)) {
    if (!isObject(row)) continue;
    const [by, k, tgt, why, at] = [textAt(row, 'by'), textAt(row, 'k'), textAt(row, 'tgt'), textAt(row, 'why'), numberAt(row, 'at')];
    if (by === null || tgt === null || at === null || !(REPORT_KINDS as readonly unknown[]).includes(k) || !(REPORT_WHYS as readonly unknown[]).includes(why)) continue;
    const [doneBy, r, doneAt] = [textAt(row.done, 'by'), textAt(row.done, 'r'), numberAt(row.done, 'at')];
    out.push({
      id, by, k: k as ReportKind, tgt, why: why as ReportWhy, note: textAt(row, 'note'), at,
      q: textAt(row, 'q'), s: numberAt(row, 's'), mid: textAt(row, 'mid'),
      done: doneBy !== null && doneAt !== null && (REPORT_RESULTS as readonly unknown[]).includes(r) ? { by: doneBy, r: r as ReportResult, at: doneAt } : null,
    });
  }
  const newest = (x: Report, y: Report) => y.at - x.at || (x.id < y.id ? 1 : -1);
  return [...out.filter((report) => !report.done).sort(newest), ...out.filter((report) => report.done).sort(newest)];
}

/** mod/s/{uid}, as staff read it. */
export interface Mute {
  readonly uid: Uid;
  /** When it ends; SANCTION_FOREVER for good. */
  readonly mu: number;
  /** null for none, as `at`: the console can write a mute with nothing but its end. */
  readonly why: string | null;
  readonly at: number | null;
}

/** The mutes of a query's val() that still run at `now`, the newest first. A mute counts by its end alone, for the rules too. */
export function mutesOf(raw: unknown, now: number): Mute[] {
  if (!isObject(raw)) return [];
  const out: Mute[] = [];
  for (const [uid, row] of Object.entries(raw)) {
    if (!isObject(row)) continue;
    const mu = numberAt(row, 'mu');
    if (mu !== null && mu > now) out.push({ uid, mu, why: textAt(row, 'why'), at: numberAt(row, 'at') });
  }
  return out.sort((x, y) => (y.at ?? 0) - (x.at ?? 0) || (x.uid < y.uid ? -1 : 1));
}

/** One mod/log entry. `tgt` is a uid, a match id, a dispute record's key, a switch's name or a piece of news's slot, by act. */
export interface LogEntry {
  readonly id: string;
  readonly by: Uid;
  readonly act: ModAct;
  readonly tgt: string;
  readonly at: number;
  /** The fields of its act, as stored (MOD_ACT_FIELDS). */
  readonly fields: Readonly<Raw>;
}

/** The entries of a query's val(), the newest first. */
export function logOf(raw: unknown): LogEntry[] {
  if (!isObject(raw)) return [];
  const out: LogEntry[] = [];
  for (const [id, row] of Object.entries(raw)) {
    if (!isObject(row)) continue;
    const [by, act, tgt, at] = [textAt(row, 'by'), textAt(row, 'act'), textAt(row, 'tgt'), numberAt(row, 'at')];
    if (by === null || tgt === null || at === null || !(MOD_ACTS as readonly unknown[]).includes(act)) continue;
    const { by: _by, act: _act, tgt: _tgt, at: _at, ...fields } = row;
    out.push({ id, by, act: act as ModAct, tgt, at, fields });
  }
  return out.sort((x, y) => y.at - x.at || (x.id < y.id ? 1 : -1));
}

/**
 * A list by time: the newest `page` rows of `root`, and older ones a page at a time, by `at`. The
 * rules allow no other read of the reports, the log and the dispute records, and at most `page` rows
 * at once (SOCIAL.md §4.9 and §4.10, CONTRACT.md §4.13).
 */
export function listByTime<T>(minRole: StaffRole, root: string, page: number, rows: (raw: unknown) => T[]): ListSource<T> {
  return {
    minRole,
    query: ({ limitToLast, orderByChild, query, ref }, { client }) => query(ref(client.db, root), orderByChild('at'), limitToLast(page)),
    rows,
    older: {
      by: 'at',
      page,
      query: ({ endAt, limitToLast, orderByChild, query, ref }, { client }, { at, key }, size) =>
        query(ref(client.db, root), orderByChild('at'), endAt(at, key), limitToLast(size)),
    },
  };
}

export const REPORTS_LIST = listByTime('mod', REPORTS_ROOT, REPORTS_QUERY_MAX, reportsOf);
export const LOG_LIST = listByTime('mod', MODLOG_ROOT, MODLOG_QUERY_MAX, logOf);

/** The mutes that run: by `mu`, from the server's now on (SOCIAL.md §6.7). */
export const MUTES_LIST: ListSource<Mute> = {
  minRole: 'mod',
  query: ({ orderByChild, query, ref, startAt }, { client, serverNow }) => query(ref(client.db, MUTES_ROOT), orderByChild('mu'), startAt(serverNow())),
  rows: (raw, { serverNow }) => mutesOf(raw, serverNow()),
};

// ── Names ─────────────────────────────────────────────────────────────────────

const names = new WeakMap<FirebaseClient, Map<Uid, Promise<string | null>>>();

/**
 * A player's name as others see it: the username, or for a guest the name in presence. Null when
 * there is none or it can't be read. The server's answer is kept for the page; after a read that
 * failed, whoever asks next reads again. Other players' words: show it as text.
 */
export function nameOf(client: FirebaseClient, uid: Uid): Promise<string | null> {
  const known = names.get(client) ?? new Map<Uid, Promise<string | null>>();
  names.set(client, known);
  let name = known.get(uid);
  if (!name) {
    name = readName(client, uid).catch((error: unknown) => {
      console.warn('[scape] a name could not be read:', error);
      known.delete(uid);
      return null;
    });
    known.set(uid, name);
  }
  return name;
}

/** Rejects when a read fails or gets no answer. */
async function readName(client: FirebaseClient, uid: Uid): Promise<string | null> {
  const { get, ref } = client.sdk.database;
  const read = async (path: string): Promise<unknown> => (await answered(get(ref(client.db, path)))).val();
  const username = await read(`${profilePath(uid)}/n`);
  if (isUsername(username)) return username;
  const shown = await read(`${presencePath(uid)}/n`);
  return isPlayerName(shown) ? shown : null;
}

// ── Acts ──────────────────────────────────────────────────────────────────────

/** What the acts below say. */
export const STAFF_TEXT = {
  closed: (r: ReportResult) => (r === 'acted' ? 'The report is closed: acted on.' : 'The report is closed: dismissed.'),
  closedAlready: 'Somebody has closed this report already.',
  closeRefused: 'That was refused. Your staff role may have been taken away.',
  flipped: 'The switch is set.',
  flipRefused: 'That was refused. Only admins can set the switches.',
  newsSaved: 'Saved. It is in the lobby of every player from its start on.',
  newsTaken: 'Taken down.',
  newsRefused: 'That was refused. Only admins can write the news.',
  banned: 'Banned from ranked.',
  banLifted: 'The ban is lifted.',
  banPast: 'Pick a time in the future.',
  banRefused: 'That was refused. Only admins can ban from ranked or lift a ban.',
  premiumGiven: (name: string) => `${name} has premium now.`,
  premiumEnded: (name: string) => `${name} no longer has premium.`,
  premiumPast: 'Pick a time in the future, or For good.',
  premiumReason: 'Write a reason. The log keeps it.',
  premiumReasonLong: `A reason has at most ${NOTE_MAX_LEN} characters.`,
  premiumRefused: 'That was refused. Only admins can give or end premium.',
} as const;

/**
 * Closes `report` as acted on or dismissed. Once, by staff. Never rejects. When it is refused, the
 * report is read again to tell why: by its `at`, as the only query the rules allow there.
 */
export function closeReport(ctx: ModContext, report: Pick<Report, 'id' | 'at'>, r: ReportResult): Promise<ModResult> {
  const { equalTo, get, limitToLast, orderByChild, query, ref, serverTimestamp } = ctx.client.sdk.database;
  return write(ctx, () => reportDoneUpdate(report.id, ctx.uid, r, serverTimestamp()), STAFF_TEXT.closed(r), async () => {
    try {
      const same = query(ref(ctx.client.db, REPORTS_ROOT), orderByChild('at'), equalTo(report.at), limitToLast(REPORTS_QUERY_MAX));
      const rows: unknown = (await answered(get(same))).val();
      if (isObject(field(field(rows, report.id), 'done'))) return STAFF_TEXT.closedAlready;
    } catch {
      // A player may not read reports at all; then nothing tells why.
    }
    return STAFF_TEXT.closeRefused;
  });
}

/** Sets switch `flag` (admins only), with its log entry. Never rejects. */
export function flipSwitch<F extends ConfigFlag>(ctx: ModContext, flag: F, value: ConfigFlags[F]): Promise<ModResult> {
  const ts = ctx.client.sdk.database.serverTimestamp();
  return write(ctx, (log) => configFlagUpdate(flag, value, ctx.uid, log(), ts), STAFF_TEXT.flipped, STAFF_TEXT.flipRefused);
}

/** Writes a slot of the banner's news (admins only), with its log entry. Never rejects. */
export function writeNews(ctx: ModContext, slot: NewsSlot, row: Omit<NewsRow, 'log'>): Promise<ModResult> {
  const ts = ctx.client.sdk.database.serverTimestamp();
  return write(ctx, (log) => newsUpdate(slot, row, ctx.uid, log(), ts), row.end <= ctx.serverNow() ? STAFF_TEXT.newsTaken : STAFF_TEXT.newsSaved, STAFF_TEXT.newsRefused);
}

// ── One player's games ────────────────────────────────────────────────────────

/** A player's last HISTORY_QUERY_MAX games, the newest first: the bounded query the rules allow. Rejects as get() does. */
export async function readGames(client: FirebaseClient, uid: Uid): Promise<Game[]> {
  const { get, limitToLast, orderByChild, query, ref } = client.sdk.database;
  const snap = await answered(get(query(ref(client.db, historyPath(uid)), orderByChild('at'), limitToLast(HISTORY_QUERY_MAX))), 'the games');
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
    const g: unknown = (await answered(get(ref(client.db, `${ratingPath(uid)}/g`)), 'a games count')).val();
    return isNumber(g) ? g : 0;
  }));
  return new Map(distinct.map((uid, i) => [uid, counts[i]]));
}

/** The two signs of farming: about this many opponents... */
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
    .sort((x, y) => y.wins - x.wins || byText(x.uid, y.uid));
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
  const until = numberAt(row, 'until');
  return until === null ? null : { until, why: textAt(row, 'why'), at: numberAt(row, 'at') };
}

/** The player's ranked ban, running or over; null when there was never one. Staff only. Rejects as get() does. */
export async function readRankedBan(client: FirebaseClient, uid: Uid): Promise<RankedBan | null> {
  const { get, ref } = client.sdk.database;
  return banOf((await answered(get(ref(client.db, rankedBanPath(uid))), 'the ban')).val());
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
  if (!isObject(raw)) return [];
  const out: PlayerBan[] = [];
  for (const [uid, row] of Object.entries(raw)) {
    const ban = banOf(row);
    if (ban !== null && banRuns(ban, now)) out.push({ uid, ...ban });
  }
  return out.sort((x, y) => (y.at ?? 0) - (x.at ?? 0) || byText(x.uid, y.uid));
}

/**
 * The bans that run, as MUTES_LIST: by `until`, from the server's now on (SOCIAL.md §6.7).
 * The rules let moderators read them too, but only an admin can lift one.
 */
export const BANS_LIST: ListSource<PlayerBan> = {
  minRole: 'admin',
  query: ({ orderByChild, query, ref, startAt }, { client, serverNow }) => query(ref(client.db, RANKED_BANS_ROOT), orderByChild('until'), startAt(serverNow())),
  rows: (raw, { serverNow }) => bansOf(raw, serverNow()),
};

/**
 * Bans `uid` from ranked until `until` (ms, SANCTION_FOREVER for good) with a reason the player
 * reads, and its mod/log entry, in one update (rbanUpdate). Admins only; never the admin itself.
 * Never rejects.
 */
export async function banFromRanked(ctx: ModContext, uid: Uid, until: number, why: string): Promise<ModResult> {
  const reason = reasonFor(ctx, uid, why, 'sanction');
  if (!reason.ok) return reason;
  if (!Number.isSafeInteger(until) || until <= ctx.serverNow()) return { ok: false, text: STAFF_TEXT.banPast };
  const ts = ctx.client.sdk.database.serverTimestamp();
  return write(ctx, (log) => rbanUpdate({ by: ctx.uid, uid, until: Math.min(until, SANCTION_FOREVER), why: reason.why, log: log() }, ts), STAFF_TEXT.banned, STAFF_TEXT.banRefused);
}

/**
 * Ends `uid`'s ranked ban now (unrbanUpdate: `until` is the server's now), with its mod/log entry
 * and an optional reason. Admins only. Never rejects.
 */
export async function liftRankedBan(ctx: ModContext, uid: Uid, why = ''): Promise<ModResult> {
  const reason = reasonFor(ctx, uid, why, 'lift');
  if (!reason.ok) return reason;
  const ts = ctx.client.sdk.database.serverTimestamp();
  return write(ctx, (log) => unrbanUpdate({ by: ctx.uid, uid, why: reason.why, log: log() }, ts), STAFF_TEXT.banLifted, STAFF_TEXT.banRefused);
}

// ── For admins: premium ───────────────────────────────────────────────────────

/** The player's premium, running or over; null when there was never any. Admins only. Rejects as get() does. */
export async function readPremium(client: FirebaseClient, uid: Uid): Promise<Premium | null> {
  const { get, ref } = client.sdk.database;
  return premiumOf((await answered(get(ref(client.db, premiumPath(uid))), 'premium')).val());
}

export interface PlayerPremium extends Premium {
  readonly uid: Uid;
}

/** The memberships of a query's val() that run at `now`, the newest first. */
export function premiumsOf(raw: unknown, now: number): PlayerPremium[] {
  if (!isObject(raw)) return [];
  const out: PlayerPremium[] = [];
  for (const [uid, row] of Object.entries(raw)) {
    const premium = premiumOf(row);
    if (premium !== null && premiumRuns(premium, now)) out.push({ uid, ...premium });
  }
  return out.sort((x, y) => (y.at ?? 0) - (x.at ?? 0) || byText(x.uid, y.uid));
}

/** The memberships that run, as BANS_LIST: by `until`, from the server's now on. Only admins may read them. */
export const PREMIUM_LIST: ListSource<PlayerPremium> = {
  minRole: 'admin',
  query: ({ orderByChild, query, ref, startAt }, { client, serverNow }) => query(ref(client.db, PREMIUM_ROOT), orderByChild('until'), startAt(serverNow())),
  rows: (raw, { serverNow }) => premiumsOf(raw, serverNow()),
};

export type NamedPlayer = { readonly ok: true; readonly uid: Uid; readonly name: string } | { readonly ok: false; readonly text: string };

/** The player with this username, the admin itself included, with the name as the profile has it; or why there is none. Never rejects. */
export async function playerNamed(ctx: ModContext, typed: string): Promise<NamedPlayer> {
  const name = typed.trim();
  if (!isUsername(name)) return { ok: false, text: 'A username has 3 to 16 letters, digits or _.' };
  const { get, ref } = ctx.client.sdk.database;
  try {
    // A reserved name is claimed by '-', which is not a uid.
    const owner: unknown = (await answered(get(ref(ctx.client.db, usernamePath(usernameKey(name)))), 'the name')).val();
    if (typeof owner !== 'string' || !isUid(owner)) return { ok: false, text: `Nobody is called ${name}.` };
    const real: unknown = (await answered(get(ref(ctx.client.db, `${profilePath(owner)}/n`)), 'the name')).val();
    return { ok: true, uid: owner, name: typeof real === 'string' ? real : name };
  } catch {
    return { ok: false, text: ctx.presence.isConnected() ? MOD_TEXT.failed : MOD_TEXT.offline };
  }
}

/** The reason of premium given or ended as it will be stored, or the sentence that says what is wrong with it. */
function premiumReason(why: string): { readonly ok: true; readonly why: string } | { readonly ok: false; readonly text: string } {
  const reason = why.trim();
  if (reason === '') return { ok: false, text: STAFF_TEXT.premiumReason };
  return reason.length > NOTE_MAX_LEN ? { ok: false, text: STAFF_TEXT.premiumReasonLong } : { ok: true, why: reason };
}

/**
 * Gives `player` premium until `until` (ms, SANCTION_FOREVER for good) with a reason for the log, and its
 * mod/log entry, in one update (premiumUpdate). A running one is replaced: that is how it is changed. Admins
 * only, themselves included. Never rejects.
 */
export async function givePremium(ctx: ModContext, player: { readonly uid: Uid; readonly name: string }, until: number, why: string): Promise<ModResult> {
  const reason = premiumReason(why);
  if (!reason.ok) return reason;
  if (!Number.isSafeInteger(until) || until <= ctx.serverNow()) return { ok: false, text: STAFF_TEXT.premiumPast };
  const ts = ctx.client.sdk.database.serverTimestamp();
  return write(ctx, (log) => premiumUpdate({ by: ctx.uid, uid: player.uid, until: Math.min(until, SANCTION_FOREVER), why: reason.why, log: log() }, ts),
    STAFF_TEXT.premiumGiven(player.name), STAFF_TEXT.premiumRefused);
}

/** Ends `player`'s premium now (endPremiumUpdate: `until` is the server's now), with a reason and its mod/log entry. Admins only. Never rejects. */
export async function endPremium(ctx: ModContext, player: { readonly uid: Uid; readonly name: string }, why: string): Promise<ModResult> {
  const reason = premiumReason(why);
  if (!reason.ok) return reason;
  const ts = ctx.client.sdk.database.serverTimestamp();
  return write(ctx, (log) => endPremiumUpdate({ by: ctx.uid, uid: player.uid, why: reason.why, log: log() }, ts),
    STAFF_TEXT.premiumEnded(player.name), STAFF_TEXT.premiumRefused);
}
