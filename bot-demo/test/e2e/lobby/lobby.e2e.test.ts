import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Browser, Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { saveFailureArtifacts } from '../lib/artifacts.ts';
import { launchChrome, newE2EContext, type E2EContext, type NetworkOptions } from '../lib/browser.ts';
import { assertNoUnexpectedConsole, type ConsoleCapture } from '../lib/console.ts';
import { clickVisible } from '../lib/input.ts';
import { TEST_RESULTS_DIR } from '../lib/paths.ts';

/**
 * Visual check of the online lobby and the match-found banner (Phase 0, `lobby`).
 *
 * Opens harness.ts (LobbyScreen with a fake Matchmaker and a fake online feed, no Firebase)
 * in each state at desktop and mobile sizes, checks what is on screen, that nothing sticks
 * out sideways, that the main action is visible without scrolling and that a hostile name
 * stays text, and saves a screenshot. A last test clicks through the buttons. Needs the dev
 * server (E2E_SERVER=dev, the default); a production build has no harness page, so the
 * tests skip there.
 *
 *   E2E_PORT=5300 nice -n 19 npx vitest run --config test/e2e/lib/vitest.e2e.config.ts test/e2e/lobby
 *
 * LOBBY_SHOTS_DIR   where the screenshots go (default test-results/lobby/)
 * LOBBY_REAL_FONTS  1 loads the game's two Google Fonts instead of the harness's empty
 *                   stand-in, for screenshots in the real typefaces (needs the internet)
 */

const SHOTS_DIR = process.env.LOBBY_SHOTS_DIR || join(TEST_RESULTS_DIR, 'lobby');
const REAL_FONTS = process.env.LOBBY_REAL_FONTS === '1';
const VIEWPORTS = {
  desktop: { width: 1280, height: 800 },
  mobile: { width: 390, height: 844 },
} as const;
type Size = keyof typeof VIEWPORTS;

const HOSTILE = '<img src=x onerror=alert(1)>';
const MID = '-Nx_9harnessmatch001';
const LOBBY_PARTS = '#lobby-screen, #lobby-screen *';
const BANNER_PARTS = '#match-found-banner, #match-found-banner *';

interface HarnessView {
  calls: string[];
  routes: Array<{ route: { name: string; mid?: string }; replace: boolean }>;
  phase: string;
}

interface Case {
  readonly state: string;
  readonly query?: string;
  /** Elements whose box must lie inside the viewport. */
  readonly parts: string;
  /** Must be on screen without scrolling. */
  readonly primary: string;
  /** The lobby's list of who is online, and whether it shows only the first ones. */
  readonly players?: { readonly capped: boolean };
  readonly check: (page: Page) => Promise<void>;
}

function network(): NetworkOptions {
  if (!REAL_FONTS) return {};
  return {
    allowHosts: ['127.0.0.1', 'localhost', '[::1]', '::1', 'fonts.googleapis.com', 'fonts.gstatic.com'],
    stubGoogleFonts: false,
  };
}

async function text(page: Page, selector: string): Promise<string | null> {
  return page.locator(selector).first().textContent();
}

async function harnessView(page: Page): Promise<HarnessView> {
  return page.evaluate(() => {
    const h = (window as unknown as {
      __lobbyHarness: { calls: string[]; routes: unknown[]; state(): { phase: string } };
    }).__lobbyHarness;
    return { calls: [...h.calls], routes: JSON.parse(JSON.stringify(h.routes)), phase: h.state().phase } as HarnessView;
  });
}

/** The online list as the harness feeds it: everyone, you first, the hostile name as text. */
async function checkPlayers(page: Page, capped: boolean): Promise<void> {
  expect(await text(page, '#lobby-online-count')).toBe(capped ? '8+ online' : '8 online');
  const names = await page.locator('.lobby-player-name-text').allTextContents();
  expect(names).toHaveLength(8);
  expect(names[0]).toBe('Guest-1314');
  expect(names).toContain(HOSTILE);
  expect(await page.locator('#lobby-players img').count()).toBe(0);
  expect(await page.locator('#lobby-capped-note').isVisible()).toBe(capped);
  if (capped) expect(await text(page, '#lobby-capped-note')).toBe('Showing the first 8 players online.');
}

