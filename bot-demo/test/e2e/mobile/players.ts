// Players on phones and tablets for the mobile browser suite's online part (online.e2e.test.ts).
// Not a test file. A player is the two-browser suites' Player (../mp/harness.ts) in a context of
// one of the six devices (devices.ts), and can become an account as ../social/friends/players.ts
// does it, with addresses of this suite's own (mobile-<n>@test.invalid).
import type { Browser } from 'playwright-core';
import { verifyByMail } from '../../net/account-emulator.ts';
import type { E2EContext } from '../lib/browser.ts';
import { ConsoleCapture } from '../lib/console.ts';
import { press, text, until, type Player } from '../mp/harness.ts';
import { openDevice, type Device } from './devices.ts';

const PASSWORD = 'not-a-real-password';
const run = `${Date.now() % 100_000_000}`;
let made = 0;

/**
 * A player on `device`, on real time (an online match runs on the server's clock), with `init`
 * run before every page of the context (for instance auto-pass off). Every user the context signs
 * up, guests included, is added to `uids`, for the suite to delete.
 */
export async function devicePlayer(browser: Browser, device: Device, name: string, uids: Set<string>, init: string[] = []): Promise<Player> {
  const first = await openDevice(browser, device, { label: name });
  const { context } = first;
  for (const script of init) await context.addInitScript(script);
  context.on('response', (res) => {
    if (res.url().includes('accounts:signUp')) void res.json().then(({ localId }: { localId: string }) => uids.add(localId), () => {});
  });
  const ctx: E2EContext = {
    context,
    determinism: null,
    clockStart: null,
    advance: () => Promise.reject(new Error('a device player runs on real time')),
    async newPage(label = name) {
      const page = await context.newPage();
      return { page, console: new ConsoleCapture(page, label) };
    },
    close: first.close,
  };
  return { name, ctx, page: first.page, console: first.console, captures: [first.console], uid: '', guest: '' };
}

/**
 * Makes the guest who is in the lobby a full account, the way a player does it: the account page,
 * a username, an email and a password, the link in the mail. Ends in the lobby. The user is the
 * same as before, so `player.uid` stays; the suite deletes it.
 */
export async function becomeAccount(player: Player, username: string): Promise<void> {
  const { page } = player;
  made += 1;
  const email = `mobile-${run}${made}@test.invalid`; // can't exist (RFC 2606)
  const view = (wanted: string) => until(`${player.name}'s account page: ${wanted}`,
    () => page.evaluate(() => document.getElementById('account-screen')?.dataset.view ?? ''), (now) => now === wanted, 30_000);
  await press(page, '#btn-lobby-account');
  await view('create');
  for (const [id, value] of Object.entries({ username, email, password: PASSWORD })) await page.fill(`#account-${id}`, value);
  await press(page, '#btn-account-create-go');
  await view('verify');
  await verifyByMail(email);
  await press(page, '#btn-account-verified');
  await view('ready');
  await press(page, '#btn-account-back');
  await until(`${player.name} in the lobby as ${username}`, () => text(page, '#lobby-you'), (now) => now === `You are ${username}`);
  player.guest = username;
}
