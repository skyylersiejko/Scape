// Moderation without a screen (SOCIAL.md §4.8-§4.11, §6.2, §6.3 and §6.7): what a player reports,
// what staff do about it, and what staff read. ui/ReportDialog.ts and the staff tabs (admin/tabs)
// show it.
//
// Every staff act is one update with its mod/log entry, made by a builder of social-contract.ts,
// and goes out only while there is a connection: the SDK would keep a write made offline and send
// it later, when nobody expects it any more. A report is a limited act (rate.ts), and its quote is
// the stored message, read again just before it goes out.
//
// Staff lists are queries. When the role that allows them is taken away, the server ends them and
// tells nobody (VERDICT-P1 B4), so every list here listens to the player's own admins/{me} and
// mods/{me}, ends its query at every change, and starts it again only while the role still
// allows it. The rules decide what is allowed; the role read here only chooses what is offered.

import type { Uid } from '../game/actions/types';
import type { OnlineContext } from '../main';
import type { StaffRole } from '../admin/registry';
import { configOf } from './config';
import {
  configFlagUpdate,
  isGuestName,
  isUsername,
  newsUpdate,
  presencePath,
  profilePath,
  type ConfigFlag,
  type ConfigFlags,
  type MatchId,
  type NewsRow,
  type NewsSlot,
} from './contract';
import type { FirebaseClient } from './firebase';
import type { Missing } from './account';
import { isPermissionDenied } from './matchmaking';
import { limitedAct, timeText } from './rate';
import {
  MODLOG_QUERY_MAX,
  MODLOG_ROOT,
  MOD_ACTS,
  MUTES_ROOT,
  MUTE_MS,
  NOTE_MAX_LEN,
  REPORTS_QUERY_MAX,
  REPORTS_ROOT,
  REPORT_KINDS,
  REPORT_RESULTS,
  REPORT_WHYS,
  RINGS,
  SANCTION_FOREVER,
  adminPath,
  deleteUpdate,
  dmMessagesPath,
  lobbyHeadPath,
  lobbyMessagesPath,
  mchatMessagePath,
  modPath,
  muteUpdate,
  reportDoneUpdate,
  reportUpdate,
  ringHolds,
  ringMessages,
  unmuteUpdate,
  type LobbyHead,
  type ModAct,
  type ReportInput,
  type ReportKind,
  type ReportResult,
  type ReportWhy,
  type Rings,
} from './social-contract';

/** What the acts need of the page. */
export type ModContext = Pick<OnlineContext, 'client' | 'uid' | 'presence' | 'serverNow'>;

/** How an act ended, in the words of the one who made it. */
export type ModResult = { readonly ok: true; readonly text: string } | { readonly ok: false; readonly text: string };

/** A read without an answer for this long counts as failed. */
export const READ_TIMEOUT_MS = 10_000;

/** Every sentence of this file that somebody can see. */
export const MOD_TEXT = {
  offline: 'No connection. Try again when it is back.',
  failed: "That didn't work. Try again.",
  self: "You can't do that to yourself.",
  reason: 'Write a reason. The player reads it.',
  reasonLong: `A reason has at most ${NOTE_MAX_LEN} characters.`,
  noteLong: `A note has at most ${NOTE_MAX_LEN} characters.`,
  staffMute: 'Only an admin can mute a moderator, and nobody can mute an admin.',
  adminMute: 'Nobody can mute an admin.',
  muteRefused: 'That was refused. This player may be staff, or your staff role has been taken away.',
  liftRefused: 'That was refused. This player may be staff, or your staff role has been taken away.',
  muted: (name: string, end: string) => `${name} is muted ${end}.`,
  lifted: (name: string) => `${name} is no longer muted.`,
  deleted: 'The message is deleted.',
  deleteGone: 'This message is no longer there: it was deleted, or newer messages have taken its place.',
  deleteRefused: 'That was refused. Your staff role may have been taken away.',
  closed: (r: ReportResult) => (r === 'acted' ? 'The report is closed: acted on.' : 'The report is closed: dismissed.'),
  closedAlready: 'Somebody has closed this report already.',
  closeRefused: 'That was refused. Your staff role may have been taken away.',
  flipped: 'The switch is set.',
  flipRefused: 'That was refused. Only admins can set the switches.',
  newsSaved: 'Saved. It is in the lobby of every player from its start on.',
  newsTaken: 'Taken down.',
  newsRefused: 'That was refused. Only admins can write the news.',
  reported: 'Thank you. Your report has been sent to the moderators.',
  tooLate: 'Too late to report this message',
  noName: 'This player has no username to report.',
} as const;