const CASES: Case[] = [
  {
    state: 'idle',
    query: '&capped=1',
    parts: LOBBY_PARTS,
    primary: '#btn-lobby-play',
    players: { capped: true },
    async check(page) {
      expect(await page.locator('#btn-lobby-willow').isVisible()).toBe(true);
    },
  },
  {
    state: 'searching',
    parts: LOBBY_PARTS,
    primary: '#btn-lobby-willow-wait',
    players: { capped: false },
    async check(page) {
      expect(await text(page, '#lobby-search-elapsed')).toBe('0:42');
      expect(await page.locator('#btn-lobby-cancel').isVisible()).toBe(true);
      expect(await page.locator('#btn-lobby-willow').count()).toBe(0);
    },
  },
  {
    state: 'paired',
    parts: LOBBY_PARTS,
    primary: '#lobby-opponent',
    players: { capped: false },
    async check(page) {
      expect(await text(page, '#lobby-opponent')).toBe('Opponent found: Guest-2042');
      const nameLines = await page.locator('.lobby-opponent-name').evaluate((name) =>
        Math.round(name.getBoundingClientRect().height / parseFloat(getComputedStyle(name).lineHeight)));
      expect(nameLines, 'the opponent name is not broken across lines').toBe(1);
    },
  },
  {
    state: 'error',
    parts: LOBBY_PARTS,
    primary: '#btn-lobby-retry',
    players: { capped: false },
    async check(page) {
      expect(await text(page, '#lobby-error')).toContain("Couldn't reach the matchmaking queue");
      expect(await page.locator('#btn-lobby-willow').isVisible()).toBe(true);
    },
  },
  {
    state: 'banner',
    parts: BANNER_PARTS,
    primary: '#btn-match-found-join',
    async check(page) {
      expect(await page.locator('.ancient-select-card').count()).toBeGreaterThan(0); // the Willow game underneath
      expect(await text(page, '#match-found-text')).toBe('Opponent found: Guest-2042 — joining in 10 s');
    },
  },
];

/** Boxes of visible elements matching `parts` that stick out of the viewport sideways. */
async function sidewaysOverflow(page: Page, parts: string): Promise<string[]> {
  return page.evaluate((selector) => {
    const width = window.innerWidth;
    const found: string[] = [];
    if (document.documentElement.scrollWidth > width) found.push(`page is ${document.documentElement.scrollWidth}px wide`);
    for (const node of document.querySelectorAll<HTMLElement>(selector)) {
      const r = node.getBoundingClientRect();
      if (r.width === 0 || r.height === 0 || getComputedStyle(node).visibility === 'hidden') continue;
      if (r.left < -0.5 || r.right > width + 0.5) {
        const name = `${node.tagName.toLowerCase()}${node.id ? `#${node.id}` : ''}${[...node.classList].map((c) => `.${c}`).join('')}`;
        found.push(`${name} spans x ${Math.round(r.left)}..${Math.round(r.right)}`);
      }
    }
    return found.slice(0, 10);
  }, parts);
}

/** Panel headers whose one line of content is wider than the header. */
async function overflowingHeaders(page: Page): Promise<string[]> {
  return page.locator('#lobby-screen .lobby-panel-header').evaluateAll((headers) =>
    headers.filter((h) => h.scrollWidth > h.clientWidth + 1).map((h) => `${h.id || h.textContent}: ${h.scrollWidth} > ${h.clientWidth}`));
}

async function onScreen(page: Page, selector: string): Promise<boolean> {
  return page.locator(selector).first().evaluate((node) => {
    const r = node.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && r.left >= 0 && r.top >= 0 && r.right <= window.innerWidth && r.bottom <= window.innerHeight;
  });
}

