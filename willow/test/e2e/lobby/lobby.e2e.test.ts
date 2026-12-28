import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Browser, Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { saveFailureArtifacts } from '../lib/artifacts.ts';
import { launchChrome, newE2EContext, type E2EContext, type NetworkOptions } from '../lib/browser.ts';
import { assertNoUnexpectedConsole, type ConsoleCapture } from '../lib/console.ts';
import { clickVisible } from '../lib/input.ts';
import { liesOver } from '../lib/liesOver.ts';
import { TEST_RESULTS_DIR } from '../lib/paths.ts';
import { versionProblems } from '../lib/versionLabel.ts';

/**
 * Visual check of the online lobby, with its tabs, banner and columns, and of the match-found banner.
 *
 * Opens harness.ts (LobbyScreen with a fake Matchmaker, a fake online feed and stand-ins for the
 * features, no Firebase) in each state and window size, and checks what is on screen: the parts that
 * the window's shape asks for, side by side and not on top of each other; nothing sticking out
 * sideways; the main action without scrolling; how many are online in sight and over nothing; the news
 * readable; letters from 12 px; a hostile name still text. A screenshot of each is saved. The last tests click through the buttons and the tabs.
 * Needs the dev server (E2E_SERVER=dev, the default); a production build has no harness page, so
 * the tests skip there.
 *
 *   E2E_PORT=5300 nice -n 19 npx vitest run --config test/e2e/lib/vitest.e2e.config.ts test/e2e/lobby
 *
 * LOBBY_SHOTS_DIR   where the screenshots go (default test-results/lobby/)
 * LOBBY_REAL_FONTS  1 loads the game's two Google Fonts instead of the harness's empty
 *                   stand-in, for screenshots in the real typefaces (needs the internet)
 */

const SHOTS_DIR = process.env.LOBBY_SHOTS_DIR || join(TEST_RESULTS_DIR, 'lobby');
const REAL_FONTS = process.env.LOBBY_REAL_FONTS === '1';
interface Size {
  readonly width: number;
  readonly height: number;
  /** The columns that the lobby shows there, from left to right, with the parts of each from the top (screens/lobby/layout.ts). */
  readonly columns: readonly string[];
}
const SIZES = {
  app: { width: 1440, height: 900, columns: ['players', 'play chat', 'past'] },
  low: { width: 1280, height: 720, columns: ['players', 'play', 'chat'] },
  middle: { width: 1024, height: 800, columns: ['play', 'chat past'] },
  'smallest-app': { width: 960, height: 572, columns: ['play', 'chat'] },
  tablet: { width: 768, height: 1024, columns: ['play'] },
  phone: { width: 390, height: 844, columns: ['play'] },
  'phone-sideways': { width: 844, height: 390, columns: ['play'] },
  'small-phone': { width: 320, height: 568, columns: ['play'] },
} as const satisfies Record<string, Size>;
type SizeName = keyof typeof SIZES;
const SIZE_NAMES = Object.keys(SIZES) as SizeName[];
/** The match-found banner stands over other screens: two sizes say enough. */
const BANNER_SIZES: readonly SizeName[] = ['app', 'phone'];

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
  /** Must be on screen without scrolling. */
  readonly primary: string;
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

/** The online list as the harness feeds it: you first, the hostile name as text, and 50 players when there are more. */
async function checkPlayers(page: Page, many: boolean): Promise<void> {
  expect(await text(page, '#lobby-online-count')).toBe(many ? '100+ online' : '8 online');
  const names = await page.locator('.lobby-player-name-text').allTextContents();
  expect(names).toHaveLength(many ? 50 : 8);
  expect(names[0]).toBe('Guest-1314');
  expect(names).toContain(HOSTILE);
  expect(await page.locator('#lobby-players img').count()).toBe(0);
  expect(await page.locator('#lobby-capped-note').isVisible()).toBe(many);
  if (many) expect(await text(page, '#lobby-capped-note')).toBe('Showing the first 50 players online.');
}

