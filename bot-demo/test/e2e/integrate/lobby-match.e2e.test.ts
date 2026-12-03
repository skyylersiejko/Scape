import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Browser, Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { GUEST_NAME_RE, PROTOCOL_VERSION, UID_RE } from '../../../src/net/contract.ts';
import { saveFailureArtifacts } from '../lib/artifacts.ts';
import { launchChrome, newE2EContext, type E2EContext, type E2EPage } from '../lib/browser.ts';
import { assertNoUnexpectedConsole } from '../lib/console.ts';
import { clickVisible } from '../lib/input.ts';

/**
 * The online lobby wired into the app (Phase 0, `integrate`): two real browsers, the Vite dev
 * server in emulator mode, the Firebase emulators and the production rules
 * (database.rules.json). Everything goes through the UI: LobbyScreen, the page's one
 * Matchmaker (main.ts), the match-found banner and the router.
 *
 * 1. Two guests open the lobby and see each other online. Play Online then Cancel leaves the
 *    queue. Play Online by both pairs them: each sees "Opponent found" and both land on
 *    #/match/<the same mid>.
 * 2. Willow while you wait (this replaces mm's bridge-driven check and keeps its assertions on
 *    the connection holds): the queue keeps the page's connection while the player is in a
 *    Willow game; a pairing shows the banner there, and Join now opens the match. Once nothing
 *    holds the connection any more, the page closes it.
 *
 * Browsers start one after another, two at a time (the shared emulator can drop a namespace
 * when many connections write at once). Runs only against project demo-scape-integrate, which
 * it clears; the open rules are put back afterwards. From bot-demo/:
 *   VITE_FB_PROJECT_ID=demo-scape-integrate E2E_VITE_MODE=emulator E2E_PORT=5342 \
 *     nice -n 19 npx vitest run --config test/e2e/lib/vitest.e2e.config.ts test/e2e/integrate
 */

const PROJECT = 'demo-scape-integrate';
const NAMESPACE = `${PROJECT}-default-rtdb`;
const DB_HOST = process.env.FIREBASE_DATABASE_EMULATOR_HOST ?? '127.0.0.1:9000';
const AUTH_HOST = process.env.FIREBASE_AUTH_EMULATOR_HOST ?? '127.0.0.1:9099';
const ENABLED = process.env.VITE_FB_PROJECT_ID === PROJECT && process.env.E2E_VITE_MODE === 'emulator';
const RULES_FILE = fileURLToPath(new URL('../../../../database.rules.json', import.meta.url));
const OPEN_RULES = JSON.stringify({
  rules: { '.read': true, '.write': true, presence: { '.indexOn': ['on'] }, mm: { q: { '.indexOn': ['at'] } } },
});
/** Where the Auth SDK keeps the signed-in user (firebase.ts uses the emulator's demo-key). */
const AUTH_USER_KEY = 'firebase:authUser:demo-key:[DEFAULT]';
const MATCH_HASH = /^#\/match\/([-0-9A-Za-z_]{20})$/;

type Identity = { uid: string; name: string };
type PresenceRow = { on?: boolean; st?: string; n?: string; at?: number } | null;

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

/** Loads rules into the namespace and checks they are the ones in force. */
async function putRules(text: string): Promise<void> {
  await rest('.settings/rules', 'PUT', text);
  expect(await rest('.settings/rules')).toEqual(JSON.parse(text));
}

const presence = (uid: string) => rest<PresenceRow>(`presence/${uid}`);

/** Text of the first match, '' when there is none (never waits). */
async function text(page: Page, selector: string): Promise<string> {
  const handle = await page.$(selector);
  return ((await handle?.textContent()) ?? '').trim();
}

/** Clicks like a person: pointer moved off first (hovered buttons shift by 2 px), then on a visible point. */
async function press(page: Page, selector: string): Promise<void> {
  await page.mouse.move(0, 0);
  await clickVisible(page.locator(selector));
}

const hash = (page: Page) => page.evaluate(() => location.hash);

/** The lobby's matchmaking view (idle, joining, searching, paired or error); null off the lobby. */
async function phase(page: Page): Promise<string | null> {
  const area = await page.$('#lobby-matchmaking');
  return area ? area.getAttribute('data-phase') : null;
}
const bannerShown = (page: Page) =>
  page.evaluate(() => {
    const banner = document.getElementById('match-found-banner');
    return banner !== null && !banner.hidden;
  });

