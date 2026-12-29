import { readFileSync } from 'node:fs';
import type { Browser, Page } from 'playwright-core';
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import { utcDay } from '../../../../src/net/contract.ts';
import { SANCTION_FOREVER, premiumPath } from '../../../../src/net/social-contract.ts';
import { PREMIUM_TEXT } from '../../../../src/ui/premium.ts';
import { deleteUsers } from '../../../net/account-emulator.ts';
import { launchChrome } from '../../lib/browser.ts';
import {
  Namespace, assertConsole, backToLobby, lobbyPhase, matchView, openLobby, openLobbyPart, pickAncients, press, projectFromEnv, sleep, suiteEnabled, text,
  until, withPlayers, type Player,
} from '../../mp/harness.ts';
import { becomeAccount } from './players.ts';

/**
 * Both chats in real browsers, with real accounts and the production rules.
 *
 * 1. Scenario E6 (PLAN §7.4): an account posts in the lobby and a guest reads it; markup shows as
 *    text; slow mode, with the test limits. Then what needs a real layout: the newest message stays
 *    in sight, a reader who looks back is left alone, and nothing is wider than the log.
 * 2. In a match, between an account and a guest: a typed space is a space and passes nothing, a
 *    click leaves Space to the board, emotes, what was said last in both ritual zones, a mute, and the
 *    chat over the dialogs before and after the match but never over the hand.
 *
 * It clears the database namespace of its project, demo-scape-chat-e2e unless E2E_CHAT_PROJECT
 * names another one, and deletes the Auth users it made, by uid. From willow/:
 *   VITE_FB_PROJECT_ID=demo-scape-chat-e2e E2E_VITE_MODE=emulator E2E_PORT=5610 nice -n 19 \
 *     npx vitest run --config test/e2e/lib/vitest.e2e.config.ts test/e2e/social/chat
 */

const PROJECT = projectFromEnv('E2E_CHAT_PROJECT', 'demo-scape-chat-e2e');
/** Runs in every browser that takes it for markup. */
const MARKUP = '<img src=x onerror="window.hit = 1"> <b>bold</b>';
const tool = (file: string) => JSON.parse(readFileSync(new URL(`../../../../tools/config/${file}`, import.meta.url), 'utf8'));
const CONFIG = tool('config.test.json');
Object.assign(CONFIG.limits, { chatDay: 50, lobbySlowGapMs: 5_000, mchatDay: 50, mchatOpenMs: 3_600_000 });

