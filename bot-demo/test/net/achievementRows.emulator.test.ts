// net/achievementRows.ts against the database emulator and the real rules: what a page reads for an
// account's achievements, it may read; what it writes, the rules take; what they refuse is gone from
// the record or counted again. Every rule with its limits: test/rules/achievements.test.ts.
//
// Skipped unless FIREBASE_DATABASE_EMULATOR_HOST is set, e.g. from bot-demo/:
//   ACHIEVEMENTS_PROJECT_ID=demo-scape-<you>-ach FIREBASE_DATABASE_EMULATOR_HOST=127.0.0.1:9100 \
//     nice -n 19 npx vitest run --maxWorkers=1 test/net/achievementRows.emulator.test.ts
// ACHIEVEMENTS_PROJECT_ID picks the project (and namespace), demo-scape-achievements by default. It
// clears that namespace before and after. It makes no Auth users: its clients carry mock tokens.
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { deleteApp, initializeApp, type FirebaseApp } from 'firebase/app';
import * as database from 'firebase/database';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryStore } from '../../src/match/online/storage';
import { accountOf } from '../../src/net/account';
import { Achievements } from '../../src/net/achievements';
import { AccountAchievements, achievementRowsOf } from '../../src/net/achievementRows';
import { ANCIENT_IDS, achievementsPath, utcDay, type AchievementId } from '../../src/net/contract';
import type { FirebaseClient } from '../../src/net/firebase';
import { FakeWorld } from './account-fakes';

const DB_HOST = process.env.FIREBASE_DATABASE_EMULATOR_HOST ?? '';
const PROJECT_ID = process.env.ACHIEVEMENTS_PROJECT_ID || 'demo-scape-achievements';
if (!/^demo-scape-[a-z0-9-]{1,40}$/.test(PROJECT_ID)) throw new Error(`ACHIEVEMENTS_PROJECT_ID must be a demo-scape- project, not ${PROJECT_ID}`);
const NS = `${PROJECT_ID}-default-rtdb`;
const json = (file: string): any => JSON.parse(readFileSync(new URL(file, import.meta.url), 'utf8'));
const RULES = json('../../../database.rules.json');
const CONFIG = json('../../tools/config/config.test.json');
const MID = (n: number) => `-Nachievement${String(n).padStart(7, '0')}`;
const TODAY = utcDay(Date.now());

