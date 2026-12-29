import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Browser, Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { launchChrome } from '../lib/browser.ts';
import { ConsoleCapture, assertNoUnexpectedConsole } from '../lib/console.ts';
import { TEST_RESULTS_DIR } from '../lib/paths.ts';

/**
 * The words of a match's chat in the player's ritual zone (src/ui/ChatSlate.ts, src/styles/slate.css), on every kind of
 * board: with an empty zone, with one card in it and with two. The words stand inside the zone, clear of its cards and as
 * large as there is room for; nothing on the board moves for them, and a press on them is the zone's; they stay for a few
 * seconds, then they get smaller and are gone. The tab beside the zone lies on none of the player's cards.
 *
 * On the harness page of the board's suite (harness.ts). Each picture goes to test-results/board/.
 * No network but the dev server. From willow/: nice -n 19 npm run test:e2e:board
 */

/** `emote`: what "Good game" has in an empty zone at least, in px. */
const SIZES = [
  { name: 'a large window', width: 2560, height: 1440, emote: 32 },
  { name: 'a laptop', width: 1440, height: 900, emote: 32 },
  { name: 'a smaller window', width: 1280, height: 800, emote: 28 },
  { name: 'the smallest wide board', width: 901, height: 600, emote: 18 },
  { name: 'a tablet on its side', width: 1180, height: 820, touch: true, emote: 28 },
  { name: 'a tablet held upright', width: 820, height: 1180, touch: true, emote: 28 },
  { name: 'a phone', width: 390, height: 844, touch: true, emote: 20 },
  { name: 'a small phone', width: 375, height: 667, touch: true, emote: 20 },
  { name: "a small phone with the browser's bars", width: 375, height: 549, touch: true, emote: 16 }, // an iPhone SE in Safari
  { name: 'the smallest phone', width: 320, height: 568, touch: true, emote: 16 },
  { name: 'a phone on its side', width: 844, height: 390, touch: true, emote: 16 },
  { name: 'a small phone on its side', width: 667, height: 331, touch: true, emote: 14 },
] as const;
/** The harness's positions, by what lies in the ritual zone. */
const ZONES = { 'no card': 'play', 'one card': 'starting', 'two cards': 'waiting' } as const;
/** The longest message there is: 140 letters. */
const LONG = 'That was a very good attack. I did not see the second flyer coming at all, so now I need a minute to think about what I can still do here ok';
/** "Good game" stands there for four seconds and a little, by its letters, and goes in 1.2 (ChatSlate.ts). */
const STANDS_MS = 4_360;
const SHOTS_DIR = join(TEST_RESULTS_DIR, 'board');

interface Box { readonly left: number; readonly top: number; readonly right: number; readonly bottom: number }

