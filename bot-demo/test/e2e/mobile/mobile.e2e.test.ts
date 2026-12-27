import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Browser, BrowserContext, Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { launchChrome } from '../lib/browser.ts';
import { advance } from '../lib/clock.ts';
import { assertNoUnexpectedConsole } from '../lib/console.ts';
import { DESKTOPS, DEVICES, SHOTS_DIR, look, openDevice, type Device, type DevicePage } from './devices.ts';

/**
 * Phones and tablets, offline (scenario E12 of PLAN §7.4; retention §6): the start screen, the
 * Ancient picker and the board against Willow, and the board's dialogs in set positions from the
 * harness page (harness.ts: a local game, or an online one on a stand-in controller), on six
 * emulated devices. Each screen is checked (devices.ts: no sideways scrolling, 44 px controls,
 * 16 px inputs, 11 px text, no console error) and photographed to test-results/mobile/. Then the
 * flows: touch and hold a landscape, Sacrifice, WP +1; Use Ancient from the sheet; the rotate hint.
 * And on the desktop sizes: End Turn never where Pass Priority stands; with a finger, and in small windows with a mouse,
 * the action bar lies on none of the player's cards once the field is at its foot.
 *
 * The online screens (lobby, match, profile, friends, ...) are in online.e2e.test.ts. No network
 * but the dev server; the page clock is paused, so the game moves only when a test advances it.
 * From bot-demo/ (the dev server serves the harness page):
 *   E2E_PORT=5730 nice -n 19 npx vitest run --config test/e2e/lib/vitest.e2e.config.ts test/e2e/mobile/mobile.e2e.test.ts
 *
 * MOBILE_SHOTS_DIR   where the pictures go (default test-results/mobile/)
 */

/** Board views of the harness (harness.ts), each photographed as `board-<view>`. */
type View = 'board' | 'rituals' | 'discard' | 'win' | 'online-board' | 'online-window' | 'attackers' | 'blocks' | 'online-picker' | 'nocontest';

const PHONE_UPRIGHT = (d: Device) => d.width <= 600 && d.height > d.width;

