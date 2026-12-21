import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Browser, Page } from 'playwright-core';
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import { deleteUsers } from '../../../net/account-emulator.ts';
import { launchChrome } from '../../lib/browser.ts';
import { KNOWN_PREEXISTING, assertNoUnexpectedConsole, type AllowRule, type ConsoleCapture } from '../../lib/console.ts';
import {
  Namespace, dockWindow, friendRows, lobbyPhase, matchView, openDock, openLobby, openLobbyPart, pickAncients, press, projectFromEnv, sleep, suiteEnabled, text, until,
  withPlayers, type Player,
} from '../../mp/harness.ts';
import { becomeAccount } from '../chat/players.ts';

/**
 * Friends in real browsers, with real accounts and the production rules.
 *
 * 1. Scenario E7 (PLAN §7.4): a request by username, accepted; both see each other online and
 *    what the other does; private messages both ways, with the unread mark; then a block, after
 *    which the blocked player can neither write nor ask again, and is told only "Couldn't send".
 *    On a desktop all of it is in the chat dock and on #/friends; on a phone the lobby's People has
 *    the friends panel, which the pictures show.
 * 2. K1: in a match the dock is the Chats tab under the Rules tab: a friend's message shows its count
 *    and bell there, its panel holds the list and a window; on a phone a button in the board's bar.
 * 3. What the dock's list downloads with 20 friends online, and what each change costs.
 *
 * It clears the database namespace of its project, demo-scape-friends-e2e unless E2E_FRIENDS_PROJECT
 * names another one, and deletes the Auth users it made, by uid. With E2E_FRIENDS_SHOTS set to a
 * folder, it saves screenshots there at 1280x800 and 390x844, and the byte counts of the second test
 * (friends-bytes.json). From bot-demo/:
 *   VITE_FB_PROJECT_ID=demo-scape-friends-e2e E2E_VITE_MODE=emulator E2E_PORT=5690 nice -n 19 \
 *     npx vitest run --config test/e2e/lib/vitest.e2e.config.ts test/e2e/social/friends
 */

const PROJECT = projectFromEnv('E2E_FRIENDS_PROJECT', 'demo-scape-friends-e2e');
const SHOTS = process.env.E2E_FRIENDS_SHOTS ?? '';
const SIZES = [{ width: 1280, height: 800 }, { width: 390, height: 844 }] as const;
const tool = (file: string) => JSON.parse(readFileSync(new URL(`../../../../tools/config/${file}`, import.meta.url), 'utf8'));
const CONFIG = tool('config.test.json');
/** The one write that the rules refuse on purpose: a request to a player who has blocked this one. */
const REFUSED: AllowRule = {
  id: 'friends-blocked-request',
  why: 'E7: the blocked player asks again, and the rules say no',
  kind: 'console',
  text: /FIREBASE WARNING: \S+ at \S+ failed: permission_denied/,
};
const REFUSED_WRITE = REFUSED.text;