const PERMANENT = 'permanently';

/** "until 14:30", "until 18 Dec, 14:30" or "permanently", in the reader's own zone. */
export function endText(end: number, now: number): string {
  return end >= SANCTION_FOREVER ? PERMANENT : `until ${timeText(end, now)}`;
}

// ── The role ──────────────────────────────────────────────────────────────────

export interface RoleWatch {
  /** The player's staff role; undefined until both entries have answered, null for none. */
  readonly role: StaffRole | null | undefined;
  stop(): void;
}

/**
 * Follows the player's own admins/{me} and mods/{me}: `listener` hears every change of the role,
 * the first answer included. An entry that can't be read counts as false.
 */
export function watchRole(ctx: Pick<OnlineContext, 'client' | 'uid'>, listener: (role: StaffRole | null) => void): RoleWatch {
  const { onValue, ref } = ctx.client.sdk.database;
  let admin: boolean | undefined;
  let mod: boolean | undefined;
  let role: StaffRole | null | undefined;
  let stopped = false;
  const settle = () => {
    if (stopped || admin === undefined || mod === undefined) return;
    const now: StaffRole | null = admin ? 'admin' : mod ? 'mod' : null;
    if (now === role) return;
    role = now;
    listener(now);
  };
  const offs = [
    onValue(ref(ctx.client.db, adminPath(ctx.uid)), (snap) => { admin = snap.val() === true; settle(); }, () => { admin = false; settle(); }),
    onValue(ref(ctx.client.db, modPath(ctx.uid)), (snap) => { mod = snap.val() === true; settle(); }, () => { mod = false; settle(); }),
  ];
  return {
    get role() { return role; },
    stop() {
      if (stopped) return;
      stopped = true;
      for (const off of offs) off();
    },
  };
}

/** The role allows what `minRole` asks for. */
export function roleAllows(role: StaffRole | null | undefined, minRole: StaffRole): boolean {
  return role === 'admin' || (role === 'mod' && minRole === 'mod');
}

// ── Staff lists ───────────────────────────────────────────────────────────────

type Raw = Record<string, unknown>;
const isObject = (v: unknown): v is Raw => v !== null && typeof v === 'object' && !Array.isArray(v);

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
  private readonly listeners = new Set<() => void>();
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
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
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
      const at = isObject(row) ? row[older.by] : undefined;
      if (Object.hasOwn(still, key) || this.kept.has(key) || typeof at !== 'number' || !after({ at, key }, floor)) continue;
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
        const at = isObject(row) ? row[by] : undefined;
        if (typeof at === 'number' && Number.isFinite(at) && (found === null || after(found, { at, key }))) found = { at, key };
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
    for (const listener of [...this.listeners]) {
      try {
        if (this.listeners.has(listener)) listener();
      } catch (error) {
        console.error('[scape] a staff list listener failed:', error);
      }
    }
  }
}

// ── What the lists hold ───────────────────────────────────────────────────────

