import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Browser, Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { DEVICE_ACHIEVEMENTS_KEY } from '../../../src/net/achievementRecord.ts';
import type { AppUpdate } from '../../../src/net/version.ts';
import { saveFailureArtifacts } from '../lib/artifacts.ts';
import { launchChrome, newE2EContext } from '../lib/browser.ts';
import { assertNoUnexpectedConsole } from '../lib/console.ts';
import { liesOver } from '../lib/liesOver.ts';
import { TEST_RESULTS_DIR } from '../lib/paths.ts';

/**
 * How the installed app's update bar (src/ui/UpdateBar.ts) stands on the start screen and in the lobby, with the app's
 * side played here (electron/preload.cjs). In every size of the app's window, with the longest version and name and the
 * largest number of players: the whole bar is in sight, its twenty blocks are whole pixels, nothing of it lies on
 * anything else or on itself, and the lobby moves once, when it comes, and not again when it is ready. When it counts
 * and when it waits: test/screens/update-bar.test.ts. Screenshots as in lobby.e2e.test.ts.
 *
 *   E2E_PORT=5300 nice -n 19 npx vitest run --config test/e2e/lib/vitest.e2e.config.ts test/e2e/lobby/update-bar
 */
const SHOTS_DIR = process.env.LOBBY_SHOTS_DIR || join(TEST_RESULTS_DIR, 'lobby');
/**
 * The page in the app's window: the smallest one on Windows and on a Mac (electron/main.cjs), as it opens, and larger
 * ones; 860 and 1560 px are where the bar changes its place (styles/updateBar.css).
 */
const SIZES = [[944, 561], [960, 572], [1280, 720], [1280, 859], [1280, 860], [1440, 872], [1559, 900], [1560, 900], [1920, 1052], [2560, 1412]] as const;
const VERSION = '1.12.10';
const LOADING: AppUpdate = { state: 'loading', percent: 100, version: VERSION };
const READY: AppUpdate = { state: 'ready', version: VERSION };
const BOX = '.update-box:not([hidden])';

/** The app around the page. `says` is a change of its update. */
function playApp(): void {
  const hearers: Array<(update: unknown) => void> = [];
  let now: unknown = { state: 'none' };
  Object.assign(window, {
    electronAPI: { update: { state: async () => now, onChange: (hear: (update: unknown) => void) => hearers.push(hear), look: async () => now, restart: async () => true } },
    appSays(next: unknown) {
      now = next;
      for (const hear of hearers) hear(next);
    },
  });
}
const says = (page: Page, update: AppUpdate) => page.evaluate((next) => (window as unknown as { appSays(update: unknown): void }).appSays(next), update);

/** What is wrong with the bar itself; and its words, how many blocks it has, the buttons, and the height of the lobby's own bar. */
const look = (page: Page) => page.evaluate((selector) => {
  const [box, ...more] = [...document.querySelectorAll<HTMLElement>(selector)];
  const lobbyBar = document.querySelector('.lobby-navbar')?.getBoundingClientRect().height ?? null;
  if (!box) return { words: null, blocks: 0, buttons: [] as string[], lobbyBar, wrong: [] as string[] };
  const wrong: string[] = more.length > 0 ? ['two bars'] : [];
  const seen = (el: Element) => el.getClientRects().length > 0;
  const at = box.getBoundingClientRect();
  if (at.left < 0 || at.top < 0 || at.right > innerWidth || at.bottom > innerHeight) wrong.push('it is not whole in the window');
  // On the largest screens the whole lobby is drawn larger, its pixels too (styles/lobby.css).
  const zoom = Number(getComputedStyle(document.querySelector('.lobby-screen') ?? document.body).zoom);
  const blocks = [...box.querySelectorAll('.update-blocks > i')].filter(seen).map((block) => block.getBoundingClientRect().width / zoom);
  for (const width of blocks) if (width < 8 || Math.abs(width - Math.round(width)) > 0.05) wrong.push(`a block of ${width} px`);
  const words = [...box.querySelectorAll<HTMLElement>('p > span, .update-percent, .update-blocks, button')].filter((el) => seen(el) && (el.matches('.update-blocks') || el.textContent !== ''));
  const inside = (r: DOMRect, b: DOMRect) => r.left >= b.left - 0.6 && r.right <= b.right + 0.6 && r.top >= b.top - 0.6 && r.bottom <= b.bottom + 0.6;
  const meet = (r: DOMRect, q: DOMRect) => r.left < q.right - 0.6 && q.left < r.right - 0.6 && r.top < q.bottom - 0.6 && q.top < r.bottom - 0.6;
  for (const [i, el] of words.entries()) {
    const r = el.getBoundingClientRect();
    if (!inside(r, at)) wrong.push(`"${el.textContent}" sticks out`);
    for (const other of words.slice(i + 1)) if (meet(r, other.getBoundingClientRect())) wrong.push(`"${el.textContent}" and "${other.textContent}" lie on each other`);
  }
  return {
    words: box.querySelector('.update-line')!.textContent!.trim(), blocks: blocks.length,
    buttons: [...box.querySelectorAll('button')].filter(seen).map((button) => button.textContent!), lobbyBar, wrong,
  };
}, BOX);