/** How many are online (N27): the whole sentence for a screen reader; in sight, not cut off, over nothing and with nothing over it. */
async function checkNumber(page: Page, many: boolean): Promise<void> {
  expect(await text(page, '#lobby-online')).toBe(many ? '100+ players online' : '8 players online');
  expect(await onScreen(page, '#lobby-online'), 'the number of players online is in sight').toBe(true);
  expect(await page.locator('#lobby-online').evaluate((number) => {
    const { left, right, top, bottom } = number.getBoundingClientRect();
    const covered = [left + 4, (left + right) / 2, right - 4].filter((x) => !number.contains(document.elementFromPoint(x, (top + bottom) / 2)));
    return { cut: number.scrollWidth > number.clientWidth + 1, covered: covered.length };
  })).toEqual({ cut: false, covered: 0 });
  expect(await liesOver(page, '#lobby-online')).toEqual([]);
}

const CASES: Case[] = [
  {
    state: 'idle',
    query: '&online=150&news=5&cup=1',
    primary: '#btn-lobby-play',
    async check(page) {
      expect(await page.locator('#lobby-matchmaking').textContent()).toBe('');
      expect(await text(page, '.lobby-news-item.is-on .lobby-news-title')).toBe('The cup begins at noon');
      expect(await page.locator('#lobby-news img').count()).toBe(0);
      await checkEveryPiece(page);
    },
  },
  {
    state: 'searching',
    query: '&news=1',
    primary: '#btn-lobby-cancel',
    async check(page) {
      expect(await text(page, '#lobby-search-elapsed')).toBe('0:42');
      expect(await page.locator('#btn-lobby-willow-wait').isVisible()).toBe(true);
      expect(await text(page, '#btn-lobby-play')).toBe('Searching…');
    },
  },
  {
    state: 'paired',
    primary: '#lobby-opponent',
    async check(page) {
      expect(await text(page, '#lobby-opponent')).toBe('Opponent found: Guest-2042');
      const nameLines = await page.locator('.lobby-opponent-name').evaluate((name) =>
        Math.round(name.getBoundingClientRect().height / parseFloat(getComputedStyle(name).lineHeight)));
      expect(nameLines, 'the opponent name is not broken across lines').toBe(1);
    },
  },
  {
    state: 'active',
    primary: '#btn-lobby-return',
    async check(page) {
      expect(await page.locator('#btn-lobby-play').isDisabled()).toBe(true);
    },
  },
  {
    state: 'error',
    primary: '#btn-lobby-retry',
    async check(page) {
      expect(await text(page, '#lobby-error')).toContain("Couldn't reach the matchmaking queue");
      expect(await page.locator('#btn-lobby-play').isEnabled()).toBe(true);
    },
  },
];

type Box = { readonly name: string; readonly left: number; readonly right: number; readonly top: number; readonly bottom: number };

/** The lobby's parts that are on screen: of a tab's page, what shows of it in the pages' box, which scrolls. */
async function partsOnScreen(page: Page): Promise<Box[]> {
  return page.locator('[id^="lobby-section-"]').evaluateAll((sections) => sections.flatMap((section) => {
    const r = section.getBoundingClientRect();
    const box = section.parentElement?.closest('.lobby-pages')?.getBoundingClientRect();
    const [top, bottom] = box ? [Math.max(r.top, box.top), Math.min(r.bottom, box.bottom)] : [r.top, r.bottom];
    return r.width > 0 && bottom > top ? [{ name: section.id.replace('lobby-section-', ''), left: r.left, right: r.right, top, bottom }] : [];
  }));
}

/** Those as columns, from left to right, each from the top; parts that touch each other are an error. */
function columnsOf(parts: readonly Box[]): string[] {
  for (const a of parts) {
    for (const b of parts) {
      if (a !== b && a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1) throw new Error(`${a.name} lies on ${b.name}`);
    }
  }
  const columns = new Map<number, Box[]>();
  for (const part of parts) {
    const near = [...columns.keys()].find((left) => Math.abs(left - part.left) < 24) ?? part.left;
    columns.set(near, [...(columns.get(near) ?? []), part]);
  }
  return [...columns].sort(([a], [b]) => a - b).map(([, column]) => column.sort((a, b) => a.top - b.top).map(({ name }) => name).join(' '));
}

/** Visible letters smaller than 12 px. */
async function smallLetters(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const found = new Set<string>();
    const walker = document.createTreeWalker(document.getElementById('lobby-screen')!, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const { textContent, parentElement: node } = walker.currentNode;
      if (!node || textContent!.trim() === '' || node.getClientRects().length === 0) continue;
      const size = Number.parseFloat(getComputedStyle(node).fontSize);
      if (size < 12) found.add(`${size}px: ${textContent!.trim().slice(0, 30)}`);
    }
    return [...found];
  });
}

