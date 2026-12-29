import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Browser, Locator, Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { launchChrome } from '../lib/browser.ts';
import { ConsoleCapture, assertNoUnexpectedConsole } from '../lib/console.ts';
import { TEST_RESULTS_DIR } from '../lib/paths.ts';
import { versionProblems } from '../lib/versionLabel.ts';
import { problems, type Asked } from './look.ts';

/**
 * The board of a window with room for it (src/styles/board.css, GameScreen's wideFrame), in set positions
 * from the harness page (harness.ts: a local game, or an online one on a stand-in controller), in nine
 * window sizes, from a full screen of 2560 x 1440 to the smallest that has it, and on two tablets. In every
 * one: all cards of both sides in view, nothing over them, text of 12 px at least, buttons that can be pressed
 * (look.ts).
 * Then each player's piles by their hand and what they say at once, the Rules tab beside the stack and Pass
 * Priority, a Cancel's choice of a card on the stack, and what moves: the card under the pointer, the rows from phase to phase, the window's size, the chat,
 * the keyboard, and where Pass Priority stands.
 * Each picture goes to test-results/board/.
 *
 * No network but the dev server. From willow/: nice -n 19 npm run test:e2e:board
 */

const SIZES = [[2560, 1440], [1920, 1080], [1440, 900], [1280, 800], [1280, 720], [1366, 640], [1024, 768], [960, 600], [901, 600]] as const;
const [, , LAPTOP, , LOW, , SQUARE, , SMALLEST] = SIZES;
const TABLETS = [[1180, 820], [1024, 690]] as const;
/** The harness's positions, and an online match's own items around some of them. */
const SCENES = [
  'play', 'crowd', 'tapped', 'attack', 'buttons', 'charge', 'horde', 'block', 'answer', 'cancel', 'choosing', 'early', 'waiting', 'starting', 'both', 'bare', 'play&local', 'crowd&local',
  'blocks', 'blocked', 'overrun', 'blocks&around=ranked&notices', 'overrun&around=casual&notices',
  'crowd&around=casual&notices', 'block&around=ranked&notices', 'attack&around=casual&notices', 'answer&around=ranked', 'charge&around=casual',
  'crowd&time=rope&around=ranked', 'attack&time=extra&around=casual', 'block&time=low&around=ranked', 'play&time=theirs&around=casual',
];
/** Twenty letters, the longest name there is. */
const LONGEST = 'Bartholomew_the_2nd_';
const MOUSE: Asked = { button: 24, strip: 14, text: 12 };
const FINGER: Asked = { button: 44, strip: 14, text: 12 };
const SHOTS_DIR = join(TEST_RESULTS_DIR, 'board');

type Size = readonly [width: number, height: number];

