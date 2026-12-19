// @vitest-environment happy-dom
// The staff Reports tab (admin/tabs/ReportsTab.ts), mounted in happy-dom, on the database emulator
// with the real rules (generated, with TEST_RINGS and the test /config) and the real SDK: an open
// report with 100 newer ones (review social, S1). The tab reads the newest 100 reports by `at`.
// Until it has read the list to its end, its summary says how many reports it speaks of, with
// "Load older" beside it; Load older pages back by `at` and key, as the rules allow (SOCIAL.md
// §4.9), and the open report comes into the tab, to be closed there.
//
// Skipped unless FIREBASE_DATABASE_EMULATOR_HOST is set, e.g. from bot-demo/:
//   MOD_PROJECT_ID=demo-scape-<you>-mod FIREBASE_DATABASE_EMULATOR_HOST=127.0.0.1:9100 \
//     nice -n 19 npx vitest run --maxWorkers=1 test/net/mod-buried.emulator.test.ts
// Its project (and namespace) is MOD_PROJECT_ID's with -tab after it (demo-scape-mod-tab by
// default), so that it can run beside mod.emulator.test.ts. It clears that namespace before and
// after. It makes no Auth users: its clients carry mock tokens. One client writes at a time.
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { deleteApp, initializeApp, type FirebaseApp } from 'firebase/app';
import * as database from 'firebase/database';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AdminTabContext } from '../../src/admin/registry';
import { REPORTS_TEXT, TAB_TEXT, reportsTab } from '../../src/admin/tabs/ReportsTab';
import type { FirebaseClient } from '../../src/net/firebase';
import type { ModContext } from '../../src/net/mod';
import type { PresenceHandle } from '../../src/net/presence';
import { REPORTS_QUERY_MAX } from '../../src/net/social-contract';
import type { MountedItem } from '../../src/screens/match/chrome';
import { testConfig } from '../../tools/config/lib/config.mjs';

const DB_HOST = process.env.FIREBASE_DATABASE_EMULATOR_HOST ?? '';
const PROJECT_ID = `${process.env.MOD_PROJECT_ID || 'demo-scape-mod'}-tab`;
if (!/^demo-scape-[a-z0-9-]{1,40}$/.test(PROJECT_ID)) throw new Error(`MOD_PROJECT_ID must be a demo-scape- project, not ${PROJECT_ID}`);
const NS = `${PROJECT_ID}-default-rtdb`;
const MID = '-Nmatch0000000000001';
const rid = (i: number) => `-Nrep${String(i).padStart(15, '0')}`;
const OLD = rid(0);
const DAY_MS = 86_400_000;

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