/**
 * The banner: the logo in the middle of a wide window, the piece of news on screen inside its plate, and
 * the cup's clock on the other side of the logo, where there is room for it. A phone on its side has a
 * banner only for news, and none during a search.
 */
async function checkBanner(page: Page, news: boolean, cup: boolean): Promise<void> {
  const seen = await page.evaluate(() => {
    const box = (selector: string) => {
      const r = document.querySelector(selector)?.getBoundingClientRect();
      return r && r.width > 0 ? { left: r.left, right: r.right, top: r.top, bottom: r.bottom } : null;
    };
    return { banner: box('#lobby-banner'), logo: box('.lobby-logo'), clock: box('#btn-banner-cup'), plate: box('#lobby-news'), title: box('.lobby-news-item.is-on .lobby-news-title'), button: box('.lobby-news-item.is-on button'), dots: box('#btn-lobby-news-next'), layout: document.getElementById('lobby-screen')!.dataset.layout, line: document.querySelector('.lobby-search-line') !== null, width: innerWidth, height: innerHeight };
  });
  const { banner, logo, clock, plate, title, button, dots } = seen;
  if (seen.height <= 500 && (!news || seen.line)) {
    expect(banner, 'the banner of a phone on its side').toBeNull();
    return;
  }
  if (!banner || !logo) throw new Error('there is no banner');
  const hasRoom = seen.layout !== 'narrow';
  if (!plate || hasRoom) expect(Math.abs((logo.left + logo.right) / 2 - seen.width / 2), 'the logo in the middle').toBeLessThan(2);
  expect([plate !== null, clock !== null]).toEqual([news, cup && hasRoom]);
  if (clock) {
    expect(clock.right <= logo.left, 'the clock beside the logo').toBe(true);
    expect(await text(page, '#btn-banner-cup .lobby-cup-count')).toBe('12345 players signed up');
  }
  for (const [name, part, inside] of [['logo', logo, banner], ['clock', clock, banner], ['plate', plate, banner], ['title', title, plate], ['button', button, plate], ['dots', dots, plate]] as const) {
    if (!part || !inside) continue;
    expect(part.left >= inside.left - 1 && part.right <= inside.right + 1 && part.top >= inside.top - 1 && part.bottom <= inside.bottom + 1, `the ${name} is inside`).toBe(true);
  }
  if (plate) expect(plate.left >= logo.right || plate.right <= logo.left, 'the news beside the logo').toBe(true);
  if (button && dots) expect(button.right <= dots.left, 'the dots beside the button').toBe(true);
}

/** Each piece of news in turn, as the keyboard goes through them, and then the first one again. */
async function checkEveryPiece(page: Page): Promise<void> {
  const next = page.locator('#btn-lobby-news-next');
  for (let left = await next.locator('i').count(); left > 0; left -= 1) {
    await next.press('Enter');
    await checkBanner(page, true, true);
    const tall = await page.locator('.lobby-news-item.is-on button').evaluateAll((buttons) => buttons.flatMap((button) => {
      const { paddingTop, paddingBottom, lineHeight } = getComputedStyle(button);
      const lines = Math.round((button.clientHeight - Number.parseFloat(paddingTop) - Number.parseFloat(paddingBottom)) / Number.parseFloat(lineHeight));
      return lines > 2 ? [`${button.textContent}: ${lines} lines`] : [];
    }));
    expect(tall).toEqual([]);
  }
  await next.evaluate((button) => (button as HTMLElement).blur());
}

/** Buttons and tabs whose words do not fit in. */
async function cutWords(page: Page): Promise<string[]> {
  return page.locator('#lobby-screen button:visible').evaluateAll((buttons) =>
    buttons.filter((b) => b.scrollWidth > b.clientWidth + 1).map((b) => `${b.id || b.textContent}: ${b.scrollWidth} > ${b.clientWidth}`));
}

