import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Browser, Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import type { ChallengeEnd } from '../../../src/net/challenge.ts';
import { launchChrome } from '../lib/browser.ts';
import { ConsoleCapture, assertNoUnexpectedConsole } from '../lib/console.ts';
import { TEST_RESULTS_DIR } from '../lib/paths.ts';
import { problems, rows, underClock } from './look.ts';

/**
 * Challenges between friends on the real screens, without a server (harness.ts): in twelve window sizes the key
 * beside "Friends" in the list of who is online, and in nine every state of a challenge, the popup, the lobby's line
 * and the panel over "Challenge": words of 12 px at least, nothing cut off, covered or out of the window, keys that a
 * finger finds (look.ts). Then what a press does that comes a moment too early or twice, where the keyboard goes, and
 * what lies under the clock of an own challenge over Willow's board.
 * Each picture goes to test-results/challenge/. The same between two browsers, with the servers: social/challenge/.
 *
 * No network but the dev server. From willow/: nice -n 19 npm run test:e2e:challenge:look
 */

type Size = readonly [width: number, height: number, touch?: boolean];
/** What stands beside what in the list Online, by its width: the last two have a list that is too narrow for it. */
const LISTS: readonly Size[] = [
  [1920, 1080], [1440, 900], [1280, 720], [768, 1024, true], [430, 932, true], [390, 844, true], [360, 640, true], [320, 568, true], [844, 390, true], [667, 331, true],
  [1100, 700], [1024, 768, true],
];
const NARROW = 2;
const SIZES: readonly Size[] = [[1440, 900], [1280, 720], [1024, 768, true], [768, 1024, true], [390, 844, true], [360, 640, true], [320, 568, true], [844, 390, true], [667, 331, true]];
const BOARDS: readonly Size[] = [[2560, 1440], [1920, 1080], [1440, 900], [1280, 720], [1100, 650], [920, 600], [1180, 820, true], [1024, 768, true], [820, 1180, true], [768, 1024, true]];
const PHONES: readonly Size[] = [[390, 844, true], [360, 740, true], [932, 430, true], [844, 390, true], [667, 331, true]];
const SHOTS_DIR = join(TEST_RESULTS_DIR, 'challenge');

/** The test's hand on the page, as harness.ts gives it. */
interface Steered {
  readonly challenges: { comes(from: unknown, ms?: number, ago?: number): void; set(state: unknown): void; tell(): void; readonly ready: Map<string, number>; readonly calls: string[] };
  readonly mm: { set(state: unknown): void };
  readonly server: { now(): number; put(paths: Record<string, unknown>): void };
  who(uid: string): unknown;
}
const SECOND = 1_000;

/** A friend's challenge has come `ago` ms before now. */
const comes = (page: Page, uid: string, ago = 0, ms = 60 * SECOND) => page.evaluate(([from, time, before]) => {
  const { challenges, who } = (window as unknown as { __challenge: Steered }).__challenge;
  challenges.comes(who(from), time, before);
}, [uid, ms, ago] as const);
/** The player's own challenge, or their yes, is in this state. */
const goes = (page: Page, phase: 'sending' | 'waiting' | 'accepting' | 'starting' | 'ended', uid: string, why?: ChallengeEnd) => page.evaluate(([now, other, end]) => {
  const { challenges, who, server } = (window as unknown as { __challenge: Steered }).__challenge;
  const role = { sending: 'to', waiting: 'to', accepting: 'from', starting: 'with', ended: 'with' }[now];
  challenges.set({ phase: now, [role]: who(other), ...(now === 'waiting' && { until: server.now() + 45_000 }), ...(now === 'starting' && { mid: '-Nx_9harnessmatch001' }), ...(end && { why: end, mine: true }) });
}, [phase, uid, why] as const);
const searches = (page: Page) => page.evaluate(() => (window as unknown as { __challenge: Steered }).__challenge.mm.set({ phase: 'searching', since: Date.now() - 37_000, willow: false }));
const calls = (page: Page) => page.evaluate(() => [...(window as unknown as { __challenge: Steered }).__challenge.challenges.calls]);
const shown = (page: Page, selector: string) => page.locator(selector).first().isVisible();