describe('mobile (E12): the screens without a server', () => {
  const base = inject('e2eBaseURL');
  const harnessUrl = new URL('test/e2e/mobile/index.html', base).href;
  let browser: Browser;

  beforeAll(async () => {
    browser = await launchChrome();
  });
  afterAll(async () => {
    await browser?.close();
  });

  async function harness(d: DevicePage, view: View, query = ''): Promise<Page> {
    await d.page.goto(`${harnessUrl}?view=${view}${query}`);
    await d.page.waitForFunction(() => (window as unknown as { __mobileHarness?: { ready: boolean } }).__mobileHarness?.ready === true);
    return d.page;
  }

  const harnessCall = <T>(page: Page, what: 'wp' | 'ancient' | 'acts') =>
    page.evaluate((fn) => (window as unknown as { __mobileHarness: Record<string, () => unknown> }).__mobileHarness[fn](), what) as Promise<T>;

  /** Touch and hold the middle of `selector` (a real touch, through the browser's input), then lift. */
  async function hold(context: BrowserContext, page: Page, selector: string): Promise<void> {
    const box = await page.locator(selector).first().boundingBox();
    expect(box, `${selector} to hold`).not.toBeNull();
    const x = box!.x + box!.width / 2;
    const y = box!.y + box!.height / 2;
    const cdp = await context.newCDPSession(page);
    try {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
      await advance(context, 500);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    } finally {
      await cdp.detach().catch(() => {});
    }
    // The sheet ignores presses in its first 350 ms (the second tap of a double tap).
    await advance(context, 400);
  }

  // Chrome counts two taps on one spot within about 0.4 s as a double tap, and the board takes the
  // second of those for a slip (GameScreen.guardDoubleClick). A player looks before the next tap.
  let lastTap = 0;
  async function tap(page: Page, selector: string): Promise<void> {
    await page.waitForTimeout(Math.max(0, lastTap + 500 - Date.now()));
    const box = await page.locator(selector).first().boundingBox();
    expect(box, `${selector} to tap`).not.toBeNull();
    await page.touchscreen.tap(box!.x + box!.width / 2, box!.y + box!.height / 2);
    lastTap = Date.now();
  }

  /**
   * "Play anyway" on a phone held upright, so that the board can be looked at under the hint. The
   * choice holds for the tab's session, so after the first time there is no hint to answer.
   */
  async function playAnyway(device: Device, page: Page): Promise<void> {
    if (!PHONE_UPRIGHT(device) || !(await page.locator('.rotate-hint').isVisible())) return;
    await tap(page, '#btn-rotate-anyway');
    expect(await page.locator('.rotate-hint').isVisible()).toBe(false);
  }

  for (const device of DEVICES) {
    it(`every screen on ${device.name}`, async () => {
      const d = await openDevice(browser, device, { pausedClock: true });
      const { page, context } = d;
      try {
        expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches), 'a touch screen').toBe(true);

        // The start screen, the picker, the board against Willow (the app's own routes).
        await page.goto(base);
        await page.waitForSelector('#btn-play');
        await look(page, 'start', device);
        await page.goto(`${base}#/willow`);
        await page.waitForSelector('.ancient-select-card');
        expect(await page.textContent('.ancient-selection-subtitle')).toMatch(/^Touch and hold your Ancient/);
        await look(page, 'willow-picker', device);
        await tap(page, '.ancient-select-card[data-id="nest_of_swarm"]');
        await advance(context, 50); // Willow chooses hers with her timer
        await page.waitForSelector('.game-info-bar');
        // A phone held upright: the hint first, and its look; then the board under it.
        expect(await page.locator('.rotate-hint').isVisible(), 'the rotate hint').toBe(PHONE_UPRIGHT(device));
        await look(page, 'willow-board', device);
        await playAnyway(device, page);
        if (PHONE_UPRIGHT(device)) await look(page, 'willow-board-anyway', device);

        // The board in set positions, and its dialogs.
        await harness(d, 'board');
        await playAnyway(device, page);
        await look(page, 'board', device);
        // The piles: a tap on the deck says what it holds, for two seconds. The field at its foot, where the
        // action bar lies on none of it.
        await page.evaluate(() => {
          const field = document.querySelector('.game-area')!;
          field.scrollTop = field.scrollHeight;
        });
        await tap(page, '#my-deck');
        const told = page.locator('#my-deck > .pile-tip');
        expect(await told.isVisible(), "the deck's tip").toBe(true);
        expect(await told.innerText()).toMatch(/^Your deck: \d+ cards? left$/);
        await look(page, 'board-deck-told', device);
        await advance(context, 2100);
        expect(await told.isVisible(), "the deck's tip, two seconds on").toBe(false);
        await hold(context, page, '.player-area .ancient-col .card');
        await page.waitForSelector('#card-sheet');
        await look(page, 'board-sheet-ancient', device);
        await tap(page, '#card-sheet .card-sheet-item[data-item="details"]');
        await page.waitForSelector('.card-sheet-desc');
        await look(page, 'board-sheet-details', device);
        await tap(page, '#btn-sheet-close');
        await tap(page, '#btn-settings');
        await page.waitForSelector('#settings-overlay');
        await look(page, 'board-settings', device);
        await tap(page, '#btn-settings-pause');
        await page.waitForSelector('#pause-overlay');
        await look(page, 'board-paused', device);
        await tap(page, '#btn-pause-resume');
        // The rule book: on the small board the book button in the top bar opens it over the whole screen, on the
        // wide one its tab at the left of the play area.
        await tap(page, (await page.locator('#btn-rules').count()) > 0 ? '#btn-rules' : '#btn-rules-tab');
        await page.waitForSelector('#rules-panel:not([hidden])');
        await look(page, 'board-rules', device);
        await tap(page, '#btn-rules-close');
        expect(await page.locator('#rules-panel').isVisible(), 'the rules, closed').toBe(false);

        await harness(d, 'board', '&ancient=smoldering_volcano');
        await playAnyway(device, page);
        await hold(context, page, '.player-area .ancient-col .card');
        await tap(page, '#card-sheet .card-sheet-item[data-item="use-ancient"]');
        await page.waitForSelector('.overlay .dialog-title >> text=Smoldering Volcano');
        await look(page, 'board-volcano', device);

        await harness(d, 'board', '&ancient=cavern_of_the_see');
        await playAnyway(device, page);
        await hold(context, page, '.player-area .ancient-col .card');
        await tap(page, '#card-sheet .card-sheet-item[data-item="use-ancient"]');
        await page.waitForSelector('#game-question');
        await look(page, 'board-question', device);
        await tap(page, '#btn-question-confirm');
        await page.waitForSelector('#cavern-overlay');
        await look(page, 'board-cavern', device);

        // The rituals' forms: lists, boxes, and what is said about the price.
        await harness(d, 'rituals');
        await playAnyway(device, page);
        for (const ritual of ['cultivate', 'study', 'evolve']) {
          await tap(page, '#btn-rituals');
          await tap(page, `#btn-ritual-${ritual}`);
          await tap(page, `#btn-${ritual}-confirm`);
          if (ritual !== 'evolve') {
            await page.waitForSelector(`#${ritual}-overlay [role="alert"]`);
            await look(page, `board-${ritual}`, device);
            await tap(page, `#btn-${ritual}-cancel`);
            await tap(page, '#btn-close-ritual-modal');
          }
        }

        // The yard: what can be cast from it, and what is given up for one of its cards.
        await harness(d, 'rituals');
        await playAnyway(device, page);
        // Held upright, the buttons lie over the pile until the board is scrolled to its end.
        await page.locator('.game-area').evaluate(el => { el.scrollTop = el.scrollHeight; });
        await tap(page, '#btn-my-yard');
        await page.waitForSelector('.graveyard-grid');
        await look(page, 'board-yard', device);
        await tap(page, '.graveyard-grid > .card.can-play > .yard-press');
        await page.waitForSelector('#yard-aim-overlay, #yard-cast-overlay');
        if (await page.locator('#yard-aim-overlay').count()) await tap(page, '#yard-aim-overlay .btn-target');
        await page.waitForSelector('#yard-cast-overlay');
        await look(page, 'board-yard-price', device);
        await tap(page, '#btn-yard-cast-cancel');
        await tap(page, '#btn-close-yard');

        await harness(d, 'discard');
        await playAnyway(device, page);
        await advance(context, 500);
        await page.waitForSelector('#discard-overlay');
        await look(page, 'board-discard', device);

        await harness(d, 'win');
        await playAnyway(device, page);
        await page.waitForSelector('#win-overlay');
        await look(page, 'board-win', device);

        await harness(d, 'online-picker');
        await look(page, 'online-picker', device);
        await tap(page, '#btn-picker-back');
        await page.waitForSelector('#game-question');
        await look(page, 'online-picker-leave', device);

        await harness(d, 'online-board');
        await playAnyway(device, page);
        await look(page, 'online-board', device);
        await harness(d, 'online-window');
        await playAnyway(device, page);
        await look(page, 'online-window', device);
        await harness(d, 'attackers');
        await look(page, 'online-attackers', device);
        await harness(d, 'blocks');
        await look(page, 'online-blocks', device);
        await harness(d, 'nocontest');
        await playAnyway(device, page);
        await page.waitForSelector('#no-contest-overlay');
        await look(page, 'online-nocontest', device);

        assertNoUnexpectedConsole(d.console);
      } finally {
        await d.close();
      }
    });
  }

  it('touch and hold a landscape, Sacrifice: WP +1; Use Ancient from the sheet', async () => {
    const device = DEVICES[1]; // a phone on its side
    const d = await openDevice(browser, device, { pausedClock: true });
    const { page, context } = d;
    try {
      await harness(d, 'board');
      const wp = await harnessCall<number>(page, 'wp');
      await hold(context, page, '#my-landscapes .card');
      expect(await page.$$eval('#card-sheet .card-sheet-item', (items) => items.map((i) => i.textContent?.trim()))).toEqual(
        ['Sacrifice (+1 WP)', 'Add to ritual', 'Card details']);
      await tap(page, '#card-sheet .card-sheet-item[data-item="sacrifice-landscape"]');
      expect(await harnessCall<number>(page, 'wp')).toBe(wp + 1);
      expect(await page.locator('#card-sheet').count()).toBe(0);

      expect(await harnessCall<string | null>(page, 'ancient')).toBe('nest_of_swarm');
      await hold(context, page, '.player-area .ancient-col .card');
      await tap(page, '#card-sheet .card-sheet-item[data-item="use-ancient"]');
      expect(await harnessCall<string | null>(page, 'ancient'), 'used, so it is gone').toBeNull();
      // A tap on a landscape (no tap action of its own) opens its sheet too; a hand card plays.
      await tap(page, '#my-landscapes .card');
      await page.waitForSelector('#card-sheet');
      assertNoUnexpectedConsole(d.console);
    } finally {
      await d.close();
    }
  });

  it('the rotate hint: upright phones only, over the board, never pausing; Play anyway', async () => {
    for (const device of DEVICES) {
      const d = await openDevice(browser, device, { pausedClock: true });
      try {
        await harness(d, 'online-board');
        const upright = PHONE_UPRIGHT(device);
        expect(await d.page.locator('.rotate-hint').isVisible(), device.name).toBe(upright);
        if (!upright) continue;
        // The game goes on under it: the countdown runs.
        const before = await d.page.textContent('#priority-timer');
        await advance(d.context, 3000);
        expect(await d.page.textContent('#priority-timer'), 'the clock runs under the hint').not.toBe(before);
        await tap(d.page, '#btn-rotate-anyway');
        expect(await d.page.locator('.rotate-hint').isVisible()).toBe(false);
        // The choice holds for the tab's session: the next board has no hint.
        await harness(d, 'board');
        expect(await d.page.locator('.rotate-hint').isVisible()).toBe(false);
        assertNoUnexpectedConsole(d.console);
      } finally {
        await d.close();
      }
    }
  });

  it('End Turn never stands where Pass Priority does, on every size', async () => {
    const places: Record<string, unknown> = {};
    for (const device of [...DEVICES, ...DESKTOPS]) {
      const d = await openDevice(browser, device, { pausedClock: true });
      try {
        await harness(d, 'online-board');
        await playAnyway(device, d.page);
        const endTurn = await d.page.locator('#btn-end-turn').boundingBox();
        await harness(d, 'online-window');
        await playAnyway(device, d.page);
        const pass = await d.page.locator('#btn-pass-priority').boundingBox();
        expect(endTurn, `End Turn on ${device.name}`).not.toBeNull();
        expect(pass, `Pass Priority on ${device.name}`).not.toBeNull();
        const overlap = endTurn!.x < pass!.x + pass!.width && pass!.x < endTurn!.x + endTurn!.width
          && endTurn!.y < pass!.y + pass!.height && pass!.y < endTurn!.y + endTurn!.height;
        places[device.name] = { endTurn, pass };
        expect(overlap, `${device.name}: End Turn ${JSON.stringify(endTurn)} and Pass Priority ${JSON.stringify(pass)}`).toBe(false);
      } finally {
        await d.close();
      }
    }
    mkdirSync(SHOTS_DIR, { recursive: true });
    writeFileSync(join(SHOTS_DIR, 'end-turn-places.json'), `${JSON.stringify(places, null, 2)}\n`);
  });

  it('the action bar lies on none of the player\'s cards, nor on their piles, once the field is at its foot: with a finger, and in small windows with a mouse', async () => {
    const WINDOWS: readonly Device[] = [
      { name: 'window-390x844', width: 390, height: 844, dpr: 1 },
      { name: 'window-600x700', width: 600, height: 700, dpr: 1 },
      { name: 'window-800x600', width: 800, height: 600, dpr: 1 },
    ];
    for (const device of [...DEVICES, ...WINDOWS]) {
      const d = await openDevice(browser, device, { pausedClock: true });
      try {
        for (const view of ['board', 'attackers', 'blocks', 'online-board'] as const) {
          await harness(d, view);
          // A window held upright gets the hint too: a mouse clicks Play anyway.
          if (device.dpr > 1) await playAnyway(device, d.page);
          else if (await d.page.locator('.rotate-hint').isVisible()) await d.page.click('#btn-rotate-anyway');
          const under = await d.page.evaluate(() => {
            const field = document.querySelector('.game-area')!;
            field.scrollTop = field.scrollHeight;
            const found: string[] = [];
            const targets = [...document.querySelectorAll<HTMLElement>('#btn-my-yard, #my-deck, #ritual-zone, .player-area .card[data-id]')];
            for (const button of document.querySelectorAll('.action-bar button')) {
              const b = button.getBoundingClientRect();
              for (const target of targets) {
                const t = target.getBoundingClientRect();
                const [left, right, top, bottom] = [Math.max(b.left, t.left), Math.min(b.right, t.right), Math.max(b.top, t.top), Math.min(b.bottom, t.bottom)];
                if (right - left < 2 || bottom - top < 2) continue;
                // Where the two meet, the one drawn on top is the one a click reaches.
                const hit = document.elementFromPoint((left + right) / 2, (top + bottom) / 2);
                if (hit && button.contains(hit)) found.push(`${button.id} over ${target.id || target.dataset.def}`);
              }
            }
            return found;
          });
          expect(under, `${device.name}, ${view}`).toEqual([]);
        }
      } finally {
        await d.close();
      }
    }
  });
});
