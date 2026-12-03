import { readFileSync } from 'node:fs';
import type { Browser, Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { PROTOCOL_VERSION } from '../../../src/net/contract.ts';
import { saveFailureArtifacts } from '../lib/artifacts.ts';
import { launchChrome, newE2EContext } from '../lib/browser.ts';
import { assertNoUnexpectedConsole } from '../lib/console.ts';

/**
 * Matchmaking in two real browsers: Chrome, the Vite dev server in emulator mode and the
 * Firebase emulators, with the page's own connection hold (firebase.ts retainOnline) instead of
 * the per-client stand-in of the node suites. Alice queues from the lobby and plays Willow while
 * she waits: the lobby route lets go of the connection but the queue keeps it, so Bob is paired
 * with her. Once she lets the matchmaker go, the page closes its connection.
 *
 * The lobby UI is not on this branch, so the page drives the real modules through a small bridge
 * evaluated as a string (vitest never rewrites it). It imports them by the URLs the app uses, so
 * it shares the app's instances: the page's Firebase client, guest, presence and holds.
 *
 * Runs only against project demo-scape-mm, which it clears. Open rules unless MM_RULES_FILE names
 * a rules JSON (the open rules are put back afterwards). From bot-demo/:
 *   VITE_FB_PROJECT_ID=demo-scape-mm E2E_VITE_MODE=emulator E2E_PORT=5290 \
 *     nice -n 19 npx vitest run --config test/e2e/lib/vitest.e2e.config.ts test/e2e/mm
 */

const PROJECT = 'demo-scape-mm';
const NAMESPACE = `${PROJECT}-default-rtdb`;
const DB_HOST = process.env.FIREBASE_DATABASE_EMULATOR_HOST ?? '127.0.0.1:9000';
const ENABLED = process.env.VITE_FB_PROJECT_ID === PROJECT && process.env.E2E_VITE_MODE === 'emulator';
const RULES_FILE = process.env.MM_RULES_FILE ?? '';
const OPEN_RULES = JSON.stringify({
  rules: { '.read': true, '.write': true, presence: { '.indexOn': ['on'] }, mm: { q: { '.indexOn': ['at'] } } },
});

type Identity = { uid: string; name: string };
type State = { phase: string; mid?: string; willow?: boolean; opponent?: Identity };
type PresenceRow = { on?: boolean; st?: string } | null;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function until<T>(what: string, read: () => Promise<T>, accept: (value: T) => boolean, timeoutMs = 15_000): Promise<T> {
  const stopAt = Date.now() + timeoutMs;
  let value = await read();
  while (!accept(value)) {
    if (Date.now() > stopAt) throw new Error(`timed out waiting for ${what}; last value ${JSON.stringify(value)}`);
    await sleep(100);
    value = await read();
  }
  return value;
}

/** Owner access to the namespace (bypasses rules). */
async function rest<T = unknown>(path: string, method = 'GET', body?: string): Promise<T> {
  const res = await fetch(`http://${DB_HOST}/${path}.json?ns=${NAMESPACE}`, {
    method,
    headers: { Authorization: 'Bearer owner' },
    body,
  });
  if (!res.ok) throw new Error(`${method} ${path}: HTTP ${res.status} ${await res.text()}`);
  return (await res.json()) as T;
}

async function putRules(text: string): Promise<void> {
  await rest('.settings/rules', 'PUT', text);
  expect(await rest('.settings/rules')).toEqual(JSON.parse(text));
}

/** Opens the online session the way the shell does and puts a matchmaker on window.__mm. */
function bridge(basePath: string): string {
  return `(window.__mmReady = window.__mmReady || (async () => {
    const net = ${JSON.stringify(`${basePath}src/net/`)};
    const [fb, auth, presence, clock, matchmaking] = await Promise.all([
      import(net + 'firebase.ts'), import(net + 'auth.ts'), import(net + 'presence.ts'),
      import(net + 'serverTime.ts'), import(net + 'matchmaking.ts'),
    ]);
    const client = await fb.getFirebase();
    const me = await auth.ensureGuest(client);
    const handle = presence.startPresence(client, { uid: me.uid, name: me.name });
    const mm = matchmaking.createMatchmaker({ client, uid: me.uid, presence: handle, serverNow: clock.serverNow });
    window.__mm = { mm, fb, handle };
    return { uid: me.uid, name: me.name };
  })())`;
}

const state = (page: Page) => page.evaluate('window.__mm.mm.state()') as Promise<State>;
const holds = (page: Page) => page.evaluate('window.__mm.fb.onlineHolds()') as Promise<number>;
const released = (page: Page) => page.evaluate('window.__mm.fb.isConnectionReleased()') as Promise<boolean>;
/** firebase.ts OFFLINE_GRACE_MS, read from the page (importing firebase.ts here would need Vite's types). */
const graceMs = (page: Page) => page.evaluate('window.__mm.fb.OFFLINE_GRACE_MS') as Promise<number>;

describe.skipIf(!ENABLED)(`matchmaking in two browsers (${PROJECT}, ${RULES_FILE ? 'rules loaded' : 'open rules'})`, () => {
  let browser: Browser | undefined;

  beforeAll(async () => {
    await rest('', 'DELETE');
    await putRules(RULES_FILE ? readFileSync(RULES_FILE, 'utf8') : OPEN_RULES);
    browser = await launchChrome();
  });

  afterAll(async () => {
    await browser?.close();
    // Let the closed pages' presence onDisconnect handlers run before clearing.
    await until('presence rows offline', () => rest<Record<string, PresenceRow> | null>('presence'),
      (rows) => Object.values(rows ?? {}).every((row) => row?.on !== true), 10_000).catch(() => {});
    await rest('', 'DELETE');
    if (RULES_FILE) await putRules(OPEN_RULES); // leave the namespace as it was found
  });

  it('pairs a player waiting in Willow; the queue holds the page connection until reset()', async () => {
    const url = inject('e2eBaseURL');
    const basePath = new URL(url).pathname;
    const alice = await newE2EContext(browser!, { determinism: { seed: 'mm-alice' }, clock: false });
    const bob = await newE2EContext(browser!, { determinism: { seed: 'mm-bob' }, clock: false });
    const a = await alice.newPage('alice');
    const b = await bob.newPage('bob');
    const connected = (page: Page, who: string) =>
      until(`${who} connected`, () => page.evaluate('window.__mm.handle.isConnected()') as Promise<boolean>, Boolean);
    try {
      // Alice: lobby, Play Online, then a Willow game while she waits.
      await a.page.goto(`${url}#/lobby`);
      const aliceId = (await a.page.evaluate(bridge(basePath))) as Identity;
      const grace = await graceMs(a.page);
      expect(grace).toBeGreaterThan(0);
      await connected(a.page, 'alice');
      await a.page.evaluate('window.__mm.mm.join()');
      expect(await state(a.page)).toMatchObject({ phase: 'searching', willow: false });
      expect(await rest(`mm/q/${aliceId.uid}`)).toMatchObject({ v: PROTOCOL_VERSION });
      expect(await holds(a.page)).toBe(2); // the lobby route's and the queue's

      await a.page.evaluate(`location.hash = '#/willow'`);
      await a.page.evaluate('window.__mm.mm.setWillow(true)');
      await sleep(grace + 1_500);
      expect(await holds(a.page)).toBe(1);
      expect(await released(a.page)).toBe(false);
      expect(await rest(`mm/q/${aliceId.uid}`)).toMatchObject({ v: PROTOCOL_VERSION });
      expect(await rest(`presence/${aliceId.uid}`)).toMatchObject({ on: true, st: 'willow' });
      expect(await state(a.page)).toMatchObject({ phase: 'searching', willow: true });

      // Bob: lobby, Play Online. Alice's entry is older, so she creates the match.
      await b.page.goto(`${url}#/lobby`);
      const bobId = (await b.page.evaluate(bridge(basePath))) as Identity;
      await connected(b.page, 'bob');
      await b.page.evaluate('window.__mm.mm.join()');
      const paired = (page: Page, who: string) => until(`${who} paired`, () => state(page), (s) => s.phase === 'paired');
      const sa = await paired(a.page, 'alice');
      const sb = await paired(b.page, 'bob');
      expect(sa.mid).toBe(sb.mid);
      expect(sa.opponent).toEqual(bobId);
      expect(sb.opponent).toEqual(aliceId);
      expect(await rest(`matches/${sa.mid}/meta`)).toMatchObject({ a: aliceId.uid, b: bobId.uid });
      expect(await rest(`active/${aliceId.uid}`)).toBe(sa.mid);
      expect(await rest(`active/${bobId.uid}`)).toBe(sa.mid);
      await until('both entries deleted', () => rest('mm/q'), (q) => q === null);

      // Alice, still in Willow, lets the matchmaker go: nothing holds her page's connection now.
      await a.page.evaluate('window.__mm.mm.reset()');
      expect(await state(a.page)).toEqual({ phase: 'idle' });
      await until('alice released', () => released(a.page), Boolean, grace + 5_000);
      await until('alice offline', () => rest<PresenceRow>(`presence/${aliceId.uid}`), (row) => row?.on === false);
      expect(await released(b.page)).toBe(false); // Bob is still on the lobby route

      assertNoUnexpectedConsole([a.console, b.console]);
    } catch (error) {
      await saveFailureArtifacts(a.page, 'mm-alice', { console: a.console, error });
      await saveFailureArtifacts(b.page, 'mm-bob', { console: b.console, error });
      throw error;
    } finally {
      await alice.close();
      await bob.close();
    }
  });
});
