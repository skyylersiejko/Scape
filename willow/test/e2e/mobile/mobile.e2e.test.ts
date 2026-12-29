import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Browser, BrowserContext, Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import type { GameState } from '../../../src/types';
import { launchChrome } from '../lib/browser.ts';
import { advance } from '../lib/clock.ts';
import { assertNoUnexpectedConsole } from '../lib/console.ts';
import {
  DESKTOPS, DEVICES, MORE_PHONES, SHOTS_DIR, inspect, isPhone, isUpright, look, misplaced, openDevice, outOfSight, rulesWays, type Device, type DevicePage,
} from './devices.ts';

/**
 * Phones and tablets, offline (scenario E12 of PLAN §7.4; retention §6): the start screen, the
 * Ancient picker and the board against Willow, and the board's dialogs in set positions from the
 * harness page (harness.ts: a local game, or an online one on a stand-in controller), on six
 * emulated devices. Each screen is checked (devices.ts: no sideways scrolling, 44 px controls,
 * 16 px inputs, 11 px text, no console error) and photographed to test-results/mobile/. Then the
 * flows: touch and hold a landscape, Sacrifice, WP +1; Use Ancient from the sheet; the rotate hint.
 * A phone's board, on more phones and both ways up, in every position, against Willow and online: no button, badge or
 * line lies on a card or on another, a finger reaches each of them, the round button's list holds the rest; upright the
 * hand comes up and is tucked in, sideways it lies there whole and one tap plays a card; a finger that taps twice or
 * draws the hand up; what lies on the stack, whole; and sideways, what a window has to choose from, in sight.
 * And on the desktop sizes: End Turn never where Pass Priority stands; with a finger, and in small windows with a mouse,
 * the action bar lies on none of the player's cards once the field is at its foot.
 *
 * The online screens (lobby, match, profile, friends, ...) are in online.e2e.test.ts. No network
 * but the dev server; the page clock is paused, so the game moves only when a test advances it.
 * From willow/ (the dev server serves the harness page):
 *   E2E_PORT=5730 nice -n 19 npx vitest run --config test/e2e/lib/vitest.e2e.config.ts test/e2e/mobile/mobile.e2e.test.ts
 *
 * MOBILE_SHOTS_DIR   where the pictures go (default test-results/mobile/)
 */

/** Board views of the harness (harness.ts), each photographed as `board-<view>`. */
type View = 'board' | 'rituals' | 'discard' | 'win' | 'online-board' | 'online-window' | 'attackers' | 'blocks' | 'crowd' | 'stack' | 'ritual-ready' | 'online-picker' | 'nocontest';

