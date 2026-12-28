// net/cup.ts and net/cupSignUp.ts against the database emulator and the real rules: what a page reads for
// the Saturday Cup, it may read; the games it hands in and its sign-ups, the rules take; and what happens when
// two players, or two pages of one player, come at the same moment. Every rule with its limits:
// test/rules/cup.test.ts.
//
// Skipped unless FIREBASE_DATABASE_EMULATOR_HOST is set, e.g. from willow/:
//   CUP_PROJECT_ID=demo-scape-<you>-cup FIREBASE_DATABASE_EMULATOR_HOST=127.0.0.1:9100 \
//     nice -n 19 npx vitest run --maxWorkers=1 test/net/cup.emulator.test.ts
// CUP_PROJECT_ID picks the project (and namespace), demo-scape-cup by default. It clears that namespace
// before and after. It makes no Auth users: its clients carry mock tokens.
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { deleteApp, initializeApp, type FirebaseApp } from 'firebase/app';
import * as database from 'firebase/database';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OnlineContext } from '../../src/main';
import { accountOf } from '../../src/net/account';
import { Achievements } from '../../src/net/achievements';
import { AccountAchievements } from '../../src/net/achievementRows';
import { achievementsPath, cupCountPath, cupEntryPath, cupRowPath, cupTopPath, historyRowPath, metaPath, ratingPath } from '../../src/net/contract';
import { cupOf } from '../../src/net/cup';
import { cupSignUpOf } from '../../src/net/cupSignUp';
import type { FirebaseClient } from '../../src/net/firebase';
import { memoryStore } from '../../src/net/store';
import { FakeWorld } from './account-fakes';

const DB_HOST = process.env.FIREBASE_DATABASE_EMULATOR_HOST ?? '';
const PROJECT_ID = process.env.CUP_PROJECT_ID || 'demo-scape-cup';
if (!/^demo-scape-[a-z0-9-]{1,40}$/.test(PROJECT_ID)) throw new Error(`CUP_PROJECT_ID must be a demo-scape- project, not ${PROJECT_ID}`);
const NS = `${PROJECT_ID}-default-rtdb`;
const json = (file: string): any => JSON.parse(readFileSync(new URL(file, import.meta.url), 'utf8'));
const RULES = json('../../../database.rules.json');
const CONFIG = json('../../tools/config/config.test.json');
const { win, run, loss } = CONFIG.cup;

const HOUR = 3_600_000;
const K = '2031-01-04';
const MID = (n: number) => `-Nsaturdaycup${String(n).padStart(7, '0')}`;
const NAMES = { ann1: 'Ann', bob1: 'Bob' } as const;
type Player = keyof typeof NAMES;