/** Waits (real time) until both of the game's typefaces have loaded. */
async function waitForFonts(page: Page): Promise<void> {
  for (let tries = 0; tries < 100; tries += 1) {
    const loaded = await page.evaluate(async () => {
      await Promise.all([document.fonts.load("16px 'Press Start 2P'"), document.fonts.load("16px 'Share Tech Mono'")]);
      const families = [...document.fonts].filter((f) => f.status === 'loaded').map((f) => f.family.replace(/["']/g, ''));
      return families.includes('Press Start 2P') && families.includes('Share Tech Mono');
    });
    if (loaded) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('the Google Fonts did not load (LOBBY_REAL_FONTS=1 needs the internet)');
}

describe('online lobby harness', () => {
  let browser: Browser | null = null;
  let url = '';
  let available = false;
  const shots: string[] = [];

  beforeAll(async () => {
    url = new URL('test/e2e/lobby/index.html', inject('e2eBaseURL')).href;
    const res = await fetch(url).catch(() => null);
    available = res !== null && res.ok && (await res.text()).includes('harness.ts');
    if (!available) return;
    mkdirSync(SHOTS_DIR, { recursive: true });
    browser = await launchChrome();
  });

  afterAll(async () => {
    await browser?.close();
    if (shots.length > 0) console.log(`lobby screenshots:\n${shots.map((s) => `  ${s}`).join('\n')}`);
  });

  async function open(size: Size, state: string, query = ''): Promise<{ e2e: E2EContext; page: Page; console: ConsoleCapture }> {
    const e2e = await newE2EContext(browser!, { viewport: VIEWPORTS[size], network: network() });
    const { page, console } = await e2e.newPage(`lobby-${state}-${size}`);
    await page.goto(`${url}?state=${state}${query}`);
    for (let tries = 0; !(await page.evaluate(() => (window as unknown as { __lobbyHarness?: { ready: boolean } }).__lobbyHarness?.ready === true)); tries += 1) {
      if (tries >= 50) throw new Error(`harness not ready for state ${state}`);
      await e2e.advance(20);
    }
    if (REAL_FONTS) await waitForFonts(page);
    return { e2e, page, console };
  }

  for (const size of Object.keys(VIEWPORTS) as Size[]) {
    for (const c of CASES) {
      it(`${c.state} at ${size} (${VIEWPORTS[size].width}x${VIEWPORTS[size].height})`, async (ctx) => {
        if (!available) ctx.skip();
        const { e2e, page, console } = await open(size, c.state, c.query);
        const name = `${c.state === 'banner' ? 'banner-willow' : `lobby-${c.state}`}-${size}`;
        try {
          await c.check(page);
          if (c.players) {
            expect(await text(page, '#lobby-you')).toBe('You are Guest-1314');
            expect(await text(page, '#lobby-connection')).toBe('Connected');
            if (size === 'desktop') await checkPlayers(page, c.players.capped);
          }
          expect(await sidewaysOverflow(page, c.parts)).toEqual([]);
          expect(await onScreen(page, c.primary), `${c.primary} on screen without scrolling`).toBe(true);
          const path = join(SHOTS_DIR, `${name}.png`);
          await page.screenshot({ path, animations: 'disabled' });
          shots.push(path);
          if (c.players) {
            expect(await overflowingHeaders(page)).toEqual([]);
            if (size === 'mobile') {
              // On a phone the list has a tab of its own, and is read only while that one is open.
              expect(await text(page, '#lobby-online-count')).toBe('…');
              expect(await page.locator('.lobby-player-row').count()).toBe(0);
              await clickVisible(page.locator('#lobby-tab-players'));
              await checkPlayers(page, c.players.capped);
              expect(await sidewaysOverflow(page, c.parts)).toEqual([]);
              expect(await overflowingHeaders(page)).toEqual([]);
            }
            // The end of the list must be reachable.
            await page.locator('#lobby-screen .lobby-flex-body').evaluate((body) => { body.scrollTop = body.scrollHeight; });
            expect(await onScreen(page, '#lobby-players .lobby-player-row:last-child')).toBe(true);
          }
          assertNoUnexpectedConsole(console);
        } catch (e) {
          await saveFailureArtifacts(page, name, { console, error: e });
          throw e;
        } finally {
          await e2e.close();
        }
      });
    }
  }

  it('the buttons drive the matchmaker and the router', async (ctx) => {
    if (!available) ctx.skip();
    const steps: Array<[string, (e2e: E2EContext, page: Page) => Promise<void>]> = [
      ['idle: Play Online joins', async (_e2e, page) => {
        await clickVisible(page.locator('#btn-lobby-play'));
        const h = await harnessView(page);
        expect(h.calls).toEqual(['join']);
        expect(h.phase).toBe('joining');
        expect(await text(page, '#lobby-mm-status')).toBe('Joining the queue…');
      }],
      ['idle: Back goes to the start screen', async (_e2e, page) => {
        await clickVisible(page.locator('#btn-lobby-back'));
        expect((await harnessView(page)).routes).toEqual([{ route: { name: 'start' }, replace: true }]);
      }],
      ['idle: Play vs Willow', async (_e2e, page) => {
        await clickVisible(page.locator('#btn-lobby-willow'));
        const h = await harnessView(page);
        expect(h.routes).toEqual([{ route: { name: 'willow' }, replace: false }]);
        expect(h.calls).toEqual([]);
      }],
      ['searching: Play Willow while you wait', async (_e2e, page) => {
        await clickVisible(page.locator('#btn-lobby-willow-wait'));
        const h = await harnessView(page);
        expect(h.calls).toEqual(['setWillow:false', 'setWillow:true']);
        expect(h.routes).toEqual([{ route: { name: 'willow' }, replace: false }]);
        expect(h.phase).toBe('searching');
      }],
      ['searching: Cancel', async (e2e, page) => {
        await e2e.advance(3000);
        expect(await text(page, '#lobby-search-elapsed')).toBe('0:45');
        await clickVisible(page.locator('#btn-lobby-cancel'));
        await e2e.advance(10);
        const h = await harnessView(page);
        expect(h.calls).toEqual(['setWillow:false', 'cancel']);
        expect(h.phase).toBe('idle');
        expect(await page.locator('#btn-lobby-play').isVisible()).toBe(true);
      }],
      ['paired: the match opens after 1.5 s', async (e2e, page) => {
        await e2e.advance(1400);
        expect((await harnessView(page)).routes).toEqual([]);
        await e2e.advance(100);
        const h = await harnessView(page);
        expect(h.calls).toEqual(['reset']);
        expect(h.routes).toEqual([{ route: { name: 'match', mid: MID }, replace: false }]);
      }],
      ['banner: counts down, Join now opens the match', async (e2e, page) => {
        await e2e.advance(3000);
        expect(await text(page, '#match-found-seconds')).toBe('7');
        await clickVisible(page.locator('#btn-match-found-join'));
        const h = await harnessView(page);
        expect(h.calls).toEqual(['reset']);
        expect(h.routes).toEqual([{ route: { name: 'match', mid: MID }, replace: false }]);
        expect(await page.locator('#match-found-banner').isVisible()).toBe(false);
      }],
    ];
    for (const [label, step] of steps) {
      const state = label.slice(0, label.indexOf(':'));
      const { e2e, page, console } = await open('desktop', state);
      try {
        await step(e2e, page);
        assertNoUnexpectedConsole(console);
      } catch (e) {
        await saveFailureArtifacts(page, `lobby-steps-${state}`, { console, error: e });
        throw new Error(`${label}: ${(e as Error).message}`, { cause: e });
      } finally {
        await e2e.close();
      }
    }
  });
});