/** Boxes of visible elements matching `parts` that stick out of the viewport sideways. What is clipped away is there for a screen reader only. */
async function sidewaysOverflow(page: Page, parts: string): Promise<string[]> {
  return page.evaluate((selector) => {
    const width = window.innerWidth;
    const clipped = (node: Element | null): boolean => node !== null && (getComputedStyle(node).clipPath === 'inset(50%)' || clipped(node.parentElement));
    const found: string[] = [];
    if (document.documentElement.scrollWidth > width) found.push(`page is ${document.documentElement.scrollWidth}px wide`);
    for (const node of document.querySelectorAll<HTMLElement>(selector)) {
      const r = node.getBoundingClientRect();
      if (r.width === 0 || r.height === 0 || getComputedStyle(node).visibility === 'hidden' || clipped(node)) continue;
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

  async function open(size: SizeName, state: string, query = ''): Promise<{ e2e: E2EContext; page: Page; console: ConsoleCapture }> {
    const { width, height } = SIZES[size];
    const e2e = await newE2EContext(browser!, { viewport: { width, height }, network: network() });
    const { page, console } = await e2e.newPage(`lobby-${state}-${size}`);
    await page.goto(`${url}?state=${state}${query}`);
    for (let tries = 0; !(await page.evaluate(() => (window as unknown as { __lobbyHarness?: { ready: boolean } }).__lobbyHarness?.ready === true)); tries += 1) {
      if (tries >= 50) throw new Error(`harness not ready for state ${state}`);
      await e2e.advance(20);
    }
    if (REAL_FONTS) await waitForFonts(page);
    return { e2e, page, console };
  }

  /** Runs `check` on a page of its own and takes a screenshot; keeps what is needed to understand a failure. */
  async function look(name: string, size: SizeName, state: string, query: string, check: (page: Page) => Promise<void>): Promise<void> {
    const { e2e, page, console } = await open(size, state, query);
    try {
      await check(page);
      const path = join(SHOTS_DIR, `${name}.png`);
      await page.screenshot({ path, animations: 'disabled' });
      shots.push(path);
      assertNoUnexpectedConsole(console);
    } catch (e) {
      await saveFailureArtifacts(page, name, { console, error: e });
      throw e;
    } finally {
      await e2e.close();
    }
  }

  for (const size of SIZE_NAMES) {
    const { width, height, columns } = SIZES[size];
    for (const c of CASES) {
      it(`${c.state} at ${width}x${height} (${size})`, async (ctx) => {
        if (!available) ctx.skip();
        await look(`lobby-${c.state}-${size}`, size, c.state, `&full=1${c.query ?? ''}`, async (page) => {
          await c.check(page);
          expect(await text(page, '#lobby-you')).toBe('You are Guest-1314');
          expect(await text(page, '#lobby-connection')).toBe('Connected');
          expect(columnsOf(await partsOnScreen(page))).toEqual(columns);
          const many = c.query?.includes('online=150') === true;
          await checkNumber(page, many);
          if (columns.join(' ').includes('players')) await checkPlayers(page, many);
          else expect(await page.locator('.lobby-player-row').count()).toBe(0); // not on screen: not drawn
          await checkBanner(page, c.query?.includes('news=') === true, c.query?.includes('cup=1') === true);
          expect(await sidewaysOverflow(page, LOBBY_PARTS)).toEqual([]);
          expect(await overflowingHeaders(page)).toEqual([]);
          expect(await cutWords(page)).toEqual([]);
          expect(await smallLetters(page)).toEqual([]);
          expect(await onScreen(page, c.primary), `${c.primary} on screen without scrolling`).toBe(true);
          expect(await versionProblems(page), 'the version in the corner').toEqual([]);
        });
      });
    }

    it(`every tab and every part at ${width}x${height} (${size})`, async (ctx) => {
      if (!available) ctx.skip();
      await look(`lobby-tabs-${size}`, size, 'idle', '&full=1&news=2', async (page) => {
        const bars = (selector: string) => page.locator(`${selector}:visible [role="tab"]:visible`).evaluateAll((tabs) => tabs.map((tab) => tab.id));
        for (const tab of await bars('.lobby-tabs')) {
          await clickVisible(page.locator(`#${tab}`));
          const name = tab.replace('lobby-tab-', '');
          const side = await bars('.lobby-switch');
          for (const part of side.length > 0 ? side : [null]) {
            if (part) await clickVisible(page.locator(`#${part}`));
            const parts = await partsOnScreen(page);
            columnsOf(parts); // nothing lies on another part
            const names = parts.map((box) => box.name);
            if (name !== 'people') expect(names).toContain(name);
            if (part) expect(names).toContain(part.replace('lobby-tab-', ''));
            expect(await sidewaysOverflow(page, LOBBY_PARTS), `${tab} ${part}`).toEqual([]);
            expect(await cutWords(page), `${tab} ${part}`).toEqual([]);
            expect(await smallLetters(page)).toEqual([]);
            expect(await versionProblems(page), `${tab} ${part}: the version in the corner`).toEqual([]);
            await checkNumber(page, false);
          }
        }
        // The end of the list must be reachable.
        for (const tab of ['people', 'players']) if (await page.locator(`#lobby-tab-${tab}`).isVisible()) await clickVisible(page.locator(`#lobby-tab-${tab}`));
        await checkPlayers(page, false);
        await page.locator('#lobby-players').evaluate((list) => { list.scrollTop = list.scrollHeight; });
        expect(await onScreen(page, '#lobby-players .lobby-player-row:last-child')).toBe(true);
      });
    });
  }

  // Between a phone and a tablet (a foldable phone, a narrow window) the bar has the least room: the name in it stays whole.
  it('the bar in windows from 600 to 767 px wide', async (ctx) => {
    if (!available) ctx.skip();
    await look('lobby-bar-between', 'tablet', 'idle', '&full=1&online=150&news=1', async (page) => {
      for (const width of [767, 673, 600]) {
        await page.setViewportSize({ width, height: 960 });
        await checkNumber(page, true);
        expect(await onScreen(page, '#btn-lobby-board .ico'), `${width}: the picture on the way to the leaderboard`).toBe(true);
        expect(await page.locator('#lobby-you').evaluate((name) => name.scrollWidth <= name.clientWidth), `${width}: the whole name`).toBe(true);
        expect(await sidewaysOverflow(page, LOBBY_PARTS), String(width)).toEqual([]);
        expect(await cutWords(page), String(width)).toEqual([]);
      }
    });
  });

  // The owner, 24 Dec 2026: the lobby's chat "a bit taller", "about 50px". Where it has a place of its own it has 50 px
  // more (162 and 252-294 px before), and Play Online still lies whole in the open tab, also while searching.
  const CHAT_AT_LEAST: ReadonlyArray<readonly [SizeName, number]> = [['app', 210], ['middle', 300]];
  for (const [size, least] of CHAT_AT_LEAST) {
    it(`the chat at ${SIZES[size].width}x${SIZES[size].height} (${size}): at least ${least} px high, and Play Online whole, idle and searching`, async (ctx) => {
      if (!available) ctx.skip();
      for (const state of ['idle', 'searching']) {
        await look(`lobby-chat-${state}-${size}`, size, state, '&full=1', async (page) => {
          const box = (selector: string) => page.locator(selector).evaluate((el) => {
            const r = el.getBoundingClientRect();
            return { top: r.top, bottom: r.bottom, height: r.height };
          });
          const [chat, tab, play] = [await box('#lobby-section-chat'), await box('.lobby-pages'), await box('#btn-lobby-play')];
          expect(chat.height, `${state}: the chat's height`).toBeGreaterThanOrEqual(least);
          expect(play.top >= tab.top && play.bottom <= tab.bottom, `${state}: Play Online lies whole in the open tab`).toBe(true);
        });
      }
    });
  }

  // N20.10: a ranked search in placement that has found nobody offers a placement game against Willow, beside the
  // search. At every size its button and Cancel are whole and on screen, and nothing sticks out sideways.
  for (const size of SIZE_NAMES) {
    const { width, height } = SIZES[size];
    it(`the placement offer at ${width}x${height} (${size})`, async (ctx) => {
      if (!available) ctx.skip();
      await look(`lobby-placement-${size}`, size, 'searching', '&full=1&ranked=1&placement=1', async (page) => {
        expect(await text(page, '#btn-lobby-placement')).toBe('Play Willow as placement game 5/10');
        for (const button of ['#btn-lobby-placement', '#btn-lobby-cancel']) expect(await onScreen(page, button), button).toBe(true);
        expect(await sidewaysOverflow(page, LOBBY_PARTS)).toEqual([]);
        expect(await cutWords(page)).toEqual([]);
        expect(await smallLetters(page)).toEqual([]);
      });
    });
  }

  it('the placement offer asks first, then opens the game in the lobby\'s place; back in the lobby the count is said', async (ctx) => {
    if (!available) ctx.skip();
    const shot = async (page: Page, name: string) => {
      const path = join(SHOTS_DIR, `${name}.png`);
      await page.screenshot({ path, animations: 'disabled' });
      shots.push(path);
    };
    for (const [name, size, state, query, check] of [
      ['lobby-placement-ask', 'app', 'searching', '&ranked=1&placement=1', async (e2e: E2EContext, page: Page) => {
        await clickVisible(page.locator('#btn-lobby-placement'));
        expect(await page.locator('#lobby-placement-dialog').isVisible()).toBe(true);
        expect(await text(page, '#lobby-placement-dialog-title')).toBe('Play placement game 5 of 10 against Willow?');
        expect(await text(page, '#lobby-placement-dialog-text')).toBe("Your search ends. Play it to the end: a game you leave or concede doesn't count.");
        await shot(page, 'lobby-placement-ask-app');
        await clickVisible(page.locator('#btn-lobby-placement-dialog-cancel'));
        expect(await page.locator('#lobby-placement-dialog').count()).toBe(0);
        expect((await harnessView(page)).calls).toEqual(['setWillow:false']);
        await clickVisible(page.locator('#btn-lobby-placement'));
        await clickVisible(page.locator('#btn-lobby-placement-dialog-confirm'));
        await e2e.advance(10);
        const h = await harnessView(page);
        expect(h.calls).toEqual(['setWillow:false', 'placement start', 'leaveWith']);
        expect(h.routes).toEqual([{ route: { name: 'placement' }, replace: true }]);
      }],
      ['lobby-placement-counted', 'phone', 'idle', '&placement=1&counted=1', async (_e2e: E2EContext, page: Page) => {
        expect(await text(page, '#lobby-placement-counted')).toBe('Placement game 5 of 10 counted.');
        expect(await onScreen(page, '#lobby-placement-counted')).toBe(true);
        expect(await sidewaysOverflow(page, LOBBY_PARTS)).toEqual([]);
        await shot(page, 'lobby-placement-counted-phone');
      }],
    ] as const) {
      const { e2e, page, console } = await open(size, state, query);
      try {
        await check(e2e, page);
        assertNoUnexpectedConsole(console);
      } catch (e) {
        await saveFailureArtifacts(page, name, { console, error: e });
        throw e;
      } finally {
        await e2e.close();
      }
    }
  });

  for (const size of BANNER_SIZES) {
    it(`the match-found banner over Willow at ${SIZES[size].width}x${SIZES[size].height}`, async (ctx) => {
      if (!available) ctx.skip();
      await look(`banner-willow-${size}`, size, 'banner', '', async (page) => {
        expect(await page.locator('.ancient-select-card').count()).toBeGreaterThan(0); // the Willow game underneath
        expect(await text(page, '#match-found-text')).toBe('Opponent found: Guest-2042 — joining in 10 s');
        expect(await sidewaysOverflow(page, BANNER_PARTS)).toEqual([]);
        expect(await onScreen(page, '#btn-match-found-join')).toBe(true);
      });
    });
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
      ['idle: Play Willow', async (_e2e, page) => {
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
        expect(await text(page, '#btn-lobby-play')).toBe('Play Online');
        expect(await page.locator('#btn-lobby-play').isEnabled()).toBe(true);
      }],
      ['idle: a press on the dots brings the next news, its button opens the place', async (e2e, page) => {
        expect(await text(page, '.lobby-news-item.is-on .lobby-news-title')).toBe('The cup begins at noon');
        await page.mouse.move(0, 0);
        await e2e.advance(8_000); // its turn is over
        expect(await text(page, '.lobby-news-item.is-on .lobby-news-title')).toMatch(/^A title of forty/);
        await clickVisible(page.locator('.lobby-news-item.is-on button'));
        expect((await harnessView(page)).routes).toEqual([{ route: { name: 'leaderboard' }, replace: false }]);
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
      const { e2e, page, console } = await open('app', state, '&news=2');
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