/** The list Online, which a phone has under People, and the friends: the dock's panel, or on a phone People's own. */
async function openOnline(page: Page): Promise<void> {
  if (await shown(page, '#lobby-tab-people')) await page.click('#lobby-tab-people');
  if (await shown(page, '#lobby-tab-players')) await page.click('#lobby-tab-players');
}
async function openFriends(page: Page): Promise<void> {
  if (await shown(page, '#btn-chat-dock-challenge')) await page.click('#btn-chat-dock-challenge');
  if (!await shown(page, '#lobby-tab-people')) return;
  await page.click('#lobby-tab-people');
  await page.click('#lobby-tab-friends');
}

/** Every state that a player can see, with the page it is on. */
const STATES: Readonly<Record<string, readonly [query: string, go: (page: Page) => Promise<unknown>]>> = {
  friends: ['', openFriends],
  chats: ['', async (page) => { if (await shown(page, '#btn-chat-dock')) await page.click('#btn-chat-dock'); }],
  'nobody there': ['friends=offline', openFriends],
  'no friends': ['friends=none', openFriends],
  searching: ['', async (page) => { await searches(page); await openFriends(page); }],
  'too soon again': ['', async (page) => {
    await page.evaluate(() => { const { challenges, server } = (window as unknown as { __challenge: Steered }).__challenge; challenges.ready.set('juno', server.now() + 21_000); challenges.tell(); });
    await openFriends(page);
  }],
  sending: ['', (page) => goes(page, 'sending', 'juno')],
  waiting: ['', async (page) => { await openFriends(page); await goes(page, 'waiting', 'max'); }],
  declined: ['', (page) => goes(page, 'ended', 'juno', 'declined')],
  'no answer': ['', (page) => goes(page, 'ended', 'max', 'expired')],
  asked: ['', (page) => comes(page, 'juno', 12 * SECOND)],
  'asked, the last seconds': ['', (page) => comes(page, 'max', 53 * SECOND)],
  'asked while searching': ['', async (page) => { await searches(page); await comes(page, 'juno'); }],
  'asked by four': ['', async (page) => { for (const [i, uid] of ['juno', 'max', 'sol', 'pip'].entries()) await comes(page, uid, (25 - 5 * i) * SECOND); }],
  'asked while waiting': ['', async (page) => { await goes(page, 'waiting', 'sol'); await comes(page, 'juno', 12 * SECOND); }],
  accepting: ['', (page) => goes(page, 'accepting', 'max')],
  both: ['', (page) => goes(page, 'starting', 'max')],
  'friends page, asked': ['page=friends', (page) => comes(page, 'juno', 12 * SECOND)],
  'friends page, waiting': ['page=friends', (page) => goes(page, 'waiting', 'juno')],
  'Willow, asked': ['page=willow&view=board', (page) => comes(page, 'max', 12 * SECOND)],
  'Willow, waiting': ['page=willow&view=board', (page) => goes(page, 'waiting', 'juno')],
  'Willow, both': ['page=willow&view=board', (page) => goes(page, 'starting', 'juno')],
};