describe.skipIf(!DB_HOST)(`the Reports tab with 100 newer reports than an open one (${PROJECT_ID})`, { timeout: 120_000 }, () => {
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
    const app = initializeApp({ projectId: PROJECT_ID, databaseURL: `http://${DB_HOST}?ns=${NS}` }, `mod-tab-${uid}-${++made}`);
    apps.push(app);
    const db = database.getDatabase(app);
    const [host, port] = DB_HOST.split(':');
    database.connectDatabaseEmulator(db, host, Number(port), {
      mockUserToken: { sub: uid, email: `${uid}@test.invalid`, email_verified: true, firebase: { sign_in_provider: 'password' } } as never,
    });
    const client = { db, app, sdk: { database } } as unknown as FirebaseClient;
    return { client, uid, presence: { isConnected: () => true } as PresenceHandle, serverNow: () => Date.now() };
  }
  /** The real Reports tab of `ctx`'s page, in the document. */
  function mountTab(ctx: ModContext): MountedItem {
    const item = reportsTab.mount({ ...ctx, role: 'mod' } as unknown as AdminTabContext);
    mounted.push(item);
    document.body.replaceChildren(item.el!);
    return item;
  }
  const shownIds = () => [...document.querySelectorAll<HTMLElement>('#mod-reports-list > li')].map((li) => li.dataset.id!);
  const summary = () => document.getElementById('mod-reports-summary')?.textContent ?? null;
  const older = () => document.getElementById('btn-mod-reports-older') as HTMLButtonElement | null;
  const row = (id: string) => document.querySelector<HTMLElement>(`#mod-reports-list > li[data-id="${id}"]`);

  beforeAll(async () => {
    const rules: unknown = JSON.parse(rulesText());
    await rest('', 'DELETE');
    await rest('.settings/rules', 'PUT', rules);
    expect(await rest('.settings/rules')).toEqual(rules);
    await rest('', 'PUT', {
      config: testConfig(),
      mods: { mod1: true },
      profiles: Object.fromEntries(['ann1', 'mod1'].map((uid) => [uid, { n: uid.replace(/^./, (c) => c.toUpperCase()), k: uid, at: 1 }])),
      matches: { [MID]: { meta: { a: 'gst1', b: 'gst2', mode: 'casual', at: Date.now() - 4 * DAY_MS, v: 2 } } },
    });
  });
  afterAll(async () => {
    for (const item of mounted.splice(0)) item.dispose();
    for (const app of apps) await deleteApp(app).catch(() => {});
    await sleep(100);
    await rest('', 'DELETE');
    expect(await rest('')).toBeNull();
  });

  it('finds the open report through Load older, after a summary that speaks only of the newest 100, and closes it there', async () => {
    const at = Date.now() - 3 * DAY_MS;
    // The report that staff need: an account's, about a player, three days old and open.
    await rest('', 'PATCH', { [`mod/reports/${OLD}`]: { by: 'ann1', k: 'player', tgt: 'gst1', why: 'abuse', mid: MID, note: 'the one that matters', at } });

    // With one report the tab reads one page, and that is the whole list.
    let tab = mountTab(page('mod1'));
    await until('the tab', () => summary(), (s) => s === REPORTS_TEXT.summary(1, 1));
    expect(older()?.hidden).toBe(true);
    tab.dispose();

    // 100 newer reports, closed already, as cheap reports of guests are (the owner writes them, as
    // the suites seed rows). The oldest of them was filed in the same millisecond as the open
    // one: only its key puts it after it.
    const seed: Record<string, unknown> = {};
    for (let i = 1; i <= REPORTS_QUERY_MAX; i++) {
      seed[`mod/reports/${rid(i)}`] = {
        by: i % 2 ? 'gst1' : 'gst2', k: 'player', tgt: i % 2 ? 'gst2' : 'gst1', why: 'cheat', mid: MID, at: i === 1 ? at : at + DAY_MS + i * 1_000,
        done: { by: 'mod1', r: 'dismissed', at: at + 2 * DAY_MS },
      };
    }
    await rest('', 'PATCH', seed);

    tab = mountTab(page('mod1'));
    await until('the newest 100', () => [shownIds().length, summary()], ([n, s]) => n === REPORTS_QUERY_MAX && s !== null);
    // The first sentence speaks only of what was read, with the way to the rest beside it.
    expect(summary()).toBe(REPORTS_TEXT.summaryAmong(0, 100));
    expect(shownIds()).not.toContain(OLD);
    expect(older()!.hidden).toBe(false);
    expect(older()!.textContent).toBe(TAB_TEXT.older);
    expect(older()!.previousElementSibling?.id).toBe('mod-reports-summary');

    older()!.click();
    await until('the page before', () => summary(), (s) => s === REPORTS_TEXT.summary(1, 101));
    expect(older()!.hidden).toBe(true);
    expect(row(OLD)?.classList.contains('is-open')).toBe(true);
    expect(shownIds()[0]).toBe(OLD); // open ones first

    row(OLD)!.querySelector<HTMLButtonElement>('button[data-act="acted"]')!.click();
    await until('the report closed on screen', () => row(OLD)?.classList.contains('is-closed') ?? false, (closed) => closed);
    expect(summary()).toBe(REPORTS_TEXT.summary(0, 101));
    expect(await rest(`mod/reports/${OLD}/done`)).toMatchObject({ by: 'mod1', r: 'acted' });
  });
});
