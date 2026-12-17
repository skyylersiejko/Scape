// Who a player is (CONTRACT.md §4.11): usernames/{key} and profiles/{uid}, claimed
// together and once, and em/{ekey}, the one account of an inbox. The name in lobby
// presence is in presence.test.ts.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RESERVED_USERNAMES, claimUsernameUpdate, emailKey, inboxClaimUpdate, inboxPath, profilePath, usernameKey, usernamePath } from '../../src/net/contract';
import { DB_EMU, SKEW, TS, addressOf, assertFails, assertSucceeds, openSuite, uid, upd, type Suite } from './helpers';
import { byOtherSignIn } from './ranked-world';

describe.skipIf(!DB_EMU)('accounts', () => {
  let s: Suite;
  beforeAll(async () => {
    s = await openSuite('accounts');
    await s.seedConfig();
  });
  afterAll(() => s?.close());

  const claim = (u: string, name: string) => claimUsernameUpdate(u, name, TS);
  let n = 0;
  /** A name nobody has yet. */
  const fresh = () => `Player_${String(++n).padStart(3, 'x')}`;

  describe('usernames and profiles: one claim for both', () => {
    it('allowed: an account claims a free name, also before it has verified its address, and anyone signed in can read it', async () => {
      const [u, v] = [uid('ann'), uid('ben')];
      const [name, other] = [fresh(), fresh()];
      await assertSucceeds(upd(s.asAccount(u), claim(u, name)));
      await assertSucceeds(upd(s.asAccount(v, { verified: false }), claimUsernameUpdate(v, other, TS, '#5fe3a1')));
      expect(await s.get(usernamePath(usernameKey(name)))).toBe(u);
      expect(await s.get(profilePath(u))).toMatchObject({ n: name, k: usernameKey(name) });
      expect(await s.get(`${profilePath(v)}/c`)).toBe('#5fe3a1');
      for (const p of [usernamePath(usernameKey(name)), profilePath(u)]) {
        await assertSucceeds(s.asGuest(uid('guy')).ref(p).once('value'));
        await assertFails(s.anon().ref(p).once('value'));
      }
    });

    it('denied: a guest, a stranger, a claim for somebody else', async () => {
      const [u, x] = [uid('ann'), uid('eve')];
      const name = fresh();
      await assertFails(upd(s.asGuest(u), claim(u, name)));
      await assertFails(upd(s.anon(), claim(u, name)));
      await assertFails(upd(s.asAccount(x), claim(u, name)));
      // The username for oneself, the profile for the other, and the other way round.
      const k = usernameKey(name);
      await assertFails(upd(s.asAccount(x), { ...claim(u, name), [usernamePath(k)]: x }));
      await assertFails(upd(s.asAccount(x), { [usernamePath(k)]: u, [profilePath(x)]: { n: name, k, at: TS } }));
      await assertSucceeds(upd(s.asAccount(u), claim(u, name)));
    });

    it('denied: a name that is taken, in any spelling that looks the same, and a reserved one', async () => {
      const [u, x] = [uid('ann'), uid('eve')];
      await assertSucceeds(upd(s.asAccount(u), claim(u, 'Modern_Will10')));
      for (const name of ['Modern_Will10', 'modern_will10', 'MODERN_WILLIO', 'Modem_Wi11lo', 'Modern_VVill10']) {
        expect(usernameKey(name), name).toBe(usernameKey('Modern_Will10'));
        await assertFails(upd(s.asAccount(x), claim(x, name)));
      }
      const reserved = RESERVED_USERNAMES[0];
      expect(await s.get(usernamePath(usernameKey(reserved)))).toBe('-');
      await assertFails(upd(s.asAccount(x), claim(x, reserved)));
      await assertSucceeds(upd(s.asAccount(x), claim(x, fresh())));
    });

    it("denied: a name that looks like a guest's, and a key that isn't the name's own", async () => {
      const u = uid('ann');
      const db = s.asAccount(u);
      const by = (name: string, k: string, extra: Record<string, unknown> = {}) => ({ [`usernames/${k}`]: u, [`profiles/${u}`]: { n: name, k, at: TS, ...extra } });
      for (const name of ['Guest_1234', 'guestling', 'GUEST777']) await assertFails(upd(db, by(name, usernameKey(name))));
      const name = fresh();
      const k = usernameKey(name);
      for (const other of [`${k}x`, usernameKey(fresh()), name, k.toUpperCase()]) await assertFails(upd(db, by(name, other)));
      // Names that are none: too short, too long, other characters, no text.
      for (const bad of ['ab', 'a'.repeat(17), 'with space', 'dash-ed', 'dötted', '', ' Ann', 'Ann\n']) {
        await assertFails(upd(db, { [`usernames/${k}`]: u, [`profiles/${u}`]: { n: bad, k, at: TS } }));
      }
      for (const bad of [7, true, { a: name }]) await assertFails(upd(db, { [`usernames/${k}`]: u, [`profiles/${u}`]: { n: bad, k, at: TS } }));
      await assertSucceeds(upd(db, by(name, k)));
    });

    it('denied: a bad name under its own key, where only the format of the name is wrong', async () => {
      const u = uid('ann');
      const db = s.asAccount(u);
      // Two letters; 18 that fold into nine; the Kelvin sign, which becomes a plain k in lower case.
      for (const [bad, k] of [['ab', 'ab'], ['rn'.repeat(9), 'm'.repeat(9)], ['vv'.repeat(9), 'w'.repeat(9)], ['\u212Aathy_7', 'kathy_7']]) {
        expect(usernameKey(bad), bad).toBe(k);
        await assertFails(upd(db, { [`usernames/${k}`]: u, [`profiles/${u}`]: { n: bad, k, at: TS } }));
      }
      await assertSucceeds(upd(db, { 'usernames/kathy_7': u, [`profiles/${u}`]: { n: 'Kathy_7', k: 'kathy_7', at: TS } }));
    });

    it('denied: by way of another sign-in than email and password', async () => {
      const u = uid('ann');
      const other = byOtherSignIn(s, { uid: u, email: addressOf(u) });
      const name = fresh();
      await assertFails(upd(other, claim(u, name)));
      await assertFails(upd(other, inboxClaimUpdate(u, addressOf(u))));
      await assertSucceeds(upd(s.asAccount(u), { ...claim(u, name), ...inboxClaimUpdate(u, addressOf(u)) }));
    });

    it('denied: one half without the other, another value in the username, a missing or an extra field, the own clock', async () => {
      const u = uid('ann');
      const db = s.asAccount(u);
      const name = fresh();
      const k = usernameKey(name);
      const whole = claim(u, name);
      const profile = whole[profilePath(u)] as Record<string, unknown>;
      await assertFails(upd(db, { [usernamePath(k)]: u }));
      await assertFails(upd(db, { [profilePath(u)]: profile }));
      for (const v of ['-', true, { [u]: true }]) await assertFails(upd(db, { ...whole, [usernamePath(k)]: v }));
      for (const f of ['n', 'k', 'at']) {
        const { [f]: _left, ...rest } = profile;
        await assertFails(upd(db, { ...whole, [profilePath(u)]: rest }));
      }
      await assertFails(upd(db, { ...whole, [profilePath(u)]: { ...profile, admin: true } }));
      for (const at of [Date.now() - SKEW, Date.now() + SKEW, 'now']) await assertFails(upd(db, { ...whole, [profilePath(u)]: { ...profile, at } }));
      for (const row of ['x'.repeat(5000), 7, true]) await assertFails(upd(db, { ...whole, [profilePath(u)]: row }));
      expect([await s.get(usernamePath(k)), await s.get(profilePath(u))]).toEqual([null, null]);
      await assertSucceeds(upd(db, whole));
    });

    it('denied: a second username, also in the same update as the first', async () => {
      const u = uid('ann');
      const db = s.asAccount(u);
      const [one, two] = [fresh(), fresh()];
      await assertFails(upd(db, { ...claim(u, one), [usernamePath(usernameKey(two))]: u }));
      await assertSucceeds(upd(db, claim(u, one)));
      await assertFails(upd(db, claim(u, two)));
      await assertFails(upd(db, { [usernamePath(usernameKey(two))]: u }));
      await assertFails(upd(db, { ...claim(u, two), [usernamePath(usernameKey(one))]: null }));
      expect(await s.get(usernamePath(usernameKey(two)))).toBeNull();
    });

    it('denied: giving a name back, passing it on, deleting or renaming a profile; the colour is free', async () => {
      const [u, x] = [uid('ann'), uid('eve')];
      const db = s.asAccount(u);
      const name = fresh();
      const k = usernameKey(name);
      await assertSucceeds(upd(db, claim(u, name)));
      const before = await s.get(profilePath(u));
      await assertFails(db.ref(usernamePath(k)).remove());
      await assertFails(db.ref(usernamePath(k)).set(x));
      await assertFails(db.ref(profilePath(u)).remove());
      for (const [f, v] of [['n', name.toLowerCase()], ['n', null], ['k', usernameKey(fresh())], ['k', null], ['at', TS], ['at', null], ['x', 1]] as const) {
        await assertFails(db.ref(`${profilePath(u)}/${f}`).set(v));
      }
      await assertFails(db.ref(profilePath(u)).set({ ...before, at: TS }));
      await assertSucceeds(db.ref(`${profilePath(u)}/c`).set('#a1b2c3'));
      await assertSucceeds(db.ref(profilePath(u)).set({ ...before, c: '#000000' }));
      for (const c of ['red', '#FFF', '#A1B2C3', '#a1b2c3d4', 7, { a: 1 }]) await assertFails(db.ref(`${profilePath(u)}/c`).set(c));
      await assertFails(s.asAccount(x).ref(`${profilePath(u)}/c`).set('#a1b2c3'));
      await assertFails(s.asGuest(u).ref(`${profilePath(u)}/c`).set('#a1b2c3'));
      await assertSucceeds(db.ref(`${profilePath(u)}/c`).remove());
      expect(await s.get(profilePath(u))).toEqual(before);
    });

    it('one winner when two accounts claim the same name at once', async () => {
      const us = [uid('ann'), uid('ben')];
      const name = fresh();
      const results = await Promise.allSettled(us.map((u) => upd(s.asAccount(u), claim(u, name))));
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const winner = us[results.findIndex((r) => r.status === 'fulfilled')];
      expect(await s.get(usernamePath(usernameKey(name)))).toBe(winner);
      for (const u of us) expect((await s.get(profilePath(u))) !== null).toBe(u === winner);
    });
  });

  describe('em: one account for each inbox', () => {
    const inbox = (u: string, email: string) => inboxClaimUpdate(u, email);

    it('allowed: a verified account claims the inbox of its own address, and only it can read the entry', async () => {
      const u = uid('ann');
      await assertSucceeds(upd(s.asAccount(u), inbox(u, addressOf(u))));
      expect(await s.get(inboxPath(emailKey(addressOf(u))))).toBe(u);
      await assertSucceeds(s.asAccount(u).ref(inboxPath(emailKey(addressOf(u)))).once('value'));
      await assertFails(s.asAccount(uid('eve')).ref(inboxPath(emailKey(addressOf(u)))).once('value'));
      await assertFails(s.anon().ref(inboxPath(emailKey(addressOf(u)))).once('value'));
    });

    it('denied: before the address is verified, a guest, a token without an address, a stranger', async () => {
      const u = uid('ann');
      const update = inbox(u, addressOf(u));
      await assertFails(upd(s.asAccount(u, { verified: false }), update));
      await assertFails(upd(s.asAccount(u, { email: null }), update));
      await assertFails(upd(s.asGuest(u), update));
      await assertFails(upd(s.anon(), update));
      await assertSucceeds(upd(s.asAccount(u), update));
    });

    it("denied: the inbox of another address, for another account, or with another value", async () => {
      const [u, x] = [uid('ann'), uid('eve')];
      const db = s.asAccount(x);
      await assertFails(upd(db, inbox(x, addressOf(u))));
      await assertFails(upd(db, inbox(u, addressOf(x))));
      for (const v of [true, '-', u]) await assertFails(db.ref(inboxPath(emailKey(addressOf(x)))).set(v));
      await assertSucceeds(upd(db, inbox(x, addressOf(x))));
    });

    it('denied: an inbox that another account holds, under any of its spellings; giving it back', async () => {
      const u = uid('ann');
      const address = `${uid('q')}.x@gmail.com`;
      const plain = address.replace('.x', 'x');
      await assertSucceeds(upd(s.asAccount(u, { email: address.toUpperCase() }), inbox(u, address)));
      for (const email of [address, plain, plain.replace('gmail', 'googlemail'), address.replace('x@', 'X@')]) {
        const x = uid('eve');
        expect(emailKey(email), email).toBe(emailKey(address));
        await assertFails(upd(s.asAccount(x, { email }), inbox(x, email)));
      }
      const row = s.asAccount(u, { email: address }).ref(inboxPath(emailKey(address)));
      await assertFails(row.remove());
      await assertFails(row.set(uid('eve')));
    });

    it('denied: an address that is not a plain one, whose key would hide a second mailbox or leave the path', async () => {
      const base = uid('odd');
      for (const email of [`${base}+2@test.invalid`, `${base}/x@test.invalid`, `o'${base}@test.invalid`, `${base}@`, 'nobody', '']) {
        const u = uid('eve');
        const db = s.asAccount(u, { email });
        const key = email.toLowerCase().replaceAll('.', ',');
        for (const k of [key, emailKey(`${base}@test.invalid`)].filter((x) => /^[^/.#$[\]]+$/.test(x))) await assertFails(db.ref(`em/${k}`).set(u));
      }
      // A dot in another domain is part of the name there, so these two are two inboxes.
      const [u, v] = [uid('ann'), uid('ben')];
      await assertSucceeds(upd(s.asAccount(u, { email: `${base}.a@test.invalid` }), inbox(u, `${base}.a@test.invalid`)));
      await assertSucceeds(upd(s.asAccount(v, { email: `${base}a@test.invalid` }), inbox(v, `${base}a@test.invalid`)));
    });
  });
});
