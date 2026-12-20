// net/leaderboard.ts against the database emulator and the real rules (generated, production
// limits): the board's one read passes and every read without its bound is refused; a player's
// last games, likewise; the ranked ban and its lifting by an admin, each with its log entry, and
// refused for a moderator, a player and the admin on itself; the admin's listener on its own role
// hears the role go, which is what the Top 100 tab relies on (SOCIAL.md §6.3).
//
// Skipped unless FIREBASE_DATABASE_EMULATOR_HOST is set, e.g. from bot-demo/:
//   LEADERBOARD_PROJECT_ID=demo-scape-<you>-lb FIREBASE_DATABASE_EMULATOR_HOST=127.0.0.1:9100 \
//     nice -n 19 npx vitest run --maxWorkers=1 test/net/leaderboard.emulator.test.ts
// LEADERBOARD_PROJECT_ID picks the project (and namespace), demo-scape-leaderboard by default. It
// clears that namespace before and after. It makes no Auth users: its clients carry mock tokens.
import { setTimeout as sleep } from 'node:timers/promises';
import { deleteApp, initializeApp, type FirebaseApp } from 'firebase/app';
import * as database from 'firebase/database';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { HISTORY_QUERY_MAX, LB_QUERY_MAX, LIMITS, historyPath, leaderboardPath } from '../../src/net/contract';
import type { FirebaseClient } from '../../src/net/firebase';
import { leaderboardOf, readBoard, topStartsAt } from '../../src/net/leaderboard';
import { adminPath, modLogPath, rankedBanPath, rbanUpdate } from '../../src/net/social-contract';
import type { PresenceHandle } from '../../src/net/presence';
import { MOD_TEXT, type ModContext } from '../../src/net/mod';
import { STAFF_TEXT, banFromRanked, liftRankedBan, readGames, readGamesPlayed, readRankedBan } from '../../src/net/staff';
import { testConfig } from '../../tools/config/lib/config.mjs';
import { buildRulesText } from '../../tools/rules/lib/rules.mjs';

const DB_HOST = process.env.FIREBASE_DATABASE_EMULATOR_HOST ?? '';
const PROJECT_ID = process.env.LEADERBOARD_PROJECT_ID || 'demo-scape-leaderboard';
if (!/^demo-scape-[a-z0-9-]{1,40}$/.test(PROJECT_ID)) throw new Error(`LEADERBOARD_PROJECT_ID must be a demo-scape- project, not ${PROJECT_ID}`);
const NS = `${PROJECT_ID}-default-rtdb`;
const DAY = 86_400_000;
const MID = (i: number) => `-Nmatch${String(i).padStart(13, '0')}`;