describe.skipIf(!DB_HOST)(`the Saturday Cup on the emulator (${PROJECT_ID})`, { timeout: 30_000 }, () => {
  const apps: FirebaseApp[] = [];
  const opened: Array<() => void> = [];
  let made = 0;
  let games = 0;

  async function rest(path: string, method = 'GET', body?: unknown): Promise<any> {
    const res = await fetch(`http://${DB_HOST}/${path}.json?ns=${NS}`, {
      method, headers: { Authorization: 'Bearer owner' }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`owner ${method} ${path}: HTTP ${res.status} ${await res.text()}`);
    return res.json();
  }

  /** A page of a player with an account: its cup, its sign-up, which somebody looks at, and its achievements as they come. */
  function page(uid: Player) {
    const email = `${uid}@test.invalid`;
    const app = initializeApp({ projectId: PROJECT_ID, databaseURL: `http://${DB_HOST}?ns=${NS}` }, `cup-${++made}`);
    apps.push(app);
    const db = database.getDatabase(app);
    const [host, port] = DB_HOST.split(':');
    database.connectDatabaseEmulator(db, host, Number(port), {
      mockUserToken: { sub: uid, email, email_verified: true, firebase: { sign_in_provider: 'password' } } as never,
    });
    const { client: signedIn } = new FakeWorld({ uid, email, verified: true });
    const client = { db, app, auth: signedIn.auth, sdk: { auth: signedIn.sdk.auth, database } } as unknown as FirebaseClient;
    const cup = cupOf({ client, uid });
    const signUp = cupSignUpOf({ client, uid, presence: { isConnected: () => true } as OnlineContext['presence'], serverNow: () => Date.now() });
    const off = signUp.subscribe(() => {});
    const record = new Achievements(memoryStore());
    const keeper = new AccountAchievements(client, uid, record);
    opened.push(() => {
      keeper.stop();
      off();
      signUp.stop();
      cup.stop();
      accountOf({ client, uid }).stop();
    });
    return { cup, signUp, record, db };
  }
  /** The page has its row, or knows that there is none. */
  const ready = async (p: { cup: { mine: unknown } }) => vi.waitFor(() => expect(p.cup.mine).not.toBe(undefined));

  /** A ranked game of `uid` was applied: the run after it, and how it ended. All that the server has of it. */
  function applied(uid: Player, g: number, st: number, o: { why?: string; pairedAt?: number } = {}) {
    const mid = MID(++games);
    const at = Date.now();
    return {
      [metaPath(mid)]: { a: 'ann1', b: 'bob1', mode: 'ranked', v: 2, at: o.pairedAt ?? at - 60_000 },
      [historyRowPath(uid, mid)]: { o: 'x', n: 'x', w: st > 0, d: 1, r: 1200, why: o.why ?? 'game', at },
      [ratingPath(uid)]: { r: 1200, g, w: 1, l: 1, st, bs: 1, best: 1200, dd: 1, dn: 1, at, m: mid },
    };
  }
  const play = (...players: Array<ReturnType<typeof applied>>) => rest('', 'PATCH', Object.assign({}, ...players));
  const rowOf = (uid: Player) => rest(cupRowPath(K, uid));
  const top = () => rest(cupTopPath(K));
  /** Who has signed up, and the number. */
  const signedUp = async () => [Object.keys((await rest(`cup/${K}/in`)) ?? {}).sort(), await rest(cupCountPath(K))];
  const quiet = () => vi.spyOn(console, 'warn').mockImplementation(() => {});

  /** The cup's hours began an hour ago. */
  const hours = (over: object = {}) => ({ from: Date.now() - HOUR, to: Date.now() + HOUR, end: Date.now() + 2 * HOUR, ...over });

  beforeAll(async () => {
    await rest('.settings/rules', 'PUT', RULES);
    expect(await rest('.settings/rules')).toEqual(RULES);
  });
  beforeEach(async () => {
    await rest('', 'PUT', {
      config: { ...CONFIG, cups: { [K]: hours() } },
      profiles: { ann1: { n: 'Ann', k: 'ann', at: 1 }, bob1: { n: 'Bob', k: 'bob', at: 1 } },
      em: { 'ann1@test,invalid': 'ann1', 'bob1@test,invalid': 'bob1' },
    });
  });
  afterEach(() => {
    for (const stop of opened.splice(0)) stop();
    vi.restoreAllMocks();
  });
  afterAll(async () => {
    for (const app of apps) await deleteApp(app).catch(() => {});
    await sleep(100);
    await rest('', 'DELETE');
  });

  it('a run of wins and a loss: the points, the first place and the badge, without one refusal', async () => {
    const warned = vi.spyOn(console, 'warn');
    const p = page('ann1');
    await ready(p);
    let points = 0;
    for (const [g, st, more] of [[1, 1, win], [2, 2, win], [3, 3, run], [4, -1, loss]] as const) {
      await play(applied('ann1', g, st));
      points += more;
      await vi.waitFor(async () => expect(await rowOf('ann1')).toMatchObject({ n: 'Ann', p: points, g }));
      expect(await top()).toEqual({ u: 'ann1', n: 'Ann', p: points });
      expect(p.cup.mine?.p).toBe(points);
    }
    expect(await rowOf('ann1')).toMatchObject({ w: 3, l: 1 });
    await vi.waitFor(async () => expect(await rest(`${achievementsPath('ann1')}/bronze`)).toBe(K), 5_000);
    expect(p.record.record.got.bronze).toBe(K);
    expect(warned).not.toHaveBeenCalled();
  });

  it('what doesn\'t count is not even sent: a conceded loss, a game paired before the hours', async () => {
    const warned = vi.spyOn(console, 'warn');
    const p = page('ann1');
    await ready(p);
    await play(applied('ann1', 1, -1, { why: 'concede' }));
    await sleep(400);
    await play(applied('ann1', 2, 1, { pairedAt: Date.now() - 2 * HOUR }));
    await sleep(400);
    expect([await rowOf('ann1'), await top()]).toEqual([null, null]);
    await play(applied('ann1', 3, 2));
    await vi.waitFor(async () => expect(await rowOf('ann1')).toMatchObject({ p: win, w: 1, l: 0, g: 3 }));
    expect(warned).not.toHaveBeenCalled();
  });

  it('two players at the same moment, again and again: both have all their points, and the first place is the true best', async () => {
    quiet(); // the SDK says when the server refuses one
    const [ann, bob] = [page('ann1'), page('bob1')];
    await Promise.all([ready(ann), ready(bob)]);
    const points = { ann1: 0, bob1: 0 };
    // Ann wins every game, Bob loses the third and the fourth.
    for (const [g, hers, his] of [[1, 1, 1], [2, 2, 2], [3, 3, -1], [4, 4, -2], [5, 5, 1]] as const) {
      const before = await top();
      await play(applied('ann1', g, hers), applied('bob1', g, his));
      points.ann1 += hers >= 3 ? run : win;
      points.bob1 += his < 0 ? loss : win;
      await vi.waitFor(async () => expect([(await rowOf('ann1'))?.p, (await rowOf('bob1'))?.p]).toEqual([points.ann1, points.bob1]), 10_000);
      const best = Math.max(points.ann1, points.bob1);
      const first = await top();
      expect([g, first.p, points[first.u as Player], NAMES[first.u as Player]]).toEqual([g, best, best, first.n]);
      if (before !== null && best === before.p) expect(first).toEqual(before);
    }
    expect((await rowOf('bob1'))).toMatchObject({ w: 3, l: 2, g: 5 });
    expect(await signedUp()).toEqual([['ann1', 'bob1'], 2]); // by their first game
  });

  it('two pages of one player: a game counts once, and both show it', async () => {
    quiet();
    const [one, two] = [page('ann1'), page('ann1')];
    await Promise.all([ready(one), ready(two)]);
    for (const [g, st, points] of [[1, 1, win], [2, 2, 2 * win], [3, 3, 2 * win + run]] as const) {
      await play(applied('ann1', g, st));
      await vi.waitFor(() => expect([one.cup.mine?.p, two.cup.mine?.p]).toEqual([points, points]), 10_000);
    }
    await sleep(1_500); // the one that was refused has looked again
    expect(await rowOf('ann1')).toMatchObject({ p: 2 * win + run, w: 3, l: 0, g: 3 });
    expect(await signedUp()).toEqual([['ann1'], 1]);
  });

  it('two players sign up at the same moment, and take it back, again and again: nobody is refused, and the number is true', async () => {
    const warned = vi.spyOn(console, 'warn');
    const [ann, bob] = [page('ann1'), page('bob1')];
    const shows = (isIn: boolean, count: number) => vi.waitFor(() => expect([ann, bob].flatMap(({ signUp }) => [signUp.isIn, signUp.count])).toEqual([isIn, count, isIn, count]));
    await shows(false, 0);
    for (let round = 0; round < 3; round += 1) {
      await rest('rate', 'DELETE'); // a minute later
      expect(await Promise.all([ann.signUp.change(true), bob.signUp.change(true)])).toEqual([null, null]);
      expect(await signedUp()).toEqual([['ann1', 'bob1'], 2]);
      await shows(true, 2);
      expect(await Promise.all([ann.signUp.change(false), bob.signUp.change(false)])).toEqual([null, null]);
      expect(await signedUp()).toEqual([[], 0]);
      await shows(false, 0);
    }
    expect(await ann.signUp.change(true)).toBe('early');
    expect(await signedUp()).toEqual([[], 0]);
    expect(warned).not.toHaveBeenCalled();
  });

  it('two pages of one player sign up at the same moment: one of them is refused, and both show that the player is in', async () => {
    quiet(); // the SDK says when the server refuses one
    const [one, two] = [page('ann1'), page('ann1')];
    await vi.waitFor(() => expect([one.signUp.isIn, two.signUp.isIn]).toEqual([false, false]));
    expect(await Promise.all([one.signUp.change(true), two.signUp.change(true)])).toEqual([null, null]);
    await vi.waitFor(() => expect([one.signUp.isIn, two.signUp.isIn, one.signUp.count, two.signUp.count]).toEqual([true, true, 1, 1]));
    expect(await signedUp()).toEqual([['ann1'], 1]);
  });

  it('a game signs its player up, also when the hours are over, and who has points stays in', async () => {
    quiet();
    const p = page('ann1');
    await ready(p);
    await rest(`config/cups/${K}`, 'PUT', hours({ to: Date.now() - 1_000 }));
    await play(applied('ann1', 1, 1, { pairedAt: Date.now() - 60_000 }));
    await vi.waitFor(async () => expect(await signedUp()).toEqual([['ann1'], 1]));
    await rest(`config/cups/${K}`, 'PUT', hours());
    await vi.waitFor(() => expect([p.signUp.cup?.k, p.signUp.isIn]).toEqual([K, true]));
    expect(await p.signUp.change(false)).toBe('refused');
    expect([await signedUp(), await rest(cupEntryPath(K, 'ann1'))]).toEqual([[['ann1'], 1], expect.any(Number)]);
  });

  it('a game from before the page was opened counts until the cup\'s end; then the first place is the champion', async () => {
    const end = Date.now() + 3_000;
    await rest(`config/cups/${K}`, 'PUT', { from: end - 3 * HOUR, to: end - HOUR, end });
    await rest(cupRowPath(K, 'ann1'), 'PUT', { n: 'Ann', p: 11, w: 3, l: 1, g: 4, at: 1 });
    await play(applied('ann1', 5, 1, { pairedAt: end - 2 * HOUR }));
    const [ann, bob] = [page('ann1'), page('bob1')];
    await vi.waitFor(async () => expect(await top()).toEqual({ u: 'ann1', n: 'Ann', p: 11 + win }));
    expect([ann.cup.winner, ann.record.record.got.champion]).toEqual([null, undefined]);
    await vi.waitFor(() => expect([ann.cup.winner, bob.cup.winner]).toEqual([{ u: 'ann1', n: 'Ann', p: 11 + win }, { u: 'ann1', n: 'Ann', p: 11 + win }]), 10_000);
    await vi.waitFor(async () => expect(await rest(achievementsPath('ann1'))).toMatchObject({ bronze: K, silver: K, champion: K }), 10_000);
    expect(Object.keys((await rest(achievementsPath('bob1'))) ?? {})).not.toContain('champion');
    // Too late for one more.
    await play(applied('ann1', 6, 2, { pairedAt: end - 2 * HOUR }));
    await sleep(500);
    expect(await rowOf('ann1')).toMatchObject({ p: 11 + win, g: 5 });
  });

  it('a result that the server takes back is not handed in; once it is there, it is', async () => {
    quiet();
    const p = page('ann1');
    await ready(p);
    const result = applied('ann1', 1, 1);
    // The page's own write shows in the page at once; the rules refuse it: nobody writes a rating by hand.
    await expect(database.update(database.ref(p.db), result)).rejects.toThrow(/permission/i);
    await sleep(6_000);
    expect([await rowOf('ann1'), p.cup.mine]).toEqual([null, null]);
    await play(result);
    await vi.waitFor(async () => expect(await rowOf('ann1')).toMatchObject({ p: win, w: 1, g: 1 }), 5_000);
  });
});
