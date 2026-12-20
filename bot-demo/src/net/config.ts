// The client's one reader of /config (CONTRACT.md §4.14), the values the owner can
// change without a release: switches, caps, prices, the Elo table, the season.
// Every feature reads them here, so a page has one listener on them and one idea
// of what a missing value means.
//
// What is missing closes its feature, as in the rules. Each part is therefore
// checked on its own: a broken Elo table closes ranked and leaves the chat alone.
// Nothing here throws, and nobody has to handle "no config": until the values
// arrive, or when they can't be read, every part is closed (CLOSED_CONFIG).
//
// Plain values only. The built-in timings of a match are in limits.ts, because a
// live edit of those would desync running games.

import type { FirebaseClient } from './firebase';
import {
  CHAT_READ_MODES,
  ELO_ROW_RE,
  RANK_TITLES,
  SEASON_KEY_RE,
  SHOP_ITEMS,
  configPath,
  isCupKey,
  type ApplyInputs,
  type ChatReadMode,
  type ConfigCup,
  type ConfigElo,
  type ConfigFlags,
  type ConfigLimits,
  type ConfigSeason,
  type ConfigShop,
  type ConfigSp,
  type ConfigTitle,
  type CupTimes,
  type EloRow,
  type EloRows,
} from './contract';
import { readNews, type NewsItem } from './news';

/** A Saturday Cup in the calendar, with its key. */
export interface Cup extends CupTimes {
  readonly k: string;
}

/** /config as a client may use it: each part is complete, or closed. */
export interface ClientConfig {
  /** The PROTOCOL_VERSION a client must have; null when unknown (then nobody is asked to reload). */
  readonly engine: number | null;
  readonly season: ConfigSeason | null;
  /** A missing switch is off, and a missing chatRead is 'none'. */
  readonly flags: Readonly<ConfigFlags>;
  /** The rating numbers with a table that has no hole, or null. */
  readonly elo: ConfigElo | null;
  /** Only the limits that are there; limitsOf() picks the ones a feature needs. */
  readonly limits: Readonly<Partial<ConfigLimits>>;
  /** Never empty: RANK_TITLES when the database has none. */
  readonly titles: Readonly<Record<string, ConfigTitle>>;
  readonly sp: ConfigSp | null;
  /** The price of everything that SP buy; null when one is missing: then nothing is for sale. */
  readonly shop: ConfigShop | null;
  /** The Saturday Cup: what a game brings, and the calendar, the earliest first. Null without points: then no game counts. */
  readonly cups: { readonly points: ConfigCup; readonly calendar: readonly Cup[] } | null;
  /** The banner's news, also what is not shown yet or not any more (news.ts, newsAt). */
  readonly news: readonly NewsItem[];
}

/** Everything closed: what a client works with before the values arrive or when they can't be read. */
export const CLOSED_CONFIG: ClientConfig = Object.freeze({
  engine: null,
  season: null,
  flags: Object.freeze({ ranked: false, chat: false, dm: false, chatRead: 'none' }),
  elo: null,
  limits: Object.freeze({}),
  titles: RANK_TITLES,
  sp: null,
  shop: null,
  cups: null,
  news: Object.freeze([]),
});

// ── Reading the raw value ─────────────────────────────────────────────────────

type Raw = Record<string, unknown>;
const at = (node: unknown, key: string): unknown =>
  node !== null && typeof node === 'object' && Object.hasOwn(node, key) ? (node as Raw)[key] : undefined;
const entries = (node: unknown): Array<[string, unknown]> =>
  node !== null && typeof node === 'object' && !Array.isArray(node) ? Object.entries(node) : [];
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

function readSeason(raw: unknown): ConfigSeason | null {
  const [k, name, start] = [at(raw, 'k'), at(raw, 'name'), at(raw, 'start')];
  if (typeof k !== 'string' || !SEASON_KEY_RE.test(k) || typeof name !== 'string' || !isCount(start)) return null;
  return { k, name, start };
}

function readFlags(raw: unknown): ConfigFlags {
  const mode = at(raw, 'chatRead');
  return {
    ranked: at(raw, 'ranked') === true,
    chat: at(raw, 'chat') === true,
    dm: at(raw, 'dm') === true,
    chatRead: (CHAT_READ_MODES as readonly unknown[]).includes(mode) ? (mode as ChatReadMode) : 'none',
  };
}

