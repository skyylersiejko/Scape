// A5 (PLAN §4.2, §4.3, §5.1): auth.token.email in the rules. Do toLowerCase,
// endsWith, replace and matches work on the token's address and give the
// expected inbox key (EKEY), on real Auth-emulator tokens of a password user
// and of a linked guest?
//
// Real users only get addresses in test.invalid (AGENT-RULES), so the Gmail
// branch runs twice: on real tokens with test.invalid standing in for
// gmail.com (same expression, other literal), and on synthetic tokens with the
// real Gmail domains.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createUserWithEmailAndPassword, EmailAuthProvider, getIdTokenResult, linkWithCredential, signInAnonymously, type User } from 'firebase/auth';
import { get, ref } from 'firebase/database';
import { p1RulesText } from '../../tools/rules/spike-p1/lib/index.mjs';
import { ekey, EKEY, POSTER } from '../../tools/rules/spike-p1/lib/macros.mjs';
import {
  AUTH_EMU, DB_EMU, PASSWORD, authAdmin, closeAll, deleteTrackedUsers, newEmail, openSpace, outcome, realClient, track, type RealClient, type Space,
} from './helpers';
import { emailKey } from './world';

/** Probe nodes: a writer passes by sending what it thinks the expression gives. */
const eq = (expr: string) => ({ '.write': `auth != null && auth.token.email != null && newData.val() === ${expr}` });
const E = 'auth.token.email';
const probe = {
  probe: {
    poster: { $uid: { '.write': POSTER } },
    key: eq(EKEY),
    lower: eq(`${E}.toLowerCase()`),
    comma: eq(`${E}.replace('.', ',')`),
    ends: eq(`${E}.endsWith('@test.invalid')`),
    begins: eq(`${E}.beginsWith('spike-')`),
    matches: eq(`${E}.matches(/^[a-z0-9._-]+@[a-z0-9.-]+$/)`),
    length: eq(`${E}.length`),
  },
};
/** The same EKEY expression with test.invalid in Gmail's place. */
const STAND_IN = ekey({ gmail: '@test.invalid', googlemail: '@googlemail.test' });
const standInKey = (email: string) => `${email.toLowerCase().replace('@test.invalid', '').replaceAll('.', '')}@test,invalid`;

afterAll(async () => {
  await deleteTrackedUsers();
  await closeAll();
});

