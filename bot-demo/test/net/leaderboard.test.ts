// net/leaderboard.ts without a screen: the board's rows and places, one read a minute per page. And what
// staff see behind a row (net/history.ts, net/staff.ts): a player's games, the two signs of farming, and
// the ranked ban. On the fake database of chat-fakes.ts; the real rules are in leaderboard.emulator.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HISTORY_QUERY_MAX, LB_QUERY_MAX, type HistoryRow } from '../../src/net/contract';
import type { FirebaseClient } from '../../src/net/firebase';
import { gamesOf, type Game } from '../../src/net/history';
import { BOARD_KEEP_MS, leaderboardOf, rankRows, readBoard, topStartsAt, type BoardRow } from '../../src/net/leaderboard';
import {
  BANS_LIST, FEW_OPPONENTS, NEW_PLAYER_GAMES, STAFF_TEXT, StaffList, banFromRanked, banRuns, farmingSigns, liftRankedBan, readGames,
  readGamesPlayed, readRankedBan,
} from '../../src/net/staff';
import { MOD_TEXT, type ModContext } from '../../src/net/mod';
import { NOTE_MAX_LEN, SANCTION_FOREVER } from '../../src/net/social-contract';
import { ANSWER_MS } from '../../src/net/waiting';
import { productionConfig } from '../../tools/config/lib/config.mjs';
import { FakeServer, LATENCY_MS, guest, settle, type FakePage } from './chat-fakes';

const NOON = Date.UTC(2026, 11, 17, 12, 0);
const BOARD = `lb/S1?orderByChild=r&limitToLast=${LB_QUERY_MAX}`;

let server: FakeServer;

/** A uid for player i, as UID_RE wants it. */
const uidOf = (i: number) => `p${String(i).padStart(3, '0')}`;
/** lb rows: [uid, {r, n}] for these ratings, in that order. */
const lbRows = (...ratings: number[]) => ratings.map((r, i): [string, unknown] => [uidOf(i), { r, n: `Name${i}` }]);
const view = (rows: readonly BoardRow[]) => rows.map(({ place, rating, uid }) => `${place} ${rating} ${uid}`);

/** The board of season `season`, with one row per rating. */
function board(ratings: number[], season = 'S1'): void {
  server.put({ [`lb/${season}`]: Object.fromEntries(lbRows(...ratings)) });
}

/** A page whose database can also make push ids, as the SDK's push() does without writing. */
let pushes = 0;
function page(uid = 'me1'): { page: FakePage; ctx: ModContext; client: FirebaseClient } {
  const fake = guest(server, uid);
  const database = { ...fake.client.sdk.database, push: () => ({ key: `-Nlog${String(++pushes).padStart(15, '0')}` }) };
  const client = { ...fake.client, sdk: { ...fake.client.sdk, database } } as unknown as FirebaseClient;
  return { page: fake, client, ctx: { ...fake.ctx, client } };
}

