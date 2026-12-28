import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Browser, Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { GUEST_NAME_RE, PROTOCOL_VERSION, UID_RE, type MatchMeta } from '../../../src/net/contract.ts';
import { movesOf } from '../../lib/log.ts';
import { saveFailureArtifacts } from '../lib/artifacts.ts';
import { launchChrome, newE2EContext, type E2EContext, type E2EPage } from '../lib/browser.ts';
import { assertNoUnexpectedConsole, formatEntry, type ConsoleCapture } from '../lib/console.ts';
import { clickVisible } from '../lib/input.ts';
import { atRest, passWhereAsked, projectFromEnv } from '../mp/harness.ts';

/**
 * The online lobby and match wired into the app: two real browsers, the
 * Vite dev server in emulator mode, the Firebase emulators and the production rules
 * (database.rules.json). Everything goes through the UI: LobbyScreen, the page's one
 * Matchmaker (main.ts), the match-found banner, the router and the match route
 * (OnlineMatchScreen, then GameScreen in online mode).
 *
 * 1. Two guests open the lobby and see each other online. Play Online then Cancel leaves the
 *    queue. Play Online by both pairs them: each sees "Opponent found" and both land on
 *    #/match/<the same mid>. Then they play: the handshake, both Ancient picks, both boards in
 *    step, the card back that one of them made in the lobby, an end of turn the other browser
 *    sees, a reload that resumes the match from the log, and a concede: Victory and Defeat, both
 *    active locks cleared, both back in the lobby.
 * 2. Willow while you wait (this replaces mm's bridge-driven check and keeps its assertions on
 *    the connection holds): the queue keeps the page's connection while the player is in a
 *    Willow game; a pairing shows the banner there, and Join now opens the match. Leaving the
 *    match from its settings ends that player's session (match presence off) while the match
 *    goes on, so the lobby offers Return to match (watchActiveMatch), and a reload of #/lobby
 *    goes back into the match (resumeActiveMatch). Once nothing holds the connection any more,
 *    the page closes it.
 *
 * Not here: the abandon claim. This suite runs on the production limits, where abandonMs is
 * 90 s; test/e2e/mp/abandon covers it on a VITE_FB_LIMITS=e2e build with rules built from
 * E2E_LIMITS (abandonMs 3 s).
 *
 * Browsers start one after another, two at a time (the shared emulator can drop a namespace
 * when many connections write at once). Runs only against project demo-scape-integrate, or the
 * demo-scape- project E2E_INTEGRATE_PROJECT names, which it clears; the open rules are put
 * back afterwards. From willow/:
 *   nice -n 19 npm run test:e2e:integrate
 * which sets VITE_FB_PROJECT_ID to that project, VITE_FB_LIMITS empty (production limits) and
 * E2E_VITE_MODE=emulator, on port 5342 unless E2E_PORT says otherwise.
 */

const PROJECT = projectFromEnv('E2E_INTEGRATE_PROJECT', 'demo-scape-integrate');
const NAMESPACE = `${PROJECT}-default-rtdb`;
const DB_HOST = process.env.FIREBASE_DATABASE_EMULATOR_HOST ?? '127.0.0.1:9100';
const AUTH_HOST = process.env.FIREBASE_AUTH_EMULATOR_HOST ?? '127.0.0.1:9199';
const ENABLED = process.env.VITE_FB_PROJECT_ID === PROJECT && process.env.E2E_VITE_MODE === 'emulator';
const RULES_FILE = fileURLToPath(new URL('../../../../database.rules.json', import.meta.url));
const OPEN_RULES = JSON.stringify({
  rules: { '.read': true, '.write': true, presence: { '.indexOn': ['on'] }, mm: { q: { '.indexOn': ['at'] } } },
});
/** Where the Auth SDK keeps the signed-in user (firebase.ts uses the emulator's demo-key). */
const AUTH_USER_KEY = 'firebase:authUser:demo-key:[DEFAULT]';
const MATCH_HASH = /^#\/match\/([-0-9A-Za-z_]{20})$/;
/** One of the maker's ready card backs (screens/lobby/SkinsPanel.ts). */
const EMBER = '2cbe6';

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

/**
 * Clicks like a person: pointer moved off first (hovered buttons shift by 2 px), then on a
 * visible point. The game screen redraws its whole tree on updates (and its overlays animate
 * in), so a button can be replaced while clickVisible measures it: that is retried, since
 * nothing was clicked yet.
 */
async function press(page: Page, selector: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    await page.mouse.move(0, 0);
    try {
      await clickVisible(page.locator(selector));
      return;
    } catch (error) {
      if (attempt >= 5 || !/not attached to the DOM/.test(String(error))) throw error;
      await sleep(200);
    }
  }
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

