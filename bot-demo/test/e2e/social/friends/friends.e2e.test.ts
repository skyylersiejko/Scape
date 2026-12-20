import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Browser, Page } from 'playwright-core';
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import { deleteUsers } from '../../../net/account-emulator.ts';
import { launchChrome } from '../../lib/browser.ts';
import { KNOWN_PREEXISTING, assertNoUnexpectedConsole, type AllowRule, type ConsoleCapture } from '../../lib/console.ts';
import { Namespace, openLobby, openLobbyPart, press, projectFromEnv, sleep, suiteEnabled, text, until, withPlayers, type Player } from '../../mp/harness.ts';
import { becomeAccount } from '../chat/players.ts';

/**
 * Friends in real browsers, with real accounts and the production rules.
 *
 * 1. Scenario E7 (PLAN §7.4): a request by username, accepted; both see each other online and
 *    what the other does; private messages both ways, with the unread mark; then a block, after
 *    which the blocked player can neither write nor ask again, and is told only "Couldn't send".
 * 2. What the lobby's friends panel downloads with 20 friends online, and what each change costs.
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

  /** The friends' rows of a list: name, what the friend does, and the unread mark, as they can be read. */
  const rows = (page: Page, list = '#lobby-friends-list') => page.$$eval(`${list} .friends-row`, (found) => found.map((row) =>
    ['.friends-name', '.friends-activity', '.friends-unread']
      .map((part) => row.querySelector<HTMLElement>(part))
      .filter((node): node is HTMLElement => node !== null && !node.hidden)
      .map((node) => node.textContent).join(' ')));
  const hasRows = (page: Page, wanted: string[], list?: string) =>
    until(`rows ${wanted.join(' | ')}`, () => rows(page, list), (now) => JSON.stringify(now) === JSON.stringify(wanted));
  const says = (page: Page, lines: string[]) => until(`the thread: ${lines.join(' | ')}`,
    () => page.$$eval('#dm-log .chatlog-text', (nodes) => nodes.map((node) => node.textContent ?? '')), (now) => JSON.stringify(now) === JSON.stringify(lines));
  const shows = (page: Page, selector: string, wanted: string) => until(`${selector}: ${wanted}`, () => text(page, selector), (now) => now === wanted);
  const visible = (page: Page, selector: string) => page.locator(selector).isVisible();
  async function type(page: Page, box: string, line: string): Promise<void> {
    await page.click(box);
    await page.keyboard.type(line);
    await page.keyboard.press('Enter');
  }

  /** At both sizes: nothing sticks out of the screen, and, with E2E_FRIENDS_SHOTS, a picture. */
  async function look(page: Page, name: string, inSight: string): Promise<void> {
    for (const size of SIZES) {
      await page.setViewportSize(size);
      if (await page.locator('#lobby-screen').count() > 0) await openLobbyPart(page, 'friends');
      await page.locator(inSight).scrollIntoViewIfNeeded();
      await sleep(250);
      const box = await page.locator(inSight).boundingBox();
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
      expect(await text(ann.page, '#btn-lobby-friends-gate')).toBe('Create an account to add friends');
      await look(ann.page, 'lobby-guest', '#lobby-friends');
      await becomeAccount(ann, 'Wren', 'friends');
      await becomeAccount(bob, 'Juno', 'friends');

      // A request by username, as typed, and its acceptance.
      await type(ann.page, '#lobby-friends-add-input', 'juno');
      await shows(ann.page, '#lobby-friends-add-note', 'Friend request sent to Juno');
      await shows(bob.page, '#lobby-friends-requests .friends-name', 'Wren');
      expect(await text(bob.page, '#lobby-friends-summary')).toBe('1 request');
      await look(bob.page, 'lobby-request', '#lobby-friends');
      await press(bob.page, '#lobby-friends-requests [data-action="accept"]');
      await shows(bob.page, '#friends-notice', 'You and Wren are friends now');

      // Online, and what the other one does, from the lobby's own list.
      await hasRows(ann.page, ['Juno Online']);
      await hasRows(bob.page, ['Wren Online']);
      await press(bob.page, '#btn-lobby-play');
      await hasRows(ann.page, ['Juno Searching']);
      await press(bob.page, '#btn-lobby-cancel');
      await hasRows(ann.page, ['Juno Online']);

      // Messages both ways: the unread mark, until it is read.
      await press(ann.page, `#lobby-friends-list [data-uid="${bob.uid}"] .friends-open`);
      await until('the thread', () => visible(ann.page, '#dm-input'), Boolean);
      await type(ann.page, '#dm-input', 'hello Juno');
      await says(ann.page, ['hello Juno']);
      await hasRows(bob.page, ['Wren Online 1']);
      expect(await text(bob.page, '#lobby-friends-summary')).toBe('1 online · 1 unread');
      await look(bob.page, 'lobby-unread', '#lobby-friends');
      await press(bob.page, `#lobby-friends-list [data-uid="${ann.uid}"] .friends-open`);
      await says(bob.page, ['hello Juno']);
      await type(bob.page, '#dm-input', 'hi Wren, good game earlier');
      await says(ann.page, ['hello Juno', 'hi Wren, good game earlier']);
      expect(await ann.page.inputValue('#dm-input')).toBe('');
      await look(ann.page, 'lobby-thread', '#lobby-friends');
      await press(bob.page, '#btn-dm-back');
      await hasRows(bob.page, ['Wren Online']);

      // #/friends: every friend's own row, and the thread beside the list.
      await press(bob.page, '#btn-lobby-friends-all');
      await until('#/friends', () => bob.page.evaluate(() => location.hash), (hash) => hash === '#/friends');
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
      await until('no friends at Wren\'s', () => text(ann.page, '#lobby-friends-summary'), (summary) => !/online/.test(summary ?? ''));
      await type(ann.page, '#dm-input', 'are you there?');
      await shows(ann.page, '#dm-note', "Couldn't send");
      await says(ann.page, ['hello Juno', 'hi Wren, good game earlier']);
      await press(ann.page, '#btn-dm-back');
      await shows(ann.page, '#lobby-friends-empty', 'No friends yet. Add somebody by their username.');
      await type(ann.page, '#lobby-friends-add-input', 'Juno');
      await shows(ann.page, '#lobby-friends-add-note', "Couldn't send");
      expect(await ann.page.textContent('#lobby-friends')).not.toMatch(/block/i);
      consoleClean(ann.captures, 2);
      consoleClean(bob.captures, 0);
    }));

  it('costs: what the friends panel downloads with 20 friends online, and what each change adds', () =>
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
        ['lists', /^(friends|freq|prefs|blocks)\//], ['dm heads', /^dm\/[^/]+\/[^/]+\/h(\/|$)/], ['names', /^profiles\/[^/]+\/n$/],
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
      await press(ann.page, '#btn-lobby-friends-all');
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