/** The table's rows, or null unless every one is well formed and they follow each other without a hole or an overlap. */
function readRows(raw: unknown): EloRows | null {
  const rows: Record<string, EloRow> = {};
  for (const [key, value] of entries(raw)) {
    const [lo, hi, g] = [at(value, 'lo'), at(value, 'hi'), at(value, 'g')];
    if (!ELO_ROW_RE.test(key) || !Number.isSafeInteger(lo) || !Number.isSafeInteger(hi) || !isCount(g)) return null;
    rows[key] = { lo: lo as number, hi: hi as number, g };
  }
  const sorted = Object.values(rows).sort((x, y) => x.lo - y.lo);
  const whole = sorted.length > 0 && sorted.every((row, i) => row.lo < row.hi && (i === 0 || sorted[i - 1].hi === row.lo));
  return whole ? rows : null;
}

function readElo(raw: unknown): ConfigElo | null {
  const [start, floor, place, K] = [at(raw, 'start'), at(raw, 'floor'), at(raw, 'place'), at(raw, 'K')];
  const rows = readRows(at(raw, 'rows'));
  if (!isCount(start) || !isCount(floor) || !isCount(place) || !rows) return null;
  // K only says how the rows were made. Nothing computes with it, so it closes nothing.
  return { start, floor, place, K: isCount(K) ? K : 0, rows };
}

/** Unknown names are kept out by the type, not here: a newer database may hold limits this build doesn't know. */
function readLimits(raw: unknown): Partial<ConfigLimits> {
  const out: Record<string, number> = {};
  for (const [key, value] of entries(raw)) if (isCount(value)) out[key] = value;
  return out as Partial<ConfigLimits>;
}

function readTitles(raw: unknown): Readonly<Record<string, ConfigTitle>> {
  const out: Record<string, ConfigTitle> = {};
  for (const [key, value] of entries(raw)) {
    const [min, name] = [at(value, 'min'), at(value, 'name')];
    if (isCount(min) && typeof name === 'string' && name !== '') out[key] = { min, name };
  }
  return Object.keys(out).length > 0 ? out : RANK_TITLES;
}

function readSp(raw: unknown): ConfigSp | null {
  const [game, firstWin] = [at(raw, 'game'), at(raw, 'firstWin')];
  return isCount(game) && isCount(firstWin) ? { game, firstWin } : null;
}

function readShop(raw: unknown): ConfigShop | null {
  const prices = SHOP_ITEMS.map((item) => [item, at(raw, item)] as const);
  return prices.every(([, price]) => isCount(price)) ? (Object.fromEntries(prices) as Record<(typeof SHOP_ITEMS)[number], number>) : null;
}

function readCups(points: unknown, calendar: unknown): ClientConfig['cups'] {
  const [win, run, loss] = [at(points, 'win'), at(points, 'run'), at(points, 'loss')];
  if (!isCount(win) || !isCount(run) || !isCount(loss)) return null;
  const cups = entries(calendar).flatMap(([k, times]) => {
    const [from, to, end] = [at(times, 'from'), at(times, 'to'), at(times, 'end')];
    return isCupKey(k) && isCount(from) && isCount(to) && isCount(end) && from < to && to <= end ? [{ k, from, to, end }] : [];
  });
  return { points: { win, run, loss }, calendar: cups.sort((x, y) => x.from - y.from) };
}

/** Checks a raw /config value part by part. Pure; anything at all may be passed in. */
export function readConfig(raw: unknown): ClientConfig {
  const engine = at(at(raw, 'version'), 'engine');
  return {
    engine: isCount(engine) ? engine : null,
    season: readSeason(at(raw, 'season')),
    flags: readFlags(at(raw, 'flags')),
    elo: readElo(at(raw, 'elo')),
    limits: readLimits(at(raw, 'limits')),
    titles: readTitles(at(raw, 'titles')),
    sp: readSp(at(raw, 'sp')),
    shop: readShop(at(raw, 'shop')),
    cups: readCups(at(raw, 'cup'), at(raw, 'cups')),
    news: readNews(at(raw, 'news')),
  };
}