const str = (row: Raw, key: string): string | null => (typeof row[key] === 'string' ? row[key] as string : null);
const num = (row: Raw, key: string): number | null => (typeof row[key] === 'number' && Number.isFinite(row[key]) ? row[key] as number : null);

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
    const [by, k, tgt, why, at] = [str(row, 'by'), str(row, 'k'), str(row, 'tgt'), str(row, 'why'), num(row, 'at')];
    if (by === null || tgt === null || at === null || !(REPORT_KINDS as readonly unknown[]).includes(k) || !(REPORT_WHYS as readonly unknown[]).includes(why)) continue;
    const done = isObject(row.done) ? row.done : null;
    const [doneBy, r, doneAt] = done ? [str(done, 'by'), str(done, 'r'), num(done, 'at')] : [null, null, null];
    out.push({
      id, by, k: k as ReportKind, tgt, why: why as ReportWhy, note: str(row, 'note'), at,
      q: str(row, 'q'), s: num(row, 's'), mid: str(row, 'mid'),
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
    const mu = num(row, 'mu');
    if (mu !== null && mu > now) out.push({ uid, mu, why: str(row, 'why'), at: num(row, 'at') });
  }
  return out.sort((x, y) => (y.at ?? 0) - (x.at ?? 0) || (x.uid < y.uid ? -1 : 1));
}

/** One mod/log entry. `tgt` is a uid, a match id, a dispute record's key or a switch's name, by act. */
export interface LogEntry {
  readonly id: string;
  readonly by: Uid;
  readonly act: ModAct;
  readonly tgt: string;
  readonly at: number;
  /** The fields of its act, as stored: mu, why, s, slot, q, w, n, until, v. */
  readonly fields: Readonly<Raw>;
}

