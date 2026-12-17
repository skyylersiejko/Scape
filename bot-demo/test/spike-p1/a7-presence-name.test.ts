// A7 (PLAN §2.1 presence/{uid}/n, critique m8 i): the presence name may be the
// account's own username, read from profiles/{uid}/n. Does a row that uses it
// survive an armed and a fired onDisconnect().update({on, at}), also after the
// profile is deleted, while nobody else can take the name?
//
// Real Auth-emulator users throughout. The writes follow src/net/presence.ts:
// arm first, then set {on: true, at, n, st}; a dropped connection fires it.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createUserWithEmailAndPassword, EmailAuthProvider, linkWithCredential, signInAnonymously } from 'firebase/auth';
import { equalTo, get, goOffline, goOnline, limitToFirst, onDisconnect, orderByChild, query, ref } from 'firebase/database';
import { p1RulesText } from '../../tools/rules/spike-p1/lib/index.mjs';
import { AUTH_EMU, DB_EMU, PASSWORD, TS, closeAll, deleteTrackedUsers, newEmail, openSpace, outcome, realClient, sleep, track, waitFor, type RealClient, type Space } from './helpers';
import { usernameKey } from './world';

afterAll(async () => {
  await deleteTrackedUsers();
  await closeAll();
});

describe.skipIf(!DB_EMU || !AUTH_EMU)('A7 presence names and onDisconnect', () => {
  let s: Space;
  let seq = 0;
  beforeAll(async () => {
    s = await openSpace('a7', p1RulesText());
  });

  interface Player { c: RealClient; uid: string; path: string; name: string }
  const row = (p: Player) => s.get(p.path);
  const online = (p: Player, n: string, st = 'lobby') => p.c.set(p.path, { on: true, at: TS, n, st });
  const arm = (p: Player) => outcome(onDisconnect(ref(p.c.db, p.path)).update({ on: false, at: TS }));
  const claim = (p: Player) =>
    p.c.update({ [`usernames/${usernameKey(p.name)}`]: p.uid, [`profiles/${p.uid}`]: { n: p.name, k: usernameKey(p.name), at: TS } });
  /** Drops the connection and returns the row once the server has fired the handler. */
  const drop = async (p: Player) => {
    const t = Date.now();
    goOffline(p.c.db);
    const after = await waitFor(async () => ((await row(p))?.on === false ? row(p) : undefined));
    expect(after.at).toBeGreaterThanOrEqual(t - 50);
    return after;
  };

  async function guest(): Promise<Player> {
    const c = realClient(s.ns, 'a7g');
    const { user } = await signInAnonymously(c.auth);
    await track(user);
    return { c, uid: user.uid, path: `presence/${user.uid}`, name: 'Guest-4821' };
  }
  /** A password account; with a username unless `bare`. */
  async function account(bare = false): Promise<Player> {
    const c = realClient(s.ns, 'a7a');
    const { user } = await createUserWithEmailAndPassword(c.auth, newEmail(), PASSWORD);
    await track(user);
    const p = { c, uid: user.uid, path: `presence/${user.uid}`, name: `Rogue_${++seq}x` };
    if (!bare) expect(await claim(p)).toBe('ok');
    return p;
  }

  it('an account: armed before the first online write, fired by a dropped connection; name and status stay', async () => {
    const p = await account();
    expect(await arm(p)).toBe('ok'); // no row yet
    expect(await online(p, p.name)).toBe('ok');
    expect(await row(p)).toMatchObject({ on: true, n: p.name, st: 'lobby' });
    expect(await drop(p)).toMatchObject({ on: false, n: p.name, st: 'lobby' });
    // Back online: the SDK reconnects, re-arms, writes again; and a second drop.
    goOnline(p.c.db);
    expect(await arm(p)).toBe('ok');
    expect(await online(p, p.name, 'queue')).toBe('ok');
    expect(await drop(p)).toMatchObject({ on: false, n: p.name, st: 'queue' });
  }, 20_000);

  it('the profile is deleted between arming and firing: it still fires, and the player can get back online', async () => {
    const p = await account();
    expect(await arm(p)).toBe('ok');
    expect(await online(p, p.name)).toBe('ok');
    await s.put(`profiles/${p.uid}`, null);
    expect(await drop(p)).toMatchObject({ on: false, n: p.name, st: 'lobby' });
    goOnline(p.c.db);
    // Arming again never looks at n. Going online does, also without writing it: the
    // real rules check the name of an online row (test/rules/presence.test.ts).
    expect(await arm(p)).toBe('ok');
    expect(await p.c.update({ [`${p.path}/on`]: true, [`${p.path}/at`]: TS })).toBe('denied');
    expect(await online(p, p.name)).toBe('denied');
    expect(await online(p, 'Guest-1111')).toBe('ok');
    expect(await drop(p)).toMatchObject({ on: false, n: 'Guest-1111', st: 'lobby' });
  }, 20_000);

  it('dropped between arming and the first online write: an offline fragment that the lobby never lists', async () => {
    const [p, q] = [await account(), await account()];
    expect(await arm(p)).toBe('ok');
    expect(Object.keys(await drop(p)).sort()).toEqual(['at', 'on']);
    expect(await online(q, q.name)).toBe('ok');
    const lobby = await get(query(ref(q.c.db, 'presence'), orderByChild('on'), equalTo(true), limitToFirst(50)));
    expect(Object.keys(lobby.val())).toContain(q.uid);
    expect(Object.keys(lobby.val())).not.toContain(p.uid);
  }, 20_000);

  it('a guest who links and picks a username while online: the handler armed as a guest fires and keeps the new name', async () => {
    const p = await guest();
    expect(await arm(p)).toBe('ok');
    expect(await online(p, p.name)).toBe('ok');
    const { user } = await linkWithCredential(p.c.auth.currentUser!, EmailAuthProvider.credential(newEmail(), PASSWORD));
    expect(user.uid).toBe(p.uid);
    await user.getIdToken(true);
    const named = { ...p, name: `Linked_${++seq}x` };
    expect(await online(named, named.name)).toBe('denied'); // not claimed yet
    expect(await claim(named)).toBe('ok');
    expect(await online(named, named.name, 'match')).toBe('ok');
    expect(await drop(named)).toMatchObject({ on: false, n: named.name, st: 'match' });
  }, 20_000);

  it("denied: anyone else taking the name, other spellings, usernames nobody owns, and a claim in the same update", async () => {
    const owner = await account();
    const [g, other, bare] = [await guest(), await account(), await account(true)];
    expect(await online(owner, owner.name)).toBe('ok');
    for (const p of [g, other, bare]) {
      for (const n of [owner.name, owner.name.toLowerCase(), 'Nobody_Has1', '', 'x'.repeat(40), 7, true, { a: 1 }]) {
        expect(await online(p, n as string), `${p.uid} as ${JSON.stringify(n)}`).toBe('denied');
      }
      expect(await online(p, 'Guest-0007')).toBe('ok'); // the name every one of them may use
      expect(await p.c.set(`${p.path}/n`, owner.name)).toBe('denied'); // the child alone
      expect(await p.c.set(`${p.path}/n`, null)).toBe('denied');
    }
    for (const n of [owner.name.toLowerCase(), ` ${owner.name}`, `${owner.name}\n`]) expect(await online(owner, n), JSON.stringify(n)).toBe('denied');
    // Nobody writes another player's row.
    expect(await other.c.set(owner.path, { on: true, at: TS, n: other.name, st: 'lobby' })).toBe('denied');
    // The rule reads the profile as it was before the write: claim first, then presence.
    const k = usernameKey(bare.name);
    const row1 = { on: true, at: TS, n: bare.name, st: 'lobby' };
    const both = { [`usernames/${k}`]: bare.uid, [`profiles/${bare.uid}`]: { n: bare.name, k, at: TS }, [bare.path]: row1 };
    expect(await bare.c.update(both)).toBe('denied');
    expect(await claim(bare)).toBe('ok');
    expect(await online(bare, bare.name)).toBe('ok');
  }, 20_000);

  it('control: the same check on the row instead of the child leaves a ghost, online for good', async () => {
    const rules = JSON.parse(p1RulesText());
    const $uid = rules.rules.presence.$uid;
    const n = $uid.n['.validate'].replaceAll('newData.', "newData.child('n').");
    $uid['.validate'] = `(${$uid['.validate']}) && (!newData.hasChild('n') || (${n}))`;
    $uid.n = { '.validate': 'newData.isString()' };
    const g = await openSpace('a7-row', JSON.stringify(rules));
    const p = { uid: 'ghost1', c: g.account('ghost1') };
    const name = 'Ghosty_1';
    await g.patch({ 'profiles/ghost1': { n: name, k: usernameKey(name), at: 1 }, [`usernames/${usernameKey(name)}`]: 'ghost1' });
    expect(await outcome(onDisconnect(ref(p.c.db, 'presence/ghost1')).update({ on: false, at: TS }))).toBe('ok');
    expect(await p.c.set('presence/ghost1', { on: true, at: TS, n: name, st: 'lobby' })).toBe('ok');
    await g.put('profiles/ghost1', null);
    goOffline(p.c.db);
    await sleep(1_000);
    expect((await g.get('presence/ghost1')).on).toBe(true); // the fired update was refused
  }, 20_000);
});