describe('the update bar', () => {
  let browser: Browser | null = null;
  let base = '';
  let available = false;

  beforeAll(async () => {
    base = inject('e2eBaseURL');
    const res = await fetch(new URL('test/e2e/lobby/index.html', base)).catch(() => null);
    available = res !== null && res.ok && (await res.text()).includes('harness.ts');
    if (!available) return;
    mkdirSync(SHOTS_DIR, { recursive: true });
    browser = await launchChrome();
  });
  afterAll(async () => { await browser?.close(); });

  /** Every size on one page, which `there` waits for and fills with what can be longest on it. */
  async function everySize(name: string, url: string, there: (page: Page) => Promise<void>, check: (page: Page, size: string) => Promise<void>): Promise<void> {
    const e2e = await newE2EContext(browser!, { viewport: { width: 1440, height: 872 } });
    await e2e.context.addInitScript(playApp);
    const { page, console } = await e2e.newPage(name);
    try {
      await page.goto(new URL(url, base).href);
      for (let tries = 0; tries < 50 && !(await page.locator('.update-bar').count()); tries += 1) await e2e.advance(20);
      await there(page);
      for (const [width, height] of SIZES) {
        await page.setViewportSize({ width, height });
        await page.screenshot(); // the first picture after that is drawn for the old size in part
        await check(page, `${width}x${height}`);
        await says(page, { state: 'none' });
      }
      assertNoUnexpectedConsole(console);
    } catch (e) {
      await saveFailureArtifacts(page, name, { console, error: e });
      throw e;
    } finally {
      await e2e.close();
    }
  }
  const shot = (page: Page, name: string) => page.screenshot({ path: join(SHOTS_DIR, `${name}.png`), animations: 'disabled' });

  it('on the start screen: over nothing, neither the line about Willow nor what she has just learned, at its foot', async (ctx) => {
    if (!available) ctx.skip();
    await everySize('update-start', '', async (page) => {
      await page.evaluate(([key, record]) => localStorage.setItem(key, record), [DEVICE_ACHIEVEMENTS_KEY, JSON.stringify({ willow: 456, willowGames: 1234 })] as const);
      await page.reload();
      await page.waitForSelector('#start-willow');
      await page.addScriptTag({ type: 'module', content: `
        import { mountWillowNotice } from '${new URL('src/ui/WillowNotice.ts', base).pathname}';
        mountWillowNotice((hear) => { hear({ phase: 'learned', learned: 12, total: 1039 }); return () => {}; });` });
      await page.waitForSelector('#willow-notice p');
    }, async (page, size) => {
      expect((await look(page)).words, size).toBeNull();
      for (const [state, update, words, blocks, buttons] of [
        ['loading', LOADING, `Updating Scape to ${VERSION} 100%`, 20, []],
        ['ready', READY, `Scape ${VERSION} is ready. It restarts in 10 seconds.`, 20, ['Restart now', 'Later']],
        ['misplaced', { state: 'misplaced' }, "Scape can't update itself from here. Move it to your Applications folder.", 0, []],
      ] as const) {
        await says(page, update);
        expect(await look(page), `${size} ${state}`).toEqual({ words, blocks, buttons, lobbyBar: null, wrong: [] });
        expect(await liesOver(page, BOX), `${size} ${state}`).toEqual([]);
        await shot(page, `update-start-${size}-${state}`);
      }
    });
  });

  it('in the lobby: over nothing and beside or below the rest of its bar, which grows once', async (ctx) => {
    if (!available) ctx.skip();
    await everySize('update-lobby', 'test/e2e/lobby/index.html?state=idle&full=1&online=150&news=2&cup=1', async (page) => {
      await page.waitForSelector('#lobby-you-name');
      await page.evaluate(() => { document.querySelector('#lobby-you-name')!.textContent = 'A_very_long_name'; });
    }, async (page, size) => {
      const none = await look(page);
      expect([none.words, none.lobbyBar! > 0], size).toEqual([null, true]);
      const heights: Array<number | null> = [];
      for (const [state, update, words, buttons] of [
        ['begins', { ...LOADING, percent: 0 }, `Updating Scape to ${VERSION} 0%`, []],
        ['loading', LOADING, `Updating Scape to ${VERSION} 100%`, []],
        ['ready', READY, `Scape ${VERSION} is ready. It restarts in 10 seconds.`, ['Restart now', 'Later']],
      ] as const) {
        await says(page, update as AppUpdate);
        const { lobbyBar, ...bar } = await look(page);
        heights.push(lobbyBar);
        expect(bar, `${size} ${state}`).toEqual({ words, blocks: 20, buttons, wrong: [] });
        expect(await liesOver(page, BOX), `${size} ${state}`).toEqual([]);
        expect(await page.locator('.lobby-navbar').evaluate((nav) => nav.scrollWidth <= nav.clientWidth), `${size} ${state}: the lobby's bar is no wider than the window`).toBe(true);
        await shot(page, `update-lobby-${size}-${state}`);
      }
      expect(new Set(heights).size, `${size}: ${none.lobbyBar} px, then ${heights.join(', ')}`).toBe(1);
      await says(page, { state: 'misplaced' });
      expect(await look(page), size).toMatchObject({ words: null, lobbyBar: none.lobbyBar });
    });
  });
});