describe.skipIf(!DB_EMU || !AUTH_EMU)('A5 real Auth-emulator tokens', () => {
  let s: Space;
  let g: Space;
  beforeAll(async () => {
    s = await openSpace('a5', p1RulesText({ extra: probe }));
    g = await openSpace('a5-standin', p1RulesText({ emKey: STAND_IN }));
  });

  const verify = async (user: User, aud: string) => {
    expect((await authAdmin(aud, 'update', { localId: user.uid, emailVerified: true })).ok).toBe(true);
    await user.getIdToken(true);
  };

  /** Every string function, then the inbox claim before and after verification. */
  async function check(c: RealClient, user: User, email: string): Promise<void> {
    const aud = await track(user);
    const tok = await getIdTokenResult(user);
    expect(tok.signInProvider).toBe('password');
    const inToken = String(tok.claims.email);
    expect(inToken).toBe(email.toLowerCase());
    const want: Record<string, unknown> = {
      key: emailKey(email), lower: email.toLowerCase(), comma: inToken.replaceAll('.', ','), ends: true, begins: true, matches: true, length: inToken.length,
    };
    for (const [k, v] of Object.entries(want)) {
      expect(await c.set(`probe/${k}`, v), k).toBe('ok');
      expect(await c.set(`probe/${k}`, typeof v === 'boolean' ? !v : typeof v === 'number' ? v + 1 : `${v}x`), `${k}, wrong`).toBe('denied');
    }
    const key = emailKey(email);
    expect(await c.set(`em/${key}`, user.uid)).toBe('denied'); // not verified yet
    expect(await c.set(`probe/poster/${user.uid}`, true)).toBe('denied');
    await verify(user, aud);
    expect(await c.set(`em/${key}x`, user.uid)).toBe('denied');
    expect(await c.set(`em/${key}`, `${user.uid}x`)).toBe('denied');
    expect(await c.set(`probe/poster/${user.uid}`, true)).toBe('denied'); // verified, inbox not claimed
    expect(await c.set(`em/${key}`, user.uid)).toBe('ok');
    expect(await c.set(`probe/poster/${user.uid}`, true)).toBe('ok');
    expect(await c.set(`em/${key}`, null)).toBe('denied');
    console.log(`[A5] ${user.isAnonymous ? 'guest' : 'account'} signed up as ${email}; token email ${inToken}; em key ${key}`);
  }

  it('a password user: every string function, then the inbox claim (denied before verification, allowed after)', async () => {
    const c = realClient(s.ns, 'a5pw');
    const email = newEmail('.Dotted').replace('spike', 'Spike'); // Auth stores it lowercased
    const { user } = await createUserWithEmailAndPassword(c.auth, email, PASSWORD);
    await check(c, user, email);
  }, 20_000);

  it('a linked guest: the same, on the connection it opened as a guest', async () => {
    const c = realClient(s.ns, 'a5link');
    const { user: guest } = await signInAnonymously(c.auth);
    await track(guest);
    expect(await c.set('probe/lower', 'x')).toBe('denied'); // connected, and no email claim: denied cleanly
    const email = newEmail();
    const { user } = await linkWithCredential(guest, EmailAuthProvider.credential(email, PASSWORD));
    expect(user.uid).toBe(guest.uid);
    await user.getIdToken(true);
    await check(c, user, email);
  }, 20_000);

  it('the Gmail branch on real tokens (test.invalid standing in for gmail.com): dots ignored, one inbox for one account', async () => {
    const base = newEmail().replace('@test.invalid', '');
    const [e1, e2] = [`${base}.a.b@test.invalid`, `${base.slice(0, 8)}.${base.slice(8)}ab@test.invalid`];
    expect(standInKey(e1)).toBe(standInKey(e2));
    const [c1, c2] = [realClient(g.ns, 'a5g1'), realClient(g.ns, 'a5g2')];
    const { user: u1 } = await createUserWithEmailAndPassword(c1.auth, e1, PASSWORD);
    const { user: u2 } = await createUserWithEmailAndPassword(c2.auth, e2, PASSWORD);
    await verify(u1, await track(u1));
    await verify(u2, await track(u2));
    expect(await c1.set(`em/${emailKey(e1)}`, u1.uid)).toBe('denied'); // the non-Gmail key of the same address
    expect(await c1.set(`em/${standInKey(e1)}`, u1.uid)).toBe('ok');
    expect(await c2.set(`em/${standInKey(e2)}`, u2.uid)).toBe('denied'); // same inbox, second account
    console.log(`[A5] stand-in: ${e1} and ${e2} -> ${standInKey(e1)}`);
  }, 20_000);
});