describe.skipIf(!DB_HOST)(`achievements on the emulator (${PROJECT_ID})`, { timeout: 30_000 }, () => {
  const apps: FirebaseApp[] = [];
  const pages: Array<{ keeper: AccountAchievements; client: FirebaseClient }> = [];
  let made = 0;

  async function rest(path: string, method = 'GET', body?: unknown): Promise<any> {
    const res = await fetch(`http://${DB_HOST}/${path}.json?ns=${NS}`, {
      method, headers: { Authorization: 'Bearer owner' }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`owner ${method} ${path}: HTTP ${res.status} ${await res.text()}`);
    return res.json();
  }

  /** A page of ann1's, who has an account, in a browser whose record is `record`. */
  function page(record = new Achievements(memoryStore())) {
    const uid = 'ann1';
    const email = 'ann1@test.invalid';
    const app = initializeApp({ projectId: PROJECT_ID, databaseURL: `http://${DB_HOST}?ns=${NS}` }, `achievements-${++made}`);
    apps.push(app);
    const db = database.getDatabase(app);
    const [host, port] = DB_HOST.split(':');
    database.connectDatabaseEmulator(db, host, Number(port), {
      mockUserToken: { sub: uid, email, email_verified: true, firebase: { sign_in_provider: 'password' } } as never,
    });
    const { client: signedIn } = new FakeWorld({ uid, email, verified: true });
    const client = { db, app, auth: signedIn.auth, sdk: { auth: signedIn.sdk.auth, database } } as unknown as FirebaseClient;
    const unlocked: AchievementId[] = [];
    record.subscribe((fresh) => unlocked.push(...fresh));
    const keeper = new AccountAchievements(client, uid, record);
    pages.push({ keeper, client });
    return { keeper, record, unlocked };
  }
  const rows = async () => achievementRowsOf(await rest(achievementsPath('ann1')));
  const quiet = () => vi.spyOn(console, 'warn').mockImplementation(() => {});

  beforeAll(async () => {
    await rest('.settings/rules', 'PUT', RULES);
    expect(await rest('.settings/rules')).toEqual(RULES);
  });
  beforeEach(async () => {
    await rest('', 'PUT', {
      config: CONFIG,
      profiles: { ann1: { n: 'Ann', k: 'ann', at: 1 } },
      em: { 'ann1@test,invalid': 'ann1' },
    });
  });
  afterEach(() => {
    for (const { keeper, client } of pages.splice(0)) {
      keeper.stop();
      accountOf({ client, uid: 'ann1' }).stop();
    }
    vi.restoreAllMocks();
  });
  afterAll(async () => {
    for (const app of apps) await deleteApp(app).catch(() => {});
    await sleep(100);
    await rest('', 'DELETE');
  });

  it('a ranked win that proves nearly everything: every row is written, with what the rules want in it', async () => {
    const warned = vi.spyOn(console, 'warn');
    const p = page();
    await vi.waitFor(() => expect(p.record.record.of).toBe('ann1'));
    const at = Date.now();
    await rest('', 'PATCH', {
      [`matches/${MID(1)}`]: {
        meta: { a: 'bob1', b: 'ann1', mode: 'ranked', v: 2, at },
        setup: { anc: { ann1: { d: 'field_of_imagination', at } } },
        actions: { s000004: { n: 4, by: 'ann1', t: 'useAncient', a: '{}', at, h: 'h' } },
        result: { claim: { w: 'ann1', why: 'game', by: 'ann1', at, seq: 4, h: 'h' } },
      },
      [`history/ann1/${MID(1)}`]: { o: 'bob1', n: 'Bob', w: true, d: 22, r: 1622, why: 'game', at },
      'ratings/ann1': { r: 1622, g: 60, w: 50, l: 10, st: 5, bs: 5, best: 1622, dd: TODAY, dn: 1, at, m: MID(1) },
      'wallet/ann1': { sp: 600, fw: TODAY, m: MID(1) },
    });
    const timed = ['first', 'win1', 'win10', 'win50', 'run3', 'run5', 'settled', 'expert', 'master'];
    const shown = ['giant', 'field_of_imagination', 'imagine'];
    await vi.waitFor(() => expect([...p.unlocked].sort()).toEqual([...timed, ...shown].sort()), 10_000);
    const now = await rows();
    for (const id of timed) expect([id, Math.abs(Number(now[id as AchievementId]) - at) < 20_000]).toEqual([id, true]);
    for (const id of shown) expect([id, now[id as AchievementId]]).toEqual([id, MID(1)]);
    expect(now.days).toEqual({ n: 1, d: TODAY });
    expect(Object.keys(now)).toHaveLength(timed.length + shown.length + 1);
    expect(p.keeper.counts).toMatchObject({ rating: { r: 1622, g: 60, w: 50, st: 5 }, nights: 1 });

    // The same player in another browser: everything is there, nothing is new.
    const other = page();
    await vi.waitFor(() => expect(Object.keys(other.record.record.got)).toHaveLength(12));
    await sleep(1_300);
    expect(other.unlocked).toEqual([]);
    expect(await rows()).toEqual(now);
    expect(warned).not.toHaveBeenCalled();
  });

  it('what the browser has from before the account: the own word and a match that was played go in, an unknown match is taken back', async () => {
    const warned = quiet();
    await rest('', 'PATCH', {
      [`matches/${MID(2)}`]: { meta: { a: 'ann1', b: 'bob1', mode: 'casual', v: 2, at: 1 }, result: { claim: { w: 'bob1', why: 'concede', by: 'ann1', at: 1, seq: 4, h: 'h' } } },
    });
    const known = new Achievements(memoryStore());
    known.beatWillow();
    known.unlock('ritual', 5);
    known.unlock('first', MID(2));
    page(known);
    await vi.waitFor(async () => expect(await rows()).toEqual({ willow: expect.any(Number), ritual: expect.any(Number), first: MID(2) }));
    expect((await rows()).ritual).toBeGreaterThan(1_700_000_000_000); // the server's time, not the browser's
    expect(warned).not.toHaveBeenCalled();

    await rest(achievementsPath('ann1'), 'DELETE');
    const unknown = new Achievements(memoryStore());
    unknown.unlock('ritual', 5);
    unknown.unlock('first', MID(3));
    page(unknown);
    await vi.waitFor(() => expect(unknown.record).toMatchObject({ of: 'ann1', got: { ritual: expect.any(Number) } }));
    await vi.waitFor(() => expect(Object.keys(unknown.record.got)).toEqual(['ritual']));
    expect(Object.keys(await rows())).toEqual(['ritual']);
  });

  it('a new day on two devices at once counts once, and both go on from there', async () => {
    quiet();
    await rest('', 'PATCH', {
      'ach/ann1': { days: { n: 5, d: TODAY - 2 }, ...Object.fromEntries(ANCIENT_IDS.map((id) => [id, MID(1)])) },
      'wallet/ann1': { sp: 600, fw: TODAY - 1, m: MID(1) },
    });
    const [one, two] = [page(), page()];
    await vi.waitFor(async () => expect((await rows()).days).toEqual({ n: 6, d: TODAY - 1 }));
    await rest('wallet/ann1/fw', 'PUT', TODAY);
    await vi.waitFor(() => expect([one, two].map(({ keeper, record }) => [keeper.counts.nights, typeof record.record.got.nights])).toEqual([[7, 'number'], [7, 'number']]), 10_000);
    expect(await rows()).toMatchObject({ days: { n: 7, d: TODAY }, nights: expect.any(Number) });
  });
});
