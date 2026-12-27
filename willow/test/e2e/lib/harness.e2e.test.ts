import type { Browser, Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { saveFailureArtifacts } from './artifacts.ts';
import { launchChrome, newE2EContext, type E2EContext } from './browser.ts';
import { DEFAULT_CLOCK_START } from './clock.ts';
import { assertNoUnexpectedConsole } from './console.ts';

/**
 * The harness itself, the way a multiplayer suite uses it: one browser, two
 * isolated contexts (two players) on the same server. Proves what the README
 * promises them: separate storage, separate paused clocks, separate seeded
 * randomness, and a clean console on the game's start screen.
 */
describe('two players on one server', () => {
  let browser: Browser;
  beforeAll(async () => {
    browser = await launchChrome();
  });
  afterAll(async () => {
    await browser?.close();
  });

  /** Advance until the start screen's Start button is there (the app renders on load). */
  async function startScreen(ctx: E2EContext, page: Page): Promise<void> {
    for (let waited = 0; (await page.locator('#btn-play').count()) === 0; waited += 100) {
      if (waited >= 10_000) throw new Error('no start screen after 10 s of virtual time');
      await ctx.advance(100);
    }
  }

  it('keeps storage, clocks and random streams apart', async () => {
    const url = inject('e2eBaseURL');
    const bobStart = DEFAULT_CLOCK_START + 60_000;
    const alice = await newE2EContext(browser, { determinism: { seed: 'harness-alice' } });
    const bob = await newE2EContext(browser, { determinism: { seed: 'harness-bob' }, clock: { start: bobStart } });
    const a = await alice.newPage('alice');
    const b = await bob.newPage('bob');
    try {
      await Promise.all([a.page.goto(url), b.page.goto(url)]);
      await startScreen(alice, a.page);
      await startScreen(bob, b.page);

      // Storage: what one player saves, the other does not see.
      await a.page.evaluate(() => localStorage.setItem('e2e-harness', 'alice'));
      expect(await a.page.evaluate(() => localStorage.getItem('e2e-harness'))).toBe('alice');
      expect(await b.page.evaluate(() => localStorage.getItem('e2e-harness'))).toBeNull();

      // Clocks: paused, each moved only by its own advance().
      const aliceNow = await a.page.evaluate(() => Date.now());
      const bobNow = await b.page.evaluate(() => Date.now());
      expect(aliceNow).toBeGreaterThanOrEqual(DEFAULT_CLOCK_START);
      expect(bobNow).toBeGreaterThanOrEqual(bobStart);
      await alice.advance(1_000);
      expect(await a.page.evaluate(() => Date.now())).toBe(aliceNow + 1_000);
      expect(await b.page.evaluate(() => Date.now())).toBe(bobNow);

      // Randomness: seeded per context.
      const info = (p: Page) => p.evaluate(() => (window as unknown as { __e2eDeterminism?: { seed: string } }).__e2eDeterminism?.seed);
      expect(await info(a.page)).toBe('harness-alice');
      expect(await info(b.page)).toBe('harness-bob');
      const draw = (p: Page) => p.evaluate(() => [crypto.randomUUID(), crypto.randomUUID()]);
      const [aliceIds, bobIds] = [await draw(a.page), await draw(b.page)];
      expect(aliceIds[0]).not.toBe(aliceIds[1]);
      expect(aliceIds).not.toEqual(bobIds);

      assertNoUnexpectedConsole([a.console, b.console]);
    } catch (e) {
      await saveFailureArtifacts(a.page, 'harness-alice', { console: a.console, error: e });
      await saveFailureArtifacts(b.page, 'harness-bob', { console: b.console, error: e });
      throw e;
    } finally {
      await alice.close();
      await bob.close();
    }
  });

  it('replays the same values for the same seed in a new context', async () => {
    const url = inject('e2eBaseURL');
    const firstDraws = async (): Promise<unknown[]> => {
      const ctx = await newE2EContext(browser, { determinism: { seed: 'harness-replay' } });
      try {
        const { page } = await ctx.newPage('replay');
        await page.goto(url);
        // Fresh streams: count what the app consumed, then draw.
        return await page.evaluate(() => {
          const w = window as unknown as { __e2eDeterminism: { calls: Record<string, number> } };
          return [{ ...w.__e2eDeterminism.calls }, Math.random(), Array.from(crypto.getRandomValues(new Uint32Array(2))), crypto.randomUUID()];
        });
      } finally {
        await ctx.close();
      }
    };
    expect(await firstDraws()).toEqual(await firstDraws());
  });
});