describe.skipIf(!suiteEnabled(PROJECT, 'production'))(`friends in the browser (${PROJECT})`, () => {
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

  /** Before the pages load: remembers the users they make. */
  function prepare(...players: Player[]): void {
    for (const { ctx } of players) {
      ctx.context.on('response', (res) => {
        if (res.url().includes('accounts:signUp')) void res.json().then(({ localId }: { localId: string }) => uids.add(localId), () => {});
      });
    }
  }

  /** The friends' rows of a list, by default the dock's: name, what the friend does, and the unread mark. */
  const rows = (page: Page, list = '#chat-dock-friends') => friendRows(page, list);
  const hasRows = (page: Page, wanted: string[], list?: string) =>
    until(`rows ${wanted.join(' | ')}`, () => rows(page, list), (now) => JSON.stringify(now) === JSON.stringify(wanted));
  /** The lines of a thread: a dock window's (dockWindow(uid).lines), or #/friends' (#dm-log). */
  const says = (page: Page, lines: string[], of = '#dm-log .chatlog-text') => until(`the thread: ${lines.join(' | ')}`,
    () => page.$$eval(of, (nodes) => nodes.map((node) => node.textContent ?? '')), (now) => JSON.stringify(now) === JSON.stringify(lines));
  const hash = (page: Page) => page.evaluate(() => location.hash);
  const shows = (page: Page, selector: string, wanted: string) => until(`${selector}: ${wanted}`, () => text(page, selector), (now) => now === wanted);
  const visible = (page: Page, selector: string) => page.locator(selector).isVisible();
  async function type(page: Page, box: string, line: string): Promise<void> {
    await page.click(box);
    await page.keyboard.type(line);
    await page.keyboard.press('Enter');
  }

  /**
   * At both sizes: nothing sticks out of the screen, and, with E2E_FRIENDS_SHOTS, a picture. `inSight` on the
   * desktop, `onPhone` on the phone, where the lobby has People instead of the dock. A phone has no dock:
   * the dock's list and windows are closed when the page comes back from that size.
   */
  async function look(page: Page, name: string, inSight: string, onPhone = inSight): Promise<void> {
    for (const size of SIZES) {
      await page.setViewportSize(size);
      const phone = size.width < 600;
      const wanted = phone ? onPhone : inSight;
      if (await page.locator('#lobby-screen').count() > 0 && phone) await openLobbyPart(page, 'friends');
      if (!phone && wanted.startsWith('#chat-dock-list')) await openDock(page);
      await page.locator(wanted).scrollIntoViewIfNeeded();
      await sleep(250);
      const box = await page.locator(wanted).boundingBox();
      expect(box, `${name} ${size.width}x${size.height}`).not.toBeNull();
      expect(box!.x, `${name} ${size.width}x${size.height}`).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width, `${name} ${size.width}x${size.height}`).toBeLessThanOrEqual(size.width + 0.5);
      if (SHOTS) await page.screenshot({ path: join(SHOTS, `friends-${name}-${size.width}x${size.height}.png`) });
    }
    await page.setViewportSize({ width: 1440, height: 900 });
  }

  /** Refused writes: exactly `refused` of them, and no other console problem. */
  function consoleClean(captures: ConsoleCapture[], refused: number): void {
    expect(captures.flatMap((capture) => capture.entries).filter((entry) => REFUSED_WRITE.test(entry.text))).toHaveLength(refused);
    assertNoUnexpectedConsole(captures, [...KNOWN_PREEXISTING, ...(refused > 0 ? [REFUSED] : [])]);
  }

  it('E7: a request, accepted; online status; messages both ways; a block refuses messages and requests', () =>
    withPlayers(browser, 'friends-e7', ['ann', 'bob'], async (ann, bob) => {
      prepare(ann, bob);
      await openLobby(ann, url);
      await openLobby(bob, url);
      await openDock(ann.page);
      expect(await text(ann.page, '#btn-chat-dock-gate')).toBe('Create an account to write messages');
      await look(ann.page, 'lobby-guest', '#chat-dock-list', '#lobby-friends');
      await becomeAccount(ann, 'Wren', 'friends');
      await becomeAccount(bob, 'Juno', 'friends');
      const toJuno = dockWindow(bob.uid);
      const toWren = dockWindow(ann.uid);

      // A request by username, as typed, on #/friends (the dock's "All friends"); accepted in the dock.
      await openDock(ann.page);
      await press(ann.page, '#btn-chat-dock-all');
      await until('#/friends', () => hash(ann.page), (now) => now === '#/friends');
      await type(ann.page, '#friends-add-input', 'juno');
      await shows(ann.page, '#friends-add-note', 'Friend request sent to Juno');
      await press(ann.page, '#btn-friends-back');
      await openDock(bob.page);
      await shows(bob.page, '#chat-dock-requests .friends-name', 'Wren');
      await look(bob.page, 'lobby-request', '#chat-dock-list', '#lobby-friends');
      await openDock(bob.page);
      await press(bob.page, '#chat-dock-requests [data-action="accept"]');
      await shows(bob.page, '#friends-notice', 'You and Wren are friends now');

      // Online, and what the other one does, in the dock's list.
      await openDock(ann.page);
      await hasRows(ann.page, ['Juno Online']);
      await hasRows(bob.page, ['Wren Online']);
      await press(bob.page, '#btn-lobby-play');
      await hasRows(ann.page, ['Juno Searching']);
      await press(bob.page, '#btn-lobby-cancel');
      await hasRows(ann.page, ['Juno Online']);

      // Messages both ways, each in a window of the dock: the unread mark, until it is read.
      await press(ann.page, `#chat-dock-friends [data-uid="${bob.uid}"] .friends-open`);
      await until('the window', () => visible(ann.page, toJuno.input), Boolean);
      await type(ann.page, toJuno.input, 'hello Juno');
      await says(ann.page, ['hello Juno'], toJuno.lines);
      await hasRows(bob.page, ['Wren Online 1']);
      await shows(bob.page, '#chat-dock-unread', '1');
      await look(bob.page, 'lobby-unread', '#chat-dock-list', '#lobby-friends');
      await openDock(bob.page);
      await press(bob.page, `#chat-dock-friends [data-uid="${ann.uid}"] .friends-open`);
      await says(bob.page, ['hello Juno'], toWren.lines);
      await type(bob.page, toWren.input, 'hi Wren, good game earlier');
      await says(ann.page, ['hello Juno', 'hi Wren, good game earlier'], toJuno.lines);
      expect(await ann.page.inputValue(toJuno.input)).toBe('');
      await look(ann.page, 'lobby-thread', toJuno.window, '#lobby-friends');
      await hasRows(bob.page, ['Wren Online']);
      await until('the unread mark gone', () => visible(bob.page, '#chat-dock-unread'), (shown) => !shown);
      await press(bob.page, toWren.close);

      // #/friends: every friend's own row, and the thread beside the list.
      await press(bob.page, '#btn-chat-dock-all');
      await until('#/friends', () => hash(bob.page), (now) => now === '#/friends');
      await hasRows(bob.page, ['Wren Online'], '#friends-list');
      await look(bob.page, 'page', '#friends-screen-lists');
      await press(bob.page, `#friends-list [data-uid="${ann.uid}"] .friends-open`);
      await says(bob.page, ['hello Juno', 'hi Wren, good game earlier']);
      await look(bob.page, 'page-thread', '#dm-thread');
      await press(bob.page, '#btn-dm-back');

      // The block: it asks first, ends the friendship, and Wren can neither write nor ask again.
      await press(bob.page, `#friends-list [data-uid="${ann.uid}"] [data-action="block"]`);
      await shows(bob.page, '#friends-block-dialog-title', 'Block Wren?');
      await look(bob.page, 'block-question', '#friends-block-dialog');
      await press(bob.page, '#btn-friends-block-dialog-confirm');
      await shows(bob.page, '#friends-notice', 'You have blocked Wren');
      await shows(bob.page, '#friends-blocked .friends-name', 'Wren');
      // Nothing on Wren's page says who blocked whom: a message just doesn't go.
      await openDock(ann.page);
      await hasRows(ann.page, []);
      await type(ann.page, '#chat-dock-find-input', 'Juno');
      await says(ann.page, ['hello Juno', 'hi Wren, good game earlier'], toJuno.lines);
      await type(ann.page, toJuno.input, 'are you there?');
      await shows(ann.page, toJuno.note, "Couldn't send");
      await says(ann.page, ['hello Juno', 'hi Wren, good game earlier'], toJuno.lines);
      expect(await ann.page.locator('#chat-dock').innerText()).not.toMatch(/block/i);
      await press(ann.page, toJuno.close);
      await press(ann.page, '#btn-chat-dock-all');
      await until('#/friends', () => hash(ann.page), (now) => now === '#/friends');
      await shows(ann.page, '#friends-screen-empty', 'No friends yet. Add somebody by their username, or from the chat in the lobby.');
      await type(ann.page, '#friends-add-input', 'Juno');
      await shows(ann.page, '#friends-add-note', "Couldn't send");
      expect(await ann.page.locator('#friends-screen').innerText()).not.toMatch(/block/i);
      consoleClean(ann.captures, 2);
      consoleClean(bob.captures, 0);
    }));

  it('K1: in a match, the Chats tab under the Rules tab: a friend\'s message shows its count and bell, the panel holds the list and a window; a phone has a button', () =>
    withPlayers(browser, 'friends-k1', ['ann', 'bob'], async (ann, bob) => {
      prepare(ann, bob);
      await openLobby(ann, url);
      await openLobby(bob, url);
      await becomeAccount(ann, 'Wren', 'friends');
      await becomeAccount(bob, 'Juno', 'friends');
      await ns.rest('', 'PATCH', JSON.stringify({ [`friends/${ann.uid}/${bob.uid}`]: { at: 1 }, [`friends/${bob.uid}/${ann.uid}`]: { at: 1 } }));
      const toWren = dockWindow(ann.uid);
      const toJuno = dockWindow(bob.uid);
      for (const { page } of [ann, bob]) await page.setViewportSize({ width: 1280, height: 800 });

      // A casual match of the two friends; the dock at the foot of the page is gone with it.
      await press(bob.page, '#btn-lobby-play');
      await until('a search', () => lobbyPhase(bob.page), (phase) => phase === 'searching');
      await press(ann.page, '#btn-lobby-play');
      await pickAncients(ann, bob, ['nest_of_swarm', 'misty_isle']);
      for (const { page } of [ann, bob]) await until('the match', () => matchView(page), (now) => now.session === 'playing', 30_000);
      expect([await visible(ann.page, '#chat-dock'), await visible(ann.page, '#btn-chats-tab'), await visible(ann.page, '#btn-chats-tab .chats-count')]).toEqual([false, true, false]);

      // The tab stands under the Rules tab, on nothing of the board: not on the decks and yards beside it.
      const boxes = await ann.page.evaluate(() => Object.fromEntries(['#btn-rules-tab', '#btn-chats-tab', '.player-area .piles', '.opponent-area .piles']
        .map((selector) => [selector, document.querySelector(selector)!.getBoundingClientRect().toJSON() as DOMRect])));
      const apart = (a: DOMRect, b: DOMRect) => a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top;
      expect(boxes['#btn-chats-tab'].top).toBeGreaterThanOrEqual(boxes['#btn-rules-tab'].bottom);
      for (const piles of ['.player-area .piles', '.opponent-area .piles']) expect(apart(boxes['#btn-chats-tab'], boxes[piles]), piles).toBe(true);

      // Juno writes from his own tab: its panel holds the dock's list, and the window opens in it.
      await press(bob.page, '#btn-chats-tab');
      await until('his list', () => visible(bob.page, `#chats-panel #chat-dock-friends [data-uid="${ann.uid}"]`), Boolean);
      await press(bob.page, `#chat-dock-friends [data-uid="${ann.uid}"] .friends-open`);
      await until('the window', () => visible(bob.page, toWren.input), Boolean);
      await type(bob.page, toWren.input, 'nice opening');
      await says(bob.page, ['nice opening'], toWren.lines);

      // On Wren's board the count and the bell; it opens, she reads it there, and the count goes.
      await shows(ann.page, '#btn-chats-tab .chats-count', '1');
      expect([await visible(ann.page, '#btn-chats-tab .chats-bell'), await ann.page.getAttribute('#btn-chats-tab', 'title')]).toEqual([true, 'Chats: 1 unread message']);
      if (SHOTS) await ann.page.screenshot({ path: join(SHOTS, 'friends-k1-tab-1280x800.png') });
      await press(ann.page, '#btn-chats-tab');
      await press(ann.page, `#chat-dock-friends [data-uid="${bob.uid}"] .friends-open`);
      await says(ann.page, ['nice opening'], toJuno.lines);
      await until('the count gone', () => visible(ann.page, '#btn-chats-tab .chats-count'), (shown) => !shown);
      if (SHOTS) await ann.page.screenshot({ path: join(SHOTS, 'friends-k1-panel-1280x800.png') });
      await press(ann.page, '#btn-chats-close');
      expect(await visible(ann.page, '#chats-panel')).toBe(false);

      // A phone has no room for the tab: a button in the board's top bar, before the book, opens the panel over the screen.
      await ann.page.setViewportSize({ width: 390, height: 844 });
      if (await visible(ann.page, '#btn-rotate-anyway')) await press(ann.page, '#btn-rotate-anyway');
      await until('the button', () => visible(ann.page, '.game-info-bar #btn-chats'), Boolean);
      expect(await ann.page.$$eval('.game-info-bar button', (buttons) => buttons.map((button) => button.id).filter((id) => id === 'btn-chats' || id === 'btn-rules')))
        .toEqual(['btn-chats', 'btn-rules']);
      await press(ann.page, '#btn-chats');
      await until('the panel', () => visible(ann.page, '#chats-panel'), Boolean);
      const panel = (await ann.page.locator('#chats-panel').boundingBox())!;
      expect([panel.x <= 1, panel.width >= 388]).toEqual([true, true]);
      // The match's own controls, its chat and auto-pass, lie under the panel.
      expect(await ann.page.evaluate(() => ['btn-match-chat', 'btn-auto-pass'].map((id) => {
        const box = document.getElementById(id)?.getBoundingClientRect();
        return box ? document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)?.closest('#chats-panel') != null : `no ${id}`;
      }))).toEqual([true, true]);
      if (SHOTS) await ann.page.screenshot({ path: join(SHOTS, 'friends-k1-phone-390x844.png') });
      await press(ann.page, '#btn-chats-close');
      consoleClean(ann.captures, 0);
      consoleClean(bob.captures, 0);
    }));

  it('costs: what the dock\'s list downloads with 20 friends online, and what each change adds', () =>
    withPlayers(browser, 'friends-cost', ['ann', 'bob'], async (ann) => {
      prepare(ann);
      await openLobby(ann, url);
      await becomeAccount(ann, 'Wren', 'friends');
      const me = ann.uid;
      const at = Date.now() - 3_600_000;
      const friends = Array.from({ length: 20 }, (_, i) => ({ uid: `Friend${String(i).padStart(2, '0')}xxxxxxxxxxxxxxxxxxxx`, name: `Friend_${i}` }));
      const pair = (uid: string) => (me < uid ? `${me}/${uid}` : `${uid}/${me}`);
      await ns.rest('', 'PATCH', JSON.stringify(Object.fromEntries(friends.flatMap(({ uid, name }, i) => [
        [`friends/${me}/${uid}`, { at }], [`friends/${uid}/${me}`, { at }],
        [`profiles/${uid}`, { n: name, k: name.toLowerCase(), at }],
        [`presence/${uid}`, { on: true, at, n: name, st: 'lobby' }],
        ...(i < 5 ? [[`dm/${pair(uid)}/h`, { s: 3, by: uid, at }]] : []),
      ]))));

      // Every frame of the page's connection to the database, by what it is about.
      const frames: Array<{ readonly dir: 'in' | 'out'; readonly bytes: number; readonly path: string }> = [];
      const asked = new Map<number, string>();
      /** What a frame is about. A change heard by a query carries its tag: the lobby's list of who is online is one. */
      const pathOf = (dir: 'in' | 'out', payload: string): string => {
        try {
          const { d } = JSON.parse(payload) as { d?: { r?: number; b?: { p?: string; t?: number } } };
          const path = (d?.b?.p ?? (d?.r !== undefined ? asked.get(d.r) : undefined) ?? '').replace(/^\//, '');
          if (dir === 'out' && d?.r !== undefined) asked.set(d.r, path);
          if (d?.b?.t !== undefined && path.startsWith('presence')) return 'the lobby list';
          return path.startsWith(`presence/${me}`) ? 'own presence' : path;
        } catch {
          return '';
        }
      };
      const listen = (page: Page) => page.on('websocket', (socket) => {
        socket.on('framereceived', ({ payload }) => void frames.push({ dir: 'in', bytes: Buffer.byteLength(String(payload)), path: pathOf('in', String(payload)) }));
        socket.on('framesent', ({ payload }) => void frames.push({ dir: 'out', bytes: Buffer.byteLength(String(payload)), path: pathOf('out', String(payload)) }));
      });
      const KINDS: Array<[string, RegExp]> = [
        ['lists', /^(friends|freq|prefs|blocks)\//], ['dm heads', /^dm\/[^/]+\/[^/]+\/h(\/|$)/], ['dm list', /^dml\//], ['names', /^profiles\/[^/]+\/n$/],
        ['presence rows', /^presence\/[^/]+(\/|$)/],
      ];
      const sum = (from: number) => {
        const out: Record<string, { in: number; out: number; framesIn: number }> = {};
        for (const frame of frames.slice(from)) {
          const kind = KINDS.find(([, re]) => re.test(frame.path))?.[0] ?? 'the rest of the page';
          out[kind] ??= { in: 0, out: 0, framesIn: 0 };
          out[kind][frame.dir] += frame.bytes;
          if (frame.dir === 'in') out[kind].framesIn += 1; // only downloads are billed (tools/budget/budget.mjs)
        }
        return out;
      };
      const friendly = (counted: Record<string, { in: number; out: number }>) =>
        Object.entries(counted).filter(([kind]) => kind !== 'the rest of the page').reduce((total, [, { in: i, out: o }]) => total + i + o, 0);

      listen(ann.page);
      await ann.page.reload();
      await until('the lobby', () => text(ann.page, '#lobby-connection'), (now) => now === 'Connected', 30_000);
      await openDock(ann.page);
      await until('20 friends online', () => rows(ann.page), (now) => now.length === 20 && now.every((row) => row.includes('Online')));
      await sleep(2_000);
      const entry = sum(0);
      const lobbyEntry = friendly(entry);

      let mark = frames.length;
      await ns.rest(`presence/${friends[0].uid}/st`, 'PUT', JSON.stringify('queue'));
      await until('Friend_0 searching', () => rows(ann.page), (now) => now.some((row) => row.startsWith('Friend_0 Searching')));
      await sleep(500);
      const lobbyStatus = friendly(sum(mark));

      mark = frames.length;
      await ns.rest('', 'PATCH', JSON.stringify({ [`dm/${pair(friends[10].uid)}/h`]: { s: 1, by: friends[10].uid, at: Date.now() } }));
      await until('the unread mark', () => rows(ann.page), (now) => now.includes('Friend_10 Online 1'));
      await sleep(500);
      const lobbyMessage = friendly(sum(mark));

      mark = frames.length;
      await press(ann.page, '#btn-chat-dock-all');
      await until('20 friends on #/friends', () => rows(ann.page, '#friends-list'), (now) => now.length === 20 && now.every((row) => row.length > 0));
      await sleep(2_000);
      const pageEntryKinds = sum(mark);
      const pageEntry = friendly(pageEntryKinds);
      mark = frames.length;
      await ns.rest(`presence/${friends[2].uid}/st`, 'PUT', JSON.stringify('match'));
      await until('Friend_2 in a match', () => rows(ann.page, '#friends-list'), (now) => now.some((row) => row.startsWith('Friend_2 In a match')));
      await sleep(500);
      const pageStatus = friendly(sum(mark));

      const counted = { lobbyEntry, entry, lobbyStatus, lobbyMessage, pageEntry, pageEntryKinds, pageStatus };
      if (SHOTS) writeFileSync(join(SHOTS, 'friends-bytes.json'), `${JSON.stringify(counted, null, 2)}\n`);
      expect(lobbyEntry).toBeLessThan(12_000);
      expect(lobbyStatus).toBe(0); // the lobby's own list says it
      expect(lobbyMessage).toBeGreaterThan(0);
      expect(lobbyMessage).toBeLessThan(400);
      expect(pageEntry).toBeLessThan(16_000);
      expect(pageStatus).toBeGreaterThan(0);
      expect(pageStatus).toBeLessThan(400);
      await ns.rest('', 'PATCH', JSON.stringify(Object.fromEntries(friends.map(({ uid }) => [`presence/${uid}`, null]))));
      consoleClean(ann.captures, 0);
    }));
});
