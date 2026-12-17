import { readFileSync } from 'node:fs';
import type { Browser, Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { emailKey, inboxPath } from '../../../src/net/contract.ts';
import { deleteUsers, newAddress, resetByMail, verifyByMail } from '../../net/account-emulator.ts';
import { launchChrome } from '../lib/browser.ts';
import { assertNoUnexpectedConsole, type AllowRule } from '../lib/console.ts';
import {
  AUTH_USER_KEY, Namespace, hash, lobbyPhase, openLobby, press, projectFromEnv, reopen, sleep, suiteEnabled, text, until, withPlayers,
  type Player,
} from '../mp/harness.ts';

/**
 * Accounts through the app, in real browsers with real Auth users and the production rules.
 *
 * 1. Scenario E1 (PLAN §7.4): a guest makes an account, verifies the email and chooses a username
 *    while a friend watches the lobby; then signs out and in again. The friend sees one player all
 *    the time, never two rows, and nobody stays online who is not there.
 * 2. Two tabs of one player. The sign-in belongs to the browser, so what one tab does happens to the
 *    other one too (net/auth.ts followSignIn).
 * 3. A forgotten password, and the two reasons why an inbox is refused.
 *
 * It clears the database namespace of its project, demo-scape-accounts-e2e unless
 * E2E_ACCOUNTS_PROJECT names another one, and deletes the Auth users it made, by uid. From bot-demo/:
 *   VITE_FB_PROJECT_ID=demo-scape-accounts-e2e E2E_VITE_MODE=emulator E2E_PORT=5600 nice -n 19 \
 *     npx vitest run --config test/e2e/lib/vitest.e2e.config.ts test/e2e/accounts
 */

const PROJECT = projectFromEnv('E2E_ACCOUNTS_PROJECT', 'demo-scape-accounts-e2e');
const PASSWORD = 'not-a-real-password';
const NEW_PASSWORD = 'another-unreal-password';
/** What no line in the console may hold: an address, a password, a token (a JWT begins with eyJ). */
const SECRETS = ['@test.invalid', PASSWORD, NEW_PASSWORD, 'eyJ'];
const tool = (file: string) => readFileSync(new URL(`../../../tools/config/${file}`, import.meta.url), 'utf8');

const WRONG_PASSWORD: AllowRule = {
  id: 'wrong-password',
  why: 'one sign-in uses a wrong password on purpose, and the browser reports the server\'s 400',
  text: /\b400\b/,
  url: /accounts:signInWithPassword/,
};
/** Whose an inbox is can only be found out by claiming it: nobody may read somebody else's. */
const REFUSED_INBOX: AllowRule = {
  id: 'refused-inbox',
  why: 'another account holds the inbox, so the rules refuse the claim',
  kind: 'console',
  type: 'warning',
  text: /FIREBASE WARNING: update at \/ failed: permission_denied/,
};

describe.skipIf(!suiteEnabled(PROJECT, 'production'))(`accounts in the browser (${PROJECT})`, () => {
  const url = inject('e2eBaseURL');
  const ns = new Namespace(PROJECT);
  const uids = new Set<string>();
  let browser: Browser;

  beforeAll(async () => {
    await ns.prepare('production');
    await ns.rest('', 'PATCH', JSON.stringify({ ...JSON.parse(tool('seed.json')), config: JSON.parse(tool('config.test.json')) }));
    browser = await launchChrome();
  });
  afterAll(async () => {
    await browser?.close();
    await ns.restore();
    await deleteUsers(uids);
  });

  // ── What is on the pages ──

  const uidOf = (page: Page): Promise<string | null> => page.evaluate((key) => {
    const user = JSON.parse(localStorage.getItem(key) ?? 'null') as { uid?: string } | null;
    return user?.uid ?? null;
  }, AUTH_USER_KEY).catch(() => null);
  /** '' while the page loads. */
  const read = (page: Page, selector: string) => text(page, selector).catch(() => '');
  const view = (page: Page) => page.evaluate(() => document.getElementById('account-screen')?.dataset.view ?? '').catch(() => '');
  const account = (page: Page, wanted: string) => until(`the account page: ${wanted}`, () => view(page), (now) => now === wanted, 30_000);
  const message = (page: Page, part: string) => until(`the message "${part}"`, () => read(page, '#account-message'), (now) => now.includes(part));
  const fill = async (page: Page, fields: Record<string, string>) => {
    for (const [id, value] of Object.entries(fields)) await page.fill(`#account-${id}`, value);
  };
  const inLobby = async (page: Page, name: string) => {
    await until('the lobby', () => read(page, '#lobby-connection'), (now) => now === 'Connected', 30_000);
    await until(`You are ${name}`, () => read(page, '#lobby-you'), (now) => now === `You are ${name}`);
  };
  const toAccount = async (page: Page, wanted: string) => {
    await press(page, '#btn-lobby-account');
    await account(page, wanted);
  };
  const backToLobby = async (page: Page, name: string) => {
    await press(page, '#btn-account-back');
    await inLobby(page, name);
  };
  /** Marks this load of the page: gone after a reload. */
  const mark = (page: Page) => page.evaluate(() => { (window as unknown as { stays?: boolean }).stays = true; });
  const stays = (page: Page) => page.evaluate(() => (window as unknown as { stays?: boolean }).stays === true).catch(() => false);

  /** Everybody the lobby's list shows beside the player, as "<uid> <name>", in every state it had since. */
  async function watchList(page: Page): Promise<() => Promise<string[][]>> {
    await page.evaluate(() => {
      const seen: string[][] = [];
      (window as unknown as { list: string[][] }).list = seen;
      const look = () => {
        const others = [...document.querySelectorAll<HTMLElement>('.lobby-player-row:not(.is-me)')]
          .map((row) => `${row.dataset.uid} ${row.querySelector('.lobby-player-name-text')?.textContent}`);
        if (JSON.stringify(others) !== JSON.stringify(seen.at(-1))) seen.push(others);
      };
      new MutationObserver(look).observe(document.getElementById('lobby-players')!, { childList: true, subtree: true });
      look();
    });
    return () => page.evaluate(() => (window as unknown as { list: string[][] }).list);
  }
  const shows = (list: () => Promise<string[][]>, rows: string[]) =>
    until(`the friend's list: ${rows.join(', ') || 'nobody'}`, list, (seen) => JSON.stringify(seen.at(-1)) === JSON.stringify(rows), 20_000);

  /** Who is online for the server. */
  const online = async () => {
    const rows = await ns.rest<Record<string, { on?: boolean }> | null>('presence');
    return Object.entries(rows ?? {}).filter(([, row]) => row.on === true).map(([uid]) => uid).sort();
  };
  const onlyOnline = (...players: string[]) =>
    until('who is online', online, (now) => JSON.stringify(now) === JSON.stringify([...players].sort()), 15_000);

  /** The players' consoles hold no problem but the `expected` ones, and no secret in any line. */
  function assertQuiet(players: Player[], expected: AllowRule[] = []): void {
    const captures = players.flatMap((player) => player.captures);
    const lines = captures.flatMap(({ entries }) => entries.map((entry) => entry.text));
    expect(lines.filter((line) => SECRETS.some((secret) => line.includes(secret)))).toEqual([]);
    assertNoUnexpectedConsole(captures, expected);
  }

  /** From the lobby to the page after "Create account". */
  async function makeAccount(player: Player, username: string, email: string): Promise<void> {
    await toAccount(player.page, 'create');
    await fill(player.page, { username, email, password: PASSWORD });
    await press(player.page, '#btn-account-create-go');
  }
  async function meet(ann: Player, bob: Player): Promise<() => Promise<string[][]>> {
    for (const { ctx } of [ann, bob]) {
      // Every user these browsers make, to delete them at the end: also one that no check looks at.
      ctx.context.on('response', (res) => {
        if (res.url().includes('accounts:signUp')) void res.json().then(({ localId }: { localId: string }) => uids.add(localId), () => {});
      });
    }
    await openLobby(bob, url);
    await openLobby(ann, url);
    const list = await watchList(bob.page);
    await shows(list, [`${ann.uid} ${ann.guest}`]);
    return list;
  }

  it('a guest becomes an account, and for a friend in the lobby it is the same player all the time', () =>
    withPlayers(browser, 'accounts-e1', ['ann', 'bob'], async (ann, bob) => {
      const { page } = ann;
      const list = await meet(ann, bob);
      const email = newAddress();

      // A name that is reserved is told before anything is made.
      await toAccount(page, 'create');
      await fill(page, { username: 'Admin', email, password: PASSWORD });
      await until('the hint', () => read(page, '#account-username-hint'), (now) => now.includes('reserved'));
      await press(page, '#btn-account-create-go');
      await message(page, 'That name is reserved');
      await fill(page, { username: 'Fox' });
      await until('the hint', () => read(page, '#account-username-hint'), (now) => now === 'Fox is free.');
      await press(page, '#btn-account-create-go');
      await account(page, 'verify');
      await message(page, 'Your account is made.');
      expect(await uidOf(page)).toBe(ann.uid);
      await shows(list, [`${ann.uid} Fox`]);

      // The link is opened somewhere else, as on a phone.
      await press(page, '#btn-account-verified');
      await message(page, 'Not yet.');
      await verifyByMail(email);
      await press(page, '#btn-account-verified');
      await account(page, 'ready');
      await until('complete', () => read(page, '.account-card'), (now) => now.includes('Your account is complete'));
      expect(await ns.rest(inboxPath(emailKey(email)))).toBe(ann.uid);
      expect(await ns.rest(`profiles/${ann.uid}/n`)).toBe('Fox');

      await backToLobby(page, 'Fox');
      expect(await read(page, '#lobby-account-text')).toBe("You're signed in as Fox.");
      await mark(page);
      await page.reload();
      await inLobby(page, 'Fox');
      expect([await stays(page), await uidOf(page)]).toEqual([false, ann.uid]);
      await shows(list, [`${ann.uid} Fox`]);

      // Out: the page loads again as a new guest, and Fox is not online any more.
      await toAccount(page, 'ready');
      await press(page, '#btn-account-sign-out');
      await account(page, 'create');
      const guest = (await until('a new guest', () => uidOf(page), (uid) => uid !== null && uid !== ann.uid))!;
      await backToLobby(page, ann.guest);
      await shows(list, [`${guest} ${ann.guest}`]);
      await onlyOnline(guest, bob.uid);

      // A wrong password changes nothing.
      await toAccount(page, 'create');
      await press(page, '#btn-account-sign-in');
      await fill(page, { email, password: 'not the password' });
      await press(page, '#btn-account-sign-in-go');
      await message(page, 'do not match');
      expect(await uidOf(page)).toBe(guest);
      await onlyOnline(guest, bob.uid);

      // In again: the same player as before.
      await fill(page, { password: PASSWORD });
      await press(page, '#btn-account-sign-in-go');
      await account(page, 'ready');
      expect(await uidOf(page)).toBe(ann.uid);
      await backToLobby(page, 'Fox');
      await shows(list, [`${ann.uid} Fox`]);
      await onlyOnline(ann.uid, bob.uid);

      const seen = await list();
      expect(seen.filter((rows) => rows.length > 1), 'two rows at once').toEqual([]);
      assertQuiet([ann, bob], [WRONG_PASSWORD]);
    }));

  it('two tabs are one player, whatever either of them does with the account', () =>
    withPlayers(browser, 'accounts-tabs', ['ann', 'bob'], async (ann, bob) => {
      const list = await meet(ann, bob);
      const one = ann.page;
      const two = await reopen(ann);
      await two.goto(`${url}#/lobby`);
      await inLobby(two, ann.guest);
      const email = newAddress();

      // An account in one tab is an account in the other, with no new page: it is the same player.
      await mark(two);
      await makeAccount(ann, 'x', email); // (ann.page is the second tab now)
      await message(two, 'A username has 3 to 16');
      await fill(two, { username: 'Owl' });
      await mark(one);
      await press(two, '#btn-account-create-go');
      await account(two, 'verify');
      await inLobby(one, 'Owl');
      await until('the panel', () => read(one, '#btn-lobby-account'), (now) => now === 'Verify your email');
      expect(await stays(one)).toBe(true);
      await shows(list, [`${ann.uid} Owl`]);

      // One tab signs out: the other one is somebody else now, so it loads again, as the same new guest.
      // It was searching for an opponent, and nobody may be paired with a player who is gone.
      await press(one, '#btn-lobby-play');
      await until('the search', () => lobbyPhase(one), (phase) => phase === 'searching');
      expect(Object.keys((await ns.rest<object | null>('mm/q')) ?? {})).toEqual([ann.uid]);
      await press(two, '#btn-account-sign-out');
      await account(two, 'create');
      await until('the first tab to load again', () => stays(one), (now) => !now);
      await inLobby(one, ann.guest);
      const guest = (await uidOf(one))!;
      expect(guest).not.toBe(ann.uid);
      expect(await uidOf(two)).toBe(guest);
      expect(await ns.rest('mm/q')).toBeNull();
      await shows(list, [`${guest} ${ann.guest}`]);
      await onlyOnline(guest, bob.uid);

      // A game against Willow in the other tab goes on. The page loads again when the lobby opens.
      await one.evaluate(() => { location.hash = '#/willow'; });
      await one.waitForSelector('.ancient-select-card');
      await mark(one);
      await press(two, '#btn-account-sign-in');
      await fill(two, { email, password: PASSWORD });
      await press(two, '#btn-account-sign-in-go');
      await account(two, 'verify');
      expect(await uidOf(two)).toBe(ann.uid);
      await sleep(2500);
      expect([await stays(one), await hash(one)]).toEqual([true, '#/willow']);
      await one.evaluate(() => { location.hash = '#/lobby'; });
      await inLobby(one, 'Owl');
      expect(await stays(one)).toBe(false);
      await shows(list, [`${ann.uid} Owl`]);

      // Nobody stays behind.
      await one.close();
      await shows(list, [`${ann.uid} Owl`]);
      await two.close();
      await shows(list, []);
      await onlyOnline(bob.uid);
      const seen = await list();
      expect(seen.filter((rows) => rows.length > 1), 'two rows at once').toEqual([]);
      assertQuiet([ann, bob]);
    }));

  it('a new password by email, and inboxes that can\'t be used say why', () =>
    withPlayers(browser, 'accounts-inbox', ['ann', 'bob'], async (ann, bob) => {
      await meet(ann, bob);

      // A "+" in the address: told before there is an account, and again at the end.
      const plus = newAddress('+scape');
      await makeAccount(ann, 'Elk', plus);
      await message(ann.page, 'press Create account again');
      await press(ann.page, '#btn-account-create-go');
      await account(ann.page, 'verify');
      await verifyByMail(plus);
      await press(ann.page, '#btn-account-verified');
      await account(ann.page, 'inbox');
      expect(await read(ann.page, '.account-card')).toContain("has a character that Scape can't use");
      await backToLobby(ann.page, 'Elk');
      expect(await read(ann.page, '#btn-lobby-account')).toBe('See why');

      // The password is forgotten: the email brings a new one.
      await toAccount(ann.page, 'inbox');
      await press(ann.page, '#btn-account-sign-out');
      await account(ann.page, 'create');
      await press(ann.page, '#btn-account-sign-in');
      await fill(ann.page, { email: plus });
      await press(ann.page, '#btn-account-forgot');
      await press(ann.page, '#btn-account-forgot-go');
      await message(ann.page, 'If there is an account with this address');
      await resetByMail(plus, NEW_PASSWORD);
      await press(ann.page, '#btn-account-sign-in');
      await fill(ann.page, { password: NEW_PASSWORD });
      await press(ann.page, '#btn-account-sign-in-go');
      await account(ann.page, 'inbox');
      expect(await uidOf(ann.page)).toBe(ann.uid);

      // An inbox that another account has already.
      const email = newAddress();
      await ns.rest(inboxPath(emailKey(email)), 'PUT', JSON.stringify(ann.uid));
      await makeAccount(bob, 'Yak', email);
      await account(bob.page, 'verify');
      await verifyByMail(email);
      await press(bob.page, '#btn-account-verified');
      await account(bob.page, 'inbox');
      expect(await read(bob.page, '.account-card')).toContain('Another Scape account already uses the inbox of');
      await backToLobby(bob.page, 'Yak');

      assertQuiet([ann]);
      assertQuiet([bob], [REFUSED_INBOX]);
    }));
});