describe("a match's words in the ritual zone", () => {
  const url = new URL('test/e2e/board/index.html', inject('e2eBaseURL')).href;
  let browser: Browser;

  beforeAll(async () => {
    mkdirSync(SHOTS_DIR, { recursive: true });
    browser = await launchChrome();
  });
  afterAll(async () => {
    await browser?.close();
  });

  /** The other player says it; then until it has come up from the foot of the zone, which takes .2 s. */
  const say = async (page: Page, text: string) => {
    await page.evaluate((words) => (window as unknown as { __board: { says(who: string, text: string): void } }).__board.says('them', words), text);
    await page.waitForFunction((words) => [...document.querySelectorAll('.slate-line')].some((line) => line.textContent!.includes(words)), text === ':gg:' ? 'Good game' : text);
    await page.waitForFunction(() => document.querySelector('.slate-lines')!.getAnimations().length === 0);
  };

  /** Where everything is: the zone and its cards, the newest words, the tab, and every other thing on the board. */
  const places = (page: Page) => page.evaluate(() => {
    const box = (el: Element | null) => {
      if (!el || el.getClientRects().length === 0) return null;
      const { left, top, right, bottom } = el.getBoundingClientRect();
      return { left: Math.round(left), top: Math.round(top), right: Math.round(right), bottom: Math.round(bottom) };
    };
    const all = (selector: string) => [...document.querySelectorAll(selector)].map(box).filter((one) => one !== null);
    const line = document.querySelector<HTMLElement>('.slate-line:last-child');
    const words = line?.querySelector('.slate-words') ?? null;
    const at = box(words);
    const under = at && document.elementFromPoint((at.left + at.right) / 2, (at.top + at.bottom) / 2);
    return {
      lines: document.querySelectorAll('.slate-line').length,
      words: at, text: words?.textContent ?? '', look: line?.dataset.look ?? '', px: words ? parseFloat(getComputedStyle(words).fontSize) : 0,
      pressed: under?.closest('#ritual-zone') !== null && under !== null,
      zone: box(document.querySelector('#ritual-zone')), inZone: all('#ritual-zone .card'),
      tab: box(document.querySelector('#btn-match-chat')), tabSays: document.querySelector('#btn-match-chat')?.textContent ?? '',
      cards: all('#hand-cards .card, .player-area .card'),
      board: all('.game-screen .card, .game-screen button, .game-screen .pile, .my-wp-circle, .opp-wp-circle, #priority-timer, #ritual-zone, #my-being-zone, #my-landscapes'),
    };
  });
  const apart = (a: Box, b: Box): boolean => a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top;
  const inside = (a: Box, b: Box): boolean => a.left >= b.left && a.right <= b.right && a.top >= b.top && a.bottom <= b.bottom;

  it.each(SIZES)('$name, $width x $height', async ({ width, height, emote, ...size }) => {
    const touch = 'touch' in size;
    const context = await browser.newContext({ viewport: { width, height }, ...(touch ? { hasTouch: true, isMobile: true } : {}) });
    try {
      await Promise.all(Object.entries(ZONES).map(async ([zone, scene]) => {
        const page = await context.newPage();
        const console = new ConsoleCapture(page);
        await page.goto(`${url}?scene=${scene}&around=casual&time=calm`);
        await page.waitForFunction(() => (window as unknown as { __board?: { ready: boolean } }).__board?.ready === true);
        await page.evaluate(() => document.querySelector<HTMLElement>('.rotate-hint button')?.click());
        await page.mouse.move(1, 1);
        await page.evaluate(() => document.fonts.ready);
        await expect.poll(async () => (await places(page)).tab !== null, { message: `${zone}: the tab` }).toBe(true);
        const before = await places(page);
        expect(before.lines, `${zone}: nothing is written yet`).toBe(0);

        const said = Date.now();
        await say(page, ':gg:');
        const now = await places(page);
        expect(now.lines, `${zone}: the words`).toBe(1);
        await page.screenshot({ path: join(SHOTS_DIR, `slate-${width}x${height}-${zone.replace(' ', '-')}.png`) });
        expect([now.text, inside(now.words!, now.zone!), now.pressed], `${zone}: in the zone, and a press on them is the zone's`).toEqual(['Good game', true, true]);
        expect(now.inZone.filter((card) => !apart(card, now.words!)), `${zone}: clear of its cards`).toEqual([]);
        expect(now.px, `${zone}: large`).toBeGreaterThanOrEqual(zone === 'no card' ? emote : 12);
        expect(now.board, `${zone}: nothing on the board moves for them`).toEqual(before.board);
        // The tab stands at the zone's left side, in the window and on none of the player's cards; it counts what is new.
        expect(now.tabSays, zone).toBe('Chat1');
        expect([Math.abs(now.tab!.right - now.zone!.left) <= 3, now.tab!.left >= 0, now.tab!.bottom <= height], `${zone}: the tab`).toEqual([true, true, true]);
        expect(now.cards.filter((card) => !apart(card, now.tab!)), `${zone}: the tab lies on no card`).toEqual([]);
        if (touch) expect(Math.min(now.tab!.right - now.tab!.left, now.tab!.bottom - now.tab!.top), `${zone}: a finger's tab`).toBeGreaterThanOrEqual(43);

        // They stay for a few seconds, get smaller and are gone; the zone is as it was.
        await expect.poll(() => page.locator('.slate-line.is-going').count(), { message: `${zone}: they go`, timeout: 12_000, interval: 60 }).toBe(1);
        expect(Date.now() - said, `${zone}: not at once`).toBeGreaterThanOrEqual(STANDS_MS - 100);
        await expect.poll(async () => (await places(page)).lines, { message: `${zone}: gone`, timeout: 6_000, interval: 60 }).toBe(0);
        expect((await places(page)).board, `${zone}: the board as it was`).toEqual(before.board);

        // Of the longest message at least the start stands there, wherever there is room for a line.
        await say(page, LONG);
        const long = await places(page);
        await page.screenshot({ path: join(SHOTS_DIR, `slate-${width}x${height}-${zone.replace(' ', '-')}-long.png`) });
        expect([long.text, long.px >= 12, long.look !== 'cut' || height < 1000], `${zone}: the long message`).toEqual([LONG, true, true]);
        expect(long.board, `${zone}: nothing moves for it either`).toEqual(before.board);
        assertNoUnexpectedConsole([console], [{ id: 'icon', why: 'the harness page has no favicon', text: /404/, url: /favicon/ }]);
      }));
    } finally {
      await context.close().catch(() => {});
    }
  }, 60_000);

  /** How much of a thing the pointer finds, in hundredths. */
  const free = (page: Page, selector: string) => page.evaluate((sel) => {
    const el = document.querySelector(sel);
    const r = el?.getBoundingClientRect();
    if (!el || !r?.width) return -1;
    let all = 0, found = 0;
    for (let x = r.left + 3; x < r.right; x += 6) for (let y = r.top + 3; y < r.bottom; y += 6) {
      all++;
      const hit = document.elementFromPoint(x, y);
      if (hit && (el.contains(hit) || hit.contains(el))) found++;
    }
    return Math.round((100 * found) / all);
  }, selector);

  it('on a low small board the stack and a message stand beside the ritual zone: its words and its tab stay in sight', async () => {
    await Promise.all([[768, 720], [800, 700], [900, 860]].map(async ([width, height]) => {
      const context = await browser.newContext({ viewport: { width: width!, height: height! } });
      try {
        const page = await context.newPage();
        for (const scene of ['told', 'cancel']) { // a message and one card on the stack; three cards
          await page.goto(`${url}?scene=${scene}&around=casual&time=calm&as=premium`);
          await page.waitForFunction(() => (window as unknown as { __board?: { ready: boolean } }).__board?.ready === true);
          await page.waitForTimeout(400); // the stack's window comes in .3 s
          await say(page, 'good luck');
          const at = `${width} x ${height}, ${scene}`;
          for (const part of ['#ritual-zone', '#btn-match-chat', '.stack-popup', '#btn-pass-in-stack', ...(scene === 'told' ? ['.is-aside > .dialog'] : [])]) expect(await free(page, part), `${at}: ${part}`).toBeGreaterThanOrEqual(95);
          await page.click('#btn-match-chat');
          await expect.poll(() => free(page, '.matchchat-panel'), { message: `${at}: the open tab lies over the stack and the message` }).toBeGreaterThanOrEqual(98);
        }
      } finally {
        await context.close().catch(() => {});
      }
    }));
  }, 60_000);

  it('the emotes that the tab brings out: a second press on the same spot puts them away and says nothing, and the Rules panel does not cover them', async () => {
    const sizes = [[375, 549, 'touch'], [360, 560, 'touch'], [320, 568, 'touch'], [390, 844, 'touch'], [667, 331, 'touch'], [820, 1180, 'touch'], [1024, 768, 'touch'], [901, 600, 'rules'], [1024, 700, 'rules'], [1440, 900, 'rules']] as const;
    await Promise.all(sizes.map(async ([width, height, how]) => {
      const touch = how === 'touch';
      const context = await browser.newContext({ viewport: { width, height }, ...(touch ? { hasTouch: true, isMobile: true } : {}) });
      try {
        const page = await context.newPage();
        for (const scene of ['play', 'waiting']) { // no card in the zone; two
          const at = `${width} x ${height}, ${scene}`;
          await page.goto(`${url}?scene=${scene}&around=casual&time=calm&as=premium`);
          await page.waitForFunction(() => (window as unknown as { __board?: { ready: boolean } }).__board?.ready === true);
          if (how === 'rules') await page.click('#btn-rules-tab');
          const middle = async () => {
            const { left, top, right, bottom } = (await places(page)).tab!;
            return [(left + right) / 2, (top + bottom) / 2] as const;
          };
          let [x, y] = await middle();
          const press = () => (touch ? page.touchscreen.tap(x, y) : page.mouse.click(x, y));
          if (await page.locator('.rotate-hint button').isVisible()) { // it takes room from the board: there only a quick second tap is sure
            await press();
            await press();
            expect([await page.locator('#match-chat-panel').isVisible(), (await places(page)).lines], `${at}, with the hint`).toEqual([false, 0]);
            await page.click('.rotate-hint button');
            [x, y] = await middle();
          }
          await press();
          const covered = () => page.evaluate(() => [...document.querySelectorAll<HTMLElement>('#match-chat-panel :is(button, input)')].flatMap((key) => {
            const r = key.getBoundingClientRect();
            return r.width === 0 || key.contains(document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2)) ? [] : [key.textContent || key.id];
          }));
          expect(await page.locator('#match-chat-panel').isVisible(), at).toBe(true);
          await expect.poll(covered, { message: `${at}: every key is free` }).toEqual([]);
          await press();
          await page.waitForTimeout(100);
          expect([await page.locator('#match-chat-panel').isVisible(), (await places(page)).lines], at).toEqual([false, 0]);
        }
      } finally {
        await context.close().catch(() => {});
      }
    }));
  }, 60_000);

  it('what a card says under the pointer lies over the tab', async () => {
    const places = [['play', '#hand-cards', 1440, 900], ['play', '#hand-cards', 1280, 800], ['crowd', '#ritual-zone', 1440, 900], ['crowd', '#ritual-zone', 901, 600]] as const;
    await Promise.all(places.map(async ([scene, where, width, height]) => {
      const context = await browser.newContext({ viewport: { width, height } });
      try {
        const page = await context.newPage();
        await page.goto(`${url}?scene=${scene}&around=casual&time=calm&as=premium`);
        await page.waitForFunction(() => (window as unknown as { __board?: { ready: boolean } }).__board?.ready === true);
        await page.addStyleTag({ content: '.tooltip { pointer-events: auto !important; }' }); // so that it is found where it lies
        let met = 0;
        for (const card of await page.locator(`${where} .card`).all()) {
          const at = (await card.boundingBox())!;
          await page.mouse.move(at.x + 12, at.y + at.height * 0.6);
          await page.waitForTimeout(200); // the card comes up in .15 s
          const over = await card.evaluate((el) => {
            const tip = el.querySelector('.tooltip')!, a = tip.getBoundingClientRect(), b = document.querySelector('#btn-match-chat')!.getBoundingClientRect();
            const [left, top, right, bottom] = [Math.max(a.left, b.left), Math.max(a.top, b.top), Math.min(a.right, b.right), Math.min(a.bottom, b.bottom)];
            return a.width && left < right && top < bottom ? tip.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2)) : null;
          });
          expect(over, `${width} x ${height}, ${where}`).not.toBe(false);
          if (over) met++;
          await page.mouse.move(1, 1);
        }
        expect(met, `${width} x ${height}, ${where}: a hint reaches the tab`).toBeGreaterThan(0);
      } finally {
        await context.close().catch(() => {});
      }
    }));
  }, 60_000);

  it('on the small board what a card of the zone says keeps clear of the tab, and in the window', async () => {
    await Promise.all(([[601, 600], [700, 700], [820, 1180], [900, 1000]] as const).map(async ([width, height]) => {
      const context = await browser.newContext({ viewport: { width, height } });
      try {
        const page = await context.newPage();
        for (const scene of ['starting', 'waiting', 'crowd']) { // one card, two, four
          await page.goto(`${url}?scene=${scene}&around=casual&time=calm`);
          await page.waitForFunction(() => (window as unknown as { __board?: { ready: boolean } }).__board?.ready === true);
          const cards = await page.locator('#ritual-zone .card').all();
          expect(cards.length).toBeGreaterThan(0);
          for (const card of cards) {
            const at = (await card.boundingBox())!;
            await page.mouse.move(at.x + 12, at.y + at.height * 0.6);
            const tip = card.locator('.tooltip');
            await tip.waitFor({ state: 'visible' });
            const [letters, right] = await tip.evaluate((el) => {
              const words = document.createRange();
              words.selectNodeContents(el);
              return [words.getBoundingClientRect().left, el.getBoundingClientRect().right];
            });
            const tab = (await page.locator('#btn-match-chat').boundingBox())!;
            expect(letters, `${width} x ${height}, ${scene}`).toBeGreaterThanOrEqual(tab.x + tab.width);
            expect(right, `${width} x ${height}, ${scene}`).toBeLessThanOrEqual(width);
            await page.mouse.move(1, 1);
          }
        }
      } finally {
        await context.close().catch(() => {});
      }
    }));
  }, 60_000);
});