/** The entries of a query's val(), the newest first. */
export function logOf(raw: unknown): LogEntry[] {
  if (!isObject(raw)) return [];
  const out: LogEntry[] = [];
  for (const [id, row] of Object.entries(raw)) {
    if (!isObject(row)) continue;
    const [by, act, tgt, at] = [str(row, 'by'), str(row, 'act'), str(row, 'tgt'), num(row, 'at')];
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
  const read = async (path: string): Promise<unknown> => (await within(get(ref(client.db, path)), READ_TIMEOUT_MS)).val();
  const username = await read(`${profilePath(uid)}/n`);
  if (isUsername(username)) return username;
  const shown = await read(`${presencePath(uid)}/n`);
  return isGuestName(shown) || isUsername(shown) ? shown : null;
}

// ── Staff acts ────────────────────────────────────────────────────────────────

/** Writes one update, only while connected. A refusal answers `refusedText`. */
async function write(ctx: ModContext, build: () => Record<string, unknown>, done: string, refusedText: string): Promise<ModResult> {
  if (!ctx.presence.isConnected()) return { ok: false, text: MOD_TEXT.offline };
  const { ref, update } = ctx.client.sdk.database;
  let updates: Record<string, unknown>;
  try {
    updates = build(); // the builders throw on what the rules would refuse anyway
  } catch (error) {
    console.warn('[scape] a staff act could not be made:', error);
    return { ok: false, text: MOD_TEXT.failed };
  }
  try {
    await update(ref(ctx.client.db), updates);
    return { ok: true, text: done };
  } catch (error) {
    if (isPermissionDenied(error)) return { ok: false, text: refusedText };
    console.warn('[scape] a staff act could not be written:', error);
    return { ok: false, text: MOD_TEXT.failed };
  }
}

/** write() of an act and its entry: `build` gets a fresh mod/log id (push(ref(db, MODLOG_ROOT)).key, made on this page). */
function logged(ctx: ModContext, build: (log: string) => Record<string, unknown>, done: string, refusedText: string): Promise<ModResult> {
  const { push, ref } = ctx.client.sdk.database;
  const log = push(ref(ctx.client.db, MODLOG_ROOT)).key;
  if (log === null) return Promise.resolve({ ok: false, text: MOD_TEXT.failed });
  return write(ctx, () => build(log), done, refusedText);
}

/** A sanction's reason as it will be stored, or the sentence that says what is wrong with it. */
function reasonOf(why: string, required: boolean): { readonly why: string } | { readonly text: string } {
  const reason = why.trim();
  if (required && reason === '') return { text: MOD_TEXT.reason };
  if (reason.length > NOTE_MAX_LEN) return { text: MOD_TEXT.reasonLong };
  return { why: reason };
}

export type MuteLength = 'h1' | 'h24' | 'd7' | 'ever';
/** The four lengths of a mute, in the order staff choose from. */
export const MUTE_LENGTHS: readonly MuteLength[] = ['h1', 'h24', 'd7', 'ever'];
export const MUTE_WORDS: Readonly<Record<MuteLength, string>> = { h1: '1 hour', h24: '24 hours', d7: '7 days', ever: 'For good' };

/** When a mute of this length that starts at `now` ends. */
export function muteEnd(length: MuteLength, now: number): number {
  return length === 'ever' ? SANCTION_FOREVER : now + MUTE_MS[length];
}

/**
 * Mutes `uid` for one of the four lengths, with a reason the player reads, and its log entry in
 * the same update. A running mute is replaced: that is how a mute is changed. Staff only; never
 * oneself, never an admin, a mod only by an admin (the rules say no to the rest). Never rejects.
 */
export function mute(ctx: ModContext, player: { readonly uid: Uid; readonly name: string }, length: MuteLength, why: string): Promise<ModResult> {
  if (player.uid === ctx.uid) return Promise.resolve({ ok: false, text: MOD_TEXT.self });
  const reason = reasonOf(why, true);
  if ('text' in reason) return Promise.resolve({ ok: false, text: reason.text });
  const mu = muteEnd(length, ctx.serverNow());
  const ts = ctx.client.sdk.database.serverTimestamp();
  return logged(ctx, (log) => muteUpdate({ by: ctx.uid, uid: player.uid, mu, why: reason.why, log }, ts),
    MOD_TEXT.muted(player.name, endText(mu, ctx.serverNow())), MOD_TEXT.muteRefused);
}

/** Ends `uid`'s mute now, with an optional reason and its log entry. Staff only. Never rejects. */
export function unmute(ctx: ModContext, player: { readonly uid: Uid; readonly name: string }, why = ''): Promise<ModResult> {
  if (player.uid === ctx.uid) return Promise.resolve({ ok: false, text: MOD_TEXT.self });
  const reason = reasonOf(why, false);
  if ('text' in reason) return Promise.resolve({ ok: false, text: reason.text });
  const ts = ctx.client.sdk.database.serverTimestamp();
  return logged(ctx, (log) => unmuteUpdate({ by: ctx.uid, uid: player.uid, why: reason.why, log }, ts), MOD_TEXT.lifted(player.name), MOD_TEXT.liftRefused);
}

/**
 * Why this staff member can't mute `uid`, as far as can be known here, or null. Nobody can look up
 * another player's role, except admins in mods (SOCIAL.md §6.7). So it goes by the staff badge of a
 * lobby message (`badge`): a mod mutes no staff; for an admin, a badge without an entry in mods is
 * an admin's. Without a badge the rules decide. Never rejects.
 */
export async function cantMute(ctx: Pick<ModContext, 'client' | 'uid'>, role: StaffRole, uid: Uid, badge: boolean): Promise<string | null> {
  if (uid === ctx.uid) return MOD_TEXT.self;
  if (!badge) return null;
  if (role === 'mod') return MOD_TEXT.staffMute;
  const { get, ref } = ctx.client.sdk.database;
  try {
    return (await within(get(ref(ctx.client.db, modPath(uid))), READ_TIMEOUT_MS)).val() === true ? null : MOD_TEXT.adminMute;
  } catch {
    return null; // the rules know better
  }
}

/** A lobby message as stored, as a deletion needs it. */
export interface StoredLobbyMessage {
  readonly s: number;
  readonly by: Uid;
  readonly t: string;
  /** The staff badge. */
  readonly st?: boolean;
}

/** Lobby message s as stored now; null when it is gone; undefined when it can't be read. Never rejects. */
export async function readLobbyMessage(client: FirebaseClient, s: number): Promise<StoredLobbyMessage | null | undefined> {
  const { equalTo, get, limitToLast, orderByChild, query, ref } = client.sdk.database;
  try {
    const snap = await within(get(query(ref(client.db, lobbyMessagesPath()), orderByChild('s'), equalTo(s), limitToLast(1))), READ_TIMEOUT_MS);
    return ringMessages<StoredLobbyMessage>(snap.val()).find((message) => message.s === s) ?? null;
  } catch (error) {
    console.warn('[scape] a lobby message could not be read:', error);
    return undefined;
  }
}

/**
 * Deletes lobby message `msg` (as stored: s, by, t) with its log entry, which keeps the author and
 * the text. Staff only. A message that newer ones have pushed out of the ring is not tried.
 * Never rejects.
 */
export async function deleteMessage(ctx: ModContext, msg: Pick<StoredLobbyMessage, 's' | 'by' | 't'>, rings: Rings = RINGS): Promise<ModResult> {
  if (!ctx.presence.isConnected()) return { ok: false, text: MOD_TEXT.offline };
  const { get, ref } = ctx.client.sdk.database;
  try {
    const head = (await within(get(ref(ctx.client.db, lobbyHeadPath())), READ_TIMEOUT_MS)).val() as LobbyHead | null;
    if (head && !ringHolds(msg.s, head.s, rings.lobby)) return { ok: false, text: MOD_TEXT.deleteGone };
  } catch {
    // The update can still go: the rules compare it with the message itself.
  }
  const ts = ctx.client.sdk.database.serverTimestamp();
  const result = await write(ctx, () => deleteUpdate({ by: ctx.uid, msg: { s: msg.s, by: msg.by, t: msg.t } }, ts, rings), MOD_TEXT.deleted, MOD_TEXT.deleteRefused);
  if (result.ok) return result;
  return (await readLobbyMessage(ctx.client, msg.s)) === null ? { ok: false, text: MOD_TEXT.deleteGone } : result;
}

/**
 * Closes `report` as acted on or dismissed. Once, by staff. Never rejects. When it is refused, the
 * report is read again to tell why: by its `at`, as the only query the rules allow there.
 */
export async function closeReport(ctx: ModContext, report: Pick<Report, 'id' | 'at'>, r: ReportResult): Promise<ModResult> {
  const { equalTo, get, limitToLast, orderByChild, query, ref } = ctx.client.sdk.database;
  const result = await write(ctx, () => reportDoneUpdate(report.id, ctx.uid, r, ctx.client.sdk.database.serverTimestamp()), MOD_TEXT.closed(r), MOD_TEXT.closeRefused);
  if (result.ok || result.text !== MOD_TEXT.closeRefused) return result;
  try {
    const same = query(ref(ctx.client.db, REPORTS_ROOT), orderByChild('at'), equalTo(report.at), limitToLast(REPORTS_QUERY_MAX));
    const rows: unknown = (await within(get(same), READ_TIMEOUT_MS)).val();
    const done = isObject(rows) && isObject(rows[report.id]) ? (rows[report.id] as Raw).done : undefined;
    if (done !== undefined && done !== null) return { ok: false, text: MOD_TEXT.closedAlready };
  } catch {
    // A player may not read reports at all; then nothing tells why.
  }
  return { ok: false, text: MOD_TEXT.closeRefused };
}

/** Sets switch `flag` (admins only), with its log entry. Never rejects. */
export function flipSwitch<F extends ConfigFlag>(ctx: ModContext, flag: F, value: ConfigFlags[F]): Promise<ModResult> {
  const ts = ctx.client.sdk.database.serverTimestamp();
  return logged(ctx, (log) => configFlagUpdate(flag, value, ctx.uid, log, ts), MOD_TEXT.flipped, MOD_TEXT.flipRefused);
}

/** Writes a slot of the banner's news (admins only), with its log entry. Never rejects. */
export function writeNews(ctx: ModContext, slot: NewsSlot, row: Omit<NewsRow, 'log'>): Promise<ModResult> {
  const ts = ctx.client.sdk.database.serverTimestamp();
  return logged(ctx, (log) => newsUpdate(slot, row, ctx.uid, log, ts), row.end <= ctx.serverNow() ? MOD_TEXT.newsTaken : MOD_TEXT.newsSaved, MOD_TEXT.newsRefused);
}

// ── Reports ───────────────────────────────────────────────────────────────────

/**
 * What a player reports. `by` is always the reported player. A message (lobby, private, in a
 * match), a player after a match, or a name wherever it is shown (a profile, a list of players).
 */
export type ReportTarget =
  | { readonly k: 'lobby' | 'dm'; readonly s: number; readonly by: Uid; readonly name: string; readonly text: string }
  | { readonly k: 'mchat'; readonly mid: MatchId; readonly s: number; readonly by: Uid; readonly name: string; readonly text: string }
  | { readonly k: 'player'; readonly mid: MatchId; readonly by: Uid; readonly name: string | null }
  | { readonly k: 'name'; readonly by: Uid; readonly name: string };

/** A message that a report quotes. */
type QuotedTarget = Extract<ReportTarget, { readonly k: 'lobby' | 'dm' | 'mchat' }>;

/** The kind of report that a target and a reason make: "Offensive name" reports the name. */
export function reportKind(target: ReportTarget, why: ReportWhy): ReportKind {
  return why === 'name' ? 'name' : target.k;
}

/** The kinds that a guest may file: what happened in its own match (SOCIAL.md §4.9). */
const IN_A_MATCH: readonly ReportKind[] = ['mchat', 'player'];

/**
 * What watchMissing(ctx, 'report', …) says, for a report of this kind. That gate asks for a full
 * account, as reports of the lobby, of private messages and of names need; a guest may report a
 * message or a player of its own match, so for those only "loading" and "closed" count.
 */
export function reportMissing(kind: ReportKind, missing: Missing | null): Missing | null {
  if (!missing || !IN_A_MATCH.includes(kind)) return missing;
  return missing.what === 'loading' || missing.what === 'closed' ? missing : null;
}

/** The reasons offered for a target, in the order shown. `canName`: the reporter may report a name, and the target has one. */
export function reasonsFor(target: ReportTarget, canName: boolean): ReportWhy[] {
  const named: ReportWhy[] = canName && isUsername(target.name) ? ['name'] : [];
  if (target.k === 'name') return named;
  return target.k === 'player' ? ['cheat', 'abuse', 'spam', ...named, 'other'] : ['spam', 'abuse', ...named, 'other'];
}

export const REASON_WORDS: Readonly<Record<ReportWhy, string>> = {
  spam: 'Spam',
  abuse: 'Abuse or harassment',
  cheat: 'Cheating',
  name: 'Offensive name',
  other: 'Something else',
};

export interface ReportOptions {
  /** The ring sizes that the rules were built with. */
  readonly rings?: Rings;
  /** What stands in the way right now, asked before every try: reportMissing()'s text, or null. */
  readonly gate?: () => string | null;
}

/** The stored message a report quotes: its text; null when it is gone; undefined when it can't be read. */
async function storedText(ctx: ModContext, target: QuotedTarget, rings: Rings): Promise<string | null | undefined> {
  const { client } = ctx;
  const { equalTo, get, limitToLast, orderByChild, query, ref } = client.sdk.database;
  try {
    let found: { s?: unknown; by?: unknown; t?: unknown } | null | undefined;
    if (target.k === 'mchat') {
      found = (await within(get(ref(client.db, mchatMessagePath(target.mid, target.s, rings))), READ_TIMEOUT_MS)).val() as typeof found;
    } else {
      const path = target.k === 'lobby' ? lobbyMessagesPath() : dmMessagesPath(ctx.uid, target.by);
      const snap = await within(get(query(ref(client.db, path), orderByChild('s'), equalTo(target.s), limitToLast(1))), READ_TIMEOUT_MS);
      found = ringMessages<{ s: number; by?: unknown; t?: unknown }>(snap.val()).find(({ s }) => s === target.s);
    }
    return found && found.s === target.s && found.by === target.by && typeof found.t === 'string' ? found.t : null;
  } catch (error) {
    console.warn('[scape] the reported message could not be read:', error);
    return undefined;
  }
}

/** The username the rules compare a name report with: profiles/{uid}/n. Null when there is none; undefined when it can't be read. */
async function storedName(client: FirebaseClient, uid: Uid): Promise<string | null | undefined> {
  const { get, ref } = client.sdk.database;
  try {
    const n: unknown = (await within(get(ref(client.db, `${profilePath(uid)}/n`)), READ_TIMEOUT_MS)).val();
    return typeof n === 'string' ? n : null;
  } catch {
    return undefined;
  }
}

/**
 * Files a report: the target, why, and the reporter's own note (at most NOTE_MAX_LEN, may be
 * empty). The quote is the stored message, read just before; a message that is gone by then
 * can't be reported ("Too late to report this message"). One `rep` act of rate.ts, with its waits
 * and retries. Never rejects.
 */
export async function fileReport(ctx: ModContext, target: ReportTarget, why: ReportWhy, note: string, options: ReportOptions = {}): Promise<ModResult> {
  const { rings = RINGS, gate } = options;
  if (target.by === ctx.uid) return { ok: false, text: MOD_TEXT.self };
  const words = note.trim();
  if (words.length > NOTE_MAX_LEN) return { ok: false, text: MOD_TEXT.noteLong };
  const blocked = gate?.();
  if (blocked) return { ok: false, text: blocked };
  if (!ctx.presence.isConnected()) return { ok: false, text: MOD_TEXT.offline };

  let evidence: { k: 'lobby' | 'dm'; s: number; q: string } | { k: 'mchat'; mid: MatchId; s: number; q: string } | { k: 'name'; q: string } | { k: 'player'; mid: MatchId };
  if (why === 'name' || target.k === 'name') {
    const stored = await storedName(ctx.client, target.by);
    const n = stored === undefined && isUsername(target.name) ? target.name : stored; // unreadable now: the name as shown
    if (!n) return { ok: false, text: MOD_TEXT.noName };
    evidence = { k: 'name', q: n };
  } else if (target.k === 'player') {
    evidence = { k: 'player', mid: target.mid };
  } else {
    const t = await storedText(ctx, target, rings);
    if (t === null) return { ok: false, text: MOD_TEXT.tooLate };
    const q = t ?? target.text; // unreadable now: the text as the chat had it, which the rules compare
    evidence = target.k === 'mchat' ? { k: 'mchat', mid: target.mid, s: target.s, q } : { k: target.k, s: target.s, q };
  }

  const { push, ref } = ctx.client.sdk.database;
  const id = push(ref(ctx.client.db, REPORTS_ROOT)).key;
  if (id === null) return { ok: false, text: MOD_TEXT.failed };
  await configOf(ctx.client).first(); // the limits of `rep`: until they are there, reports count as closed
  const result = await limitedAct(ctx, {
    kind: 'rep',
    gate,
    build: ({ rates, day }, ts) => reportUpdate({ by: ctx.uid, rates, day, id, tgt: target.by, why, ...(words === '' ? {} : { note: words }), ...evidence } as ReportInput, ts, rings),
  });
  if (result.ok) return { ok: true, text: MOD_TEXT.reported };
  if (result.why === 'refused' && evidence.k !== 'player' && evidence.k !== 'name' && (await storedText(ctx, target as QuotedTarget, rings)) === null) {
    return { ok: false, text: MOD_TEXT.tooLate };
  }
  return { ok: false, text: result.text };
}

// ── Helpers ───────────────────────────────────────────────────────────────────

/** Rejects after `ms` without an answer, so that nothing waits for ever. */
function within<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer in ${ms} ms`)), ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}
