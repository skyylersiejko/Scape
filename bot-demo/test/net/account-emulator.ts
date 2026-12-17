// The Auth emulator for tests with real accounts: addresses, the emailed links, deleting what a
// test made. Not a test file; the browser suite (test/e2e/accounts) uses it too.
//
// Every project shares the emulator's one Auth project (demo-scape), and other runners' users are
// in it as well. So each run makes addresses of its own, looks only for links to those, and
// deletes its own users one by one, by uid.

export const AUTH_HOST = process.env.FIREBASE_AUTH_EMULATOR_HOST || '127.0.0.1:9199';
const AUTH_PROJECT = 'demo-scape';
const OWNER = { Authorization: 'Bearer owner', 'Content-Type': 'application/json' };

if (!/^(127\.0\.0\.1|localhost):\d+$/.test(AUTH_HOST)) throw new Error(`the Auth emulator must be on this machine, not ${AUTH_HOST}`);

let made = 0;
const run = `${Date.now() % 100_000_000}`;

/** accounts-<n>@test.invalid, never given out twice. `.invalid` addresses can't exist (RFC 2606). */
export function newAddress(suffix = ''): string {
  made += 1;
  return `accounts-${run}${String(made).padStart(2, '0')}${suffix}@test.invalid`;
}

/** The newest link of this kind that the emulator "emailed" to `address`; null when there is none. */
export async function mailedLink(address: string, kind: 'VERIFY_EMAIL' | 'PASSWORD_RESET'): Promise<string | null> {
  const res = await fetch(`http://${AUTH_HOST}/emulator/v1/projects/${AUTH_PROJECT}/oobCodes`, { headers: OWNER });
  if (!res.ok) throw new Error(`oobCodes: HTTP ${res.status}`);
  const { oobCodes } = (await res.json()) as { oobCodes?: Array<{ email: string; requestType: string; oobLink: string }> };
  return (oobCodes ?? []).filter((code) => code.email === address && code.requestType === kind).at(-1)?.oobLink ?? null;
}

/** Opens the link in the verification email, as the player's mail program does: outside the game. */
export async function verifyByMail(address: string): Promise<void> {
  const link = await mailedLink(address, 'VERIFY_EMAIL');
  if (!link) throw new Error('no verification email was sent');
  const res = await fetch(link);
  if (!res.ok) throw new Error(`the verification link failed: HTTP ${res.status}`);
}

/** Chooses a new password on the page behind the reset link. */
export async function resetByMail(address: string, newPassword: string): Promise<void> {
  const link = await mailedLink(address, 'PASSWORD_RESET');
  if (!link) throw new Error('no email with a reset link was sent');
  const url = new URL(link);
  url.searchParams.set('newPassword', newPassword);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`the reset link failed: HTTP ${res.status}`);
}

/** Deletes users this run made, guests included. */
export async function deleteUsers(uids: Iterable<string>): Promise<void> {
  for (const localId of uids) {
    const res = await fetch(`http://${AUTH_HOST}/identitytoolkit.googleapis.com/v1/accounts:delete?key=demo-key`, {
      method: 'POST', headers: OWNER, body: JSON.stringify({ localId }),
    });
    if (!res.ok && res.status !== 400) throw new Error(`deleting a test user: HTTP ${res.status}`);
  }
}