/**
 * The limits a feature needs, or null when one of them is missing: then the
 * feature is closed, for the rules too.
 *
 *   const chat = limitsOf(config, 'chatMs', 'chatDay', 'chatMaxLen');
 *   if (!config.flags.chat || !chat) return 'unavailable';
 */
export function limitsOf<K extends keyof ConfigLimits>(config: ClientConfig, ...names: K[]): Pick<ConfigLimits, K> | null {
  const out: Partial<ConfigLimits> = {};
  for (const name of names) {
    const value = config.limits[name];
    if (typeof value !== 'number') return null;
    out[name] = value;
  }
  return out as Pick<ConfigLimits, K>;
}

/** What applyUpdate() needs, or null when a part is missing: then no ranked result can change a rating now. */
export function applyConfigOf(config: ClientConfig): ApplyInputs['config'] | null {
  const { elo, season, sp } = config;
  return elo && season && sp ? { elo, season, sp } : null;
}

// ── Following it ──────────────────────────────────────────────────────────────

/** How long first() waits for an answer by default. */
export const CONFIG_WAIT_MS = 8_000;

export interface ConfigWatch {
  /** The latest values; CLOSED_CONFIG until they arrive and when they can't be read. */
  readonly value: ClientConfig;
  /** True once the server has answered, be it with a refusal. Until then show "loading", not "unavailable". */
  readonly settled: boolean;
  /**
   * Calls `listener` with every new value, and at once with the current one if it
   * is settled. Returns the function that stops it.
   */
  subscribe(listener: (value: ClientConfig) => void): () => void;
  /** The value once it is settled, or the closed one after `timeoutMs` without an answer. Never rejects. */
  first(timeoutMs?: number): Promise<ClientConfig>;
  /** Ends the database listener. The page's shared watch (configOf) never needs it. */
  stop(): void;
}

/** Follows /config on the client's database. Most code wants the shared one, configOf(client). */
export function watchConfig(client: FirebaseClient): ConfigWatch {
  const { onValue, ref } = client.sdk.database;
  /** One entry per subscription, so the same function may subscribe twice. */
  const subscriptions = new Set<{ readonly listener: (value: ClientConfig) => void }>();
  let value = CLOSED_CONFIG;
  let settled = false;
  let stopped = false;

  const settle = (next: ClientConfig) => {
    if (stopped) return;
    value = next;
    settled = true;
    for (const entry of [...subscriptions]) {
      try {
        // A listener may have stopped another one a moment ago.
        if (subscriptions.has(entry)) entry.listener(value);
      } catch (error) {
        console.error('[scape] a config listener failed', error);
      }
    }
  };

  const off = onValue(
    ref(client.db, configPath()),
    (snap) => settle(readConfig(snap.val())),
    (error) => {
      console.warn(`[scape] /config can't be read, so ranked, chat and friends are closed: ${error.message}`);
      settle(CLOSED_CONFIG);
    },
  );

  const subscribe = (listener: (value: ClientConfig) => void) => {
    const entry = { listener };
    subscriptions.add(entry);
    if (settled) listener(value);
    return () => void subscriptions.delete(entry);
  };

  return {
    get value() { return value; },
    get settled() { return settled; },
    subscribe,
    first(timeoutMs = CONFIG_WAIT_MS) {
      if (settled) return Promise.resolve(value);
      return new Promise((resolve) => {
        const done = (result: ClientConfig) => {
          clearTimeout(timer);
          unsubscribe();
          resolve(result);
        };
        const timer = setTimeout(() => done(value), timeoutMs);
        const unsubscribe = subscribe(done);
      });
    },
    stop() {
      if (stopped) return;
      stopped = true;
      subscriptions.clear();
      off();
    },
  };
}

const shared = new WeakMap<FirebaseClient, ConfigWatch>();

/** The page's one watch on /config: every caller with the same client shares its listener. */
export function configOf(client: FirebaseClient): ConfigWatch {
  let watch = shared.get(client);
  if (!watch) shared.set(client, (watch = watchConfig(client)));
  return watch;
}