/** OnlineMatchScreen's data attributes (session, seq, turn, phase); {} off the match route. */
type MatchView = { session?: string; seq?: string; turn?: string; phase?: string };
const matchView = (page: Page): Promise<MatchView> =>
  page.evaluate(() => ({ ...document.getElementById('online-match')?.dataset }));
const views = (x: Page, y: Page) => async (): Promise<[MatchView, MatchView]> => [await matchView(x), await matchView(y)];

/** The board's turn label: 'yours', 'theirs', or null off the board. */
async function turnLabel(page: Page): Promise<'yours' | 'theirs' | null> {
  if (await page.$('.center-turn-label.turn-yours')) return 'yours';
  if (await page.$('.center-turn-label.turn-theirs')) return 'theirs';
  return null;
}

/** The card backs on the own deck and on the opponent's hand, as their codes; null is the game's own. */
const cardBacks = (page: Page, base: string, skins: ReadonlyArray<string | null>) =>
  page.evaluate(`import(${JSON.stringify(`${base}src/ui/skin.ts`)}).then(({ skinUrl }) => {
    const skinOf = (img) => [...${JSON.stringify(skins)}, 'another one'].find((skin) => skin === 'another one' || skinUrl(skin) === img.getAttribute('src'));
    return ['#my-deck .pile-back', '.opp-hand-cards .card-back img'].map((place) => [...new Set([...document.querySelectorAll(place)].map(skinOf))]);
  })`);

/** The log's lines as the game wrote them, the same for both players (each reads them in words of their own). */
const logLines = (page: Page) =>
  page.$$eval('#game-log [data-line]', (lines) => lines.map((line) => line.getAttribute('data-line')));

/** Closes the turn popup if it shows: it covers the board's buttons (it closes itself after 3 s). */
async function clearTurnPopup(page: Page): Promise<void> {
  if (await page.$('#btn-turn-popup-okay')) await press(page, '#btn-turn-popup-okay').catch(() => {});
  await page.waitForSelector('#turn-popup-overlay', { state: 'detached', timeout: 10_000 });
}

/** Settings, Concede, and yes to the game's question. */
async function concede(page: Page): Promise<void> {
  await atRest(page);
  await clearTurnPopup(page);
  await press(page, '#btn-settings');
  await press(page, '#btn-settings-concede');
  await press(page, '#btn-question-confirm');
}

/** The SDK's warning for a write the rules refused: "FIREBASE WARNING: <op> at <path> failed: permission_denied". */
const REFUSED_WRITE = /FIREBASE WARNING: \S+ at \S+ failed: permission_denied/;

/** No console problems at all; in particular, not one write the rules refused. */
function assertConsole(captures: ConsoleCapture[]): void {
  const refused = captures.flatMap((c) => c.entries).filter((e) => REFUSED_WRITE.test(e.text)).map(formatEntry);
  expect(refused, 'writes the rules refused').toEqual([]);
  assertNoUnexpectedConsole(captures);
}

