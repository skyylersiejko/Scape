// @vitest-environment happy-dom
// The admins' Disputes tab (admin/disputes/DisputesTab.ts), mounted in happy-dom, on the database
// emulator with the real rules (generated, with TEST_RINGS and the test /config) and the real SDK:
// three open ranked disputes that keep a player out of ranked, with 100 newer records (review
// social, S4). The tab reads the newest 100 records by `at`. Until it has read the list to its
// end, its summary and "who waits for a ruling" say how many records they speak of, with "Load
// older" beside them; Load older pages back by `at` and key, and who waits is worked out again
// from every record read: the player kept out of ranked is found.
//
// Skipped unless FIREBASE_DATABASE_EMULATOR_HOST is set, e.g. from bot-demo/:
//   DISPUTES_PROJECT_ID=demo-scape-<you>-dz FIREBASE_DATABASE_EMULATOR_HOST=127.0.0.1:9100 \
//     nice -n 19 npx vitest run --maxWorkers=1 test/net/disputes-buried.emulator.test.ts
// Its project (and namespace) is DISPUTES_PROJECT_ID's with -tab after it (demo-scape-disputes-tab
// by default), so that it can run beside disputes.emulator.test.ts. It clears that namespace
// before and after. It makes no Auth users: its clients carry mock tokens. One client writes at a
// time.
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { deleteApp, initializeApp, type FirebaseApp } from 'firebase/app';
import * as database from 'firebase/database';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DZ_TEXT, disputesTab } from '../../src/admin/disputes/DisputesTab';
import type { AdminTabContext } from '../../src/admin/registry';
import { TAB_TEXT } from '../../src/admin/tabs/ReportsTab';
import { DISPUTES_QUERY_MAX } from '../../src/net/contract';
import type { FirebaseClient } from '../../src/net/firebase';
import type { ModContext } from '../../src/net/mod';
import type { PresenceHandle } from '../../src/net/presence';
import type { MountedItem } from '../../src/screens/match/chrome';
import { testConfig } from '../../tools/config/lib/config.mjs';

const DB_HOST = process.env.FIREBASE_DATABASE_EMULATOR_HOST ?? '';
const PROJECT_ID = `${process.env.DISPUTES_PROJECT_ID || 'demo-scape-disputes'}-tab`;
if (!/^demo-scape-[a-z0-9-]{1,40}$/.test(PROJECT_ID)) throw new Error(`DISPUTES_PROJECT_ID must be a demo-scape- project, not ${PROJECT_ID}`);
const NS = `${PROJECT_ID}-default-rtdb`;
const DAY_MS = 86_400_000;
const mid = (tag: string, i: number) => `-N${tag}${String(i).padStart(18 - tag.length, '0')}`;
const RANKED = [1, 2, 3].map((i) => mid('rk', i));

/**
 * The real rules with TEST_RINGS, built by plain Node in a child process: the generator reads its
 * own folder through import.meta.url, which is not a file URL under happy-dom. Run from bot-demo/.
 */
function rulesText(): string {
  const url = (path: string) => JSON.stringify(pathToFileURL(join(process.cwd(), path)).href);
  const script = [
    `const { buildRulesText } = await import(${url('tools/rules/lib/rules.mjs')});`,
    `const { LIMITS } = await import(${url('src/net/contract.ts')});`,
    `const { TEST_RINGS } = await import(${url('src/net/social-contract.ts')});`,
    'process.stdout.write(buildRulesText({ limits: LIMITS, rings: TEST_RINGS }));',
  ].join('\n');
  return execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', maxBuffer: 1 << 24 });
}