const PHONES: readonly Device[] = [...DEVICES.filter(isPhone), ...MORE_PHONES];
const UPRIGHT = PHONES.filter(isUpright);
const SIDEWAYS = PHONES.filter((d) => !isUpright(d));
/** A place of a phone's board with nothing to press, which the raised hand never covers: the other player's WP. */
const BESIDE = '.opp-wp-circle';
const PHONE_UPRIGHT = (d: Device) => isPhone(d) && isUpright(d);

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

  /** A full board in a set position, against Willow or with an online match's items around it (test/e2e/board/harness.ts). */
  async function scene(d: DevicePage, query: string): Promise<Page> {
    await d.page.goto(`${new URL('test/e2e/board/index.html', base).href}?${query}`);
    await d.page.waitForFunction(() => (window as unknown as { __board?: { ready: boolean } }).__board?.ready === true);
    return d.page;
  }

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

  // The board takes the second of two taps on one spot within 0.35 s for a slip (GameScreen.guardDoubleClick). A player
  // looks before the next tap; the page's clock, which stands still, is moved on as far.
  let lastTap = 0;
  async function tap(page: Page, selector: string): Promise<void> {
    await page.waitForTimeout(Math.max(0, lastTap + 500 - Date.now()));
    const box = await page.locator(selector).first().boundingBox();
    expect(box, `${selector} to tap`).not.toBeNull();
    await page.touchscreen.tap(box!.x + box!.width / 2, box!.y + box!.height / 2);
    lastTap = Date.now();
    await advance(page.context(), 400);
  }

  /**
   * OK on the hint to turn a phone held upright, which has a row of the board until then. The
   * choice holds for the tab's session, so after the first time there is no hint to answer.
   */
  async function playAnyway(device: Device, page: Page): Promise<void> {
    if (!PHONE_UPRIGHT(device) || !(await page.locator('.rotate-hint').isVisible())) return;
    await tap(page, '#btn-rotate-anyway');
    expect(await page.locator('.rotate-hint').isVisible()).toBe(false);
  }

  /** Taps a button of the board, on a phone out of the round button's list when it is in there. */
  async function press(page: Page, selector: string): Promise<void> {
    if (await page.locator(`.more-list ${selector}`).count()) await tap(page, '#btn-more');
    await tap(page, selector);
  }

  /** The hand of a phone's board as it comes up or goes down, once it has (its .15 s are the browser's, not the paused clock's). */
  const isUp = (page: Page) => page.evaluate(() => document.querySelector('.game-screen')!.classList.contains('hand-up'));
  /** A tap on the hand where it shows, `x` px from its left. */
  async function tapHand(page: Page, x = 40): Promise<void> {
    await page.waitForTimeout(Math.max(0, lastTap + 500 - Date.now()));
    const hand = (await page.locator('#hand-area').boundingBox())!;
    await page.touchscreen.tap(hand.x + x, hand.y + 24);
    lastTap = Date.now();
    await page.waitForTimeout(300);
    await advance(page.context(), 400);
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
        // The rulebook, which every page has: a tap beside it closes it.
        expect(await rulesWays(page)).toEqual(['btn-rulebook']);
        await tap(page, '#btn-rulebook');
        await page.waitForSelector('#rulebook #rules-panel:not([hidden])');
        await look(page, 'rulebook', device);
        await page.touchscreen.tap(8, 8);
        await page.waitForSelector('#rulebook', { state: 'detached' });
        await page.goto(`${base}#/willow`);
        await page.waitForSelector('.ancient-select-card');
        expect(await page.locator('.ancient-selection-subtitle').count(), 'words on how an Ancient is used').toBe(0);
        await look(page, 'willow-picker', device);
        expect(await rulesWays(page)).toEqual(['btn-rulebook']);
        await tap(page, '.ancient-select-card[data-id="nest_of_swarm"]');
        await advance(context, 50); // Willow chooses hers with her timer
        await page.waitForSelector('.game-info-bar');
        // When Willow begins, she may use her Ancient at once or in the time that a tap takes, which a window tells.
        const okAncient = async () => { if (await page.locator('#their-ancient-overlay').count()) await tap(page, '#btn-told-ok'); };
        await okAncient();
        // A phone held upright: with the hint, then without.
        expect(await page.locator('.rotate-hint').isVisible(), 'the rotate hint').toBe(PHONE_UPRIGHT(device));
        await look(page, 'willow-board', device);
        await playAnyway(device, page);
        if (PHONE_UPRIGHT(device)) await look(page, 'willow-board-anyway', device);
        await okAncient();
        expect(await rulesWays(page), "the board's own way to the rules, and no other").toHaveLength(1);
        expect(await page.locator('#btn-rulebook').count()).toBe(0);

        // The board in set positions, and its dialogs.
        await harness(d, 'board');
        await playAnyway(device, page);
        await look(page, 'board', device);
        // A phone's: upright the hand up, and what is behind the round button.
        if (isPhone(device)) {
          if (isUpright(device)) {
            await tapHand(page);
            await look(page, 'board-hand', device);
            await tap(page, BESIDE);
          }
          await tap(page, '#btn-more');
          await look(page, 'board-more', device);
          await tap(page, '#btn-more');
          for (const view of ['crowd', 'stack', 'ritual-ready'] as const) {
            await harness(d, view);
            await look(page, `board-${view}`, device);
          }
          await harness(d, 'board');
        }
        // The piles: a tap on the deck says what it holds, for two seconds.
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

        // The Rituals window: here two of the five can't be formed.
        await harness(d, 'board');
        await press(page, '#btn-rituals');
        await page.waitForSelector('.rituals-menu button:disabled');
        await look(page, 'board-rituals', device);

        // The rituals' forms: lists, boxes, and what is said about the price.
        await harness(d, 'rituals');
        await playAnyway(device, page);
        for (const ritual of ['cultivate', 'study', 'evolve']) {
          await press(page, '#btn-rituals');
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
        await harness(d, 'online-picker');
        await tap(page, '.ancient-select-card[data-id="misty_isle"]');
        await page.waitForSelector('.ancient-selection-subtitle');
        await look(page, 'online-picker-waiting', device);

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

  // The board of a phone, laid out as MTG Arena's: in every position, both ways up.
  const ROUND = [
    'play&around=ranked', 'crowd&around=casual', 'crowd&around=ranked&notices', 'answer&around=ranked&notices', 'cancel&around=casual&name=Bartholomew_the_2nd_',
    'both&around=ranked', 'waiting&around=casual', 'horde&around=ranked', 'blocks&around=casual&notices&name=Bartholomew_the_2nd_', 'tapped&time=theirs&around=ranked', 'bare&local', 'both&local',
  ];
  const POSITIONS = ['board', 'online-board', 'online-window', 'attackers', 'blocks', 'crowd', 'stack', 'ritual-ready', 'rituals'] as const;
  for (const device of PHONES) {
    it(`a phone's board, ${device.name}: nothing lies on a card or on something else, and a finger reaches it all`, async () => {
      const d = await openDevice(browser, device, { pausedClock: true });
      const { page } = d;
      try {
        const wrong: Record<string, string[]> = {};
        const note = (where: string, found: string[]) => { if (found.length > 0) wrong[where] = found; };
        await harness(d, 'board');
        expect(await page.locator('.game-screen.phone').count(), "a phone's board").toBe(1);
        if (isUpright(device)) note('board, with the hint', await misplaced(page));
        await playAnyway(device, page);
        for (const view of POSITIONS) {
          await harness(d, view);
          note(view, await misplaced(page));
          expect(await page.evaluate(() => [document.documentElement.scrollWidth <= innerWidth, document.documentElement.scrollHeight <= innerHeight]), `${view} scrolls`).toEqual([true, true]);

          // Behind the round button: each of its buttons on the screen, a fingertip high, and pressed where it is tapped.
          const rare = await page.locator('.more-list > button').count();
          expect(rare, `${view}: the list`).toBeGreaterThan(0);
          await tap(page, '#btn-more');
          note(`${view}, the list`, await page.$$eval('.more-list > button', (buttons) => buttons.flatMap((button) => {
            const { left, top, right, bottom } = button.getBoundingClientRect();
            const reached = button.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2)) || (button as HTMLButtonElement).disabled;
            return left >= 0 && top >= 0 && right <= innerWidth && bottom <= innerHeight && bottom - top >= 43.5 && reached ? [] : [`${button.id} at ${[left, top, right, bottom].map(Math.round)}`];
          })));
          await tap(page, '#btn-more');
          expect(await page.locator('.more-list').isVisible(), `${view}: the list, closed`).toBe(false);

          // The hand of one held upright, up: whole, over the board. (Sideways it lies there whole: misplaced.)
          if (!isUpright(device)) continue;
          await tapHand(page);
          expect(await isUp(page), `${view}: the hand, tapped`).toBe(true);
          note(`${view}, the hand`, await misplaced(page, { handUp: true }));
          await tap(page, BESIDE);
          expect(await isUp(page), `${view}: the hand, after a tap on the board`).toBe(false);
        }
        // Full boards, against Willow and with an online match's own items around them.
        for (const position of isUpright(device) ? [] : ROUND) {
          await scene(d, `scene=${position}`);
          note(position, await misplaced(page));
        }
        expect(wrong).toEqual({});
        assertNoUnexpectedConsole(d.console);
      } finally {
        await d.close();
      }
    });
  }

  it('that check sees a badge on a card, two buttons on one another and a card off the screen', async () => {
    const d = await openDevice(browser, DEVICES[1], { pausedClock: true });
    try {
      const page = await harness(d, 'board');
      await page.addStyleTag({ content: '.phone .my-wp-circle { translate: 0 -60px; } .phone .more { translate: 100px 0; } .phone .opponent-area .ancient-col { translate: -20px 0; }' });
      const found = await misplaced(page);
      expect(found).toEqual(expect.arrayContaining(['.my-wp-circle lies on nest_of_swarm in app', '#btn-end-turn and #btn-more lie on one another', 'misty_isle in app leaves the screen']));
    } finally {
      await d.close();
    }
  });

  it("the hand of a phone held upright: a tap brings it up, the next one plays the card, a tap on the board tucks it in; without animations at once", async () => {
    for (const device of UPRIGHT) {
      const d = await openDevice(browser, device, { pausedClock: true });
      const { page } = d;
      try {
        await harness(d, 'online-board');
        await playAnyway(device, page);
        const height = () => page.locator('#hand-area').evaluate((hand) => hand.getBoundingClientRect().height);
        const tucked = await height();
        // Tucked in it shows each card's name and what it costs.
        const cut = await page.$$eval('#hand-cards .card', (cards) => cards.flatMap((card) => {
          const foot = document.querySelector('#hand-area')!.getBoundingClientRect().bottom;
          return [...card.querySelectorAll('.card-name, .card-price, .card-cost')].filter((part) => part.getBoundingClientRect().bottom > foot + .5).map((part) => `${(card as HTMLElement).dataset.def}: ${part.className}`);
        }));
        expect(cut, `${device.name}: tucked in`).toEqual([]);

        await tapHand(page);
        expect([await isUp(page), await harnessCall<string[]>(page, 'acts')], `${device.name}: the first tap`).toEqual([true, []]);
        // The whole card is there, and larger than any on the board behind it was.
        const [card] = await page.$$eval('#hand-cards .card:last-child', (cards) => cards.map((c) => { const { bottom, width, height: h } = c.getBoundingClientRect(); return { bottom, width, h }; }));
        expect(card.bottom, `${device.name}: whole`).toBeLessThanOrEqual(device.height);
        expect(await height()).toBeGreaterThan(tucked * 2);
        expect(card.width, `${device.name}: a card's width`).toBeGreaterThan(80);
        await tap(page, BESIDE);
        await page.waitForTimeout(300);
        expect([await isUp(page), await height(), await harnessCall<string[]>(page, 'acts')], `${device.name}: tucked in again`).toEqual([false, tucked, []]);

        // The next tap on one of its cards plays it.
        await tapHand(page);
        const playable = await page.locator('#hand-cards .card.can-play').first().boundingBox();
        await page.waitForTimeout(500);
        await page.touchscreen.tap(playable!.x + 12, playable!.y + playable!.height / 2);
        await page.waitForTimeout(100);
        expect([await isUp(page), await harnessCall<string[]>(page, 'acts')], `${device.name}: the second tap`).toEqual([false, ['playCard']]);
        assertNoUnexpectedConsole(d.console);
      } finally {
        await d.close();
      }
    }
    // A mouse in a window as small: over the hand it brings it up; a card that it drags has the player's side free under it.
    const small = await openDevice(browser, { name: 'window-390x844', width: 390, height: 844, dpr: 1 }, { pausedClock: true });
    try {
      const page = await harness(small, 'online-board');
      const pondus = page.locator('#hand-cards .card[data-def="pondus"]');
      await pondus.hover({ position: { x: 20, y: 20 } });
      await page.waitForTimeout(300);
      expect(await isUp(page), 'under the mouse').toBe(true);
      const [card, row] = [(await pondus.boundingBox())!, (await page.locator('#my-being-zone').boundingBox())!];
      await page.mouse.move(card.x + 20, card.y + 40);
      await page.mouse.down();
      await page.mouse.move(card.x + 40, card.y + 20, { steps: 4 });
      await page.mouse.move(row.x + row.width / 2, row.y + row.height / 2, { steps: 6 });
      await page.waitForTimeout(300);
      expect(await page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.closest('#my-being-zone, #hand-area')?.id, [row.x + row.width / 2, row.y + row.height / 2]), 'the card under way').toBe('my-being-zone');
      await page.mouse.up();
      await page.waitForTimeout(100);
      expect([await isUp(page), await harnessCall<string[]>(page, 'acts')], 'let go on the row').toEqual([false, ['playCard']]);
    } finally {
      await small.close();
    }
    // The settings' "Animations: Off", and a system that asks for less motion.
    for (const still of ['off', 'reduce'] as const) {
      const d = await openDevice(browser, DEVICES[0], { pausedClock: true });
      try {
        if (still === 'reduce') await d.page.emulateMedia({ reducedMotion: 'reduce' });
        else await d.context.addInitScript(() => localStorage.setItem('scape.motion.v1', 'off'));
        await harness(d, 'board');
        expect(await d.page.locator('#hand-area').evaluate((hand) => getComputedStyle(hand).transitionDuration), still).toBe('0s');
      } finally {
        await d.close();
      }
    }
  });

  it("a phone's hand sideways: every card whole and large enough to read, one tap plays it, and drawing it does nothing; a mouse in a window as small clicks and drags", async () => {
    for (const device of SIDEWAYS) {
      const d = await openDevice(browser, device, { pausedClock: true });
      const { page, context } = d;
      try {
        for (const query of ['scene=play&around=ranked', 'scene=crowd&around=ranked', 'scene=bare&local']) {
          await scene(d, query);
          const cards = await page.$$eval('#hand-cards .card', (all) => all.map((card) => { const { top, bottom, width, height } = card.getBoundingClientRect(); return { top, bottom, width, height }; }));
          expect(cards.length).toBeGreaterThan(4);
          for (const card of cards) {
            expect(card.bottom, `${device.name}, ${query}: whole`).toBeLessThanOrEqual(device.height);
            // Larger than every card on the board, but no higher than a third of the screen.
            expect(card.height, `${device.name}, ${query}: a card's height`).toBeGreaterThanOrEqual(83.5);
            expect(card.height).toBeLessThan(device.height / 2.9);
          }
        }
        await harness(d, 'online-board');
        const cdp = await context.newCDPSession(page);
        const { x, y } = (await page.locator('#hand-cards .card').first().boundingBox())!;
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: x + 16, y: y + 60 }] });
        for (let i = 1; i <= 6; i++) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x + 16, y: y + 60 - 15 * i }] });
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        await advance(context, 400);
        expect([await isUp(page), await harnessCall<string[]>(page, 'acts')], `${device.name}: drawn`).toEqual([false, []]);
        await tap(page, '#hand-cards .card.can-play');
        expect([await isUp(page), await harnessCall<string[]>(page, 'acts')], `${device.name}: one tap`).toEqual([false, ['playCard']]);
        assertNoUnexpectedConsole(d.console);
      } finally {
        await d.close();
      }
    }
    for (const how of ['click', 'drag'] as const) {
      const small = await openDevice(browser, { name: 'window-844x390', width: 844, height: 390, dpr: 1 }, { pausedClock: true });
      try {
        const page = await harness(small, 'online-board');
        const pondus = page.locator('#hand-cards .card[data-def="pondus"]');
        await pondus.hover({ position: { x: 20, y: 40 } });
        await page.waitForTimeout(200);
        expect(await isUp(page), 'under the mouse').toBe(false);
        if (how === 'click') await pondus.click({ position: { x: 20, y: 40 } });
        else {
          const [card, row] = [(await pondus.boundingBox())!, (await page.locator('#my-being-zone').boundingBox())!];
          await page.mouse.move(card.x + 20, card.y + 40);
          await page.mouse.down();
          await page.mouse.move(card.x + 30, card.y + 20, { steps: 4 });
          await page.mouse.move(row.x + row.width / 2, row.y + row.height / 2, { steps: 4 });
          await page.mouse.up();
        }
        await page.waitForTimeout(100);
        expect(await harnessCall<string[]>(page, 'acts'), how).toEqual(['playCard']);
      } finally {
        await small.close();
      }
    }
  });

  it('what a window has to choose from is in sight on a phone held sideways, before anybody scrolls', async () => {
    /** The position, the taps that open the window, and what is chosen in it. */
    const WINDOWS: ReadonlyArray<readonly [string, readonly string[], string]> = [
      ['choosing&around=casual', [], '#cancel-overlay .btn-target, .dialog .btn-target'],
      // (The ritual tooltips are the mouse's: a finger has no switch for them.)
      ['play&around=casual', ['#btn-settings'], '#settings-overlay .dialog-choices > button:not(#btn-settings-ritual-tips)'],
      ['play&around=casual', ['#hand-cards .card[data-def="ignite"]'], '#target-overlay .btn-target'],
      ['play&around=casual', ['#btn-match-chat'], '#match-chat-panel .matchchat-emotes button, #match-chat-panel .matchchat-mute'],
    ];
    for (const device of SIDEWAYS) {
      // Nine targets in rows of three, and what takes a second line: not all of it where the browser leaves 280 px.
      const low = device.height < 300;
      const d = await openDevice(browser, device, { pausedClock: true });
      const { page } = d;
      try {
        for (const [position, way, what] of WINDOWS) {
          if (low && !what.includes('chat')) continue;
          await scene(d, `scene=${position}`);
          for (const selector of way) await tap(page, selector);
          // The emotes come out from behind their tab.
          await page.evaluate(() => Promise.all(document.querySelector('#match-chat-panel')?.getAnimations().map((a) => a.finished) ?? []));
          expect(await outOfSight(page, what), `${device.name}, ${position} ${way}`).toEqual([]);
        }
        // The open chat leaves the hand and every button of the column in reach.
        expect(await page.evaluate(() => [...document.querySelectorAll('#hand-cards .card, .side-col button:not(.more-list button)')].filter((node) => {
          const { left, top, bottom } = node.getBoundingClientRect();
          return !node.contains(document.elementFromPoint(left + 10, (top + bottom) / 2));
        }).map((node) => node.id || node.className)), `${device.name}: beside the chat`).toEqual([]);
        assertNoUnexpectedConsole(d.console);
      } finally {
        await d.close();
      }
    }
  });

  it('the words of every button in the column of a phone held sideways fit in it', async () => {
    for (const device of SIDEWAYS) {
      const d = await openDevice(browser, device, { pausedClock: true });
      try {
        for (const position of ['play&local', 'crowd&local', 'attack&around=ranked', 'block&local', 'blocked&around=casual', 'cancel&local', 'strike&around=ranked']) {
          await scene(d, `scene=${position}`);
          const over = await d.page.$$eval('.side-col button', (buttons) => buttons.filter((button) => !button.closest('.more-list') && (button as HTMLElement).offsetParent).flatMap((button) => {
            const range = document.createRange();
            range.selectNodeContents(button);
            const words = range.getBoundingClientRect();
            const { left, top, right, bottom } = button.getBoundingClientRect();
            return words.left >= left && words.right <= right && words.top > top && words.bottom < bottom ? [] : [button.textContent];
          }));
          expect(over, `${device.name}, ${position}`).toEqual([]);
        }
      } finally {
        await d.close();
      }
    }
  });

  it('what a deck holds is told over whatever lies beside it on a phone held sideways', async () => {
    for (const device of SIDEWAYS) {
      const d = await openDevice(browser, device, { pausedClock: true });
      const { page } = d;
      try {
        for (const position of ['play&around=ranked', 'crowd&around=casual']) {
          await scene(d, `scene=${position}`);
          await page.addStyleTag({ content: '.pile-tip { pointer-events: auto !important; }' }); // so that it is found where it lies
          for (const deck of ['#my-deck', '#opp-deck']) {
            await tap(page, deck);
            expect(await outOfSight(page, `${deck} > .pile-tip`), `${device.name}, ${position}: ${deck}`).toEqual([]);
          }
        }
      } finally {
        await d.close();
      }
    }
  });

  it('three cards on the stack of a phone held sideways: all in sight, each with what it is aimed at', async () => {
    for (const device of SIDEWAYS.filter((one) => one.height > 300)) {
      const d = await openDevice(browser, device, { pausedClock: true });
      try {
        await scene(d, 'scene=cancel&around=ranked');
        expect(await d.page.locator('.stack-entry').count()).toBe(3);
        expect(await outOfSight(d.page, '.stack-entry'), device.name).toEqual([]);
        expect(await d.page.$$eval('.stack-target', (all) => all.filter((node) => node.scrollWidth > node.clientWidth + 1).length), device.name).toBe(0);
      } finally {
        await d.close();
      }
    }
  });

  it('a message on a phone stands aside: the stack, its sentence, the hand and Pass Priority are free under it, and the Cancel goes out', async () => {
    /** What of these the finger doesn't find in the middle of the part of it in view. */
    const covered = (page: Page, sels: string[]) => page.evaluate((all) => all.flatMap((sel) => {
      const el = [...document.querySelectorAll<HTMLElement>(sel)].find((one) => one.getClientRects().length > 0);
      if (!el) return [`${sel} is not there`];
      const r = el.getBoundingClientRect();
      const hit = document.elementFromPoint((Math.max(r.left, 0) + Math.min(r.right, innerWidth)) / 2, (Math.max(r.top, 0) + Math.min(r.bottom, innerHeight)) / 2);
      return hit && (el.contains(hit) || hit.contains(el)) ? [] : [`${sel} is under ${hit?.id || hit?.className || 'nothing'}`];
    }), sels);
    const board = (page: Page) => page.evaluate(() => (window as unknown as { __board: { moves(): string[] } }).__board.moves());
    for (const device of PHONES) {
      const d = await openDevice(browser, device, { pausedClock: true });
      const { page } = d;
      try {
        // Too early: the card waits for their pass, and the line over the stack says so.
        await scene(d, 'scene=early');
        await playAnyway(device, page);
        expect(await page.locator('.priority-banner-theirs').innerText(), device.name).toContain('Your Cancel goes out when they pass.');
        expect(await covered(page, ['.stack-entry', '.priority-banner-theirs']), device.name).toEqual([]);
        expect([await page.locator('#hand-cards .card.selected[data-def="cancel"]').count(), await page.locator('.stack-popup button, .next-step button').count(), await board(page)], device.name).toEqual([1, 0, []]);

        // A message is open, and their Grow waits for an answer.
        await scene(d, 'scene=told&time=calm');
        expect(await page.locator('.overlay.is-aside').count(), device.name).toBe(1);
        expect(await covered(page, ['.stack-entry', '.priority-banner-player', '#hand-area', '#btn-pass-priority, #btn-pass-in-stack', '#btn-told-ok']), device.name).toEqual([]);
        await advance(d.context, 1_100); // it has been in view for a second
        if (isUpright(device)) await tapHand(page);
        await tap(page, '#hand-cards .card[data-def="cancel"]');
        expect([await board(page), await page.locator('.overlay').count()], device.name).toEqual([['playCard'], 0]);
        assertNoUnexpectedConsole(d.console, [{ id: 'icon', why: 'the harness page has no favicon', text: /404/, url: /favicon/ }]);
      } finally {
        await d.close();
      }
    }
  });

  it('a long message on a phone held sideways scrolls in its frame: its OK is in sight and the hand is free', async () => {
    for (const device of SIDEWAYS) {
      const d = await openDevice(browser, device, { pausedClock: true });
      const { page } = d;
      try {
        await scene(d, 'scene=told&time=calm');
        await page.evaluate(() => {
          const body = document.querySelector('.is-aside .dialog-body')!;
          body.innerHTML = `<ul class="told-list">${'<li>3 · Your Cancel was countered by a Cancel of the other player.</li>'.repeat(7)}</ul>`;
        });
        const at = await page.evaluate(() => {
          const box = (sel: string) => document.querySelector(sel)!.getBoundingClientRect();
          const dialog = box('.is-aside > .dialog'), body = box('.is-aside .dialog-body'), ok = box('#btn-told-ok'), scrolls = document.querySelector('.is-aside .dialog-body')!;
          return {
            inside: body.bottom <= dialog.bottom && ok.top >= dialog.top && ok.bottom <= dialog.bottom && ok.right <= dialog.right,
            more: scrolls.scrollHeight > scrolls.clientHeight, handIsFree: dialog.bottom <= box('#hand-area').top, finger: Math.min(ok.width, ok.height) >= 44,
          };
        });
        expect(at, device.name).toEqual({ inside: true, more: true, handIsFree: true, finger: true });
        expect(await outOfSight(page, '#btn-told-ok'), device.name).toEqual([]);
        await tap(page, '#btn-told-ok');
        expect(await page.locator('.overlay').count(), device.name).toBe(0);
      } finally {
        await d.close();
      }
    }
  });

  it('a phone turned while beings block: each line still ends on its two cards', async () => {
    const d = await openDevice(browser, SIDEWAYS[0], { pausedClock: true });
    const { page } = d;
    try {
      await scene(d, 'scene=blocks&local');
      const ends = () => page.$$eval('#block-svg line', (lines) => lines.length);
      const middles = () => page.$$eval('#block-svg line', (lines) => lines.every((line) => [['x1', 'y1'], ['x2', 'y2']].every(([x, y]) => [...document.querySelectorAll('.game-screen .front-row .card')].some((card) => {
        const box = card.getBoundingClientRect();
        return Math.abs(box.left + box.width / 2 - Number(line.getAttribute(x))) < 2 && Math.abs(box.top + box.height / 2 - Number(line.getAttribute(y))) < 2;
      }))));
      const count = await ends();
      expect(count).toBeGreaterThan(1);
      for (const [width, height] of [[SIDEWAYS[0].height, SIDEWAYS[0].width], [SIDEWAYS[0].width, SIDEWAYS[0].height]]) {
        await page.setViewportSize({ width, height });
        await page.waitForTimeout(600);
        expect([await ends(), await middles()], `${width}x${height}`).toEqual([count, true]);
      }
    } finally {
      await d.close();
    }
  });

  it('the stack of a phone held sideways is in sight beside a ritual zone with cards in it', async () => {
    for (const device of SIDEWAYS) {
      const d = await openDevice(browser, device, { pausedClock: true });
      try {
        await scene(d, 'scene=both&around=ranked');
        await tap(d.page, '#hand-cards .card[data-def="ignite"]');
        await tap(d.page, '#target-overlay .btn-target');
        await d.page.waitForSelector('.stack-entry');
        expect(await outOfSight(d.page, '.stack-entry'), device.name).toEqual([]);
      } finally {
        await d.close();
      }
    }
  });

  it('a slip of the finger on a phone: the second of two quick taps on one spot does nothing, on the hand and on a card that opens a window', async () => {
    for (const device of PHONES) {
      const d = await openDevice(browser, device, { pausedClock: true });
      const { page, context } = d;
      try {
        await scene(d, 'scene=play&local');
        await playAnyway(device, page);
        const cards = () => page.evaluate(() => {
          const { p1State, stack } = (window as unknown as { __board: { state(): { p1State: { hand: unknown[] }; stack: unknown[] } } }).__board.state();
          return [p1State.hand.length, stack.length];
        });
        const before = await cards();
        const twice = async (x: number, y: number) => {
          await page.waitForTimeout(500); // for the browser no double tap with the one before
          await page.touchscreen.tap(x, y);
          await page.waitForTimeout(250); // what the first one opens is there
          await advance(context, 260);
          await page.touchscreen.tap(x, y);
          await page.waitForTimeout(100);
          await advance(context, 400);
        };
        if (isUpright(device)) {
          const hand = (await page.locator('#hand-area').boundingBox())!;
          await twice(hand.x + 40, hand.y + 24);
          expect([await isUp(page), await cards(), await page.locator('.overlay').count()], `${device.name}: the tucked hand`).toEqual([true, before, 0]);
        }
        const ignite = (await page.locator('#hand-cards .card[data-def="ignite"]').boundingBox())!;
        await twice(ignite.x + 14, ignite.y + ignite.height / 2);
        expect([await page.locator('#target-overlay').count(), await cards()], `${device.name}: Ignite`).toEqual([1, before]);
        if (isUpright(device)) continue;
        // Sideways a landscape is played with the first tap. The second one finds the card that has moved up, and leaves it.
        await tap(page, '#btn-cancel-target');
        const landscape = (await page.locator('#hand-cards .card[data-def="landscape"]').boundingBox())!;
        await twice(landscape.x + 14, landscape.y + landscape.height / 2);
        expect([await cards(), await page.locator('.overlay').count()], `${device.name}: a landscape`).toEqual([[before[0] - 1, 0], 0]);
        assertNoUnexpectedConsole(d.console);
      } finally {
        await d.close();
      }
    }
  });

  it("a finger draws the hand of an upright phone up and down again, and plays no card with it", async () => {
    for (const device of UPRIGHT) {
      const d = await openDevice(browser, device, { pausedClock: true });
      const { page, context } = d;
      try {
        await harness(d, 'online-board');
        await playAnyway(device, page);
        const cdp = await context.newCDPSession(page);
        const draw = async (dy: number) => {
          const { x, y } = (await page.locator('#hand-cards .card').first().boundingBox())!;
          const at = (i: number) => ({ x: x + 16 + i, y: y + 20 + (dy * i) / 6 });
          await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [at(0)] });
          for (let i = 1; i <= 6; i++) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [at(i)] });
          await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
          await page.waitForTimeout(300);
          await advance(context, 400);
        };
        await draw(-90);
        expect([await isUp(page), await harnessCall<string[]>(page, 'acts')], `${device.name}: drawn up`).toEqual([true, []]);
        await draw(60);
        expect([await isUp(page), await harnessCall<string[]>(page, 'acts')], `${device.name}: drawn down`).toEqual([false, []]);
        assertNoUnexpectedConsole(d.console);
      } finally {
        await d.close();
      }
    }
  });

  it('a ranked match on an upright phone: ten cards in the raised hand under none of its items, and the top card of the stack whole, also with a long name', async () => {
    for (const device of UPRIGHT) {
      const d = await openDevice(browser, device, { pausedClock: true });
      const { page } = d;
      try {
        await scene(d, 'scene=crowd&around=ranked');
        await playAnyway(device, page);
        await tapHand(page);
        expect([await isUp(page), await misplaced(page, { handUp: true })], `${device.name}: the hand`).toEqual([true, []]);
        for (const name of ['Bo', 'Maximilian_Smith', 'Bartholomew the Third']) for (const position of ['answer', 'cancel']) {
          await scene(d, `scene=${position}&around=ranked&name=${encodeURIComponent(name)}`);
          expect(await page.evaluate(() => {
            const rect = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
            const [list, card, says] = [rect('.stack-list'), rect('.stack-entry'), document.querySelector('.stack-popup > [class^="priority-banner"]')!];
            const aim = document.querySelector('.stack-entry .stack-target')!;
            return {
              card: card.left >= list.left - 1 && card.right <= list.right + 1,
              aim: aim.scrollWidth <= aim.clientWidth + 1 && aim.getBoundingClientRect().bottom <= list.bottom + 1,
              words: says.scrollHeight <= says.clientHeight + 1,
            };
          }), `${device.name}, ${position}, ${name}: whole`).toEqual({ card: true, aim: true, words: true });
        }
        assertNoUnexpectedConsole(d.console);
      } finally {
        await d.close();
      }
    }
  });

  it('a final blow, on a phone as low as its browser leaves it: what it is and both answers in view at once', async () => {
    for (const [width, height] of [[844, 340], [780, 304], [667, 331], [640, 360], [360, 560]]) {
      const device: Device = { name: `low-${width}x${height}`, width, height, dpr: 2 };
      const d = await openDevice(browser, device, { pausedClock: true });
      try {
        await scene(d, 'scene=strike&around=ranked&name=Maximilian_Smith');
        await look(d.page, 'final-blow', device);
        const hidden = await d.page.evaluate(() => [...document.querySelectorAll('#final-blow-overlay :is(.dialog-title, .dialog-text, button)')].filter((part) => {
          const { left, right, top, bottom } = part.getBoundingClientRect();
          return ![top + 2, bottom - 2].every((y) => part.contains(document.elementFromPoint((left + right) / 2, y)));
        }).map((part) => part.textContent));
        expect(hidden, device.name).toEqual([]);
        expect(await d.page.locator('#final-blow-overlay .dialog-foot > button').count()).toBe(2);
        assertNoUnexpectedConsole(d.console);
      } finally {
        await d.close();
      }
    }
  });

  it("a phone's log: its last line ends before the version; opened, it stays at the lines that are read, and at its end it goes with the new ones", async () => {
    for (const device of PHONES) {
      const d = await openDevice(browser, device, { pausedClock: true });
      const { page } = d;
      try {
        await scene(d, 'scene=play&around=ranked&log=40');
        await playAnyway(device, page);
        expect(await page.evaluate(() => {
          const [line, version] = [[...document.querySelectorAll('#game-log .game-log-entry')].at(-1)!, document.querySelector('#app-version')!].map((el) => el.getBoundingClientRect());
          return line.width > 40 && (line.right <= version.left || line.bottom <= version.top + 2);
        }), `${device.name}: the last line`).toBe(true);

        await tap(page, '.log-bar');
        /** The first line in the open log's view, and whether its newest one is. */
        const read = () => page.evaluate(() => {
          const body = document.querySelector('#log-overlay .dialog-body')!;
          const { top, bottom } = body.getBoundingClientRect();
          const lines = [...body.querySelectorAll('.game-log-entry')];
          return { first: lines.find((line) => line.getBoundingClientRect().bottom > top + 4)!.textContent!.replace(/^> (\d+).*/s, '$1'), atEnd: lines.at(-1)!.getBoundingClientRect().bottom <= bottom + 1 };
        });
        const goesOn = () => page.evaluate(() => (window as unknown as { __board: { nudge(): void } }).__board.nudge());
        expect((await read()).atEnd, device.name).toBe(true);
        await goesOn();
        expect((await read()).atEnd, `${device.name}: a new line`).toBe(true);
        await page.evaluate(() => { document.querySelector('#log-overlay .dialog-body')!.scrollTop = -160; });
        const before = await read();
        expect(before.atEnd).toBe(false);
        for (let i = 0; i < 2; i++) await goesOn();
        expect(await read(), `${device.name}: two lines more while it is read`).toEqual(before);
        assertNoUnexpectedConsole(d.console);
      } finally {
        await d.close();
      }
    }
  });

  it("a yard of many cards on a phone: a card far down in it is read, and the list is where it was, then and after", async () => {
    for (const device of PHONES) {
      const d = await openDevice(browser, device, { pausedClock: true });
      const { page } = d;
      try {
        await scene(d, 'scene=play');
        await playAnyway(device, page);
        await page.evaluate(() => {
          const { state, put } = (window as unknown as { __board: { state(): GameState; put(change: Partial<GameState>): void } }).__board;
          const full = (ps: GameState['p1State'], whose: string) => ({ ...ps, yard: ps.deck.slice(0, 25).map((card, i) => ({ ...card, id: `${whose}${i}` })) });
          put({ p1State: full(state().p1State, 'one'), p2State: full(state().p2State, 'two') });
        });
        await tap(page, '#btn-opp-yard');
        const list = page.locator('#graveyard-overlay .dialog-body');
        const at = () => list.evaluate((body) => Math.round(body.scrollTop));
        await list.evaluate((body) => { body.scrollTop = body.scrollHeight; });
        const end = await at();
        expect(end, `${device.name}: the list scrolls`).toBeGreaterThan(40);
        await tap(page, '#graveyard-overlay .card:last-child');
        await page.waitForSelector('#card-sheet');
        expect(await at(), `${device.name}: behind the card`).toBe(end);
        await tap(page, '#btn-sheet-close');
        await page.waitForSelector('#card-sheet', { state: 'detached' });
        await page.evaluate(() => (window as unknown as { __board: { nudge(): void } }).__board.nudge());
        expect(await at(), `${device.name}: the other player has moved`).toBe(end);
        assertNoUnexpectedConsole(d.console);
      } finally {
        await d.close();
      }
    }
  });

  it('the rotate hint: upright phones only, a line of its own that covers nothing, never pausing; its OK', async () => {
    for (const device of DEVICES) {
      const d = await openDevice(browser, device, { pausedClock: true });
      try {
        await harness(d, 'online-board');
        const upright = PHONE_UPRIGHT(device);
        expect(await d.page.locator('.rotate-hint').isVisible(), device.name).toBe(upright);
        if (!upright) continue;
        expect(await d.page.innerText('.rotate-hint')).toMatch(/^Turn your phone sideways/);
        expect(await misplaced(d.page), `${device.name}: under the hint`).toEqual([]);
        // The game goes on beside it: the countdown runs, and the board takes a tap.
        const before = await d.page.textContent('#priority-timer');
        await advance(d.context, 3000);
        expect(await d.page.textContent('#priority-timer'), 'the clock runs beside the hint').not.toBe(before);
        await tap(d.page, '#btn-more');
        expect([await d.page.locator('.more-list').isVisible(), await d.page.locator('.rotate-hint').isVisible()]).toEqual([true, true]);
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

  it('the gold buttons of the Rituals window can be read: at rest, faded, under the mouse, with the keyboard on them', async () => {
    const d = await openDevice(browser, DESKTOPS[1], { pausedClock: true });
    const { page } = d;
    try {
      const faint = async () => {
        await page.waitForTimeout(150); // the colour takes a moment to change
        return (await inspect(page)).problems.filter((problem) => problem.startsWith('contrast '));
      };
      await harness(d, 'board');
      await page.click('#btn-rituals');
      expect(await page.locator('.rituals-menu button:disabled').count()).toBeGreaterThan(0);
      expect(await faint()).toEqual([]);
      for (const which of [':disabled', ':enabled']) {
        await page.hover(`.rituals-menu button${which}`, { force: true });
        expect(await faint(), `hover ${which}`).toEqual([]);
      }
      await page.focus('.rituals-menu button:enabled');
      expect(await faint(), 'focus').toEqual([]);
    } finally {
      await d.close();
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

  it("the player's side is in view first; wherever the field is scrolled, their life and the buttons are, on none of their cards and under nothing: with a finger, and in small windows with a mouse", async () => {
    const WINDOWS: readonly Device[] = [
      { name: 'window-390x844', width: 390, height: 844, dpr: 1 },
      { name: 'window-600x700', width: 600, height: 700, dpr: 1 },
      { name: 'window-800x600', width: 800, height: 600, dpr: 1 },
      { name: 'window-800x700', width: 800, height: 700, dpr: 1 },
    ];
    for (const device of [...DEVICES, ...WINDOWS]) {
      const d = await openDevice(browser, device, { pausedClock: true });
      try {
        for (const view of ['board', 'attackers', 'blocks', 'online-board', 'ritual-ready'] as const) {
          await harness(d, view);
          // A window held upright gets the hint too: a mouse clicks its OK.
          if (device.dpr > 1) await playAnyway(device, d.page);
          else if (await d.page.locator('.rotate-hint').isVisible()) await d.page.click('#btn-rotate-anyway');
          for (const place of ['first', 'top', 'middle'] as const) {
            const wrong = await d.page.evaluate((place) => {
              const field = document.querySelector('.game-area')!;
              if (place === 'top') field.scrollTop = 0;
              if (place === 'middle') field.scrollTop = (field.scrollHeight - field.clientHeight) / 2;
              const found = place === 'first' && field.scrollTop + field.clientHeight < field.scrollHeight - 1 ? ["the field is not at the player's side"] : [];
              // What is scrolled out of the field lies under nothing. (A phone's field has no box of its own: all of it is in view.)
              const { top: from, bottom: to } = field.getClientRects().length > 0 ? field.getBoundingClientRect() : { top: 0, bottom: innerHeight };
              const cards = [...document.querySelectorAll<HTMLElement>('#btn-my-yard, #my-deck, #ritual-zone, .player-area .card[data-id]')];
              const popup = document.querySelector('.ritual-zone-popup');
              const life = document.querySelector<HTMLElement>('.my-wp-circle')!;
              life.style.pointerEvents = 'auto'; // a click goes through it: here it is asked for what lies on top
              for (const part of [life, ...document.querySelectorAll<HTMLElement>('.action-bar button')]) {
                const name = part.id || 'life';
                const b = part.getBoundingClientRect();
                if (b.left < 0 || b.top < 0 || b.right > innerWidth || b.bottom > innerHeight) found.push(`${name} out of view`);
                if (!part.contains(document.elementFromPoint((b.left + b.right) / 2, (b.top + b.bottom) / 2))) found.push(`something over ${name}`);
                for (const other of popup ? [...cards, popup] : cards) {
                  const o = other.getBoundingClientRect();
                  const [left, right, top, bottom] = [Math.max(b.left, o.left), Math.min(b.right, o.right), Math.max(b.top, o.top, from), Math.min(b.bottom, o.bottom, to)];
                  if (right - left < 2 || bottom - top < 2) continue;
                  // Where the two meet, the one drawn on top is the one a click reaches. (Never the popup, which lets clicks through.)
                  const hit = document.elementFromPoint((left + right) / 2, (top + bottom) / 2);
                  if (other === popup) found.push(`the ritual's box over ${name}`);
                  else if (hit && part.contains(hit)) found.push(`${name} over ${other.id || (other as HTMLElement).dataset.def}`);
                }
              }
              return found;
            }, place);
            expect(wrong, `${device.name}, ${view}, ${place}`).toEqual([]);
          }
        }
      } finally {
        await d.close();
      }
    }
  });
});
