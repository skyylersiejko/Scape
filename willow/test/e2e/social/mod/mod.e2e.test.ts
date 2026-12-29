import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Browser, Page } from 'playwright-core';
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import { utcDay } from '../../../../src/net/contract.ts';
import { SANCTION_FOREVER, adminPath, modLogPath, modPath, mutePath, premiumPath } from '../../../../src/net/social-contract.ts';
import { deleteUsers } from '../../../net/account-emulator.ts';
import { resultsDir, saveFailureArtifacts } from '../../lib/artifacts.ts';
import { launchChrome, newE2EContext } from '../../lib/browser.ts';
import {
  Namespace, assertConsole, backToLobby, lobbyPhase, matchView, openLobby, pickAncients, press, projectFromEnv, sleep, suiteEnabled, text,
  until, withPlayers, type Player,
} from '../../mp/harness.ts';
import { becomeAccount } from './players.ts';

/**
 * Moderation in real browsers, with a real account and the production rules.
 *
 * 1. Scenario E8 (PLAN §7.4): in a casual match an account types an insult; the guest it plays
 *    reports the message (a dialog over the match that keeps Space from the board), and the
 *    account itself after the match. A moderator, a guest with mods/{uid} set, mutes the account
 *    from the Reports tab and closes the report. The account's lobby chat then says
 *    "You're muted until … (reason)" where its box was. The role taken away closes the tab.
 * 2. Staff in the lobby chat: Delete and Mute at each message, for an admin; the Switches, which
 *    ask first and leave their log entry; a piece of news, from the News tab to the lobby's banner
 *    and away again; the Log; the admin role taken away.
 *
 * It takes screenshots of the tabs and the dialogs at 1280x800 and 390x844 into
 * test-results/mod/, each after a check of the layout.
 *
 * It clears the database namespace of its project, demo-scape-mod-e2e unless E2E_MOD_PROJECT names
 * another one, and deletes the Auth users it made, by uid. From willow/:
 *   VITE_FB_PROJECT_ID=demo-scape-mod-e2e VITE_FB_LIMITS= E2E_VITE_MODE=emulator E2E_PORT=5700 \
 *     nice -n 19 npx vitest run --config test/e2e/lib/vitest.e2e.config.ts test/e2e/social/mod
 */

const PROJECT = projectFromEnv('E2E_MOD_PROJECT', 'demo-scape-mod-e2e');
const tool = (file: string) => JSON.parse(readFileSync(new URL(`../../../../tools/config/${file}`, import.meta.url), 'utf8'));
const CONFIG = tool('config.test.json');
Object.assign(CONFIG.limits, { chatDay: 50, mchatDay: 50, mchatOpenMs: 3_600_000 });
/** Runs in every browser that takes it for markup. */
const MARKUP = '<img src=x onerror="window.hit = 1"> <b>bold</b>';
const INSULT = 'you play like a bot';
/** What the News tab answers (net/mod.ts, MOD_TEXT). */
const NEWS_SAVED = 'Saved. It is in the lobby of every player from its start on.';
const NEWS_TAKEN = 'Taken down.';
/** When a mute of an hour ends, in the player's own zone: with its day when that is tomorrow. The browser may put a narrow space before AM. */
const HOUR = String.raw`(\w{3} \d{1,2},( \d{4},)? )?\d{2}:\d{2}\s[AP]M`;
const MUTED = new RegExp(String.raw`^You're muted until ${HOUR} \(insults in a match\)$`);
const TOLD = new RegExp(String.raw`^Wren is muted until ${HOUR}\.$`);
const SIZES = [{ width: 1280, height: 800 }, { width: 390, height: 844 }] as const;