describe.skipIf(!DB_HOST)(`the Disputes tab with 100 newer records than three open ranked disputes (${PROJECT_ID})`, { timeout: 120_000 }, () => {
  const apps: FirebaseApp[] = [];
  const mounted: MountedItem[] = [];
  let made = 0;

  async function rest(path: string, method = 'GET', body?: unknown): Promise<any> {
    const res = await fetch(`http://${DB_HOST}/${path}.json?ns=${NS}`, {
      method, headers: { Authorization: 'Bearer owner' }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`owner ${method} ${path}: HTTP ${res.status} ${await res.text()}`);
    return res.json();
  }
  async function until<T>(what: string, read: () => T, accept: (value: T) => boolean, timeoutMs = 20_000): Promise<T> {
    const stopAt = Date.now() + timeoutMs;
    for (;;) {
      const value = read();
      if (accept(value)) return value;
      if (Date.now() > stopAt) throw new Error(`timed out waiting for ${what}; last value ${JSON.stringify(value)}`);
      await sleep(30);
    }
  }
  /** A page of an account with a verified address, signed in as `uid`. */
  function page(uid: string): ModContext {
    const app = initializeApp({ projectId: PROJECT_ID, databaseURL: `http://${DB_HOST}?ns=${NS}` }, `dz-tab-${uid}-${++made}`);
    apps.push(app);
    const db = database.getDatabase(app);
    const [host, port] = DB_HOST.split(':');
    database.connectDatabaseEmulator(db, host, Number(port), {
      mockUserToken: { sub: uid, email: `${uid}@test.invalid`, email_verified: true, firebase: { sign_in_provider: 'password' } } as never,
    });
    const client = { db, app, sdk: { database } } as unknown as FirebaseClient;
    return { client, uid, presence: { isConnected: () => true } as PresenceHandle, serverNow: () => Date.now() };
  }
  function mountTab(ctx: ModContext): MountedItem {
    const item = disputesTab.mount({ ...ctx, role: 'admin' } as unknown as AdminTabContext);
    mounted.push(item);
    document.body.replaceChildren(item.el!);
    return item;
  }
  const text = (selector: string) => document.querySelector(selector)?.textContent ?? null;
  const waiting = () => [...document.querySelectorAll<HTMLElement>('#dz-waiting-list > li')].map((li) => `${li.dataset.uid} ${li.dataset.paused}`);
  const openKeys = () => [...document.querySelectorAll<HTMLElement>('#dz-open-list > li')].map((li) => li.dataset.key!);

  beforeAll(async () => {
    const rules: unknown = JSON.parse(rulesText());
    await rest('', 'DELETE');
    await rest('.settings/rules', 'PUT', rules);
    expect(await rest('.settings/rules')).toEqual(rules);
    const accounts = ['vic1', 'grf1', 'grf2', 'grf3', 'fld2', 'boss1'];
    await rest('', 'PUT', {
      config: testConfig(),
      admins: { boss1: true },
      profiles: Object.fromEntries(accounts.map((uid) => [uid, { n: uid.replace(/^./, (c) => c.toUpperCase()), k: uid, at: 1 }])),
    });
  });
  afterAll(async () => {
    for (const item of mounted.splice(0)) item.dispose();
    for (const app of apps) await deleteApp(app).catch(() => {});
    await sleep(100);
    await rest('', 'DELETE');
    expect(await rest('')).toBeNull();
  });

  it('finds whom open ranked disputes keep out of ranked through Load older, after sentences that speak only of the newest 100', async () => {
    const now = Date.now();
    // Three ranked games of vic1, each disputed by vic1's game three days ago: vic1 waits for three
    // rulings (maxOpenDisputes is 3 in the test /config), so ranked is closed to it.
    const seed: Record<string, unknown> = { 'rk/dz/vic1': { n: 3, m: RANKED[2] } };
    RANKED.forEach((m, i) => {
      const grf = `grf${i + 1}`;
      seed[`matches/${m}/meta`] = { a: 'vic1', b: grf, mode: 'ranked', at: now - 3 * DAY_MS, v: 2 };
      seed[`matches/${m}/result/dispute/vic1`] = { seq: 5, why: 'illegal', at: now - 3 * DAY_MS + i * 60_000 };
      seed[`mod/disputes/${m}_vic1`] = { m, u: 'vic1', k: 'ranked', why: 'illegal', seq: 5, at: now - 3 * DAY_MS + i * 60_000 };
      seed[`rk/dz/${grf}`] = { n: 1, m };
    });
    // 100 newer records of casual disputes, as cheap disputes make them (the owner writes these, as
    // the suites seed rows).
    for (let j = 1; j <= DISPUTES_QUERY_MAX; j++) {
      const m = mid('cx', j);
      seed[`mod/disputes/${m}_fld2`] = { m, u: 'fld2', k: 'casual', why: 'digest', seq: 3, at: now - 2 * DAY_MS + j * 1_000 };
    }
    await rest('', 'PATCH', seed);

    mountTab(page('boss1'));
    await until('the newest 100', () => text('#dz-summary'), (s) => s !== null);
    // The first sentences speak only of what was read, with the way to the rest beside them.
    expect(text('#dz-summary')).toBe(DZ_TEXT.summaryAmong(100, 100));
    expect(text('#btn-dz-older')).toBe(TAB_TEXT.older);
    expect(text('#dz-waiting')).toBe(`${DZ_TEXT.waiting}${DZ_TEXT.noRankedAmong(100)} ${TAB_TEXT.older}`);
    expect(waiting()).toEqual([]);
    expect(openKeys().some((key) => key.endsWith('_vic1'))).toBe(false);

    document.querySelector<HTMLButtonElement>('#btn-dz-waiting-older')!.click();
    await until('who waits', () => waiting(), (uids) => uids.length === 4);
    expect(waiting()).toEqual(['vic1 true', 'grf1 false', 'grf2 false', 'grf3 false']);
    expect(text('#dz-waiting-list > li[data-uid="vic1"]')).toContain(DZ_TEXT.paused(3, 3));
    expect(text('#dz-summary')).toBe(DZ_TEXT.summary(103, 103));
    expect(document.querySelector('#btn-dz-older, #btn-dz-waiting-older, #dz-waiting .dz-among')).toBeNull();
    expect(openKeys().slice(0, 3)).toEqual(RANKED.map((m) => `${m}_vic1`)); // the longest waiting first
  });
});