describe('challenges on the page', () => {
  const url = new URL('test/e2e/challenge/index.html', inject('e2eBaseURL')).href;
  let browser: Browser;

  beforeAll(async () => {
    mkdirSync(SHOTS_DIR, { recursive: true });
    browser = await launchChrome();
    await inWindow(LISTS[0], '', async () => {}); // the dev server gets everything ready once, not for nine pages at the same time
  });
  afterAll(async () => {
    await browser?.close();
  });

  /** The harness page in a window of that size, for `use`; an error in its console fails the test. */
  async function inWindow([width, height, touch = false]: Size, query: string, use: (page: Page) => Promise<void>, motion = false): Promise<void> {
    const context = await browser.newContext({ viewport: { width, height }, hasTouch: touch, isMobile: touch, reducedMotion: motion ? 'no-preference' : 'reduce' });
    try {
      const page = await context.newPage();
      const console = new ConsoleCapture(page);
      await page.goto(`${url}?${query}`);
      await page.waitForFunction(() => document.documentElement.dataset.ready === 'yes');
      await page.evaluate(() => document.fonts.ready);
      await use(page);
      assertNoUnexpectedConsole([console], [{ id: 'icon', why: 'the harness page has no favicon', text: /404/, url: /favicon/ }]);
    } finally {
      await context.close().catch(() => {});
    }
  }
  const nameOf = ([width, height]: Size, what: string) => `${width}x${height}-${what.replace(/[^a-z0-9]+/gi, '-')}`;
  const photograph = (page: Page, size: Size, what: string) => page.screenshot({ path: join(SHOTS_DIR, `${nameOf(size, what)}.png`) });

  it('the key stands beside "Friends" in the list of who is online, and where that is too narrow under it: never without it', async () => {
    const found = await Promise.all(LISTS.map(async (size) => {
      let list: ReturnType<typeof rows> = [];
      await inWindow(size, '', async (page) => {
        await openOnline(page);
        await page.locator('.lobby-online .challenge-key:visible').first().waitFor();
        await photograph(page, size, 'online');
        list = await page.evaluate(rows);
      });
      return [nameOf(size, ''), list.map(({ name, keys, how }) => [name, ...keys, how]), list.every(({ nameHas }) => nameHas >= 75)];
    }));
    // Sol plays Willow; who is in a match or searches has no key.
    const free = (how: string) => ['Juno', 'Maximilianus_XVI', 'Sol'].map((name) => [name, 'challenge', 'friends', how]);
    expect(found).toEqual(LISTS.map((size, i) => [nameOf(size, ''), free(i < LISTS.length - NARROW ? 'beside' : 'under'), true]));
  });

  it.each(SIZES.map((size) => [`${size[0]}x${size[1]}`, size] as const))('every state fits into a window of %s', async (_, size) => {
    const found: string[] = [];
    const left = Object.entries(STATES);
    await Promise.all(Array.from({ length: 4 }, async () => {
      for (let next = left.shift(); next; next = left.shift()) {
        const [name, [query, go]] = next;
        await inWindow(size, query, async (page) => {
          await go(page);
          await page.waitForTimeout(650); // the moment in which it takes no press is over (GUARD_MS)
          await photograph(page, size, name);
          found.push(...(await page.evaluate(problems, size[2] ?? false)).map((problem) => `${name}: ${problem}`));
        });
      }
    }));
    expect(found.sort()).toEqual([]);
  });

  it('a press in the moment in which it comes goes to the page under it; half a second later it answers, once', () => inWindow([390, 844, true], '', async (page) => {
    // Where Accept will be: seen once, then the page as it was.
    await comes(page, 'juno');
    const box = (await page.locator('#challenge-asks [data-action="accept"]').boundingBox())!;
    const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
    await page.reload();
    await page.waitForFunction(() => document.documentElement.dataset.ready === 'yes');
    await page.evaluate(() => document.addEventListener('click', ({ target }) => { document.body.dataset.pressed = String((target as Element).closest('#challenge-popup') !== null); }, true));
    await comes(page, 'juno');
    await page.touchscreen.tap(x, y);
    await expect.poll(() => page.evaluate(() => document.body.dataset.pressed)).toBe('false');
    expect(await calls(page)).toEqual([]);
    await page.waitForTimeout(600);
    await page.touchscreen.tap(x, y);
    await page.touchscreen.tap(x, y);
    await expect.poll(() => calls(page)).toEqual(['accept juno']);
  }));

  it('a double click on the key challenges, and takes nothing back', () => inWindow([1280, 720], '', async (page) => {
    await page.dblclick('.lobby-online .lobby-player-row[data-uid="juno"] .challenge-key');
    await page.waitForTimeout(200);
    expect(await calls(page)).toEqual(['challenge juno']);
  }));

  it('a press on the key counts although somebody else in the list does something else meanwhile', () => inWindow([1280, 720], '', async (page) => {
    const key = page.locator('.lobby-online .lobby-player-row[data-uid="juno"] .challenge-key');
    await key.waitFor();
    const box = (await key.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.evaluate(() => (window as unknown as { __challenge: Steered }).__challenge.server.put({ 'presence/ada/st': 'queue' }));
    await expect.poll(() => page.locator('.lobby-online .lobby-player-row[data-uid="ada"] .lobby-player-status').innerText()).toBe('searching');
    await page.mouse.up();
    expect(await calls(page)).toEqual(['challenge juno']);
  }));

  it('over the open rulebook it is answered with one press, and the book stays open; once that is closed it stands on the page', async () => {
    await Promise.all(([[1280, 720], [768, 1024, true], [390, 844, true], [844, 390, true]] as Size[]).map((size) => inWindow(size, '', async (page) => {
      await page.click('#btn-rulebook');
      await page.locator('#rulebook .rules-panel').waitFor();
      await comes(page, 'juno');
      await page.waitForTimeout(600);
      await photograph(page, size, 'over the book');
      await page.keyboard.press('Escape');
      await expect.poll(async () => [await shown(page, '#rulebook'), await shown(page, '#challenge-asks')]).toEqual([false, true]);
      await page.locator('#btn-rulebook').dispatchEvent('click'); // on a phone it lies under the popup
      await expect.poll(() => page.evaluate(() => document.querySelector('#challenge-popup')!.parentElement!.id)).toBe('rulebook');
      await page.click('#challenge-asks [data-action="accept"]');
      expect([await calls(page), await shown(page, '#rulebook')]).toEqual([['accept juno'], true]);
    })));
  });

  it('the dock\'s "Challenge" from the keyboard: it is among the friends then, and the next Tab is on the first of them', () => inWindow([1280, 720], '', async (page) => {
    const has = () => page.evaluate(() => document.activeElement?.id || document.activeElement?.getAttribute('aria-label'));
    await page.focus('#btn-chat-dock-challenge');
    await page.keyboard.press('Enter');
    expect(await has()).toBe('challenge-panel');
    await page.locator('#challenge-panel .challenge-key:visible').first().waitFor();
    await page.keyboard.press('Tab');
    expect(await has()).toBe('Challenge Juno to a Game');
    await page.keyboard.press('Escape');
    expect([await has(), await shown(page, '#challenge-panel')]).toEqual(['btn-chat-dock-challenge', false]);
  }));

  it('it never takes the keyboard: who writes goes on writing, the first Tab leads to it, and Escape back', () => inWindow([1280, 720], '', async (page) => {
    const has = () => page.evaluate(() => document.activeElement?.id || document.activeElement?.getAttribute('aria-label'));
    const chat = page.locator('.lobby-chat input:visible, .chatbox textarea:visible, .chatbox input:visible').first();
    await chat.click();
    await page.keyboard.type('hello');
    await comes(page, 'juno');
    await page.waitForTimeout(600);
    await page.keyboard.type(' you');
    expect(await chat.inputValue()).toBe('hello you');

    await page.focus('#btn-lobby-play');
    await comes(page, 'juno', 1);
    await page.waitForTimeout(600);
    expect(await has()).toBe('btn-lobby-play');
    const led: unknown[] = [];
    for (const key of ['Tab', 'Tab', 'Tab', 'Escape']) {
      await page.keyboard.press(key);
      led.push(await has());
    }
    expect(led).toEqual(['challenge-asks', 'Accept the challenge from Juno', 'Decline the challenge from Juno', 'btn-lobby-play']);
    expect(await calls(page)).toEqual([]);
  }));

  it('it comes down where animations are on, and is simply there where they are off', async () => {
    for (const motion of [true, false]) {
      await inWindow([1280, 720], '', async (page) => {
        const moving = await page.evaluate(() => {
          const { challenges, who } = (window as unknown as { __challenge: Steered }).__challenge;
          challenges.comes(who('juno'));
          return document.querySelector('#challenge-popup')!.getAnimations({ subtree: true }).length > 0;
        });
        expect(moving).toBe(motion);
      }, motion);
    }
  });

  it("over Willow's board an own challenge is only a clock after a moment, and the clock lies on nothing but, on a phone, her name", async () => {
    const found = await Promise.all([...BOARDS, ...PHONES].map(async (size) => {
      let under: string[] | null = null;
      await inWindow(size, 'page=willow&view=board', async (page) => {
        await goes(page, 'waiting', 'juno');
        await page.locator('#btn-challenge-waiting').waitFor();
        await photograph(page, size, 'Willow, the clock');
        under = await page.evaluate(underClock);
      });
      return [nameOf(size, ''), under];
    }));
    expect(found).toEqual([...BOARDS.map((size) => [nameOf(size, ''), []]), ...PHONES.map((size) => [nameOf(size, ''), ['Willow']])]);
  });
});