describe.skipIf(!suiteEnabled(PROJECT, 'production'))(`moderation in the browser (${PROJECT})`, () => {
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

  /** A staff member: a guest of its own context, made a moderator or an admin from the console. */
  async function withStaff(name: string, list: 'mods' | 'admins', play: (staff: Player) => Promise<void>): Promise<void> {
    const ctx = await newE2EContext(browser, { determinism: { seed: `mod-${name}` }, clock: false, viewport: SIZES[0] });
    const opened = await ctx.newPage(name);
    const staff: Player = { name, ctx, page: opened.page, console: opened.console, captures: [opened.console], uid: '', guest: '' };
    try {
      await prepare(staff);
      await openLobby(staff, url);
      await ns.rest(list === 'mods' ? modPath(staff.uid) : adminPath(staff.uid), 'PUT', 'true');
      await play(staff);
    } catch (error) {
      await saveFailureArtifacts(staff.page.isClosed() ? null : staff.page, `mod-${name}`, { console: staff.captures, error });
      throw error;
    } finally {
      await ctx.close();
    }
  }

  /** Two screenshots, at 1280x800 and at 390x844, each after a check of the layout of `root`. */
  async function shots(page: Page, name: string, root: string): Promise<void> {
    const before = page.viewportSize()!;
    for (const size of SIZES) {
      await page.setViewportSize(size);
      await sleep(200);
      expect(await layout(page, root), `${name} at ${size.width}x${size.height}`).toEqual({ sticksOut: [], small: [], tiny: [] });
      await page.screenshot({ path: join(resultsDir('mod'), `${name}-${size.width}x${size.height}.png`), animations: 'disabled' });
    }
    await page.setViewportSize(before);
  }
  /** In `root`: what sticks out of the window sideways, buttons under 44 px high, text under 11 px. */
  const layout = (page: Page, root: string) => page.evaluate((selector) => {
    const all = [...document.querySelector(selector)!.querySelectorAll<HTMLElement>('*')].filter((node) => node.getClientRects().length > 0);
    const label = (node: HTMLElement) => node.id || `${node.tagName.toLowerCase()}.${node.className}`;
    return {
      sticksOut: all.filter((node) => {
        const box = node.getBoundingClientRect();
        return box.width > 0 && (box.left < -0.5 || box.right > innerWidth + 0.5);
      }).map(label),
      small: all.filter((node) => node.tagName === 'BUTTON' && node.getBoundingClientRect().height < 43.5).map(label),
      tiny: all.filter((node) => [...node.childNodes].some((child) => child.nodeType === Node.TEXT_NODE && child.textContent!.trim() !== '')
        && parseFloat(getComputedStyle(node).fontSize) < 11).map(label),
    };
  }, root);

  /** Nothing that was written has run or become an element: the only pictures are the game's own icons (`img.ico`). */
  async function onlyText(page: Page): Promise<void> {
    await sleep(300); // an image that can't be loaded says so a little later
    expect(await page.evaluate(() => ({
      hit: (window as unknown as { hit?: number }).hit ?? null,
      made: document.querySelectorAll(['.mod-tab', '.mod-dialog', '.chatlog', '.lobby-news'].map((part) => `${part} img:not(.ico), ${part} b`).join()).length,
    }))).toEqual({ hit: null, made: 0 });
  }
  const rows = (page: Page, list: string) => page.locator(`#${list} > li`).count();
  const said = (page: Page) => page.$$eval('#lobby-chat-log .chatlog-text', (nodes) => nodes.map((node) => node.textContent ?? ''));
  async function openTab(page: Page, id: string): Promise<void> {
    await until(`the tab ${id}`, () => page.locator(`button[data-tab="${id}"]`).count(), (n) => n === 1, 30_000);
    await press(page, `button[data-tab="${id}"]`);
    await page.waitForSelector(`#${id}`);
  }
  /** Picks a radio of a dialog by its label. */
  const choose = (page: Page, name: string, value: string) => press(page, `label.mod-choice:has(input[name="${name}"][value="${value}"])`);

  it('E8: a guest reports what an account typed in their match; a moderator mutes the account; its lobby chat says "muted until …"', () =>
    withPlayers(browser, 'mod-e8', ['ann', 'gus'], async (ann, gus) => {
      await prepare(ann, gus);
      await openLobby(ann, url);
      await becomeAccount(ann, 'Wren');
      // Writing to the opponent takes premium, which an admin gives on the Premium tab.
      await ns.rest(premiumPath(ann.uid), 'PUT', JSON.stringify({ until: SANCTION_FOREVER, by: ann.uid, why: 'tester', at: Date.now(), log: '-Nmodpremium00000001' }));
      await openLobby(gus, url);
      await press(gus.page, '#btn-lobby-play');
      await until('a search', () => lobbyPhase(gus.page), (phase) => phase === 'searching');
      await press(ann.page, '#btn-lobby-play');
      await pickAncients(ann, gus, ['nest_of_swarm', 'misty_isle']);
      for (const { page } of [ann, gus]) await until('the first play phase', () => matchView(page), (now) => now.session === 'playing' && now.phase === 'play1', 30_000);

      await press(ann.page, '#btn-match-chat');
      await ann.page.click('#match-chat-input');
      await ann.page.keyboard.type(INSULT);
      await ann.page.keyboard.press('Enter');
      await until('the bubble', () => text(gus.page, '#match-chat-bubble'), (now) => now === `Wren: ${INSULT}`);
      await press(ann.page, '#btn-match-chat');

      // The guest reports it, from the message's More button in the history. The board hears none of the keys meanwhile.
      await press(gus.page, '#btn-match-chat');
      await press(gus.page, '#btn-match-chat-turn');
      const line = `#match-chat-log .chatlog-row:has-text("${INSULT}")`;
      await press(gus.page, `${line} .chatlog-more`);
      await press(gus.page, `${line} [data-action="mod-report"]`);
      await gus.page.waitForSelector('#mod-report-dialog form');
      expect(await gus.page.$eval('.mod-dialog-layer', (layer) => Number(getComputedStyle(layer).zIndex))).toBeGreaterThan(1100);
      expect(await text(gus.page, '#mod-report-dialog .mod-quote')).toBe(INSULT);
      await choose(gus.page, 'mod-report-why', 'abuse');
      const began = (await matchView(gus.page)).seq;
      await gus.page.click('#mod-report-note');
      await gus.page.keyboard.type('twice in a row, in our match');
      await gus.page.keyboard.press('Space');
      await sleep(300);
      expect((await matchView(gus.page)).seq).toBe(began);
      await shots(gus.page, 'report-in-match', '#mod-report-dialog');
      await press(gus.page, '#btn-mod-report-dialog-send');
      await until('the thanks', () => text(gus.page, '#friends-notice'), (now) => now === 'Thank you. Your report has been sent to the moderators.');
      expect(await gus.page.$('#mod-report-dialog')).toBeNull();
      await press(gus.page, '#btn-match-chat');

      // After the match, the account itself.
      await press(ann.page, '#btn-settings');
      await press(ann.page, '#btn-settings-concede');
      await press(ann.page, '#btn-question-confirm');
      for (const { page } of [ann, gus]) await until('the end', () => matchView(page), (now) => now.session === 'ended', 30_000);
      await gus.page.waitForSelector('#win-overlay');
      await until('"Report Wren"', () => text(gus.page, '#btn-report-opponent'), (now) => now === 'Report Wren');
      await press(gus.page, '#btn-report-opponent');
      await gus.page.waitForSelector('#mod-report-dialog form');
      await choose(gus.page, 'mod-report-why', 'abuse');
      await shots(gus.page, 'report-after-match', '#mod-report-dialog');
      await press(gus.page, '#btn-mod-report-dialog-send');
      await until('the thanks', () => text(gus.page, '#friends-notice'), (now) => now === 'Thank you. Your report has been sent to the moderators.');
      await backToLobby(gus);
      await backToLobby(ann);
      await gus.page.close(); // two players at most write at a time
      await ann.page.fill('#lobby-chat-input', 'gg everyone'); // the next post, not sent yet

      await withStaff('mod', 'mods', async (mod) => {
        const { page } = mod;
        await page.evaluate(() => { location.hash = '#/admin'; });
        await openTab(page, 'mod-reports');
        await until('two reports', () => rows(page, 'mod-reports-list'), (n) => n === 2, 30_000);
        const mchat = '#mod-reports-list > li[data-kind="mchat"]';
        expect(await text(page, `${mchat} .mod-quote`)).toBe(INSULT);
        expect(await text(page, `${mchat} .mod-note`)).toBe('Note: twice in a row, in our match');
        await until('the names', () => text(page, `${mchat} .mod-who`), (now) => now.startsWith('Reported: Wren '));
        await shots(page, 'reports', '#mod-reports');

        await press(page, `${mchat} button[data-act="mute"]`);
        await page.waitForSelector('#mod-mute-dialog form');
        await page.fill('#mod-mute-why', 'insults in a match');
        await shots(page, 'mute-dialog', '#mod-mute-dialog');
        await press(page, '#btn-mod-mute-dialog-go');
        await until('the notice', () => text(page, '#friends-notice'), (now) => TOLD.test(now));
        await press(page, `${mchat} button[data-act="acted"]`);
        await until('the report closed', () => text(page, '#mod-reports-summary'), (now) => now === '1 open, 2 in all');
        await until('who closed it', () => text(page, '#mod-reports-list > li:last-child .mod-closed'), (now) => /^Closed: acted on, by Guest-\d{4} /.test(now));
        const mute = await ns.rest<{ mu: number; why: string; at: number; log: string }>(mutePath(ann.uid));
        expect(mute.why).toBe('insults in a match');
        expect(await ns.rest(modLogPath(mute.log))).toMatchObject({ by: mod.uid, act: 'mute', tgt: ann.uid, why: 'insults in a match' });

        // The account's next post: where its box was, the end and the reason, never who did it.
        await until('the mute in the lobby', () => text(ann.page, '#lobby-chat-gate'), (now) => MUTED.test(now));
        expect(await ann.page.locator('#lobby-chat-input').isVisible()).toBe(false);

        await openTab(page, 'mod-mutes');
        await until('the mute', () => rows(page, 'mod-mutes-list'), (n) => n === 1);
        await shots(page, 'mutes', '#mod-mutes');
        await openTab(page, 'mod-log');
        await until('the entry', () => rows(page, 'mod-log-list'), (n) => n === 1);

        await ns.rest(modPath(mod.uid), 'DELETE');
        await until('the tab closed', () => text(page, '#mod-log-status'), (now) => now === 'This tab is for staff, and your staff role has been taken away.');
        expect(await rows(page, 'mod-log-list')).toBe(0);
        await onlyText(page);
        assertConsole([...ann.captures, ...gus.captures, ...mod.captures]);
      });
    }));

  it('staff in the lobby chat: Delete and Mute at each message; an admin at the Switches and the Log; the role going', () =>
    withStaff('boss', 'admins', async (boss) => {
      const { page } = boss;
      const now = Date.now();
      const bob = 'bobbobbobbob';
      await ns.rest('', 'PATCH', JSON.stringify({
        [`profiles/${bob}`]: { n: 'Bob', k: 'bob', at: now - 86_400_000 },
        'chat/g/m/k1': { s: 1, by: bob, n: 'Bob', t: 'cheap gold, ask me', at: now - 120_000 },
        'chat/g/m/k2': { s: 2, by: bob, n: 'Bob', t: MARKUP, at: now - 60_000 },
        'chat/g/h': { s: 2, at: now - 60_000, d: utcDay(now), dn: 2 },
      }));
      await until('the messages', () => said(page), (now) => now.length === 2, 30_000);
      const at = (s: number) => `#lobby-chat-log .chatlog-row[data-s="${s}"]`;
      await press(page, `${at(2)} .chatlog-more`);
      expect(await page.$$eval(`${at(2)} [data-action^="mod-"]`, (buttons) => buttons.map((button) => (button as HTMLElement).dataset.action)))
        .toEqual(['mod-delete', 'mod-mute']); // a guest reports nothing in the lobby: that needs an account
      await page.screenshot({ path: join(resultsDir('mod'), 'lobby-actions-1280x800.png'), animations: 'disabled' });
      await press(page, `${at(2)} [data-action="mod-delete"]`);
      await page.waitForSelector('#mod-delete-dialog');
      expect(await text(page, '#mod-delete-dialog .mod-quote')).toBe(MARKUP);
      await shots(page, 'delete-dialog', '#mod-delete-dialog');
      await press(page, '#btn-mod-delete-dialog-go');
      await until('one message left', () => said(page), (now) => JSON.stringify(now) === '["cheap gold, ask me"]');
      expect(await ns.rest(modLogPath('g2'))).toMatchObject({ by: boss.uid, act: 'del', tgt: bob, s: 2, q: MARKUP });

      await press(page, `${at(1)} .chatlog-more`);
      await press(page, `${at(1)} [data-action="mod-mute"]`);
      await page.waitForSelector('#mod-mute-dialog form');
      await choose(page, 'mod-mute-length', 'd7');
      await page.fill('#mod-mute-why', 'selling gold');
      await press(page, '#btn-mod-mute-dialog-go');
      await until('the notice', () => text(page, '#friends-notice'), (now) => /^Bob is muted until \w{3} \d{1,2},( \d{4},)? \d{2}:\d{2}\s[AP]M\.$/.test(now)); // 7 days: another day, at the end of December another year

      await page.evaluate(() => { location.hash = '#/admin'; });
      await openTab(page, 'mod-switches');
      await until('the switches', () => page.locator('.mod-switch').count(), (n) => n === 5);
      expect(await text(page, '#mod-switch-chatRead .mod-switch-note')).toBe(
        "When the month's download quota runs out, set this to Nobody: the lobby chat's download stops at once, also for players who have it open. Accounts only stops it for guests.");
      await press(page, '#btn-mod-switch-ranked-false');
      await until('the question', () => text(page, '#mod-switch-question-title'), (now) => now === 'Ranked matches: Off?');
      await press(page, '#btn-mod-switch-question-confirm');
      await until('the switch set', () => text(page, '#mod-switches-status'), (now) => now === 'The switch is set.');
      expect(await ns.rest('config/flags/ranked')).toBe(false);
      expect(await text(page, '#mod-switch-ranked .mod-switch-now')).toBe('Now: Off');
      await shots(page, 'switches', '#mod-switches');

      // A piece of news: written here, it is in the lobby at once, leads where it says, and can be taken down.
      await openTab(page, 'mod-news');
      const piece = '#mod-news-n0';
      await page.fill(`${piece}-title`, 'Season 1 has begun');
      await page.fill(`${piece}-text`, MARKUP);
      await page.selectOption(`${piece}-go`, 'leaderboard');
      await shots(page, 'news', '#mod-news');
      await press(page, '#btn-mod-news-n0-save');
      await until('the piece saved', () => text(page, `${piece}-note`), (now) => now === NEWS_SAVED);
      expect(await ns.rest('config/news/n0')).toMatchObject({ t: 'Season 1 has begun', b: MARKUP, go: 'leaderboard' });
      await page.evaluate(() => { location.hash = '#/lobby'; });
      const onBanner = (part: string) => text(page, `.lobby-news-item.is-on ${part}`).catch(() => '');
      await until('the piece in the lobby', () => onBanner('.lobby-news-title'), (now) => now === 'Season 1 has begun', 30_000);
      expect(await onBanner('.lobby-news-text')).toBe(MARKUP);
      await onlyText(page);
      await page.screenshot({ path: join(resultsDir('mod'), 'lobby-news-1280x800.png'), animations: 'disabled' });
      await press(page, '.lobby-news-item.is-on button');
      await page.waitForSelector('#leaderboard-screen');
      await page.evaluate(() => { location.hash = '#/admin'; });
      await openTab(page, 'mod-news');
      await press(page, '#btn-mod-news-n0-take');
      await until('the piece taken down', () => text(page, `${piece}-note`), (now) => now === NEWS_TAKEN);
      await page.evaluate(() => { location.hash = '#/lobby'; });
      await until('the lobby', () => text(page, '#lobby-connection').catch(() => ''), (now) => now === 'Connected', 30_000);
      expect(await page.locator('#lobby-news').isVisible()).toBe(false);
      await page.evaluate(() => { location.hash = '#/admin'; });

      await openTab(page, 'mod-log');
      await until('five entries', () => rows(page, 'mod-log-list'), (n) => n === 5);
      expect(await page.$$eval('#mod-log-list > li', (items) => items.map((item) => item.getAttribute('data-act')))).toEqual(['news', 'news', 'flag', 'mute', 'del']);
      await shots(page, 'log', '#mod-log');
      await onlyText(page);

      await ns.rest(adminPath(boss.uid), 'DELETE');
      await until('the tab closed', () => text(page, '#mod-log-status'), (now) => now === 'This tab is for staff, and your staff role has been taken away.');
      await shots(page, 'gone', '#mod-log');
      await openTab(page, 'mod-switches');
      await until('the switches closed', () => text(page, '#admin-gone'), (now) => now === 'This tab is for admins, and your admin role has been taken away.');
      assertConsole(boss.captures);
    }));
});