describe.skipIf(!suiteEnabled(PROJECT, 'production'))(`the chats in the browser (${PROJECT})`, () => {
  const url = inject('e2eBaseURL');
  const ns = new Namespace(PROJECT);
  const uids = new Set<string>();
  let browser: Browser;

  beforeAll(async () => {
    await ns.prepare('production');
    browser = await launchChrome();
  });
  beforeEach(async () => {
    await ns.rest('', 'DELETE');
    await ns.rest('', 'PATCH', JSON.stringify({ ...tool('seed.json'), config: CONFIG }));
  });
  afterAll(async () => {
    await browser?.close();
    await ns.restore();
    await deleteUsers(uids);
  });

  /** Before the pages load: remembers the users they make, and keeps every window in a match open (auto-pass). */
  async function prepare(...players: Player[]): Promise<void> {
    for (const { ctx } of players) {
      ctx.context.on('response', (res) => {
        if (res.url().includes('accounts:signUp')) void res.json().then(({ localId }: { localId: string }) => uids.add(localId), () => {});
      });
      await ctx.context.addInitScript(() => localStorage.setItem('scape.autopass.v1', '{"on":false,"explained":true}'));
    }
  }

  /** The texts in one of the two logs, as they can be read. */
  const said = (page: Page, log: string) => page.$$eval(`#${log} .chatlog-text`, (nodes) => nodes.map((node) => node.textContent ?? ''));
  const says = (page: Page, log: string, lines: string[]) =>
    until(`${log}: ${lines.join(' | ')}`, () => said(page, log), (now) => JSON.stringify(now) === JSON.stringify(lines), 10_000);
  const visible = (page: Page, selector: string) => page.locator(selector).isVisible();
  async function type(page: Page, box: string, line: string): Promise<void> {
    await page.click(box);
    await page.keyboard.type(line);
  }
  /** Nothing that was typed has run or become an element: the only pictures are the game's own icons (`img.ico`). */
  async function onlyText(page: Page): Promise<void> {
    await sleep(300); // an image that can't be loaded says so a little later
    expect(await page.evaluate(() => ({
      hit: (window as unknown as { hit?: number }).hit ?? null,
      made: document.querySelectorAll('.chatlog img:not(.ico), .chatlog b, .matchchat img:not(.ico), .matchchat b').length,
    }))).toEqual({ hit: null, made: 0 });
  }

  const LOBBY = 'lobby-chat-log';
  const place = (page: Page) => page.$eval(`#${LOBBY}`, (log) => ({
    fromEnd: log.scrollHeight - log.scrollTop - log.clientHeight, tooWide: log.scrollWidth - log.clientWidth, top: log.scrollTop,
  }));
  const row = (s: number, t: string) => ({ s, by: 'eveeveeveeve', n: 'Eve', t, at: Date.now() - 3_600_000 + s * 1_000 });

  it('E6: an account posts, a guest reads; markup is text; slow mode counts for everybody', () =>
    withPlayers(browser, 'chat-lobby', ['ann', 'gus'], async (ann, gus) => {
      await prepare(ann, gus);
      await openLobby(gus, url);
      await openLobby(ann, url);
      await until('the empty chat', () => text(gus.page, '#lobby-chat'), (now) => now.includes('No messages yet. Say hello!'));
      expect(await visible(gus.page, '#lobby-chat-input')).toBe(false);
      expect(await text(gus.page, '#btn-lobby-chat-gate')).toBe('Create an account to chat');

      await press(ann.page, '#btn-lobby-chat-gate'); // it leads to the account page
      await until('the account page', () => ann.page.evaluate(() => location.hash), (hash) => hash === '#/account');
      await press(ann.page, '#btn-account-back');
      await until('the lobby', () => text(ann.page, '#lobby-connection'), (now) => now === 'Connected');
      await becomeAccount(ann, 'Fern');

      await type(ann.page, '#lobby-chat-input', '  hello from Fern ');
      await ann.page.keyboard.press('Enter');
      await says(gus.page, LOBBY, ['hello from Fern']);
      await says(ann.page, LOBBY, ['hello from Fern']);
      expect(await gus.page.textContent(`#${LOBBY} .chatlog-name`)).toBe('Fern');
      expect(await ann.page.inputValue('#lobby-chat-input')).toBe('');

      await type(ann.page, '#lobby-chat-input', MARKUP); // the keyboard has stayed in the box
      await press(ann.page, '#btn-lobby-chat-send');
      for (const { page } of [gus, ann]) {
        await says(page, LOBBY, ['hello from Fern', MARKUP]);
        await onlyText(page);
      }

      // The day has seen as many posts as it may before everybody has to slow down.
      const head = await ns.rest<{ dn: number }>('chat/g/h');
      await ns.rest('chat/g/h', 'PATCH', JSON.stringify({ dn: CONFIG.limits.lobbySoftDay }));
      expect(head.dn).toBe(2);
      await type(ann.page, '#lobby-chat-input', 'one more');
      await ann.page.keyboard.press('Enter');
      const wait = await until('the countdown', () => text(ann.page, '#lobby-chat-wait'), (now) => now !== '');
      expect(wait).toMatch(/^Slow mode: sending in [2-5] s$/);
      expect(await text(ann.page, '#lobby-chat-slow')).toBe('Slow mode: one message every 5 s, for everybody together');
      await press(ann.page, '#btn-lobby-chat-cancel');
      await until('the box', () => visible(ann.page, '#btn-lobby-chat-send'), Boolean);
      expect(await ann.page.inputValue('#lobby-chat-input')).toBe('one more');
      await press(ann.page, '#btn-lobby-chat-send');
      await says(gus.page, LOBBY, ['hello from Fern', MARKUP, 'one more']);
      expect(await ann.page.inputValue('#lobby-chat-input')).toBe('');

      // Everything at once, after a reload: the newest is in sight, above the hint and the box.
      const more = Array.from({ length: 30 }, (_, i) => row(i + 4, `message ${i + 4}`));
      await ns.rest('', 'PATCH', JSON.stringify({ ...Object.fromEntries(more.map((m) => [`chat/g/m/k${m.s}`, m])), 'chat/g/h/s': 33 }));
      await ann.page.reload();
      await until('the box', () => visible(ann.page, '#lobby-chat-input').catch(() => false), Boolean, 30_000);
      await until('slow mode', () => visible(ann.page, '#lobby-chat-slow'), Boolean);
      await sleep(300);
      expect((await place(ann.page)).fromEnd).toBeCloseTo(0, 0);

      // In a low or a narrow window the chat goes down to the foot of the page, where the Chats bar is: it ends above that.
      for (const [width, height] of [[1280, 720], [960, 572], [768, 1024]] as const) {
        await ann.page.setViewportSize({ width, height });
        await openLobbyPart(ann.page, 'chat');
        const [line, bar] = await ann.page.evaluate(() => ['#lobby-chat-form', '#chat-dock .dock-bar'].map((part) => document.querySelector(part)!.getBoundingClientRect().toJSON() as DOMRect));
        expect(line.height, `${width}x${height}: the line to write in`).toBeGreaterThan(30);
        expect(line.bottom, `${width}x${height}: it ends above the Chats bar`).toBeLessThanOrEqual(bar.top);
      }

      assertConsole([...ann.captures, ...gus.captures]);
    }));

  it('a long chat: the newest in sight, a reader who looks back is left alone, nothing sticks out', () =>
    withPlayers(browser, 'chat-long', ['gus', 'eve'], async (gus) => {
      const lines = Array.from({ length: 45 }, (_, i) => row(i + 1, `message ${i + 1}`));
      lines[43].t = 'W'.repeat(280);
      lines[44].t = `o${'\u0301'.repeat(200)}`; // a pile of accents, which would stand over the lines above
      const put = (message: ReturnType<typeof row>) => ns.rest('', 'PATCH', JSON.stringify({
        [`chat/g/m/k${message.s}`]: message, 'chat/g/h': { s: message.s, at: message.at, d: utcDay(Date.now()), dn: message.s },
      }));
      await ns.rest('', 'PATCH', JSON.stringify(Object.fromEntries(lines.map((message) => [`chat/g/m/k${message.s}`, message]))));
      await put(lines[44]);
      await prepare(gus);
      const { page } = gus;
      await openLobby(gus, url);
      await until('twenty messages', () => said(page, LOBBY), (now) => now.length === 20);

      const topOf = (s: number) => page.$eval(`#${LOBBY} [data-s="${s}"]`, (line) => line.getBoundingClientRect().top);
      expect(await place(page)).toMatchObject({ fromEnd: expect.closeTo(0, 0), tooWide: 0 });
      await put(row(46, 'the newest'));
      await until('the newest at the end', () => said(page, LOBBY), (now) => now.at(-1) === 'the newest');
      expect((await place(page)).fromEnd).toBeCloseTo(0, 0);

      // Back to the top, and further: what is being read doesn't move.
      await page.hover(`#${LOBBY}`);
      await page.mouse.wheel(0, -20_000);
      await until('the top', () => place(page), ({ top }) => top === 0);
      const before = await topOf(27);
      await press(page, `#btn-${LOBBY}-older`);
      await until('forty messages', () => said(page, LOBBY), (now) => now[0] === 'message 6'); // 26 has left the twenty and stayed
      expect(await topOf(27) - before).toBeLessThan(50); // the button above it may have gone
      const reading = await topOf(27);
      await put(row(47, 'and one more'));
      await until('the way to the newest', () => visible(page, `#btn-${LOBBY}-newest`), Boolean);
      expect(await topOf(27)).toBe(reading);
      await press(page, `#btn-${LOBBY}-newest`);
      await until('the end', () => place(page), ({ fromEnd }) => fromEnd < 1);
      expect(await visible(page, `#btn-${LOBBY}-newest`)).toBe(false);

      await page.setViewportSize({ width: 390, height: 844 });
      await openLobbyPart(page, 'chat');
      await until('the end on a phone', () => place(page), ({ fromEnd }) => fromEnd < 1);
      expect((await place(page)).tooWide).toBe(0);
      assertConsole(gus.captures);
    }));

  it('a match: typing, emotes, a mute, and the board keeps its Space', () =>
    withPlayers(browser, 'chat-match', ['ann', 'gus'], async (ann, gus) => {
      const LOG = 'match-chat-log';
      const bubble = (page: Page) => text(page, '#match-chat-bubble');
      const hears = (page: Page, line: string) => until(`the bubble "${line}"`, () => bubble(page), (now) => now === line);
      const seq = async () => (await matchView(ann.page)).seq;
      const toggle = (page: Page) => press(page, '#btn-match-chat');
      /** What stands in the player's ritual zone, the newest at the end. */
      const stands = (page: Page) => page.$$eval('#ritual-zone .slate-line', (lines) => lines.map((line) => line.textContent ?? ''));
      /** Whether a press on the button reaches it: nothing lies over it. */
      const onTop = (page: Page) => page.$eval('#btn-match-chat', (button) => {
        const { left, top, width, height } = button.getBoundingClientRect();
        return button.contains(document.elementFromPoint(left + width / 2, top + height / 2));
      });
      async function say(page: Page, line: string): Promise<void> {
        await type(page, '#match-chat-input', line);
        await page.keyboard.press('Enter');
        await until('an empty box', () => page.inputValue('#match-chat-input'), (now) => now === '');
      }

      await prepare(ann, gus);
      await openLobby(ann, url);
      await becomeAccount(ann, 'Fern');
      await openLobby(gus, url);
      await press(gus.page, '#btn-lobby-play');
      await until('a search', () => lobbyPhase(gus.page), (phase) => phase === 'searching');
      await press(ann.page, '#btn-lobby-play');

      // While the Ancients are chosen, over the dialog.
      for (const { page } of [ann, gus]) await until('the Ancient picker', () => matchView(page), (now) => now.session === 'picking', 30_000);
      await gus.page.waitForSelector('.ancient-select-card');
      expect([await onTop(ann.page), await onTop(gus.page)]).toEqual([true, true]);
      await toggle(gus.page);
      expect(await text(gus.page, '#match-chat-hint')).toBe('Create an account to type messages');
      await press(gus.page, '[data-emote="gl"]');
      await hears(ann.page, `${gus.guest}: Good luck`);
      await toggle(gus.page);
      await pickAncients(ann, gus, ['nest_of_swarm', 'misty_isle']);
      // The first two steps of a turn go by on their own. In the third the game waits for a minute.
      for (const { page } of [ann, gus]) await until('the first play phase', () => matchView(page), (now) => now.session === 'playing' && now.phase === 'play1', 30_000);

      // Words to the opponent are for premium members: Fern has none yet, so a lock stands where she would type,
      // beside the emotes. Then she has it, as an admin gives it on the Premium tab, and the box is there.
      const began = await seq();
      await toggle(ann.page);
      expect([await visible(ann.page, '#match-chat-input'), await text(ann.page, '#match-chat-lock .matchchat-lock-text')]).toEqual([false, PREMIUM_TEXT.lock]);
      await ns.rest(premiumPath(ann.uid), 'PUT', JSON.stringify({ until: SANCTION_FOREVER, by: ann.uid, why: 'tester', at: Date.now(), log: '-Nchatpremium0000001' }));
      await until('the box', () => visible(ann.page, '#match-chat-input'), Boolean);
      expect(await visible(ann.page, '#match-chat-lock')).toBe(false);

      // Typed spaces are spaces: nobody passes anything.
      await say(ann.page, 'you too   and have fun');
      await hears(gus.page, 'Fern: you too   and have fun');
      await say(ann.page, MARKUP);
      await hears(gus.page, `Fern: ${MARKUP}`);
      expect(await text(gus.page, '#btn-match-chat')).toBe('Chat2');
      await sleep(500);
      expect(await seq()).toBe(began);
      await onlyText(gus.page);
      await onlyText(ann.page);

      // A click in the chat leaves the keyboard to the board, for the player whose turn it is.
      const active = (await matchView(ann.page)).turn === ann.uid ? ann : gus;
      if (active === gus) await toggle(gus.page);
      await press(active.page, '[data-emote="hmm"]');
      const other = active === ann ? gus : ann;
      await until('the emote in the zone', () => stands(active.page), (now) => now.at(-1) === 'You Hmm…');
      await until('the emote in the other zone', () => stands(other.page), (now) => now.at(-1) === `${active === ann ? 'Fern' : gus.guest} Hmm…`);
      expect(await visible(active.page, '#match-chat-panel')).toBe(false);
      expect(await seq()).toBe(began);
      await active.page.keyboard.press('Space');
      await until('a move', seq, (now) => Number(now) > Number(began));

      // It ends above the hand, however large the screen.
      await toggle(active.page);
      for (const size of [{ width: 390, height: 844 }, { width: 844, height: 390 }, { width: 1280, height: 800 }]) {
        await active.page.setViewportSize(size);
        await sleep(200);
        const { panel, hand, box } = await active.page.evaluate(() => {
          const at = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
          return { panel: at('#match-chat-panel').toJSON() as DOMRect, hand: at('#hand-area').toJSON() as DOMRect, box: { width: innerWidth } };
        });
        expect(panel.bottom, `${size.width}x${size.height}`).toBeLessThanOrEqual(hand.top);
        expect(panel.right, `${size.width}x${size.height}`).toBeLessThanOrEqual(box.width);
        expect(panel.height, `${size.width}x${size.height}`).toBeGreaterThan(90); // two rows of keys at least
      }
      if (active === gus) await toggle(gus.page);

      // The guest has heard enough, and then again not.
      await toggle(gus.page);
      await press(gus.page, '#btn-match-chat-mute');
      const own = (await said(gus.page, LOG)).length;
      await say(ann.page, 'can you hear me?');
      await sleep(700);
      expect(await said(gus.page, LOG)).toHaveLength(own);
      await press(gus.page, '#btn-match-chat-mute');
      await until('the message', () => said(gus.page, LOG), (now) => now.at(-1) === 'can you hear me?');
      await toggle(gus.page);

      // The end: the open chat moves over the dialog, with its newest message in sight.
      for (const line of ['so', 'this is it', 'I have to go', 'and I concede']) await say(ann.page, line);
      await toggle(ann.page);
      await press(ann.page, '#btn-settings');
      await press(ann.page, '#btn-settings-concede');
      await press(ann.page, '#btn-question-confirm');
      await toggle(gus.page);
      for (const { page } of [ann, gus]) await until('the end', () => matchView(page), (now) => now.session === 'ended', 30_000);
      await gus.page.waitForSelector('#win-overlay');
      expect([await onTop(ann.page), await onTop(gus.page)]).toEqual([true, true]);
      expect(await gus.page.$eval(`#${LOG}`, (log) => log.scrollHeight > log.clientHeight && log.scrollHeight - log.scrollTop - log.clientHeight < 1)).toBe(true);
      await press(gus.page, '[data-emote="gg"]');
      await hears(ann.page, `${gus.guest}: Good game`);
      await toggle(gus.page);
      await backToLobby(gus);
      await backToLobby(ann);
      expect(await visible(gus.page, '#lobby-chat')).toBe(true);
      assertConsole([...ann.captures, ...gus.captures]);
    }));
});