async function matchRoute(page: Page): Promise<string | null> {
  return MATCH_HASH.exec(await hash(page))?.[1] ?? null;
}

/** firebase.ts of the page itself, imported by the URL the app uses (so the same instance). */
function firebaseModule(page: Page, base: string, expression: string): Promise<unknown> {
  // A string, not a function: vitest rewrites import() inside functions of this file.
  return page.evaluate(`import(${JSON.stringify(`${base}src/net/firebase.ts`)}).then((fb) => ${expression})`);
}
const holds = (page: Page, base: string) => firebaseModule(page, base, 'fb.onlineHolds()') as Promise<number>;
const released = (page: Page, base: string) => firebaseModule(page, base, 'fb.isConnectionReleased()') as Promise<boolean>;
const graceMs = (page: Page, base: string) => firebaseModule(page, base, 'fb.OFFLINE_GRACE_MS') as Promise<number>;

/** Records every "Opponent found: …" the lobby shows (it shows for 1.5 s before the match opens). */
async function recordOpponentFound(page: Page): Promise<void> {
  await page.evaluate(() => {
    const seen: string[] = [];
    (window as unknown as { __opponentFound: string[] }).__opponentFound = seen;
    const look = () => {
      const shown = document.getElementById('lobby-opponent')?.textContent?.trim();
      if (shown && !seen.includes(shown)) seen.push(shown);
    };
    new MutationObserver(look).observe(document.body, { childList: true, subtree: true, characterData: true });
    look();
  });
}
const opponentFound = (page: Page) =>
  page.evaluate(() => (window as unknown as { __opponentFound?: string[] }).__opponentFound ?? []);

/** Opens #/lobby and waits until it is connected; returns the guest's uid and name. */
async function openLobby(page: Page, url: string, who: string): Promise<Identity> {
  await page.goto(`${url}#/lobby`);
  await until(`${who} connected`, () => text(page, '#lobby-connection'), (t) => t === 'Connected', 30_000);
  const uid = await page.evaluate((key) => {
    const raw = localStorage.getItem(key);
    return raw ? ((JSON.parse(raw) as { uid?: string }).uid ?? '') : '';
  }, AUTH_USER_KEY);
  const name = (await text(page, '#lobby-you')).replace(/^You are /, '');
  expect(uid, `${who} uid`).toMatch(UID_RE);
  expect(name, `${who} name`).toMatch(GUEST_NAME_RE);
  return { uid, name };
}

/** The uids in the lobby's online list. */
const listed = (page: Page) =>
  page.$$eval('#lobby-players [data-uid]', (rows) => rows.map((row) => row.getAttribute('data-uid')));

