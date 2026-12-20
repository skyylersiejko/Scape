import type { Browser, Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { saveFailureArtifacts } from '../lib/artifacts.ts';
import { launchChrome, newE2EContext } from '../lib/browser.ts';
import { assertNoUnexpectedConsole } from '../lib/console.ts';
import { clickVisible } from '../lib/input.ts';

/**
 * Online mode in Chrome (seam smoke): main.ts has no route to it yet, so the
 * page builds it itself from the dev server's modules. Two screens, one per
 * seat, each boxed so its overlays stay inside it, over a loopback pair of
 * online controllers sharing one action log (test/match/local/fakes.ts).
 * Bob's display name on Alice's screen is hostile markup that must stay text.
 */
const HOSTILE = '<img src=x onerror=alert(1)>';

interface SeamWindow {
  __seam: { log(): Array<[string, string]>; turn(): string; early(): Promise<void>; hand(uid: string): string[] };
}

describe('online mode in Chrome', () => {
  let browser: Browser;
  beforeAll(async () => {
    browser = await launchChrome();
  });
  afterAll(async () => {
    await browser?.close();
  });

  it('two seats over one log: picks, the turn player\'s early timeouts, a landscape, both boards in step', async () => {
    const url = inject('e2eBaseURL');
    const ctx = await newE2EContext(browser, { determinism: { seed: 'seam-online' } });
    const { page, console: capture } = await ctx.newPage('seam-online');
    const dialogs: string[] = [];
    page.on('dialog', (d) => { dialogs.push(d.message()); void d.dismiss(); });
    try {
      await page.goto(url);
      const base = new URL(url).pathname;
      // A module script, so the page imports the dev server's modules itself (an
      // import() inside page.evaluate would be rewritten by the test runner).
      await page.addScriptTag({ type: 'module', content: `
        import { BotGameScreen } from '${base}src/screens/BotGameScreen.ts';
        import * as fakes from '${base}test/match/local/fakes.ts';
        import * as engine from '${base}src/game/engine.ts';
        document.body.innerHTML = '';
        const pair = new fakes.LoopbackPair(
          engine.createInitialGameState('match1', 'alice', 'bob', 100, 100, { seed: fakes.SEED, now: Date.now() }),
        );
        const names = { alice: ${JSON.stringify(HOSTILE)}, bob: 'Alice' };
        for (const uid of ['alice', 'bob']) {
          const seat = document.createElement('div');
          seat.id = 'seat-' + uid;
          // A transform makes the box the containing block of the screen's fixed overlays.
          seat.style.cssText = 'display:inline-block;vertical-align:top;position:relative;transform:translateZ(0);'
            + 'width:720px;height:900px;overflow:hidden';
          const screen = new BotGameScreen(() => {}, {
            controller: pair.controllers[uid], opponentName: names[uid],
          });
          seat.appendChild(screen.getElement());
          document.body.appendChild(seat);
        }
        window.__seam = {
          log: () => pair.log.map((m) => [m.by, m.action.t]),
          turn: () => pair.state.currentTurn,
          // The turn player's timeouts of the replenish and the draw step: claimed on the controller's side.
          early: async () => {
            for (let i = 0; i < 2; i++) await pair.controllers[pair.state.currentTurn].act({ t: 'claimTimeout' });
          },
          hand: (uid) => engine.getPlayerState(pair.state, uid).hand.map((c) => c.id),
        };
      ` });
      for (let waited = 0; !(await page.evaluate(() => !!(window as unknown as Partial<SeamWindow>).__seam)); waited += 50) {
        if (waited > 30_000) throw new Error('the seam page did not load its modules');
        await new Promise((r) => setTimeout(r, 50));
      }
      const log = () => page.evaluate(() => (window as unknown as SeamWindow).__seam.log());
      const hand = (uid: string) => page.evaluate((u) => (window as unknown as SeamWindow).__seam.hand(u), uid);
      const seat = (uid: string, sel: string) => page.locator(`#seat-${uid} ${sel}`);

      await clickVisible(seat('alice', '.ancient-select-card[data-id="nest_of_swarm"]'));
      await ctx.advance(50);
      expect(await seat('alice', '.ancient-selection-subtitle').textContent()).toContain('Waiting for');
      await clickVisible(seat('bob', '.ancient-select-card[data-id="misty_isle"]'));
      await ctx.advance(50);
      expect(await page.locator('.ancient-selection-screen').count()).toBe(0);

      const turn = await page.evaluate(() => (window as unknown as SeamWindow).__seam.turn());
      const idle = turn === 'alice' ? 'bob' : 'alice';
      expect(await seat(turn, '.center-turn-label.turn-yours').count()).toBe(1);
      expect(await seat(idle, '.center-turn-label.turn-bot').count()).toBe(1);

      await page.evaluate(() => (window as unknown as SeamWindow).__seam.early());
      expect(await log()).toEqual([
        ['alice', 'selectAncient'], ['bob', 'selectAncient'], [turn, 'claimTimeout'], [turn, 'claimTimeout'],
      ]);
      // The turn popup (it closes itself after 3 s) must not cover the hand.
      await ctx.advance(3_500);

      // The turn player plays a landscape by clicking it in their hand.
      const land = seat(turn, '#hand-cards .hand-card[data-def="landscape"]').first();
      const landId = await land.getAttribute('data-id');
      await clickVisible(land);
      await ctx.advance(50);
      expect((await log()).at(-1)).toEqual([turn, 'playCard']);
      expect(await seat(turn, `#my-landscapes .card[data-id="${landId}"]`).count()).toBe(1);
      expect(await seat(idle, `#opp-landscapes .card[data-id="${landId}"]`).count()).toBe(1);

      // Each seat shows its own hand.
      for (const uid of ['alice', 'bob']) {
        const shown = await seat(uid, '#hand-cards .hand-card').evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.id!));
        expect(shown.sort()).toEqual((await hand(uid)).sort());
      }

      // The hostile name is text on Alice's screen, and nothing ran.
      expect(await seat('alice', '.wp-label-opp').textContent()).toBe(HOSTILE);
      expect(await page.locator('img[src="x"]').count()).toBe(0);
      expect(dialogs).toEqual([]);
      assertNoUnexpectedConsole(capture);
    } catch (e) {
      await saveFailureArtifacts(page as Page, 'seam-online', { console: capture, error: e });
      throw e;
    } finally {
      await ctx.close();
    }
  });
});