describe.skipIf(!DB_EMU)('A5 the same macro on synthetic tokens: Gmail and odd addresses', () => {
  let s: Space;
  let n = 0;
  beforeAll(async () => {
    s = await openSpace('a5-syn', p1RulesText({ extra: probe }));
  });
  const person = (email: string) => {
    const uid = `mailp${++n}`;
    return { uid, c: s.account(uid, { email }) };
  };

  it.each([
    ['First.Last@gmail.com', 'firstlast@gmail,com'],
    ['f.i.r.s.t.n@googlemail.com', 'firstn@gmail,com'],
    ['UPPER.CASE@GOOGLEMAIL.COM', 'uppercase@gmail,com'],
    ['x.y@sub.example.co.uk', 'x,y@sub,example,co,uk'],
    ['gmail.com@example.org', 'gmail,com@example,org'],
    ['me@notgmail.com', 'me@notgmail,com'],
    ['me@gmail.com.evil.org', 'me@gmail,com,evil,org'],
    ['under_score-dash.9@ex-ample.io', 'under_score-dash,9@ex-ample,io'],
  ])('%s claims %s, and only that', async (email, key) => {
    expect(emailKey(email)).toBe(key);
    const { uid, c } = person(email);
    expect(await c.set(`em/${email.toLowerCase().replaceAll('.', '')}zz`, uid)).toBe('denied');
    expect(await c.set(`em/${key}`, uid)).toBe('ok');
    expect(await c.set(`probe/poster/${uid}`, true)).toBe('ok');
  });

  it('one Gmail inbox, one account: dots, case and googlemail.com all meet at one key', async () => {
    const a = person('one.inbox@gmail.com');
    expect(await a.c.set('em/oneinbox@gmail,com', a.uid)).toBe('ok');
    for (const e of ['oneinbox@gmail.com', 'o.n.e.inbox@googlemail.com', 'One.Inbox@Gmail.com']) {
      const b = person(e);
      expect(await b.c.set('em/oneinbox@gmail,com', b.uid), e).toBe('denied');
      expect(await b.c.set(`probe/poster/${b.uid}`, true), e).toBe('denied');
    }
  });

  it('denied cleanly: + addresses and addresses that are not valid database keys; the inbox check never crashes on them', async () => {
    for (const e of ["a+b@gmail.com", "o'hara@x.org", 'a/b@x.org', 'a#b@x.org', 'a$b@x.org', 'a[b]@x.org', 'ü@x.org', 'no-at-sign', '@x.org', '', `${'l'.repeat(300)}@x.org`, `${'l'.repeat(800)}@x.org`]) {
      const { uid, c } = person(e);
      const long = e.length > 200 && e.length < 700;
      expect(await c.set(`probe/poster/${uid}`, true), `poster ${e.slice(0, 20)}`).toBe('denied');
      const key = emailKey(e).replace(/[/#$[\]]/g, '_') || 'empty';
      if (key.length < 700) expect(await c.set(`em/${key}`, uid), `claim ${e.slice(0, 20)}`).toBe(long ? 'ok' : 'denied');
    }
    const { uid, c } = person('fine@x.org');
    expect(await c.set('em/fine@x,org', uid)).toBe('ok');
  });

  it("private: only the owner reads an inbox row, so addresses can't be probed", async () => {
    const a = person('owner@x.org');
    const b = person('other@x.org');
    expect(await a.c.set('em/owner@x,org', a.uid)).toBe('ok');
    const read = (who: { c: ReturnType<Space['account']> }, k: string) => outcome(get(ref(who.c.db, `em/${k}`)));
    expect(await read(a, 'owner@x,org')).toBe('ok');
    expect([await read(b, 'owner@x,org'), await read(b, 'nobody@x,org'), await read(b, '')]).toEqual(['denied', 'denied', 'denied']);
  });

  it('denied: a guest, an unverified account, and a token whose provider is custom', async () => {
    const email = 'tok@x.org';
    const claims = { email, email_verified: true };
    for (const c of [
      s.as('tokp1', { ...claims, firebase: { sign_in_provider: 'anonymous' } }),
      s.as('tokp1', { ...claims, firebase: { sign_in_provider: 'custom' } }),
      s.as('tokp1', { email, email_verified: false, firebase: { sign_in_provider: 'password' } }),
      s.as('tokp1', { email, firebase: { sign_in_provider: 'password' } }),
      s.as('tokp1', { email_verified: true, firebase: { sign_in_provider: 'password' } }),
    ]) {
      expect(await c.set('em/tok@x,org', 'tokp1')).toBe('denied');
    }
    expect(await s.account('tokp1', { email }).set('em/tok@x,org', 'tokp1')).toBe('ok');
  });
});