describe.skipIf(!ENABLED)(`lobby to match in two browsers (${PROJECT}, production rules)`, () => {
  let browser: Browser | undefined;
  let url = '';
  let base = '';

  beforeAll(async () => {
    url = inject('e2eBaseURL');
    base = new URL(url).pathname;
    await rest('', 'DELETE');
    await putRules(readFileSync(RULES_FILE, 'utf8'));
    browser = await launchChrome();
  });

  afterAll(async () => {
    await browser?.close();
    // Let the closed pages' presence onDisconnect handlers run before clearing.
    await until('presence rows offline', () => rest<Record<string, PresenceRow> | null>('presence'),
      (rows) => Object.values(rows ?? {}).every((row) => row?.on !== true), 10_000).catch(() => {});
    await rest('', 'DELETE');
    await putRules(OPEN_RULES); // leave the namespace as it was found
    await fetch(`http://${AUTH_HOST}/emulator/v1/projects/${PROJECT}/accounts`, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer owner' },
    }).catch(() => {});
  });

  /** Two players, each in its own context; saves artefacts when `play` throws. */
  async function withPlayers(
    names: [string, string],
    play: (one: E2EPage, two: E2EPage) => Promise<void>,
  ): Promise<void> {
    const contexts: E2EContext[] = [];
    const pages: E2EPage[] = [];
    try {
      for (const name of names) {
        const context = await newE2EContext(browser!, { determinism: { seed: `integrate-${name}` }, clock: false });
        contexts.push(context);
        pages.push(await context.newPage(name));
      }
      await play(pages[0], pages[1]);
    } catch (error) {
      for (const [i, p] of pages.entries()) {
        await saveFailureArtifacts(p.page, `integrate-${names[i]}`, { console: p.console, error });
      }
      throw error;
    } finally {
      for (const context of contexts) await context.close();
    }
  }

  it('two guests see each other; Cancel leaves the queue; Play Online pairs them into one match', async () => {
    await withPlayers(['alice', 'bob'], async (a, b) => {
      // One after the other: Alice is alone, then both see two players online.
      const alice = await openLobby(a.page, url, 'alice');
      await until('alice sees 1 online', () => text(a.page, '#lobby-online-count'), (t) => t === '1 online');
      const bob = await openLobby(b.page, url, 'bob');
      for (const [page, who] of [[a.page, 'alice'], [b.page, 'bob']] as const) {
        await until(`${who} sees 2 online`, () => text(page, '#lobby-online-count'), (t) => t === '2 online');
        expect(new Set(await listed(page)), who).toEqual(new Set([alice.uid, bob.uid]));
      }
      expect(await text(a.page, `#lobby-players [data-uid="${bob.uid}"] .lobby-player-name-text`)).toBe(bob.name);
      expect(await text(b.page, `#lobby-players [data-uid="${alice.uid}"] .lobby-player-name-text`)).toBe(alice.name);
      expect(await presence(alice.uid)).toMatchObject({ on: true, n: alice.name, st: 'lobby' });

      // Play Online, then Cancel: the entry, the queue's connection hold and 'queue' go again.
      await press(a.page, '#btn-lobby-play');
      await until('alice searching', () => phase(a.page), (p) => p === 'searching');
      expect(await rest(`mm/q/${alice.uid}`)).toMatchObject({ v: PROTOCOL_VERSION });
      expect(await holds(a.page, base)).toBe(2); // the lobby route's and the queue's
      await until('alice st queue', () => presence(alice.uid), (row) => row?.st === 'queue');
      await press(a.page, '#btn-lobby-cancel');
      await until('alice idle', () => phase(a.page), (p) => p === 'idle');
      await until('alice entry removed', () => rest(`mm/q/${alice.uid}`), (entry) => entry === null);
      await until('alice st lobby', () => presence(alice.uid), (row) => row?.st === 'lobby');
      await until('the queue lets go of the connection', () => holds(a.page, base), (n) => n === 1);

      // Alice queues, then Bob: her entry is older, so she creates the match.
      await recordOpponentFound(a.page);
      await recordOpponentFound(b.page);
      await press(a.page, '#btn-lobby-play');
      await until('alice searching', () => phase(a.page), (p) => p === 'searching');
      await press(b.page, '#btn-lobby-play');
      const mid = await until('alice on the match route', () => matchRoute(a.page), (m) => m !== null, 30_000);
      expect(await until('bob on the match route', () => matchRoute(b.page), (m) => m !== null, 30_000)).toBe(mid);
      expect(await opponentFound(a.page)).toContain(`Opponent found: ${bob.name}`);
      expect(await opponentFound(b.page)).toContain(`Opponent found: ${alice.name}`);
      for (const [page, who] of [[a.page, 'alice'], [b.page, 'bob']] as const) {
        expect(await until(`${who} match screen`, () => text(page, '#match-id'), Boolean)).toBe(`Match ${mid}`);
        expect(await bannerShown(page), `${who}: no banner on the match route`).toBe(false);
      }

      expect(await rest(`matches/${mid}/meta`)).toMatchObject({
        a: alice.uid,
        b: bob.uid,
        mode: 'casual',
        v: PROTOCOL_VERSION,
      });
      expect(await rest(`active/${alice.uid}`)).toBe(mid);
      expect(await rest(`active/${bob.uid}`)).toBe(mid);
      await until('both entries deleted', () => rest('mm/q'), (q) => q === null);
      for (const [player, who] of [[alice, 'alice'], [bob, 'bob']] as const) {
        await until(`${who} st match`, () => presence(player.uid), (row) => row?.on === true && row.st === 'match');
      }
      // Only the match route holds each connection: the matchmakers let go at reset().
      expect(await holds(a.page, base)).toBe(1);
      expect(await holds(b.page, base)).toBe(1);

      assertNoUnexpectedConsole([a.console, b.console]);
    });
    await until('alice and bob offline', () => rest<Record<string, PresenceRow> | null>('presence'),
      (rows) => Object.values(rows ?? {}).every((row) => row?.on !== true), 10_000);
  });

  it('Willow while you wait: the queue holds the connection; the banner opens the match', async () => {
    await withPlayers(['carol', 'dave'], async (c, d) => {
      // Carol: lobby, Play Online, then a Willow game while she waits.
      const carol = await openLobby(c.page, url, 'carol');
      const grace = await graceMs(c.page, base);
      expect(grace).toBeGreaterThan(0);
      await press(c.page, '#btn-lobby-play');
      await until('carol searching', () => phase(c.page), (p) => p === 'searching');
      expect(await rest(`mm/q/${carol.uid}`)).toMatchObject({ v: PROTOCOL_VERSION });
      expect(await holds(c.page, base)).toBe(2); // the lobby route's and the queue's

      await press(c.page, '#btn-lobby-willow-wait');
      await until('carol in Willow', () => hash(c.page), (h) => h === '#/willow');
      await c.page.waitForSelector('.ancient-select-card');
      await sleep(grace + 1_500);
      expect(await holds(c.page, base)).toBe(1); // the queue's: the lobby route let go
      expect(await released(c.page, base)).toBe(false);
      expect(await rest(`mm/q/${carol.uid}`)).toMatchObject({ v: PROTOCOL_VERSION });
      expect(await presence(carol.uid)).toMatchObject({ on: true, st: 'willow' });
      expect(await bannerShown(c.page)).toBe(false);

      // Dave: lobby, Play Online. Carol's entry is older, so she creates the match.
      const dave = await openLobby(d.page, url, 'dave');
      await recordOpponentFound(d.page);
      await press(d.page, '#btn-lobby-play');

      // Carol, still in her Willow game, gets the banner; Join now opens the match.
      await until('carol sees the banner', () => bannerShown(c.page), Boolean, 30_000);
      expect(await text(c.page, '#match-found-name')).toBe(dave.name);
      const seconds = Number(await text(c.page, '#match-found-seconds'));
      expect(seconds).toBeGreaterThan(0);
      expect(seconds).toBeLessThanOrEqual(10);
      await press(c.page, '#btn-match-found-join');
      const mid = await until('carol on the match route', () => matchRoute(c.page), (m) => m !== null);
      expect(await until('dave on the match route', () => matchRoute(d.page), (m) => m !== null, 30_000)).toBe(mid);
      expect(await opponentFound(d.page)).toContain(`Opponent found: ${carol.name}`);
      expect(await until('carol match screen', () => text(c.page, '#match-id'), Boolean)).toBe(`Match ${mid}`);
      expect(await bannerShown(c.page)).toBe(false);

      expect(await rest(`matches/${mid}/meta`)).toMatchObject({ a: carol.uid, b: dave.uid });
      expect(await rest(`active/${carol.uid}`)).toBe(mid);
      expect(await rest(`active/${dave.uid}`)).toBe(mid);
      await until('both entries deleted', () => rest('mm/q'), (q) => q === null);
      await until('carol st match', () => presence(carol.uid), (row) => row?.on === true && row.st === 'match');
      expect(await holds(c.page, base)).toBe(1); // the match route's: the matchmaker let go at Join now

      // Carol leaves online play (match, lobby, start): nothing holds her connection any more.
      await press(c.page, '#btn-match-lobby');
      await until('carol back in the lobby', () => text(c.page, '#lobby-connection'), (t) => t === 'Connected');
      expect(await phase(c.page)).toBe('idle');
      await press(c.page, '#btn-lobby-back');
      await until('carol on the start screen', () => hash(c.page), (h) => h === '#/');
      await until('carol released', () => released(c.page, base), Boolean, grace + 5_000);
      await until('carol offline', () => presence(carol.uid), (row) => row?.on === false);
      expect(await released(d.page, base)).toBe(false); // Dave is still on the match route

      assertNoUnexpectedConsole([c.console, d.console]);
    });
  });
});