describe.skipIf(!DB_HOST)(`the leaderboard on the emulator (${PROJECT_ID})`, { timeout: 60_000 }, () => {
  const apps: FirebaseApp[] = [];
  let made = 0;

  async function rest(path: string, method = 'GET', body?: unknown): Promise<any> {
    const res = await fetch(`http://${DB_HOST}/${path}.json?ns=${NS}`, {
      method, headers: { Authorization: 'Bearer owner' }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`owner ${method} ${path}: HTTP ${res.status} ${await res.text()}`);
    return res.json();
  }

  /** A client signed in as `uid` (an account with a verified address, or a guest), or nobody. */
  function client(uid: string | null, kind: 'account' | 'guest' = 'account'): FirebaseClient {
    const app = initializeApp({ projectId: PROJECT_ID, databaseURL: `http://${DB_HOST}?ns=${NS}` }, `lb-${uid ?? 'nobody'}-${++made}`);
    apps.push(app);
    const db = database.getDatabase(app);
    const [host, port] = DB_HOST.split(':');
    const token = kind === 'account'
      ? { sub: uid, email: `${uid}@test.invalid`, email_verified: true, firebase: { sign_in_provider: 'password' } }
      : { sub: uid, firebase: { sign_in_provider: 'anonymous' } };
    database.connectDatabaseEmulator(db, host, Number(port), uid === null ? undefined : { mockUserToken: token as never });
    return { db, app, sdk: { database } } as unknown as FirebaseClient;
  }
  /** What the staff functions need of a page: connected, and the server's time is this machine's. */
  function staff(uid: string): ModContext {
    const presence = { isConnected: () => true } as PresenceHandle;
    return { client: client(uid), uid, presence, serverNow: () => Date.now() };
  }
  const refused = (read: Promise<unknown>) => read.then(() => 'allowed', (error: Error) => (/permission/i.test(error.message) ? 'refused' : error.message));

  beforeAll(async () => {
    const rules: unknown = JSON.parse(buildRulesText({ limits: LIMITS }));
    await rest('.settings/rules', 'PUT', rules);
    expect(await rest('.settings/rules')).toEqual(rules);
  });
  beforeEach(async () => {
    await rest('', 'PUT', { config: testConfig(), admins: { boss1: true }, mods: { mod1: true } });
  });
  afterAll(async () => {
    for (const app of apps) await deleteApp(app).catch(() => {});
    await sleep(100);
    await rest('', 'DELETE');
  });

  /** n board rows of S1: p000 has `top`, then two by two one less: p001 and p002, p003 and p004, … */
  async function seedBoard(n: number, top = 2000): Promise<void> {
    const rows = Object.fromEntries(Array.from({ length: n }, (_, i) => [`p${String(i).padStart(3, '0')}`, { r: top - Math.floor((i + 1) / 2), n: `Player_${i}` }]));
    await rest(leaderboardPath('S1'), 'PUT', rows);
  }

  it('the board: one bounded read for anybody signed in, best first, equal ratings on one place', async () => {
    await seedBoard(103);
    for (const reader of [client('ann1'), client('gus1', 'guest')]) {
      const board = await readBoard(reader, 'S1');
      expect([board.rows.length, board.full]).toEqual([LB_QUERY_MAX, true]);
      expect(board.rows.slice(0, 5).map(({ uid, rating, place }) => `${place} ${rating} ${uid}`))
        .toEqual(['1 2000 p000', '2 1999 p001', '2 1999 p002', '4 1998 p003', '4 1998 p004']);
      // p099 and p100 share the 100th place's rating: the database orders them by key and keeps the greater.
      expect(board.rows.slice(-3).map(({ uid, rating, place }) => `${place} ${rating} ${uid}`)).toEqual(['98 1951 p097', '98 1951 p098', '100 1950 p100']);
      expect(topStartsAt(board)).toBe(1950);
    }
    const page = leaderboardOf(client('ann1'));
    expect(await page.load()).toMatchObject({ ok: true, board: { season: 'S1', full: true } });
  });

  it('the board: refused without its bound, over LB_QUERY_MAX, from the other end, by another child, and to nobody', async () => {
    await seedBoard(5);
    const { db } = client('ann1');
    const { get, limitToFirst, limitToLast, orderByChild, query, ref } = database;
    const lb = ref(db, leaderboardPath('S1'));
    expect(await refused(get(query(lb, orderByChild('r'), limitToLast(LB_QUERY_MAX))))).toBe('allowed');
    expect(await Promise.all([
      get(lb),
      get(query(lb, orderByChild('r'), limitToLast(LB_QUERY_MAX + 1))),
      get(query(lb, orderByChild('r'), limitToFirst(3))),
      get(query(lb, orderByChild('n'), limitToLast(3))),
      get(query(lb, orderByChild('r'))),
      get(ref(db, `${leaderboardPath('S1')}/p000`)),
    ].map(refused))).toEqual(Array(6).fill('refused'));
    expect(await refused(readBoard(client(null), 'S1'))).toBe('refused');
  });

  it('a player\'s games: the last HISTORY_QUERY_MAX by time; nothing without the bound', async () => {
    const now = Date.now();
    const rows = Object.fromEntries(Array.from({ length: 55 }, (_, i) => [MID(i), {
      o: i % 3 === 0 ? 'fox1' : 'bob1', n: i % 3 === 0 ? 'Fox' : 'Bob', w: i % 2 === 0, d: i % 2 === 0 ? 16 : -16, r: 1500 + i, why: 'game', at: now - DAY + i * 1_000,
    }]));
    await rest('', 'PATCH', { [historyPath('ann1')]: rows, 'ratings/fox1': { r: 1200, g: 12 }, 'ratings/bob1': { r: 1300, g: 80 } });
    const reader = client('boss1');
    const games = await readGames(reader, 'ann1');
    expect([games.length, games[0].mid, games.at(-1)!.mid]).toEqual([HISTORY_QUERY_MAX, MID(54), MID(5)]);
    expect([...(await readGamesPlayed(reader, ['fox1', 'bob1', 'eve1']))]).toEqual([['fox1', 12], ['bob1', 80], ['eve1', 0]]);
    const { get, limitToLast, orderByChild, query, ref } = database;
    const all = ref(reader.db, historyPath('ann1'));
    expect(await Promise.all([get(all), get(query(all, orderByChild('at'), limitToLast(HISTORY_QUERY_MAX + 1))), get(query(all, orderByChild('w'), limitToLast(3)))].map(refused)))
      .toEqual(['refused', 'refused', 'refused']);
  });

  it('an admin bans from ranked until a date, with its log entry; the player reads it; the admin lifts it', async () => {
    const boss = staff('boss1');
    const until = Date.now() + 7 * DAY;
    expect(await banFromRanked(boss, 'fox1', until, 'farming with alts')).toEqual({ ok: true, text: STAFF_TEXT.banned });
    const ban = await rest(rankedBanPath('fox1'));
    expect(ban).toMatchObject({ until, why: 'farming with alts' });
    expect(await rest(`mod/log/${ban.log}`)).toEqual({ by: 'boss1', act: 'rban', tgt: 'fox1', until, why: 'farming with alts', at: ban.at });
    expect(await readRankedBan(boss.client, 'fox1')).toEqual({ until, why: 'farming with alts', at: ban.at });
    expect(await readRankedBan(client('fox1'), 'fox1')).toEqual({ until, why: 'farming with alts', at: ban.at });
    expect(await refused(readRankedBan(client('bob1'), 'fox1'))).toBe('refused');

    expect(await liftRankedBan(boss, 'fox1', 'wrong player')).toEqual({ ok: true, text: STAFF_TEXT.banLifted });
    const lifted = await rest(rankedBanPath('fox1'));
    expect(lifted.until).toBe(lifted.at);
    expect(lifted.log).not.toBe(ban.log);
    expect(await rest(`mod/log/${lifted.log}`)).toEqual({ by: 'boss1', act: 'rban', tgt: 'fox1', until: lifted.at, why: 'wrong player', at: lifted.at });
    expect(await rest(`mod/log/${ban.log}`)).toMatchObject({ until }); // the first entry stays as it was
  });

  it('refused for a moderator and a player, and the rules refuse an admin\'s ban of itself too', async () => {
    const until = Date.now() + DAY;
    for (const uid of ['mod1', 'ann1']) {
      expect([uid, await banFromRanked(staff(uid), 'fox1', until, 'x')]).toEqual([uid, { ok: false, text: STAFF_TEXT.banRefused }]);
      expect([uid, await liftRankedBan(staff(uid), 'fox1')]).toEqual([uid, { ok: false, text: STAFF_TEXT.banRefused }]);
    }
    expect(await banFromRanked(staff('boss1'), 'boss1', until, 'x')).toEqual({ ok: false, text: MOD_TEXT.self });
    // The builder refuses a ban of oneself before it is sent, so this is its update for fox1 with the
    // target turned into the admin; the same update for fox1 goes through.
    const { db } = client('boss1');
    const log = '-Nlog000000000000001';
    const forFox = rbanUpdate({ by: 'boss1', uid: 'fox1', until, why: 'x', log }, database.serverTimestamp());
    const self = {
      [rankedBanPath('boss1')]: forFox[rankedBanPath('fox1')],
      [modLogPath(log)]: { ...(forFox[modLogPath(log)] as object), tgt: 'boss1' },
    };
    expect(Object.keys(forFox).sort()).toEqual([modLogPath(log), rankedBanPath('fox1')].sort());
    expect(await refused(database.update(database.ref(db), self))).toBe('refused');
    expect(await rest('mod')).toBeNull();
    expect(await refused(database.update(database.ref(db), forFox))).toBe('allowed');
  });

  it('the admin\'s listener on its own role hears it go, and its next ban is refused', async () => {
    const boss = staff('boss1');
    const seen: unknown[] = [];
    const off = database.onValue(database.ref(boss.client.db, adminPath('boss1')), (snap) => void seen.push(snap.val()), (error) => void seen.push(error.message));
    for (let i = 0; i < 50 && seen.length === 0; i++) await sleep(100);
    await rest(adminPath('boss1'), 'DELETE');
    for (let i = 0; i < 50 && seen.length < 2; i++) await sleep(100);
    off();
    expect(seen).toEqual([true, null]);
    expect(await banFromRanked(boss, 'fox1', Date.now() + DAY, 'x')).toEqual({ ok: false, text: STAFF_TEXT.banRefused });
  });
});