/** The match log as [who, what], in seq order. */
async function moves(mid: string): Promise<Array<[string, string]>> {
  const { meta, actions } = await rest<{ meta: MatchMeta; actions?: unknown }>(`matches/${mid}`);
  return movesOf(meta, actions).map((move): [string, string] => [move.by, move.t]);
}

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

  it('two guests see each other; Cancel leaves the queue; Play Online pairs them; they play a match', async () => {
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

      // Alice makes a card back of parts that are free for everybody; Bob keeps the game's own.
      await press(a.page, '#lobby-tab-skins');
      await press(a.page, '.skins-choice[title="Ember"]');
      await press(a.page, '#btn-skin-use');
      expect(await text(a.page, '#skins-note')).toBe('This is your card back now.');
      await press(a.page, '#lobby-tab-play');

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
      const mid = (await until('alice on the match route', () => matchRoute(a.page), (m) => m !== null, 30_000))!;
      expect(await until('bob on the match route', () => matchRoute(b.page), (m) => m !== null, 30_000)).toBe(mid);
      expect(await opponentFound(a.page)).toContain(`Opponent found: ${bob.name}`);
      expect(await opponentFound(b.page)).toContain(`Opponent found: ${alice.name}`);
      const players = [[a.page, 'alice', alice], [b.page, 'bob', bob]] as const;
      for (const [page, who] of players) {
        await until(`${who} match screen`, async () => (await page.$('#online-match')) !== null, Boolean);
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
      for (const [, who, player] of players) {
        await until(`${who} st match`, () => presence(player.uid), (row) => row?.on === true && row.st === 'match');
      }

      // The handshake runs and both reach the Ancient picker. The matchmakers let go at reset(),
      // so the match route and its session hold each connection.
      for (const [page, who] of players) {
        await until(`${who} at the Ancient picker`, () => matchView(page), (m) => m.session === 'picking', 30_000);
        await page.waitForSelector('.ancient-select-card');
        expect(await holds(page, base), who).toBe(2);
      }
      await press(a.page, '.ancient-select-card[data-id="nest_of_swarm"]');
      await until('alice waits for bob', () => text(a.page, '.ancient-selection-subtitle'),
        (t) => t === `Waiting for ${bob.name} to choose…`);
      await press(b.page, '.ancient-select-card[data-id="misty_isle"]');

      // Both boards in step, at play1 of the first turn.
      const both = views(a.page, b.page);
      const [atA, atB] = await until('both at play1', both,
        ([x, y]) => [x, y].every((v) => v.session === 'playing' && v.phase === 'play1') && x.seq === y.seq, 30_000);
      const first = atA.turn!;
      const second = first === alice.uid ? bob.uid : alice.uid;
      const [firstPage, secondPage] = first === alice.uid ? [a.page, b.page] : [b.page, a.page];
      expect([alice.uid, bob.uid]).toContain(first);
      expect(atB.turn).toBe(first);
      expect(atA.seq).toBe('0');
      expect(await moves(mid)).toEqual([]);
      expect(await rest(`matches/${mid}/head`)).toMatchObject({ seq: 0, toAct: first });
      expect(await turnLabel(firstPage)).toBe('yours');
      expect(await turnLabel(secondPage)).toBe('theirs');
      expect(await text(a.page, '.wp-label-opp')).toBe(bob.name);
      expect(await text(b.page, '.wp-label-opp')).toBe(alice.name);
      expect(await logLines(a.page)).toEqual(await logLines(b.page));

      // Alice's card back is on her deck, and Bob sees it on her hand.
      const bothBacks = async () => [await cardBacks(a.page, base, [EMBER, null]), await cardBacks(b.page, base, [EMBER, null])];
      expect([await rest(`matches/${mid}/setup/c/${alice.uid}/k`), await rest(`matches/${mid}/setup/c/${bob.uid}/k`)]).toEqual([EMBER, null]);
      expect(await bothBacks()).toEqual([[[EMBER], [null]], [[null], [EMBER]]]);

      // The turn player ends the turn; the other browser sees it, lets the end step and the draw go by, and has its own.
      await clearTurnPopup(firstPage);
      await press(firstPage, '#btn-end-turn');
      const [nextA, nextB] = await until('both at play1 of the second turn', async () => {
        await passWhereAsked(a.page, b.page);
        return both();
      },
        ([x, y]) => x.turn === second && y.turn === second && x.phase === 'play1' && y.phase === 'play1' && x.seq === y.seq,
        30_000);
      expect(nextA.seq).toBe(nextB.seq);
      expect(await moves(mid)).toEqual([[first, 'endTurn'], [second, 'passPriority'], [second, 'passPriority'], [first, 'passPriority']]);
      expect(await turnLabel(secondPage)).toBe('yours');
      expect(await turnLabel(firstPage)).toBe('theirs');

      // A reload mid-match: #/match/<mid> resumes from the log to the same state.
      await firstPage.reload();
      const [againA, againB] = await until('the reloaded page back in step', both,
        ([x, y]) => x.session === 'playing' && y.session === 'playing' && x.seq === nextA.seq && y.seq === nextA.seq, 30_000);
      expect(againA.turn).toBe(second);
      expect(againB.turn).toBe(second);
      await until('the reloaded board', () => turnLabel(firstPage), (label) => label === 'theirs');
      expect(await text(firstPage, '.wp-label-opp')).toBe(second === alice.uid ? alice.name : bob.name);
      expect(await logLines(a.page)).toEqual(await logLines(b.page));
      expect(await bothBacks()).toEqual([[[EMBER], [null]], [[null], [EMBER]]]);
      expect(await holds(firstPage, base)).toBe(2);

      // The first player concedes: Defeat for them, Victory for the other. The winner confirms
      // the claim; each session then clears its active lock, sets st back to 'lobby' and lets go
      // of its connection hold.
      await concede(firstPage);
      await until('defeat for the conceder', () => text(firstPage, '#win-overlay .dialog-title'), (t) => t.includes('DEFEAT'));
      await until('victory for the other', () => text(secondPage, '#win-overlay .dialog-title'), (t) => t.includes('VICTORY'));
      expect(await rest(`matches/${mid}/result/claim`)).toMatchObject({ w: second, why: 'concede', by: first });
      for (const [page, who, player] of players) {
        await until(`${who} lock cleared`, () => rest(`active/${player.uid}`), (lock) => lock === null);
        await until(`${who} st lobby`, () => presence(player.uid), (row) => row?.st === 'lobby');
        await until(`${who} session let go`, () => holds(page, base), (n) => n === 1);
      }

      // Both back to the lobby.
      for (const [page, who] of players) {
        await press(page, '#btn-back-lobby');
        await until(`${who} back in the lobby`, () => text(page, '#lobby-connection'), (t) => t === 'Connected');
        expect(await phase(page), who).toBe('idle');
      }

      assertConsole([a.console, b.console]);
    });
    await until('alice and bob offline', () => rest<Record<string, PresenceRow> | null>('presence'),
      (rows) => Object.values(rows ?? {}).every((row) => row?.on !== true), 10_000);
  });

  it('Willow while you wait: the queue holds the connection; the banner opens the match; leave and rejoin', async () => {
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
      await until('carol match screen', async () => (await c.page.$('#online-match')) !== null, Boolean);
      expect(await bannerShown(c.page)).toBe(false);

      expect(await rest(`matches/${mid}/meta`)).toMatchObject({ a: carol.uid, b: dave.uid });
      expect(await rest(`active/${carol.uid}`)).toBe(mid);
      expect(await rest(`active/${dave.uid}`)).toBe(mid);
      await until('both entries deleted', () => rest('mm/q'), (q) => q === null);
      await until('carol st match', () => presence(carol.uid), (row) => row?.on === true && row.st === 'match');

      // Both pick. The match route and its session hold Carol's connection: the matchmaker let
      // go at Join now.
      for (const [page, who] of [[c.page, 'carol'], [d.page, 'dave']] as const) {
        await until(`${who} at the Ancient picker`, () => matchView(page), (m) => m.session === 'picking', 30_000);
        await page.waitForSelector('.ancient-select-card');
      }
      expect(await holds(c.page, base)).toBe(2);
      await press(c.page, '.ancient-select-card[data-id="nest_of_swarm"]');
      await press(d.page, '.ancient-select-card[data-id="misty_isle"]');
      await until('both playing', views(c.page, d.page), ([x, y]) => x.session === 'playing' && y.session === 'playing', 30_000);

      // Carol leaves the match from its settings (the game stays active): her session ends and
      // her match presence goes off. Her lock stays, so the lobby offers Return to match.
      const exitMatch = async () => {
        await clearTurnPopup(c.page);
        await press(c.page, '#btn-settings');
        await press(c.page, '#btn-settings-lobby');
        await until('carol back in the lobby', () => text(c.page, '#lobby-connection'), (t) => t === 'Connected');
        await until('carol offered Return to match', () => phase(c.page), (p) => p === 'active');
        expect(await text(c.page, '#btn-lobby-return')).toBe('Return to match');
        await until('carol left the match', () => rest<{ on?: boolean } | null>(`matches/${mid}/presence/${carol.uid}`),
          (row) => row?.on === false);
        await until('carol st lobby', () => presence(carol.uid), (row) => row?.st === 'lobby');
        await until('only the lobby route holds carol', () => holds(c.page, base), (n) => n === 1);
      };
      await exitMatch();
      expect(await rest(`active/${carol.uid}`)).toBe(mid);
      // Dave's screen counts down to his abandon claim (abandonMs: 90 s under these rules).
      const awayShown = (page: Page) =>
        page.evaluate(() => document.getElementById('match-opponent-away')?.hidden === false);
      await until('dave sees carol away', () => awayShown(d.page), Boolean);
      const away = await text(d.page, '#match-opponent-away');
      const left = Number(/You win in (\d+)s/.exec(away)?.[1]);
      const clock = (await rest(`matches/${mid}/head/toAct`)) === dave.uid ? ' Your time for the turn still runs\\.' : '';
      expect(away).toMatch(new RegExp(`^${carol.name} left the match\\. You win in \\d+s unless they come back\\.${clock}$`));
      expect(left).toBeGreaterThan(60);
      expect(left).toBeLessThanOrEqual(91);

      // A reload of #/lobby goes back into the match (resumeActiveMatch), in step with Dave.
      await c.page.reload();
      await until('carol resumed', () => matchRoute(c.page), (m) => m === mid, 30_000);
      await until('carol in step with dave', views(c.page, d.page),
        ([x, y]) => x.session === 'playing' && x.seq === y.seq && x.turn === y.turn, 30_000);
      await until('carol back in the match', () => rest<{ on?: boolean } | null>(`matches/${mid}/presence/${carol.uid}`),
        (row) => row?.on === true);
      await until('dave sees carol back', () => awayShown(d.page), (shown) => !shown);

      // She leaves again, then leaves online play (lobby, start): nothing holds her connection
      // any more.
      await exitMatch();
      await press(c.page, '#btn-lobby-back');
      await until('carol on the start screen', () => hash(c.page), (h) => h === '#/');
      await until('carol released', () => released(c.page, base), Boolean, grace + 5_000);
      await until('carol offline', () => presence(carol.uid), (row) => row?.on === false);
      expect(await released(d.page, base)).toBe(false); // Dave is still on the match route

      assertConsole([c.console, d.console]);
    });
  });
});