/** What a promise has come to after the fake's latencies; it must have settled by then. */
async function after<T>(promise: Promise<T>, ms = 1_000): Promise<T> {
  let done = false;
  let value: T | undefined;
  let failure: unknown;
  promise.then((v) => { done = true; value = v; }, (e: unknown) => { done = true; failure = e; });
  await vi.advanceTimersByTimeAsync(0); // what can happen at once, at once
  await settle(ms);
  if (!done) throw new Error('still waiting');
  if (failure !== undefined) throw failure;
  return value as T;
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOON });
  vi.spyOn(console, 'error');
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  server = new FakeServer();
  server.put({ config: productionConfig() });
});
afterEach(() => {
  expect(console.error).not.toHaveBeenCalled();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('rankRows', () => {
  it('no rows, one row', () => {
    expect(rankRows([])).toEqual([]);
    expect(rankRows(lbRows(1300))).toEqual([{ uid: 'p000', name: 'Name0', rating: 1300, place: 1 }]);
  });

  it('a hundred rows, the best first, places 1 to 100', () => {
    const ratings = Array.from({ length: 100 }, (_, i) => 1000 + 7 * ((i * 37) % 100)); // all different, shuffled
    const rows = rankRows(lbRows(...ratings));
    expect(rows.map(({ place }) => place)).toEqual(Array.from({ length: 100 }, (_, i) => i + 1));
    expect(rows.map(({ rating }) => rating)).toEqual(ratings.toSorted((x, y) => y - x));
  });

  it('equal ratings share their place, the next one counts them all, and they stand in the order of their uids', () => {
    expect(view(rankRows([['bob', { r: 1500, n: 'Bob' }], ['amy', { r: 1600, n: 'Amy' }], ['cat', { r: 1500, n: 'Cat' }], ['abe', { r: 1500, n: 'Abe' }], ['dan', { r: 1400, n: 'Dan' }]])))
      .toEqual(['1 1600 amy', '2 1500 abe', '2 1500 bob', '2 1500 cat', '5 1400 dan']);
    expect(view(rankRows(lbRows(1200, 1200, 1200)))).toEqual(['1 1200 p000', '1 1200 p001', '1 1200 p002']);
    expect(view(rankRows(lbRows(1300, 1200, 1300, 1100, 1100)))).toEqual(['1 1300 p000', '1 1300 p002', '3 1200 p001', '4 1100 p003', '4 1100 p004']);
  });

  it('the same order whatever order the rows come in', () => {
    const rows = lbRows(1500, 1600, 1500, 1500, 1400);
    expect(rankRows(rows.toReversed())).toEqual(rankRows(rows));
  });

  it('leaves out what is not a row of the board, and the places of the others stay right', () => {
    const rows: Array<[string, unknown]> = [
      ['good1', { r: 1500, n: 'A' }],
      ['bad/uid', { r: 1900, n: 'B' }],
      ['', { r: 1900, n: 'C' }],
      ['text', { r: '1900', n: 'D' }],
      ['noname', { r: 1900 }],
      ['numbername', { r: 1900, n: 7 }],
      ['infinite', { r: Number.POSITIVE_INFINITY, n: 'E' }],
      ['bare', 1900],
      ['nothing', null],
      ['good2', { r: 1400, n: 'F', extra: true }],
    ];
    expect(view(rankRows(rows))).toEqual(['1 1500 good1', '2 1400 good2']);
  });
});

describe('topStartsAt', () => {
  it('the rating of the last row, only when the read came back full', () => {
    expect(topStartsAt({ full: true, rows: rankRows(lbRows(1700, 1534, 1600)) })).toBe(1534);
    expect(topStartsAt({ full: false, rows: rankRows(lbRows(1700, 1534, 1600)) })).toBeNull();
    expect(topStartsAt({ full: false, rows: [] })).toBeNull();
    expect(topStartsAt({ full: true, rows: rankRows(lbRows(1700, 1534, 1534)) })).toBe(1534);
  });
});

describe('readBoard', () => {
  it('asks for the best LB_QUERY_MAX rows by rating, the read the rules allow', async () => {
    board([1300, 1500, 1400]);
    const { page: fake, client } = page();
    const read = await after(readBoard(client, 'S1'));
    expect(fake.log).toEqual([`get ${BOARD}`]);
    expect(read).toEqual({ season: 'S1', rows: rankRows(lbRows(1300, 1500, 1400)), full: false, at: NOON + 2 * LATENCY_MS }); // when the answer came
  });

  it('full when the read comes back with as many rows as were asked for', async () => {
    const { client } = page();
    for (const [players, full, rows] of [[99, false, 99], [100, true, 100], [140, true, 100]] as const) {
      server.put({ lb: null });
      board(Array.from({ length: players }, (_, i) => 2000 - i));
      const read = await after(readBoard(client, 'S1'));
      expect([players, read.full, read.rows.length, read.rows.at(-1)?.rating]).toEqual([players, full, rows, 2000 - rows + 1]);
    }
  });

  it('rows whose uids look like numbers are rows too', async () => {
    server.put({ 'lb/S1': { 0: { r: 1300, n: 'Zero' }, 1: { r: 1500, n: 'One' }, 2: { r: 1400, n: 'Two' } } });
    const read = await after(readBoard(page().client, 'S1'));
    expect(view(read.rows)).toEqual(['1 1500 1', '2 1400 2', '3 1300 0']);
  });

  it('gives up when no answer comes', async () => {
    const client = { db: {}, sdk: { database: { ...page().client.sdk.database, get: () => new Promise(() => {}) } } } as unknown as FirebaseClient;
    const read = readBoard(client, 'S1');
    const failed = expect(read).rejects.toThrow(`no answer in ${ANSWER_MS} ms`);
    await vi.advanceTimersByTimeAsync(ANSWER_MS);
    await failed;
  });

  it('a season key that could address another node is refused before anything is read', async () => {
    const { page: fake, client } = page();
    await expect(readBoard(client, 'S1/../mod')).rejects.toThrow('season key');
    expect(fake.log).toEqual([]);
  });
});

describe('leaderboardOf: the page reads the board at most once a minute', () => {
  it('one read for every screen and visit in a minute; after the minute, one more', async () => {
    board([1500, 1400]);
    const { page: fake, client } = page();
    const lb = leaderboardOf(client);
    expect([lb.board, lb.nextReadAt]).toEqual([null, 0]);
    const first = await after(lb.load());
    expect(first).toEqual({ ok: true, board: expect.objectContaining({ season: 'S1' }) });
    const at = first.ok ? first.board.at : 0;
    expect(at - NOON).toBeLessThan(200); // the fake's latencies
    expect(leaderboardOf(client)).toBe(lb);
    expect(lb.nextReadAt).toBe(at + BOARD_KEEP_MS);

    board([1500, 1400, 1450]); // a game was applied meanwhile
    await settle(BOARD_KEEP_MS - 2_000);
    const again = await after(lb.load());
    expect(again).toEqual(first);
    expect(fake.log.filter((entry) => entry.startsWith('get lb/'))).toHaveLength(1);

    await settle(1_000); // a minute after the first answer
    const later = await after(lb.load());
    expect(later.ok && later.board.rows.map(({ rating }) => rating)).toEqual([1500, 1450, 1400]);
    expect(fake.log.filter((entry) => entry.startsWith('get lb/'))).toHaveLength(2);
    expect(lb.board).toBe(later.ok ? later.board : null);
  });

  it('two screens that ask at once share one read', async () => {
    board([1500]);
    const { page: fake, client } = page();
    const [one, two] = await after(Promise.all([leaderboardOf(client).load(), leaderboardOf(client).load()]));
    expect(one).toBe(two);
    expect(fake.log.filter((entry) => entry.startsWith('get lb/'))).toEqual([`get ${BOARD}`]);
  });

  it('every page has its own copy', async () => {
    board([1500]);
    const [ann, bob] = [page('ann'), page('bob')];
    await after(Promise.all([leaderboardOf(ann.client).load(), leaderboardOf(bob.client).load()]));
    expect([ann.page.log, bob.page.log].map((log) => log.filter((entry) => entry.startsWith('get lb/')).length)).toEqual([1, 1]);
  });

  it('the season comes from /config, and a new season is read at once', async () => {
    board([1500], 'S1');
    board([1300, 1200], 'S2');
    const { page: fake, client } = page();
    const lb = leaderboardOf(client);
    expect(await after(lb.load())).toMatchObject({ ok: true, board: { season: 'S1' } });
    server.put({ 'config/season/k': 'S2' });
    await settle(); // the page hears of it
    expect(await after(lb.load())).toMatchObject({ ok: true, board: { season: 'S2', rows: [{ rating: 1300 }, { rating: 1200 }] } });
    expect(fake.log.filter((entry) => entry.startsWith('get lb/'))).toEqual([`get ${BOARD}`, `get lb/S2?orderByChild=r&limitToLast=${LB_QUERY_MAX}`]);
  });

  it('a missing /config, or one without a season: closed, and nothing is read', async () => {
    for (const config of [null, { ...productionConfig(), season: null }]) {
      server.put({ config });
      const { page: fake, client } = page();
      expect(await after(leaderboardOf(client).load())).toEqual({ ok: false, why: 'closed' });
      expect(fake.log.filter((entry) => entry.startsWith('get'))).toEqual([]);
    }
  });

  it('a failed read: failed, the old copy is kept, and the next load reads again', async () => {
    board([1500]);
    const { page: fake, client } = page();
    const lb = leaderboardOf(client);
    const first = await after(lb.load());
    await settle(BOARD_KEEP_MS);
    fake.failReads.set('lb/S1', new Error('Permission denied'));
    expect(await after(lb.load())).toEqual({ ok: false, why: 'failed' });
    expect(console.warn).toHaveBeenCalledTimes(1);
    expect(lb.board).toBe(first.ok ? first.board : null);
    expect(await after(lb.load())).toMatchObject({ ok: true });
    expect(fake.log.filter((entry) => entry.startsWith('get lb/'))).toHaveLength(3);
  });
});

// ── For staff ──────────────────────────────────────────────────────────────────

const MID = (i: number) => `-Nmatch${String(i).padStart(13, '0')}`;
function historyRow(i: number, o: string, w: boolean, extra: Partial<HistoryRow> = {}): HistoryRow {
  return { o, n: o.toUpperCase(), w, d: w ? 16 : -16, r: 1500, why: 'game', at: NOON - 1_000_000 + i * 1_000, ...extra };
}
/** Games as gamesOf() makes them: i, opponent, won. */
function games(...list: Array<[number, string, boolean]>): Game[] {
  return gamesOf(list.map(([i, o, w]) => [MID(i), historyRow(i, o, w)]));
}

describe('gamesOf and readGames', () => {
  it('the newest first; a row that is not a game is left out', () => {
    const rows: Array<[string, unknown]> = [
      [MID(1), historyRow(1, 'fox', true)],
      [MID(3), historyRow(3, 'bob', false, { why: 'ruled', d: 0 })],
      [MID(2), historyRow(2, 'fox', true, { why: 'concede' })],
      ['not-a-match-id', historyRow(4, 'eve', true)],
      [MID(5), historyRow(5, 'bad uid', true)],
      [MID(6), { ...historyRow(6, 'eve', true), why: 'lucky' }],
      [MID(7), { ...historyRow(7, 'eve', true), w: 'yes' }],
      [MID(8), { ...historyRow(8, 'eve', true), d: '16' }],
      [MID(9), null],
    ];
    expect(gamesOf(rows).map(({ mid, opponent, won, why }) => `${mid} ${opponent} ${won} ${why}`))
      .toEqual([`${MID(3)} bob false ruled`, `${MID(2)} fox true concede`, `${MID(1)} fox true game`]);
  });

  it('reads the last HISTORY_QUERY_MAX games by time, the read the rules allow', async () => {
    server.put({ 'history/fox1': Object.fromEntries(Array.from({ length: 60 }, (_, i) => [MID(i), historyRow(i, 'bob', i % 2 === 0)])) });
    const { page: fake, client } = page();
    const read = await after(readGames(client, 'fox1'));
    expect(fake.log).toEqual([`get history/fox1?orderByChild=at&limitToLast=${HISTORY_QUERY_MAX}`]);
    expect(read).toHaveLength(HISTORY_QUERY_MAX);
    expect([read[0].mid, read.at(-1)!.mid]).toEqual([MID(59), MID(10)]);
  });

  it('how many games each opponent has: one read each, 0 without a ratings row', async () => {
    server.put({ 'ratings/fox': { r: 1500, g: 40 }, 'ratings/bob': { r: 1200, g: 3 } });
    const { page: fake, client } = page();
    const played = await after(readGamesPlayed(client, ['fox', 'bob', 'fox', 'eve']));
    expect([...played]).toEqual([['fox', 40], ['bob', 3], ['eve', 0]]);
    expect(fake.log.toSorted()).toEqual(['get ratings/bob/g', 'get ratings/eve/g', 'get ratings/fox/g']);
    fake.failReads.set('ratings/bob/g', new Error('Permission denied'));
    await expect(after(readGamesPlayed(client, ['fox', 'bob']))).rejects.toThrow('Permission denied');
  });
});

describe('farmingSigns: the two warnings', () => {
  const veteran = 100;
  /** `wins` wins against each opponent in turn, all of them with `played` games unless listed. */
  function signs(wins: Record<string, number>, played: Record<string, number> = {}, losses = 0) {
    let i = 0;
    const list: Array<[number, string, boolean]> = [];
    for (const [o, n] of Object.entries(wins)) for (let k = 0; k < n; k++) list.push([i++, o, true]);
    for (let k = 0; k < losses; k++) list.push([i++, 'loser', false]);
    const counts = new Map(Object.keys(wins).map((o) => [o, played[o] ?? veteran]));
    return farmingSigns(games(...list), counts);
  }
  const flags = (s: ReturnType<typeof signs>) => [s.wins, s.fromFew, s.fromNew, s.fewOpponents, s.newOpponents];

  it.each<[string, Record<string, number>, Record<string, number>, number, unknown[]]>([
    // name, wins by opponent, games of opponents (others: 100), losses, [wins, fromFew, fromNew, few, new]
    ['no games at all', {}, {}, 0, [0, 0, 0, false, false]],
    ['losses only', {}, {}, 12, [0, 0, 0, false, false]],
    ['ten wins against ten players', Object.fromEntries('abcdefghij'.split('').map((o) => [o, 1])), {}, 5, [10, 2, 0, false, false]],
    ['six of ten from one player', { fox: 6, a: 1, b: 1, c: 1, d: 1 }, {}, 0, [10, 7, 0, true, false]],
    ['exactly half from two players: not more than half', { fox: 3, bob: 2, a: 1, b: 1, c: 1, d: 1, e: 1 }, {}, 0, [10, 5, 0, false, false]],
    ['one more from them: more than half', { fox: 4, bob: 2, a: 1, b: 1, c: 1, d: 1, e: 1 }, {}, 0, [11, 6, 0, true, false]],
    ['six of ten against players with 14 games', { a: 1, b: 1, c: 1, d: 1, e: 1, f: 1, g: 1, h: 1, i: 1, j: 1 }, { a: 14, b: 14, c: 14, d: 14, e: 14, f: 14 }, 0, [10, 2, 6, false, true]],
    ['five of ten against new players: not more than half', { a: 1, b: 1, c: 1, d: 1, e: 1, f: 1, g: 1, h: 1, i: 1, j: 1 }, { a: 14, b: 14, c: 14, d: 14, e: 14 }, 0, [10, 2, 5, false, false]],
    ['15 games is not new', { a: 1, b: 1, c: 1, d: 1, e: 1, f: 1, g: 1, h: 1, i: 1, j: 1 }, { a: 15, b: 15, c: 15, d: 15, e: 15, f: 15 }, 0, [10, 2, 0, false, false]],
    ['both at once', { fox: 5, bob: 4, a: 1 }, { fox: 11, bob: 12 }, 3, [10, 9, 9, true, true]],
    ['three wins against three players: two of three is more than half', { a: 1, b: 1, c: 1 }, {}, 20, [3, 2, 0, true, false]],
  ])('%s', (_name, wins, played, losses, expected) => {
    expect(flags(signs(wins, played, losses))).toEqual(expected);
  });

  it('lists the opponents by the wins taken from them, with their names and games', () => {
    const s = farmingSigns(games([1, 'bob', true], [2, 'fox', true], [3, 'fox', true], [4, 'eve', false], [5, 'fox', true]), new Map([['fox', 9], ['bob', 30]]));
    expect(s.opponents).toEqual([{ uid: 'fox', name: 'FOX', wins: 3, games: 9 }, { uid: 'bob', name: 'BOB', wins: 1, games: 30 }]);
    expect([s.games, s.wins]).toEqual([5, 4]);
  });

  it('an opponent whose games are not known counts as new', () => {
    const s = farmingSigns(games([1, 'fox', true], [2, 'fox', true], [3, 'bob', true]), new Map([['bob', 200]]));
    expect([s.fromNew, s.newOpponents, s.opponents[0].games]).toEqual([2, true, null]);
  });

  it('the name of an opponent is the one in the newest game', () => {
    const list = gamesOf([[MID(1), historyRow(1, 'fox', true, { n: 'OldName' })], [MID(2), historyRow(2, 'fox', true, { n: 'NewName' })]]);
    expect(farmingSigns(list, new Map([['fox', 50]])).opponents[0].name).toBe('NewName');
  });

  it('the thresholds are the plan\'s', () => {
    expect([FEW_OPPONENTS, NEW_PLAYER_GAMES, HISTORY_QUERY_MAX]).toEqual([2, 15, 50]);
  });
});

describe('the ranked ban', () => {
  const ADMIN = 'boss1';
  /** Only admins may write a ranked ban, as the rules say; anything else passes. */
  function admins(...uids: string[]): void {
    server.put(Object.fromEntries(uids.map((uid) => [`admins/${uid}`, true])));
    server.rule = ({ uid, updates }) => !Object.keys(updates).some((path) => path.startsWith('mod/')) || server.value(`admins/${uid}`) === true;
  }
  /** The staff member's page, connected. */
  function staff(uid = ADMIN) {
    const made = page(uid);
    made.page.presence.setConnected(true);
    return made;
  }

  it('reads the row of one player; null when there was never one', async () => {
    server.put({ 'mod/rb/fox': { until: NOON + 3_600_000, why: 'farming', at: NOON - 5, log: '-Nlog000000000000001' } });
    const { client } = staff();
    expect(await after(readRankedBan(client, 'fox'))).toEqual({ until: NOON + 3_600_000, why: 'farming', at: NOON - 5 });
    expect(await after(readRankedBan(client, 'bob'))).toBeNull();
    server.put({ 'mod/rb/cat': { until: NOON + 3_600_000 } }); // from the console: a ban counts by its end alone
    expect(await after(readRankedBan(client, 'cat'))).toEqual({ until: NOON + 3_600_000, why: null, at: null });
    server.put({ 'mod/rb/eve': { until: 'soon', why: 'x', at: 1 } }); // only the console could write it
    expect(await after(readRankedBan(client, 'eve'))).toBeNull();
  });

  it('runs while its end is after now, and is over at its end', () => {
    expect([banRuns(null, NOON), banRuns({ until: NOON + 1 }, NOON), banRuns({ until: NOON }, NOON), banRuns({ until: NOON - 1 }, NOON)])
      .toEqual([false, true, false, false]);
  });

  it('a ban is one update: the row and its log entry, which name each other', async () => {
    admins(ADMIN);
    const { ctx } = staff();
    const until = NOON + 7 * 86_400_000;
    expect(await after(banFromRanked(ctx, 'fox', until, '  farming with two accounts  '))).toEqual({ ok: true, text: STAFF_TEXT.banned });
    const [asked] = server.asked;
    const log = Object.keys(asked.updates).find((path) => path.startsWith('mod/log/'))!.slice('mod/log/'.length);
    expect(log).toMatch(/^-Nlog\d{15}$/);
    expect(server.value('mod/rb/fox')).toEqual({ until, why: 'farming with two accounts', at: asked.now, log });
    expect(server.value(`mod/log/${log}`)).toEqual({ by: ADMIN, act: 'rban', tgt: 'fox', until, why: 'farming with two accounts', at: asked.now });
    expect(Object.keys(asked.updates)).toHaveLength(2);
  });

  it('for good: SANCTION_FOREVER, and nothing later than that', async () => {
    admins(ADMIN);
    const { ctx } = staff();
    expect(await after(banFromRanked(ctx, 'fox', SANCTION_FOREVER, 'cheating'))).toEqual({ ok: true, text: STAFF_TEXT.banned });
    expect(server.value('mod/rb/fox/until')).toBe(SANCTION_FOREVER);
    expect(await after(banFromRanked(ctx, 'bob', SANCTION_FOREVER + 1, 'cheating'))).toEqual({ ok: true, text: STAFF_TEXT.banned });
    expect(server.value('mod/rb/bob/until')).toBe(SANCTION_FOREVER);
  });

  it('lifting writes the server\'s now as the end, in both places, with the reason if there is one', async () => {
    admins(ADMIN);
    const { ctx } = staff();
    server.put({ 'mod/rb/fox': { until: NOON + 3_600_000, why: 'farming', at: NOON - 5, log: '-Nlog000000000000001' } });
    expect(await after(liftRankedBan(ctx, 'fox', ' wrong player '))).toEqual({ ok: true, text: STAFF_TEXT.banLifted });
    const asked = server.asked.at(-1)!;
    const log = server.value('mod/rb/fox/log');
    expect(server.value('mod/rb/fox')).toEqual({ until: asked.now, why: 'wrong player', at: asked.now, log });
    expect(server.value(`mod/log/${log}`)).toEqual({ by: ADMIN, act: 'rban', tgt: 'fox', until: asked.now, why: 'wrong player', at: asked.now });
    expect(await after(liftRankedBan(ctx, 'bob'))).toEqual({ ok: true, text: STAFF_TEXT.banLifted });
    expect(server.value('mod/rb/bob/why')).toBe('');
  });

  it.each<[string, string, number, string, string]>([
    ['oneself', ADMIN, NOON + 60_000, 'x', MOD_TEXT.self],
    ['without a reason', 'fox', NOON + 60_000, '   ', MOD_TEXT.reason],
    ['with too long a reason', 'fox', NOON + 60_000, 'x'.repeat(NOTE_MAX_LEN + 1), MOD_TEXT.reasonLong],
    ['until a time that has passed', 'fox', NOON - 60_000, 'x', STAFF_TEXT.banPast],
    ['until now on the server, whose clock is ahead', 'fox', NOON + 1_000, 'x', STAFF_TEXT.banPast],
    ['until a fraction of a millisecond', 'fox', NOON + 60_000.5, 'x', STAFF_TEXT.banPast],
  ])('refused before anything is written: %s', async (_name, uid, until, why, text) => {
    admins(ADMIN);
    const { ctx } = staff();
    expect(await after(banFromRanked(ctx, uid, until, why))).toEqual({ ok: false, text });
    expect(server.asked).toEqual([]);
  });

  it('a reason of exactly NOTE_MAX_LEN characters is fine', async () => {
    admins(ADMIN);
    expect(await after(banFromRanked(staff().ctx, 'fox', NOON + 60_000, 'x'.repeat(NOTE_MAX_LEN)))).toEqual({ ok: true, text: STAFF_TEXT.banned });
  });

  it('lifting one\'s own ban, or with too long a reason: refused before anything is written', async () => {
    admins(ADMIN);
    const { ctx } = staff();
    expect(await after(liftRankedBan(ctx, ADMIN))).toEqual({ ok: false, text: MOD_TEXT.self });
    expect(await after(liftRankedBan(ctx, 'fox', 'x'.repeat(NOTE_MAX_LEN + 1)))).toEqual({ ok: false, text: MOD_TEXT.reasonLong });
    expect(server.asked).toEqual([]);
  });

  it('offline: nothing is written, not even later', async () => {
    admins(ADMIN);
    const { ctx, page: fake } = staff();
    fake.presence.setConnected(false);
    expect(await after(banFromRanked(ctx, 'fox', NOON + 60_000, 'x'))).toEqual({ ok: false, text: MOD_TEXT.offline });
    expect(await after(liftRankedBan(ctx, 'fox'))).toEqual({ ok: false, text: MOD_TEXT.offline });
    fake.presence.setConnected(true);
    await settle();
    expect(server.asked).toEqual([]);
  });

  it('the list holds every ban that runs, on the board or not: the newest first, one from the console last', async () => {
    admins(ADMIN);
    const log = '-Nlog000000000000001';
    server.put({
      'mod/rb/ann': { until: NOON + 3_600_000, why: 'farming', at: NOON - 60_000, log },
      'mod/rb/bob': { until: SANCTION_FOREVER, why: 'cheating', at: NOON - 5_000, log },
      'mod/rb/cat': { until: NOON - 1, why: 'over', at: NOON - 90_000, log },
      'mod/rb/dan': { until: NOON + 60_000 },
      'mod/rb/eve': { until: 'soon', why: 'no ban', at: NOON, log },
    });
    const { ctx, page: fake } = staff();
    const list = new StaffList(ctx, BANS_LIST);
    await settle();
    expect(list.view).toEqual({ reading: 'open', rows: [
      { uid: 'bob', until: SANCTION_FOREVER, why: 'cheating', at: NOON - 5_000 },
      { uid: 'ann', until: NOON + 3_600_000, why: 'farming', at: NOON - 60_000 },
      { uid: 'dan', until: NOON + 60_000, why: null, at: null },
    ] });
    expect(list.older).toBe('none'); // read whole
    expect(fake.log.filter((entry) => entry.startsWith('listen mod/rb'))).toEqual([expect.stringMatching(/^listen mod\/rb\?orderByChild=until&startAt=\d+$/)]);
    expect(await after(liftRankedBan(ctx, 'bob'))).toEqual({ ok: true, text: STAFF_TEXT.banLifted });
    expect(list.view.rows.map(({ uid }) => uid)).toEqual(['ann', 'dan']);
    list.dispose();
    expect(fake.listening('mod/rb')).toBe(0);
  });

  it('the list is for admins, who alone can lift a ban: a moderator\'s page does not ask for it', async () => {
    server.put({ 'mods/mod1': true });
    const { ctx, page: fake } = staff('mod1');
    const list = new StaffList(ctx, BANS_LIST);
    await settle();
    expect([list.view.reading, fake.listening('mod/rb')]).toEqual(['gone', 0]);
    list.dispose();
  });

  it('a moderator, or anybody else, is refused by the rules, and told so', async () => {
    admins(ADMIN);
    server.put({ 'mods/mod1': true });
    for (const uid of ['mod1', 'ann1']) {
      const { ctx } = staff(uid);
      expect(await after(banFromRanked(ctx, 'fox', NOON + 60_000, 'x'))).toEqual({ ok: false, text: STAFF_TEXT.banRefused });
      expect(await after(liftRankedBan(ctx, 'fox'))).toEqual({ ok: false, text: STAFF_TEXT.banRefused });
    }
    expect(server.value('mod')).toBeNull();
    expect(console.warn).not.toHaveBeenCalled();
  });

  it('another failure: "didn\'t work", and the console says why', async () => {
    admins(ADMIN);
    const { ctx } = staff();
    const broken = { ...ctx, client: { ...ctx.client, sdk: { ...ctx.client.sdk, database: { ...ctx.client.sdk.database, update: () => Promise.reject(new Error('disk full')) } } } } as ModContext;
    expect(await after(banFromRanked(broken, 'fox', NOON + 60_000, 'x'))).toEqual({ ok: false, text: MOD_TEXT.failed });
    expect(console.warn).toHaveBeenCalledTimes(1);
  });
});
