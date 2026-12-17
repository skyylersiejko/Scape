// B1 (PLAN §3.8, §5.2): a linked guest verifies its email in another browser.
// After reload() + getIdToken(true), does the token say email_verified: true,
// and does the database connection that is already open use it?
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyActionCode, EmailAuthProvider, getIdTokenResult, linkWithCredential, sendEmailVerification, signInAnonymously, type User } from 'firebase/auth';
import { goOffline, onDisconnect, onValue, ref } from 'firebase/database';
import { FIXED, p1RulesText } from '../../tools/rules/spike-p1/lib/index.mjs';
import { AUTH_EMU, DB_EMU, PASSWORD, TS, closeAll, deleteTrackedUsers, newEmail, oobCodesFor, openSpace, outcome, realClient, track, waitFor, type RealClient, type Space } from './helpers';
import { CONFIG, emailKey, usernameKey } from './world';

afterAll(async () => {
  await deleteTrackedUsers();
  await closeAll();
});

describe.skipIf(!DB_EMU || !AUTH_EMU)('B1 email verification on an open connection', () => {
  let s: Space;
  beforeAll(async () => {
    s = await openSpace('b1', p1RulesText(FIXED));
    await s.put('config', CONFIG);
  });
  const claim = async (user: User) => (await getIdTokenResult(user)).claims.email_verified;

  /** A guest that is online, links an email, and gets its verification mail. */
  async function linked() {
    const c: RealClient = realClient(s.ns, 'b1');
    const { user: guest } = await signInAnonymously(c.auth);
    const aud = await track(guest);
    const links: boolean[] = [];
    onValue(ref(c.db, '.info/connected'), (snap) => void links.push(snap.val() === true));
    const row = `presence/${guest.uid}`;
    expect(await outcome(onDisconnect(ref(c.db, row)).update({ on: false, at: TS }))).toBe('ok');
    expect(await c.set(row, { on: true, at: TS, n: 'Guest-7777', st: 'lobby' })).toBe('ok');
    const email = newEmail();
    const { user } = await linkWithCredential(guest, EmailAuthProvider.credential(email, PASSWORD));
    await user.getIdToken(true);
    await sendEmailVerification(user);
    const mails = (await oobCodesFor(aud, email)).filter((m) => m.requestType === 'VERIFY_EMAIL');
    expect(mails).toHaveLength(1);
    return { c, user, email, key: emailKey(email), code: mails[0].oobCode, links, row };
  }
  /** The link, opened somewhere else. */
  const openLink = async (code: string) => applyActionCode(realClient(s.ns, 'b1mail').auth, code);

  it('reload() + getIdToken(true): the token says verified and the very next write uses it, on the same connection', async () => {
    const g = await linked();
    const claimInbox = () => g.c.set(`em/${g.key}`, g.user.uid);
    expect([await claim(g.user), await claimInbox()]).toEqual([false, 'denied']);
    await openLink(g.code);
    // Nothing changes by itself in the browser that is playing.
    expect([g.user.emailVerified, await claim(g.user), await claimInbox()]).toEqual([false, false, 'denied']);
    // reload() alone updates the user object, not what the database sees.
    await g.user.reload();
    const afterReload = [g.user.emailVerified, await claim(g.user), await claimInbox()];
    console.log(`[B1] after reload() alone: user.emailVerified ${afterReload[0]}, token ${afterReload[1]}, inbox claim ${afterReload[2]}`);
    expect(afterReload).toEqual([true, false, 'denied']);
    await g.user.getIdToken(true);
    const t = performance.now();
    expect(await claimInbox()).toBe('ok');
    console.log(`[B1] first write after getIdToken(true): accepted in ${(performance.now() - t).toFixed(1)} ms; .info/connected events: ${g.links.join(', ')}`);
    expect(await claim(g.user)).toBe(true);
    // The player can now do what POSTER allows: a username, then a rating.
    const name = 'Verified_1';
    const k = usernameKey(name);
    expect(await g.c.update({ [`usernames/${k}`]: g.user.uid, [`profiles/${g.user.uid}`]: { n: name, k, at: TS } })).toBe('ok');
    expect(await g.c.set(`ratings/${g.user.uid}`, { r: 1200, g: 0, w: 0, l: 0, st: 0, bs: 0, best: 1200, dd: 0, dn: 0, at: TS })).toBe('ok');
    // Never reconnected, and the handler armed as an anonymous guest still works.
    expect(g.links.filter((up) => up)).toHaveLength(1);
    expect(g.links.at(-1)).toBe(true);
    expect((await s.get(g.row)).on).toBe(true);
    goOffline(g.c.db);
    expect(await waitFor(async () => ((await s.get(g.row)).on === false ? true : undefined))).toBe(true);
  }, 20_000);

  it('information: getIdToken(true) without reload() is enough for the database; only user.emailVerified stays old', async () => {
    const g = await linked();
    await openLink(g.code);
    await g.user.getIdToken(true);
    const seen = [g.user.emailVerified, await claim(g.user), await g.c.set(`em/${g.key}`, g.user.uid)];
    console.log(`[B1] after getIdToken(true) alone: user.emailVerified ${seen[0]}, token ${seen[1]}, inbox claim ${seen[2]}`);
    expect(seen.slice(1)).toEqual([true, 'ok']);
  }, 20_000);

  it('the fallback (goOffline, goOnline after the refresh) also works, and the link works only once', async () => {
    const g = await linked();
    await openLink(g.code);
    await expect(openLink(g.code)).rejects.toThrow(/invalid-action-code/);
    await g.user.reload();
    await g.user.getIdToken(true);
    goOffline(g.c.db);
    const { goOnline } = await import('firebase/database');
    goOnline(g.c.db);
    expect(await g.c.set(`em/${g.key}`, g.user.uid)).toBe('ok');
    expect(g.links.filter((up) => up).length).toBe(2);
  }, 20_000);
});
