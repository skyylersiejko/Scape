// net/profileData.ts against the database emulator and the real rules (generated, production
// limits): a profile's single reads pass for anybody signed in, guests included; the games come by
// the time the server stamped, so a chosen match id pins nothing and hides nothing; every read of
// the games without its bound is refused, and so is everything to a client that is not signed in.
//
// Skipped unless FIREBASE_DATABASE_EMULATOR_HOST is set, e.g. from bot-demo/:
//   PROFILE_PROJECT_ID=demo-scape-<you>-profile FIREBASE_DATABASE_EMULATOR_HOST=127.0.0.1:9100 \
//     nice -n 19 npx vitest run --maxWorkers=1 test/net/profile.emulator.test.ts
// PROFILE_PROJECT_ID picks the project (and namespace), demo-scape-profile by default. It clears that
// namespace before and after. It makes no Auth users: its clients carry mock tokens.
import { setTimeout as sleep } from 'node:timers/promises';
import { deleteApp, initializeApp, type FirebaseApp } from 'firebase/app';
import * as database from 'firebase/database';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { HISTORY_QUERY_MAX, LIMITS, historyPath } from '../../src/net/contract';
import type { FirebaseClient } from '../../src/net/firebase';
import { PROFILE_GAMES, profilesOf, readProfile } from '../../src/net/profileData';
import { buildRulesText } from '../../tools/rules/lib/rules.mjs';

const DB_HOST = process.env.FIREBASE_DATABASE_EMULATOR_HOST ?? '';
const PROJECT_ID = process.env.PROFILE_PROJECT_ID || 'demo-scape-profile';
if (!/^demo-scape-[a-z0-9-]{1,40}$/.test(PROJECT_ID)) throw new Error(`PROFILE_PROJECT_ID must be a demo-scape- project, not ${PROJECT_ID}`);
const NS = `${PROJECT_ID}-default-rtdb`;
const HOUR = 3_600_000;
const MID = (i: number) => `-Nmatch${String(i).padStart(13, '0')}`;
/** A match id that sorts after every push id, and one that sorts before them all. */
const LAST_KEY = 'z'.repeat(20);
const FIRST_KEY = '-'.repeat(20);

