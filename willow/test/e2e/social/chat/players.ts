// Accounts for the browser suites of the social features. Not a test file.
import { verifyByMail } from '../../../net/account-emulator.ts';
import { press, text, until, type Player } from '../../mp/harness.ts';

const PASSWORD = 'not-a-real-password';
const run = `${Date.now() % 100_000_000}`;
let made = 0;

/**
 * Makes the guest who is in the lobby a full account, the way a player does it: the account page,
 * a username, an email and a password, the link in the mail. Ends in the lobby. The user is the
 * same as before, so `player.uid` stays; the suite deletes it. Its address begins with the suite's
 * `prefix` (<prefix>-<n>@test.invalid), so that each suite's users are told apart.
 */
export async function becomeAccount(player: Player, username: string, prefix = 'chat', domain = 'test.invalid'): Promise<void> {
  const { page } = player;
  made += 1;
  const email = `${prefix}-${run}${made}@${domain}`; // can't exist (RFC 2606)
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