describe('the board of a wide window', () => {
  const url = new URL('test/e2e/board/index.html', inject('e2eBaseURL')).href;
  let browser: Browser;

  beforeAll(async () => {
    mkdirSync(SHOTS_DIR, { recursive: true });
    browser = await launchChrome();
  });
  afterAll(async () => {
    await browser?.close();
  });

  /** One page in a window of that size, for `use`; an error in its console fails the test. */
  async function inWindow([width, height]: Size, use: (page: Page) => Promise<void>, touch = false): Promise<void> {
    const context = await browser.newContext({ viewport: { width, height }, ...(touch ? { hasTouch: true, isMobile: true } : {}) });
    try {
      const page = await context.newPage();
      const console = new ConsoleCapture(page);
      await use(page);
      // The page has no icon of its own to give.
      assertNoUnexpectedConsole([console], [{ id: 'icon', why: 'the harness page has no favicon', text: /404/, url: /favicon/ }]);
    } finally {
      await context.close().catch(() => {});
    }
  }

  /** `scene` with its query, e.g. "crowd&local"; the pointer is out of the way. */
  async function show(page: Page, scene: string): Promise<void> {
    await page.goto(`${url}?scene=${scene}`);
    await page.waitForFunction(() => (window as unknown as { __board?: { ready: boolean } }).__board?.ready === true);
    await page.mouse.move(1, 1);
    await page.evaluate(() => document.fonts.ready);
  }

  async function look(page: Page, name: string, asked: Asked): Promise<string[]> {
    const { width, height } = page.viewportSize()!;
    await page.screenshot({ path: join(SHOTS_DIR, `${width}x${height}-${name.replace(/[^a-z0-9]+/gi, '-')}.png`) });
    return page.evaluate(problems, asked);
  }

  /**
   * Where the piles stand: the other player's deck and yard side by side in the bar at the top, before their WP; the
   * player's at the foot, left of the hand, the deck in the window's corner and the yard by it, both hanging off the
   * window's foot with their numbers in view.
   */
  const pilesPlace = (page: Page): Promise<string[]> => page.evaluate(() => {
    const out: string[] = [];
    const box = (sel: string) => document.querySelector(sel)!.getBoundingClientRect();
    for (const [deck, yard] of [['#opp-deck', '#btn-opp-yard'], ['#my-deck', '#btn-my-yard']]) {
      const a = box(deck), b = box(yard);
      if (b.left < a.right) out.push(`${yard} is not right of ${deck}`);
      if (b.left - a.right > 24) out.push(`${yard} stands ${Math.round(b.left - a.right)} px from ${deck}`);
    }
    const bar = box('.game-info-bar'), wp = box('.opp-wp-circle');
    for (const id of ['#opp-deck', '#btn-opp-yard']) {
      const r = box(id);
      if (r.top < bar.top - 1 || r.bottom > bar.bottom + 1) out.push(`${id} is not in the bar at the top`);
      if (r.right > wp.left) out.push(`${id} is not left of the other player's WP`);
    }
    const hand = box('#hand-cards');
    if (box('#my-deck').left > 40) out.push(`#my-deck stands ${Math.round(box('#my-deck').left)} px from the window's left edge`);
    for (const id of ['#my-deck', '#btn-my-yard']) {
      const r = box(id), count = box(`${id} .pile-count`);
      if (r.right > hand.left) out.push(`${id} reaches into the hand`);
      if (r.bottom <= innerHeight) out.push(`${id} does not hang off the window's foot`);
      if (count.top < 0 || count.bottom > innerHeight) out.push(`${id}'s number is not in view`);
    }
    return out;
  });

  /** A tip whole in the window, and on top of what is under it. (A tip lets the pointer through: it is asked for a moment to take it.) */
  const onTop = (tip: Locator): Promise<boolean> => tip.evaluate((el: HTMLElement) => {
    const r = el.getBoundingClientRect();
    el.style.pointerEvents = 'auto';
    const hit = document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2);
    el.style.pointerEvents = '';
    return r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight && hit !== null && el.contains(hit);
  });

  /** Pass Priority until the stack has resolved and its window says what each card did (Willow may answer first). */
  async function passUntilTold(page: Page): Promise<void> {
    const told = page.locator('#stack-result-overlay');
    for (let i = 0; i < 40 && (await told.count()) === 0; i++) {
      const pass = page.locator('#btn-pass-priority:enabled, #btn-pass-in-stack:enabled').first();
      if (await pass.isVisible()) await pass.click();
      await page.waitForTimeout(500);
    }
    await told.waitFor();
  }

  for (const size of SIZES) {
    it(`${size.join(' x ')}: every card in view, nothing over it, and all of it readable`, () => inWindow(size, async (page) => {
      for (const scene of SCENES) {
        await show(page, scene);
        expect(await page.locator('.game-screen.wide').count(), 'the wide board').toBe(1);
        expect(await look(page, scene, MOUSE), scene).toEqual([]);
        expect(await pilesPlace(page), `${scene}: the piles`).toEqual([]);
        expect(await versionProblems(page), `${scene}: the version`).toEqual([]);
      }
      // The longest name is cut after the clock, where it says whose time it is, and in a small window where it says whose
      // turn it is. Nowhere does it push anything.
      for (const time of ['notices', 'time=theirs']) {
        await show(page, `crowd&around=ranked&${time}&name=${LONGEST}`);
        expect((await look(page, `longest-name-${time}`, MOUSE)).filter((line) => !/\((priority-timer|center-turn-label[^)]*)\) is cut off/.test(line)), `${LONGEST}, ${time}`).toEqual([]);
      }
      expect(await page.locator('#priority-timer').innerText()).toMatch(/^\d+s · Bart/);
    }));
  }

  for (const size of TABLETS) {
    it(`a tablet, ${size.join(' x ')}: the same, with controls for a finger`, () => inWindow(size, async (page) => {
      for (const scene of SCENES) {
        await show(page, scene);
        expect(await look(page, `tablet-${scene}`, FINGER), scene).toEqual([]);
        expect(await pilesPlace(page), `${scene}: the piles`).toEqual([]);
        expect(await versionProblems(page), `${scene}: the version`).toEqual([]);
      }
    }, true));
  }

  // The version in the corner (N20.12) on the board of a phone and of a tablet held upright, in every position.
  for (const size of [[390, 844], [844, 390], [768, 1024]] as const) {
    it(`${size.join(' x ')}, a touch screen: the version in the corner lies over nothing`, () => inWindow(size, async (page) => {
      for (const scene of SCENES) {
        await show(page, scene);
        expect(await versionProblems(page), scene).toEqual([]);
      }
    }, true));
  }

  for (const size of [LAPTOP, SMALLEST]) {
    it(`${size.join(' x ')}: the piles by each player's hand; over one, or on it with the keyboard, what it holds at once`, () => inWindow(size, async (page) => {
      await show(page, 'crowd');
      expect(await pilesPlace(page)).toEqual([]);
      const tip = (id: string) => page.locator(`#${id} > .pile-tip`);
      expect(await page.locator('.pile-tip:visible').count()).toBe(0);
      for (const [id, words] of [
        ['my-deck', /^Your deck: \d+ cards? left$/], ['opp-deck', /^.+'s deck: \d+ cards? left$/], ['btn-my-yard', /^Your yard: \d+ cards?.* · click to open$/],
      ] as const) {
        await page.hover(`#${id}`);
        // At once: not after a wait, as the browser's own tip comes.
        expect(await tip(id).isVisible(), id).toBe(true);
        expect(await tip(id).innerText(), id).toMatch(words);
        expect(await onTop(tip(id)), `${id}: its tip whole and on top`).toBe(true);
        await page.mouse.move(1, 1);
        expect(await tip(id).isVisible(), id).toBe(false);
      }
      // The keyboard: Tab onto the deck, and its tip is there; Tab on, and it goes.
      for (let i = 0; i < 60 && (await page.evaluate(() => document.activeElement?.id)) !== 'my-deck'; i++) await page.keyboard.press('Tab');
      expect(await tip('my-deck').isVisible(), 'on the keyboard').toBe(true);
      await page.keyboard.press('Tab');
      expect(await tip('my-deck').isVisible()).toBe(false);
    }));
  }

  it('a tablet: a tap on a deck says what it holds, for two seconds', () => inWindow(TABLETS[0], async (page) => {
    await show(page, 'play&local');
    expect(await pilesPlace(page)).toEqual([]);
    const tip = page.locator('#opp-deck > .pile-tip');
    await page.tap('#opp-deck');
    expect(await tip.isVisible()).toBe(true);
    expect(await onTop(tip)).toBe(true);
    await page.waitForTimeout(2300);
    expect(await tip.isVisible()).toBe(false);
  }, true));

  for (const size of [LAPTOP, SMALLEST]) {
    it(`${size.join(' x ')}: "?" opens the Rules tab over the left of the board, the stack and Pass Priority free, and Pass passes with it open`, () => inWindow(size, async (page) => {
      const moves = () => page.evaluate(() => (window as unknown as { __board: { moves(): string[] } }).__board.moves());
      await show(page, 'cancel');
      await page.keyboard.press('Shift+Slash');
      expect(await page.evaluate(() => document.activeElement?.id)).toBe('rules-search');
      await page.keyboard.type('cancel');
      await page.screenshot({ path: join(SHOTS_DIR, `${size.join('x')}-rules.png`) });
      expect(await page.evaluate(() => {
        const out: string[] = [];
        const panel = document.querySelector('#rules-panel')!.getBoundingClientRect();
        if (panel.left < 0 || panel.top < 0 || panel.right > innerWidth || panel.bottom > innerHeight) out.push('the panel is not whole in the window');
        // Each is on top near its corners (6 px in: a pixel corner is notched 4 px) and in its middle.
        for (const sel of ['.stack-col', '#btn-pass-priority', '#btn-rules-tab']) {
          const el = document.querySelector(sel);
          if (!el) {
            out.push(`no ${sel}`);
            continue;
          }
          const r = el.getBoundingClientRect();
          for (const [x, y] of [[r.left + 6, r.top + 6], [r.right - 6, r.top + 6], [r.left + 6, r.bottom - 6], [r.right - 6, r.bottom - 6], [(r.left + r.right) / 2, (r.top + r.bottom) / 2]]) {
            const top = document.elementFromPoint(x, y);
            if (!top || !el.contains(top)) out.push(`${sel} is under ${top?.id || top?.className || 'nothing'} at ${Math.round(x)},${Math.round(y)}`);
          }
        }
        for (const el of document.querySelectorAll('#rules-panel *')) {
          if (![...el.childNodes].some((n) => n.nodeType === 3 && (n.textContent ?? '').trim() !== '')) continue;
          const px = parseFloat(getComputedStyle(el).fontSize);
          if (px < 12) out.push(`the text "${(el.textContent ?? '').trim().slice(0, 30)}" is ${px} px`);
        }
        return out;
      })).toEqual([]);
      await page.click('#btn-pass-priority');
      expect(await moves()).toEqual(['passPriority']);
      expect([await page.locator('#rules-panel').isVisible(), await page.inputValue('#rules-search')]).toEqual([true, 'cancel']);
      await page.keyboard.press('Escape');
      expect(await page.locator('#rules-panel').isVisible()).toBe(false);
    }));
  }

  for (const size of [LAPTOP, SMALLEST]) {
    it(`${size.join(' x ')}: the dialogs are readable, and every button of theirs can be reached`, () => inWindow(size, async (page) => {
      const dialogs: Array<[name: string, scene: string, open: (page: Page) => Promise<void>]> = [
        ['settings', 'play&local', (p) => p.click('#btn-settings')],
        ['stop', 'play&local', (p) => p.click('#btn-stop-auto')],
        ['pause', 'play&local', async (p) => { await p.click('#btn-settings'); await p.click('#btn-settings-pause'); }],
        ['concede', 'play', async (p) => { await p.click('#btn-settings'); await p.click('#btn-settings-concede'); }],
        ['rituals', 'crowd', (p) => p.click('#btn-rituals')],
        ['study', 'studying', async (p) => { await p.click('#btn-rituals'); await p.click('#btn-ritual-study'); }],
        ['yard', 'crowd', (p) => p.click('#btn-my-yard')],
        ['yard-to-cast-from', 'studying', (p) => p.click('#btn-my-yard')],
        ['yard-why-not', 'waiting', async (p) => { await p.click('#btn-my-yard'); await p.click('.card[data-def="cancel"] > .yard-press'); }],
        ['yard-target', 'studying', async (p) => { await p.click('#btn-my-yard'); await p.click('.card[data-def="spike"] > .yard-press'); }],
        ['yard-price', 'studying', async (p) => {
          await p.click('#btn-my-yard');
          await p.click('.card[data-def="spike"] > .yard-press');
          await p.click('#yard-aim-overlay [data-target="opponent"]');
          await p.click('.give-card:has-text("Merfolk")');
        }],
        ['last-breath', 'crowd', (p) => p.click('#btn-last-breath')],
        ['target', 'play', (p) => p.click('#hand-cards .card[data-def="ignite"]')],
        ['cancel-for-an-ancient', 'crowd', (p) => p.click('#hand-cards .card[data-def="cancel"]')],
        ['discard-three', 'crowd', (p) => p.click('#btn-discard-three')],
        ['wasp', 'wasp', (p) => p.click('#hand-cards .card[data-def="wasp"]')],
        ['ancient-target', 'play', async (p) => {
          await p.click('.player-area .ancient-col .card');
          await p.click('#card-sheet .card-sheet-item[data-item="use-ancient"]');
        }],
        ['cavern', 'play&local&ancient=cavern_of_the_see', async (p) => {
          await p.click('.player-area .ancient-col .card');
          await p.click('#card-sheet .card-sheet-item[data-item="use-ancient"]');
          await p.click('#btn-question-confirm');
        }],
        ['card-box', 'crowd', async (p) => {
          const at = await strip(p.locator('#my-landscapes .card').first());
          await p.mouse.click(at.x, at.y, { button: 'right' });
        }],
        ['stack-result', 'cancel&local', passUntilTold],
      ];
      for (const [name, scene, open] of dialogs) {
        await show(page, scene);
        await open(page);
        expect(await page.locator('.overlay').count(), name).toBeGreaterThan(0);
        expect(await look(page, `dialog-${name}`, MOUSE), name).toEqual([]);
      }
    }));
  }

  for (const size of [LAPTOP, SMALLEST]) {
    it(`${size.join(' x ')}: one click casts a Cancel at the newest of theirs; dragged, the stack's pile opens out and it takes the card it is let go on; with none of theirs left a click on a card there`, () => inWindow(size, async (page) => {
      const board = () => page.evaluate(() => {
        const b = (window as unknown as { __board: { moves(): string[]; state(): { stack: Array<{ target?: string }> } } }).__board;
        return { moves: b.moves(), target: b.state().stack.at(-1)?.target };
      });
      const choosing = page.locator('.stack-col.is-choosing');
      const cancel = '#hand-cards .card[data-def="cancel"]';
      const line = () => page.locator('.center-phase-desc').innerText();
      /** The cards of the opened pile whose button is not on top, in the middle of the part of it in view. */
      const covered = () => page.evaluate(() => [...document.querySelectorAll('.stack-pick')].flatMap((b) => {
        const r = b.getBoundingClientRect();
        const hit = document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2);
        return hit === b ? [] : [`${b.getAttribute('aria-label')} is under ${hit?.className || 'nothing'}`];
      }));
      const middle = async (target: Locator) => {
        const box = (await target.boundingBox())!;
        return [box.x + box.width / 2, box.y + box.height / 2] as const;
      };

      await show(page, 'cancel');
      const [top, mine] = await page.locator('.stack-col .stack-entry').evaluateAll((all) => all.map((e) => (e as HTMLElement).dataset.cancelAt));
      await page.click(cancel);
      expect(await board()).toEqual({ moves: ['playCard'], target: top });
      expect([await choosing.count(), await page.locator('.overlay').count()]).toEqual([0, 0]);

      // Dragged: the pile opens under way. Escape, and it is closed; then onto the second card from the top, the player's own.
      await show(page, 'cancel');
      for (const back of [true, false]) {
        await page.mouse.move(...await middle(page.locator(cancel).first()));
        await page.mouse.down();
        await page.mouse.move(...await middle(page.locator('.center-phase-desc')), { steps: 6 });
        expect([await choosing.count(), await line(), await covered()]).toEqual([1, 'Let your Cancel go on the card that it takes.', []]);
        if (back) {
          await page.keyboard.press('Escape');
          await page.mouse.up();
          expect([await choosing.count(), (await board()).moves]).toEqual([0, []]);
          continue;
        }
        const second = page.locator('.stack-pick').nth(1);
        await page.mouse.move(...await middle(second), { steps: 6 });
        // The card under the pointer shows that it is meant, and no other one.
        await expect.poll(() => page.locator('.stack-col .stack-entry .card').evaluateAll((all) => all.map((c) => getComputedStyle(c).outlineWidth))).toEqual(['2px', '3px', '2px']);
        await page.mouse.up();
        expect(await board()).toEqual({ moves: ['playCard'], target: mine });
        expect(await choosing.count()).toBe(0);
      }

      await show(page, 'choosing');
      expect([await choosing.count(), await page.locator('.overlay').count(), await line(), await covered()])
        .toEqual([1, 0, 'Click the card on the stack that your Cancel takes. Escape: not now.', []]);
      await page.keyboard.press('Escape');
      expect(await choosing.count()).toBe(0);
      await page.click(cancel);
      expect(await choosing.count()).toBe(1);
      await page.click(cancel);
      expect([await choosing.count(), (await board()).moves]).toEqual([0, []]);
      await page.click(cancel);
      const third = page.locator('.stack-pick').nth(2);
      const at = await third.getAttribute('data-cancel-at');
      await third.click();
      expect(await board()).toEqual({ moves: ['playCard'], target: at });
      expect(await choosing.count()).toBe(0);
    }));
  }

  for (const size of [...SIZES, ...TABLETS]) {
    it(`${size.join(' x ')}: a message stands aside: the stack, the sentence, the hand, the clock and Pass Priority are free under it, and the Cancel goes out`, () => inWindow(size, async (page) => {
      await show(page, 'told&time=calm');
      expect(await page.locator('.overlay.is-aside').count()).toBe(1);
      // Each of them is what the pointer finds, in the middle of the part of it in view.
      expect(await page.evaluate(() => ['.stack-col .stack-entry .card', '.center-phase-desc', '#hand-cards .card[data-def="cancel"]', '#btn-pass-in-stack, #btn-pass-priority', '#btn-settings', '#btn-told-ok']
        .flatMap((sel) => {
          const el = document.querySelector<HTMLElement>(sel);
          if (!el) return [`${sel} is not there`];
          const r = el.getBoundingClientRect();
          const hit = document.elementFromPoint((r.left + r.right) / 2, (Math.max(r.top, 0) + Math.min(r.bottom, innerHeight)) / 2);
          return hit && (el.contains(hit) || hit.contains(el)) && !hit.closest('.overlay:not(#their-ancient-overlay)') ? [] : [`${sel} is under ${hit?.id || hit?.className || 'nothing'}`];
        }))).toEqual([]);
      await page.waitForTimeout(1_100);
      await page.click('#hand-cards .card[data-def="cancel"]');
      expect(await page.evaluate(() => (window as unknown as { __board: { moves(): string[] } }).__board.moves())).toEqual(['playCard']);
      expect(await page.locator('.overlay').count()).toBe(0);
    }));
  }

  it("after a stack of three: the window says what each card did, until OK; Willow waits for it; in the windows' pixel frame", () => inWindow(LAPTOP, async (page) => {
    await show(page, 'cancel&local');
    await passUntilTold(page);
    const lines = await page.locator('#stack-result-overlay .told-list li').allInnerTexts();
    expect(lines.length, lines.join(' | ')).toBeGreaterThanOrEqual(3);
    expect(lines.every((line, i) => i >= 3 || /^\d+ · /.test(line)), lines.join(' | ')).toBe(true);
    const frame = await page.locator('#stack-result-overlay .dialog').evaluate((el) => {
      const css = getComputedStyle(el);
      return { border: css.borderTopWidth, dither: css.backgroundImage.includes('repeating-conic-gradient'), bevel: css.boxShadow.includes('inset') };
    });
    expect(frame).toEqual({ border: '3px', dither: true, bevel: true });
    const state = () => page.evaluate(() => JSON.stringify((window as unknown as { __board: { state(): unknown } }).__board.state()));
    const before = await state();
    await page.waitForTimeout(3000);
    expect(await state(), 'Willow waits while the window is open').toBe(before);
    await page.click('#btn-told-ok');
    expect(await page.locator('#stack-result-overlay').count()).toBe(0);
  }));

  it('the Ancient zones in gray pixel art, a tab over each; three Cancels on the stack each with its slight tilt while one is aimed', () => inWindow(LAPTOP, async (page) => {
    await show(page, 'choosing');
    expect(await page.locator('.ancient-col').evaluateAll((cols) => cols.map((col) => {
      const zone = col.querySelector('.ancient-zone');
      const css = zone && getComputedStyle(zone);
      return [col.querySelector('.ancient-tab')?.textContent, !!css && css.backgroundImage.includes('repeating-conic-gradient') && css.backgroundImage.includes('rgb(58, 58, 69)'), zone?.querySelectorAll('.card').length];
    }))).toEqual([['Ancient', true, 1], ['Ancient', true, 1]]);
    const turns = await page.locator('.stack-col.is-choosing .stack-pile > .stack-entry').evaluateAll((cards) => cards.map((c) => getComputedStyle(c).transform));
    expect(turns.length).toBe(4);
    expect(new Set(turns).size, 'no two cards of the pile lie exactly on top of each other').toBe(4);
  }));

  for (const size of [LAPTOP, SMALLEST]) {
    it(`${size.join(' x ')}: a ritual's tooltip under the mouse or the keyboard, whole in the window and over everything; through a drawing anew; none when switched off`, () => inWindow(size, async (page) => {
      const tip = page.locator('#ritual-tip');
      const said = async () => (await tip.innerText()).replace(/\s+/g, ' ').trim();
      const shows = async (target: Locator, starts: string): Promise<string> => {
        await target.hover();
        await tip.waitFor();
        const words = await said();
        expect(words.startsWith(starts), `${starts}: ${words}`).toBe(true);
        expect(await onTop(tip), `${starts}: the tooltip is whole in the window and on top`).toBe(true);
        expect(await target.getAttribute('aria-describedby')).toBe('ritual-tip');
        return words;
      };
      const none = async () => {
        await page.waitForTimeout(200);
        expect(await tip.count()).toBe(0);
      };

      await show(page, 'crowd');
      await shows(page.locator('#btn-rituals'), 'Rituals');
      await shows(page.locator('#btn-discard-three'), 'Discard 3, draw 1');
      await page.mouse.move(1, 1);
      await none();
      // The Rituals window opens under the resting mouse with nothing over it; its buttons have their tooltips, its list
      // names each ritual and explains it itself.
      await page.click('#btn-rituals');
      await none();
      expect(await shows(page.locator('#btn-ritual-study'), 'Study')).not.toContain('after every card of the stack');
      await page.locator('.rules-group .is-ritual', { hasText: 'Knowledge Draw' }).hover();
      await none();

      // Under the ritual zone: what each ritual is, and where it stands; the tags of the line between the sides.
      await show(page, 'starting');
      expect(await shows(page.locator('.ritual-way .way-entry').first(), 'Ignite Surge')).toContain('On the way: 1 of 4, next a Landscape');
      await shows(page.locator('.forms-tag').first(), 'Ignite Surge');
      // The keyboard: Tab onto a ritual shows its tooltip; Escape takes it away.
      await page.mouse.move(1, 1);
      await none();
      let named: string | null = null;
      for (let i = 0; i < 60 && named === null; i++) {
        await page.keyboard.press('Tab');
        named = await page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset.ritual ?? null);
      }
      expect(named, 'Tab reaches a ritual').not.toBeNull();
      await tip.waitFor();
      expect(await page.evaluate(() => document.activeElement?.getAttribute('aria-describedby'))).toBe('ritual-tip');
      await page.keyboard.press('Escape');
      await none();

      // A move draws the board anew: the tooltip stays on the button under the resting mouse, now a new one.
      await show(page, 'crowd');
      await shows(page.locator('#btn-discard-three'), 'Discard 3, draw 1');
      await page.$eval('#btn-discard-three', (el) => el.setAttribute('data-was', ''));
      await page.evaluate(() => (window as unknown as { __board: { nudge(): void } }).__board.nudge());
      await page.waitForFunction(() => !document.querySelector('#btn-discard-three')?.hasAttribute('data-was'));
      expect(await tip.count()).toBe(1);
      expect(await page.locator('#btn-discard-three').getAttribute('aria-describedby')).toBe('ritual-tip');
      expect(await onTop(tip)).toBe(true);

      // Off in the settings: none, and the plain title back; still off in a page opened again; on again.
      await page.click('#btn-settings');
      await page.click('#btn-settings-ritual-tips');
      expect(await page.locator('#btn-settings-ritual-tips').getAttribute('aria-pressed')).toBe('false');
      await page.click('#btn-settings-close');
      await page.hover('#btn-rituals');
      await none();
      expect(await page.locator('#btn-discard-three').getAttribute('title')).toBe('Three cards of your hand for a new one');
      await show(page, 'crowd');
      await page.hover('#btn-rituals');
      await none();
      await page.click('#btn-settings');
      await page.click('#btn-settings-ritual-tips');
      await page.click('#btn-settings-close');
      await shows(page.locator('#btn-rituals'), 'Rituals');
    }));
  }

  it("the words on the phases' bars: white, and dark on the End phase's yellow one, on a phone too", async () => {
    // On a phone what there is to do stands under the bar.
    for (const [size, words] of [[LAPTOP, '.center-phase-text, .center-phase-desc'], [[390, 844], '.center-phase-text'], [[844, 390], '.center-phase-text']] as const) {
      await inWindow(size, async (page) => {
        await show(page, 'play');
        const colors = await page.evaluate((onBar) => (['draw', 'play1', 'combat', 'end'] as const).map((phase) => {
          (window as unknown as { __board: { put(change: object): void } }).__board.put({ phase, combatStep: phase === 'combat' ? 'pre' : 'none' });
          return [...new Set([...document.querySelectorAll(onBar)].map((el) => getComputedStyle(el).color))];
        }), words);
        await page.screenshot({ path: join(SHOTS_DIR, `end-bar-${size[0]}.png`) });
        const white = ['rgb(255, 255, 255)'];
        expect(colors, size.join('x')).toEqual([white, white, white, ['rgb(21, 16, 31)']]);
      });
    }
  });

  it('along a full row the pointer brings up one card after the other, and what explains it is in the window', async () => {
    for (const size of [LOW, SMALLEST]) {
      await inWindow(size, async (page) => {
        for (const scene of ['crowd', 'tapped', 'charge', 'horde']) {
          await show(page, scene);
          const cards = page.locator(':is(.opponent-area, .center-phase-banner, .player-area, .hand-area) .card');
          const n = await cards.count();
          expect(n).toBeGreaterThan(20);
          for (let i = 0; i < n; i++) {
            const card = cards.nth(i);
            const at = await strip(card);
            await page.mouse.move(at.x, at.y);
            expect(await card.evaluate((el) => {
              const z = (c: Element) => Number(getComputedStyle(c).zIndex) || 0;
              const tip = el.querySelector('.tooltip')?.getBoundingClientRect();
              return {
                found: el.matches(':hover'),
                inFront: [...el.parentElement!.children].every((c) => c === el || z(c) < z(el)),
                explained: !tip || (tip.width > 0 && tip.left >= 0 && tip.top >= 0 && tip.right <= innerWidth && tip.bottom <= innerHeight),
              };
            }), `${size.join('x')} ${scene}: card ${i}`).toEqual({ found: true, inFront: true, explained: true });
          }
        }
      });
    }
  });

  it('a card of the hand rises once and stays up, wherever the pointer rests on it', () => inWindow(LAPTOP, async (page) => {
    await show(page, 'crowd');
    const card = page.locator('#hand-cards .card').first();
    const { x, y, width, height } = (await card.boundingBox())!;
    for (const [fx, fy] of [[0.03, 0.5], [0.5, 0.03], [0.03, 0.03], [0.03, 0.9]]) {
      await page.mouse.move(1, 1);
      await page.waitForTimeout(150);
      await page.mouse.move(x + width * fx, y + height * fy);
      // The browser looks for the card under a resting pointer again as the card grows: 30 frames are five times its way up.
      const up = await card.evaluate(async (el) => {
        const seen: boolean[] = [];
        for (let i = 0; i < 30; i++) {
          await new Promise((next) => requestAnimationFrame(next));
          seen.push(el.matches(':hover'));
        }
        return seen;
      });
      expect(up, `${fx} across, ${fy} down`).toEqual(up.map(() => true));
    }
  }));

  it('a card half covered in a full hand is played with a click, and by dragging it onto the board', () => inWindow(LOW, async (page) => {
    const onStack = () => page.locator('.stack-entry').allInnerTexts();
    await show(page, 'crowd');
    const click = await strip(page.locator('#hand-cards .card[data-def="pondus"]'));
    await page.mouse.click(click.x, click.y);
    await expect.poll(onStack).toEqual([expect.stringContaining('Pondus (YOU)')]);

    await show(page, 'crowd');
    const from = await strip(page.locator('#hand-cards .card[data-def="merfolk"]'));
    const to = (await page.locator('#my-being-zone').boundingBox())!;
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(from.x, from.y - 40, { steps: 4 });
    await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 8 });
    await page.mouse.up();
    await expect.poll(onStack).toEqual([expect.stringContaining('Merfolk (YOU)')]);
  }));

  it('no card changes its size or its place when combat comes', async () => {
    const places = (page: Page) => page.evaluate(() => Object.fromEntries(
      ['.opponent-area .card', '#my-landscapes .card', '.player-area .ancient-col .card', '#hand-cards .card'].map((sel) => [sel, [...document.querySelectorAll(sel)].map((el) => {
        const r = el.getBoundingClientRect();
        return [r.left, r.top, r.width, r.height].map((v) => Math.round(v * 2) / 2).join(' ');
      })])));
    for (const size of SIZES) {
      await inWindow(size, async (page) => {
        await show(page, 'play');
        const before = await places(page);
        await show(page, 'attack');
        expect(await places(page), size.join('x')).toEqual(before);
      });
    }
  });

  it("a tablet held upright: the bar at the top is as high whatever its words are, and none of it lies under the match's own buttons", async () => {
    for (const size of [[768, 1024], [820, 1180], [834, 1112]] as const) {
      await inWindow(size, async (page) => {
        const heights = new Set<number>();
        for (const name of ['Bo', LONGEST]) for (const scene of ['play', 'blocks', 'waiting', 'answer']) {
          await show(page, `${scene}&around=ranked&name=${name}`);
          const { height, covered } = await page.evaluate(() => {
            const box = (el: Element) => el.getBoundingClientRect();
            const over = [...document.querySelectorAll('#btn-auto-pass, #btn-match-chat, #match-stakes')].map(box).filter((b) => b.width > 0);
            return {
              height: Math.round(box(document.querySelector('.game-info-bar')!).height),
              covered: [...document.querySelectorAll('.game-info-bar :is(.wp-label-opp, .wp-label-player, .side-counts, .phase-step, .priority-timer, button)')]
                .filter((part) => over.some((b) => b.left < box(part).right && b.right > box(part).left && b.top < box(part).bottom && b.bottom > box(part).top))
                .map((part) => part.id || part.className),
            };
          });
          heights.add(height);
          expect(covered, `${size.join('x')}, ${scene}, ${name}`).toEqual([]);
        }
        expect([...heights], size.join('x')).toHaveLength(1);
      }, true);
    }
  });

  it('a smaller window has the board of a phone, and one that changes its size gets the other board at once', () => inWindow([1440, 900], async (page) => {
    const wide = () => page.locator('.game-screen.wide').count();
    for (const [width, height, is] of [[901, 600, 1], [900, 600, 0], [901, 599, 0]] as const) {
      await page.setViewportSize({ width, height });
      await show(page, 'play');
      expect(await wide(), `${width}x${height}`).toBe(is);
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await expect.poll(wide).toBe(1);
    await page.setViewportSize({ width: 800, height: 600 });
    await expect.poll(wide).toBe(0);
    await page.setViewportSize({ width: 1440, height: 900 });
    await expect.poll(wide).toBe(1);

    // Not under a dialog: it stays open, and the next thing that happens draws the other board.
    await page.click('#btn-settings');
    await page.setViewportSize({ width: 800, height: 600 });
    await page.waitForTimeout(200);
    expect(await page.locator('#settings-overlay').count()).toBe(1);
    await page.click('#btn-settings-close');
    await expect.poll(wide).toBe(0);
  }));

  it('the rope burns along the side of the player whom the game waits for, as long as the part of the 30 seconds that is left', async () => {
    for (const size of [SIZES[0], LAPTOP, LOW, SMALLEST]) {
      await inWindow(size, async (page) => {
        for (const [time, side, left] of [['rope', 'mine', 21], ['theirs', 'theirs', 17]] as const) {
          const at = `${size.join('x')}, ${side}`;
          await show(page, `crowd&time=${time}`);
          await page.waitForTimeout(400); // the cord moves for a quarter of a second
          const { rope, cord, seconds, edge } = await page.evaluate((mine) => {
            const box = (sel: string) => document.querySelector(sel)!.getBoundingClientRect().toJSON() as DOMRect;
            return {
              rope: box('#rope'), cord: box('#rope > i'), seconds: parseInt(document.querySelector('.priority-timer-text')!.textContent!, 10),
              edge: mine ? box('.player-area').top : box('.opponent-area').bottom,
            };
          }, side === 'mine');
          expect(seconds, at).toBeGreaterThan(left - 8);
          expect(seconds, at).toBeLessThanOrEqual(left);
          const part = (cord.right - rope.left) / rope.width;
          expect(part, at).toBeGreaterThan((seconds - 1.6) / 30);
          expect(part, at).toBeLessThan((seconds + 0.6) / 30);
          expect(rope.width, `${at}: across the board`).toBeGreaterThan(size[0] * 0.6);
          expect(Math.abs((rope.top + rope.bottom) / 2 - edge), `${at}: at the edge of that side`).toBeLessThan(12);
        }
      });
    }
  });

  it("Pass Priority stands at the right of the hand, in one place with the stack or without it, away from End Turn", async () => {
    const box = async (page: Page, sel: string) => {
      const { x, y, width, height } = (await page.locator(sel).boundingBox())!;
      return { left: Math.round(x), top: Math.round(y), right: Math.round(x + width), bottom: Math.round(y + height) };
    };
    for (const size of SIZES) {
      await inWindow(size, async (page) => {
        const at = size.join('x');
        await show(page, 'play');
        const alone = await box(page, '.hand-area > .foot-right > #btn-pass-priority');
        const end = await box(page, '#btn-end-turn');
        const hand = await box(page, '#hand-cards');
        expect(await page.locator('.action-bar #btn-pass-priority').count(), at).toBe(0);
        expect(alone.right, at).toBeGreaterThan(size[0] * 0.75);
        expect(alone.left, `${at}: at the right of the hand`).toBeGreaterThanOrEqual(hand.right);
        expect(Math.max(alone.left - end.right, end.left - alone.right, alone.top - end.bottom, end.top - alone.bottom), at).toBeGreaterThanOrEqual(24);
        await show(page, 'answer');
        const pile = await box(page, '.stack-col');
        expect(await box(page, '.hand-area > .foot-right > #btn-pass-priority'), at).toEqual(alone);
        expect(pile.bottom, at).toBeLessThanOrEqual(alone.top);
      });
    }
  });

  it('the keyboard: a line shows where it is, the space bar presses what is there, and after a click it passes priority again', () => inWindow([1440, 900], async (page) => {
    const moves = () => page.evaluate(() => (window as unknown as { __board: { moves(): string[] } }).__board.moves());
    const on = () => page.locator('#btn-auto-pass').getAttribute('aria-pressed');
    const focused = () => page.evaluate(() => {
      const { outlineStyle, outlineWidth, outlineColor } = getComputedStyle(document.activeElement!);
      return [document.activeElement!.id, outlineStyle, outlineWidth, outlineColor].join(' ');
    });
    /** Goes there with Tab, and the gold line comes up around it. */
    const tabTo = async (id: string) => {
      for (let i = 0; i < 60 && !(await focused()).startsWith(`${id} `); i++) await page.keyboard.press('Tab');
      await expect.poll(focused).toBe(`${id} solid 2px rgb(255, 224, 102)`);
    };
    await show(page, 'play&around=casual');

    await tabTo('btn-settings');
    await page.keyboard.press('Space');
    expect(await page.locator('#settings-overlay').count()).toBe(1);
    await tabTo('btn-settings-close');
    await page.keyboard.press('Space');
    expect(await page.locator('#settings-overlay').count()).toBe(0);

    expect(await on()).toBe('true');
    await tabTo('btn-auto-pass');
    await page.keyboard.press('Space');
    expect([await on(), await moves()]).toEqual(['false', []]);

    // With the mouse: the switch is pressed once, and the space bar is the board's.
    await page.click('#btn-auto-pass');
    expect([await on(), await page.evaluate(() => document.activeElement === document.body)]).toEqual(['true', true]);
    await page.keyboard.press('Space');
    expect([await on(), await moves()]).toEqual(['true', ['passPriority']]);
  }));

  it('the open emotes leave the hand, the stack, the clocks and every button free, and go with a press beside them', async () => {
    for (const size of [LAPTOP, SQUARE, SMALLEST]) {
      await inWindow(size, async (page) => {
        await show(page, 'answer&around=casual');
        await page.click('#btn-match-chat');
        await page.evaluate(() => Promise.all(document.querySelector('.matchchat-panel')!.getAnimations().map((a) => a.finished)));
        const free = await page.evaluate(() => {
          const box = (el: Element) => el.getBoundingClientRect();
          const panel = box(document.querySelector('.matchchat-panel')!);
          const meets = (r: DOMRect) => Math.min(r.right, panel.right) > Math.max(r.left, panel.left) + 1 && Math.min(r.bottom, panel.bottom) > Math.max(r.top, panel.top) + 1;
          return {
            inWindow: panel.width > 200 && panel.left >= 0 && panel.top >= 0 && panel.right <= innerWidth && panel.bottom <= innerHeight,
            under: [...document.querySelectorAll('.action-bar button, #hand-cards .card, .stack-popup, .opp-wp-circle, .my-wp-circle, .game-clock, #priority-timer, #btn-settings, #ritual-zone, .ritual-top > *')]
              .filter((el) => meets(box(el))).map((el) => el.id || (el as HTMLElement).dataset.def || el.className),
          };
        });
        await page.screenshot({ path: join(SHOTS_DIR, `${size.join('x')}-chat.png`) });
        expect(free, size.join('x')).toEqual({ inWindow: true, under: [] });
        await page.click('.opponent-area', { position: { x: 300, y: 8 } });
        expect(await page.locator('.matchchat-panel').isVisible(), size.join('x')).toBe(false);
      });
    }
  });

  it("over the result the chat's button stands at the top of the stack's column, and the open chat leaves the result free", async () => {
    const rect = (page: Page, sel: string) => page.locator(sel).evaluate((el) => {
      const { left, top, right, bottom } = el.getBoundingClientRect();
      return { left, top, right, bottom };
    });
    for (const size of [LAPTOP, SQUARE, SMALLEST]) {
      await inWindow(size, async (page) => {
        await show(page, 'over&around=casual');
        const [button, bar] = [await rect(page, '#btn-match-chat'), await rect(page, '.game-info-bar')];
        expect([button.top > bar.bottom, button.right <= size[0], button.left > size[0] / 2], size.join('x')).toEqual([true, true, true]);
        await page.click('#btn-match-chat');
        await page.screenshot({ path: join(SHOTS_DIR, `${size.join('x')}-chat-over.png`) });
        const [panel, result] = [await rect(page, '#match-chat-panel'), await rect(page, '#win-overlay .dialog')];
        expect(panel.left, size.join('x')).toBeGreaterThan(result.right);
        expect([panel.right <= size[0], panel.bottom <= size[1], panel.right - panel.left > 200], size.join('x')).toEqual([true, true, true]);
      });
    }
  });
});

/** The middle of the part of `card` that can be seen, at half its height. */
async function strip(card: Locator): Promise<{ x: number; y: number }> {
  return card.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const y = r.top + r.height / 2;
    const xs: number[] = [];
    for (let x = Math.ceil(r.left) + 1; x < r.right - 1; x++) if (document.elementFromPoint(x, y)?.closest('.card') === el) xs.push(x);
    return { x: xs[Math.floor(xs.length / 2)] ?? r.left + r.width / 2, y };
  });
}