describe.skipIf(!DB_HOST)(`the profile on the emulator (${PROJECT_ID})`, { timeout: 60_000 }, () => {
  const apps: FirebaseApp[] = [];
  let made = 0;
  const now = Date.now();

  async function rest(path: string, method = 'GET', body?: unknown): Promise<any> {
    const res = await fetch(`http://${DB_HOST}/${path}.json?ns=${NS}`, {
      method, headers: { Authorization: 'Bearer owner' }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`owner ${method} ${path}: HTTP ${res.status} ${await res.text()}`);
    return res.json();
  }

  /** A client signed in as `uid` (an account with a verified address, or a guest), or nobody. */
  function client(uid: string | null, kind: 'account' | 'guest' = 'account'): FirebaseClient {
    const app = initializeApp({ projectId: PROJECT_ID, databaseURL: `http://${DB_HOST}?ns=${NS}` }, `profile-${uid ?? 'nobody'}-${++made}`);
    apps.push(app);
    const db = database.getDatabase(app);
    const [host, port] = DB_HOST.split(':');
    const token = kind === 'account'
      ? { sub: uid, email: `${uid}@test.invalid`, email_verified: true, firebase: { sign_in_provider: 'password' } }
      : { sub: uid, firebase: { sign_in_provider: 'anonymous' } };
    database.connectDatabaseEmulator(db, host, Number(port), uid === null ? undefined : { mockUserToken: token as never });
    return { db, app, sdk: { database } } as unknown as FirebaseClient;
  }
  const refused = (read: Promise<unknown>) => read.then(() => 'allowed', (error: Error) => (/permission/i.test(error.message) ? 'refused' : error.message));

  beforeAll(async () => {
    const rules: unknown = JSON.parse(buildRulesText({ limits: LIMITS }));
    await rest('.settings/rules', 'PUT', rules);
    expect(await rest('.settings/rules')).toEqual(rules);
  });
  beforeEach(async () => {
    // ann1's 25 games, an hour apart. Their keys disagree with their times: the newest has the
    // smallest key there can be, the oldest the greatest, and the others are in reverse order.
    const games = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [
      i === 0 ? LAST_KEY : i === 24 ? FIRST_KEY : MID(100 - i),
      { o: i % 2 === 0 ? 'bob1' : 'cat1', n: i % 2 === 0 ? 'Bob' : 'Cat', w: i % 3 !== 0, d: i % 3 !== 0 ? 16 : -16, r: 1200 + i, why: 'game', at: now - (25 - i) * HOUR },
    ]));
    await rest('', 'PUT', {
      profiles: { ann1: { n: 'Ann', k: 'ann', at: now - 40 * 24 * HOUR, i: 'c2' } },
      ratings: { ann1: { r: 1224, g: 25, w: 16, l: 9, st: 2, bs: 4, best: 1240, dd: 0, dn: 0, at: now - HOUR } },
      history: { ann1: games },
      presence: { ann1: { on: false, at: now - 3 * HOUR, n: 'Ann', st: 'lobby', i: 'c2' } },
      wallet: { ann1: { sp: 340, fw: 0, m: MID(1) } },
    });
  });
  afterAll(async () => {
    for (const app of apps) await deleteApp(app).catch(() => {});
    await sleep(100);
    await rest('', 'DELETE');
  });

  it('another player\'s profile, for an account and for a guest: the newest 20 games by the server\'s time', async () => {
    const warn = vi.spyOn(console, 'warn');
    for (const reader of [client('bob1'), client('gus1', 'guest')]) {
      const data = await readProfile(reader, 'ann1', false);
      expect(data.profile).toEqual({ name: 'Ann', picture: 'c2', since: now - 40 * 24 * HOUR });
      expect(data.rating).toEqual({ r: 1224, g: 25, w: 16, l: 9, st: 2, bs: 4, best: 1240 });
      expect(data.seen).toEqual({ online: false, at: now - 3 * HOUR, status: 'lobby', picture: 'c2' });
      expect(data.games).toHaveLength(PROFILE_GAMES);
      expect(data.games.map(({ rating }) => rating)).toEqual(Array.from({ length: PROFILE_GAMES }, (_, i) => 1224 - i));
      expect([data.games[0].mid, data.games.some(({ mid }) => mid === LAST_KEY)]).toEqual([FIRST_KEY, false]);
      expect('wallet' in data).toBe(false);
    }
    // The rules carry the index the query needs: no "Using an unspecified index" from the SDK.
    expect(warn.mock.calls.flat().join(' ')).not.toMatch(/unspecified index/i);
    warn.mockRestore();
  });

  it('the own profile has the wallet; a player without rows is nobody; a removed username leaves the games', async () => {
    expect((await readProfile(client('ann1'), 'ann1', true)).wallet).toEqual({ sp: 340, fw: 0 });
    expect(await readProfile(client('bob1'), 'zed9', false)).toMatchObject({ profile: null, rating: null, games: [], seen: null });
    await rest('profiles/ann1', 'DELETE');
    const unnamed = await readProfile(client('bob1'), 'ann1', false);
    expect([unnamed.profile, unnamed.rating?.r, unnamed.games.length]).toEqual([null, 1224, PROFILE_GAMES]);
  });

  it('the page keeps what it read', async () => {
    const reader = client('bob1');
    const profiles = profilesOf({ client: reader, uid: 'bob1' });
    const first = await profiles.load('ann1');
    await rest('ratings/ann1/r', 'PUT', 1300);
    expect(await profiles.load('ann1')).toEqual(first); // within the minute: the page's copy
    expect(first.ok && first.data.rating?.r).toBe(1224);
  });

  it('the games: refused without their bound, over HISTORY_QUERY_MAX, from the other end, by key or another child', async () => {
    const { db } = client('bob1');
    const { get, limitToFirst, limitToLast, orderByChild, orderByKey, query, ref } = database;
    const games = ref(db, historyPath('ann1'));
    expect(await Promise.all([
      get(query(games, orderByChild('at'), limitToLast(PROFILE_GAMES))),
      get(query(games, orderByChild('at'), limitToLast(HISTORY_QUERY_MAX))),
    ].map(refused))).toEqual(['allowed', 'allowed']);
    expect(await Promise.all([
      get(games),
      get(query(games, orderByChild('at'))),
      get(query(games, orderByChild('at'), limitToLast(HISTORY_QUERY_MAX + 1))),
      get(query(games, orderByChild('at'), limitToFirst(PROFILE_GAMES))),
      get(query(games, orderByKey(), limitToLast(PROFILE_GAMES))),
      get(query(games, orderByChild('r'), limitToLast(PROFILE_GAMES))),
    ].map(refused))).toEqual(Array(6).fill('refused'));
  });

  it('nothing for a client that is not signed in', async () => {
    const nobody = client(null);
    expect(await refused(readProfile(nobody, 'ann1', false))).toBe('refused');
    const { get, ref } = database;
    expect(await Promise.all(['profiles/ann1', 'ratings/ann1', 'presence/ann1', 'wallet/ann1'].map((path) => refused(get(ref(nobody.db, path))))))
      .toEqual(Array(4).fill('refused'));
  });
});
