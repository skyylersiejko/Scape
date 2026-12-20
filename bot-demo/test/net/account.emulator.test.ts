// Accounts against the emulators: real Auth users, the real rules, one database namespace.
//
// Skipped unless FIREBASE_DATABASE_EMULATOR_HOST is set, e.g. from bot-demo/:
//   FIREBASE_DATABASE_EMULATOR_HOST=127.0.0.1:9100 FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9199 \
//     nice -n 19 npx vitest run --maxWorkers=1 test/net/account.emulator.test.ts
// ACCOUNT_PROJECT_ID=demo-scape-<id> picks another project (and namespace) than demo-scape-accounts.
// It clears that namespace, and deletes the Auth users it made, by uid.
//
// Two players at most write at a time, one after the other except where a race is the point.
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createAccount, watchMissing, accountOf, AccountError, type Missing, type PageAccount } from '../../src/net/account';
import { GUEST_NAME_STORAGE_KEY, ensureGuest, playerChanged } from '../../src/net/auth';
import { PROTOCOL_VERSION, emailKey, utcDay } from '../../src/net/contract';
import { createFirebaseClient, deleteFirebaseClient, resolveOnlineConfig, type FirebaseClient, type OnlineConfig } from '../../src/net/firebase';
import { createMatchmaker, type Matchmaker } from '../../src/net/matchmaking';
import { startPresence, subscribeOnline, type OnlineSnapshot, type PresenceHandle } from '../../src/net/presence';
import { serverNow } from '../../src/net/serverTime';
import { AUTH_HOST, deleteUsers, newAddress, resetByMail, verifyByMail } from './account-emulator';

const DB_HOST = process.env.FIREBASE_DATABASE_EMULATOR_HOST ?? '';
const PROJECT_ID = process.env.ACCOUNT_PROJECT_ID || 'demo-scape-accounts';
if (!PROJECT_ID.startsWith('demo-scape-')) throw new Error(`ACCOUNT_PROJECT_ID must start with demo-scape-, not ${PROJECT_ID}`);
const NS = `${PROJECT_ID}-default-rtdb`;
const RULES: unknown = JSON.parse(readFileSync(new URL('../../../database.rules.json', import.meta.url), 'utf8'));
const CONFIG: unknown = JSON.parse(readFileSync(new URL('../../tools/config/config.test.json', import.meta.url), 'utf8'));
const SEED = JSON.parse(readFileSync(new URL('../../tools/config/seed.json', import.meta.url), 'utf8')) as Record<string, unknown>;
const PASSWORD = 'not-a-real-password';
const MID = '-NabcdefghijklmnopqZ';

interface Player {
  readonly client: FirebaseClient;
  readonly uid: string;
  readonly presence: PresenceHandle;
  readonly me: PageAccount;
  readonly mm: Matchmaker;
  /** How often the page would have been loaded again. */
  reloads: number;
}

describe.skipIf(!DB_HOST)(`accounts on the emulators (${PROJECT_ID})`, { timeout: 30_000 }, () => {
  let config: OnlineConfig;
  let count = 0;
  const players: Player[] = [];
  const uids = new Set<string>();

  async function rest(path: string, method = 'GET', body?: unknown): Promise<any> {
    const res = await fetch(`http://${DB_HOST}/${path}.json?ns=${NS}`, {
      method, headers: { Authorization: 'Bearer owner' }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`owner ${method} ${path}: HTTP ${res.status} ${await res.text()}`);
    return res.json();
  }

  async function until<T>(what: string, read: () => T | Promise<T>, accept: (value: T) => boolean = Boolean, timeoutMs = 10_000): Promise<T> {
    const stopAt = Date.now() + timeoutMs;
    for (;;) {
      const value = await read();
      if (accept(value)) return value;
      if (Date.now() > stopAt) throw new Error(`timed out waiting for ${what}; last value ${JSON.stringify(value)}`);
      await sleep(40);
    }
  }

  /** A page in a browser of its own, with a guest, as main.ts opens it. */
  async function open(): Promise<Player> {
    count += 1;
    const store = new Map([[GUEST_NAME_STORAGE_KEY, `Guest-${2000 + count}`]]);
    const memory = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
      removeItem: (key: string) => void store.delete(key),
    };
    const client = await createFirebaseClient(config, { name: `account-${count}`, persistence: 'memory' });
    client.sdk.app.setLogLevel('error'); // the SDK logs every refused write; some are the point here
    const { uid, name } = await ensureGuest(client, { store: memory, page: null });
    uids.add(uid);
    const presence = startPresence(client, { uid, name });
    await until('presence', () => rest(`presence/${uid}/on`));
    const me = createAccount({ client, uid }, { store: memory, reload: () => { player.reloads += 1; } });
    const mm = createMatchmaker({ client, uid, presence, serverNow }, { retainOnline: () => () => {} });
    const player: Player = { client, uid, presence, me, mm, reloads: 0 };
    players.push(player);
    return player;
  }

  /** A guest who has made an account, with everything verified when `all` is true. */
  async function account(username: string, all = false): Promise<Player & { email: string }> {
    const player = await open();
    const email = newAddress();
    expect(await player.me.create({ email, password: PASSWORD, username })).toEqual({ mail: null, username: null });
    if (all) {
      await verifyByMail(email);
      expect(await player.me.checkVerified()).toBe(true);
      await until('a full account', () => player.me.state.step, (step) => step === 'ready');
    }
    return Object.assign(player, { email });
  }

  /** Presence takes a new name a gap after its last write (review quota Q1), so a moment after the claim. */
  const listedAs = (player: Player, name: string) => until(`the row to say ${name}`, () => rest(`presence/${player.uid}/n`), (n) => n === name);

  const problem = (asked: Promise<unknown>) => asked.then(() => 'none', (error: unknown) => (error instanceof AccountError ? error.problem : String(error)));

  beforeAll(async () => {
    const [host, dbPort] = DB_HOST.split(':');
    const resolved = resolveOnlineConfig({
      VITE_FB_MODE: 'emulator', VITE_FB_PROJECT_ID: PROJECT_ID, VITE_FB_EMULATOR_HOST: host,
      VITE_FB_DATABASE_PORT: dbPort, VITE_FB_AUTH_PORT: AUTH_HOST.split(':')[1],
    });
    if (!resolved.ok) throw new Error(resolved.reason);
    config = resolved.config;
    await rest('.settings/rules', 'PUT', RULES);
    expect(await rest('.settings/rules')).toEqual(RULES);
  });

  beforeEach(async () => {
    await rest('', 'DELETE');
    await rest('', 'PATCH', { ...SEED, config: CONFIG });
  });

  afterEach(async () => {
    for (const player of players.splice(0)) {
      player.me.stop();
      player.mm.dispose();
      await deleteFirebaseClient(player.client).catch(() => {});
    }
  });

  afterAll(async () => {
    await sleep(200);
    await rest('', 'DELETE');
    await deleteUsers(uids);
  });

  it('a guest becomes an account under the same uid, and a friend who is watching sees one row change its name', async () => {
    const friend = await open();
    const seen: OnlineSnapshot[] = [];
    subscribeOnline(friend.client, (snapshot) => seen.push(snapshot));
    const fox = await open();
    await until('two rows', () => seen.at(-1)?.count, (n) => n === 2);
    seen.length = 0;

    const email = newAddress();
    expect(await fox.me.create({ email, password: PASSWORD, username: 'Red_Fox' })).toEqual({ mail: null, username: null });
    expect(fox.client.auth.currentUser?.uid).toBe(fox.uid);
    expect(fox.me.state).toMatchObject({ step: 'verify', username: 'Red_Fox', email });
    expect(await rest(`profiles/${fox.uid}`)).toMatchObject({ n: 'Red_Fox', k: 'red_fox' });
    expect(await rest('usernames/red_fox')).toBe(fox.uid);

    await until('the name in the list', () => seen.at(-1)?.users.map((user) => user.name), (names) => names?.includes('Red_Fox') ?? false);
    expect(seen.every((snapshot) => snapshot.count === 2)).toBe(true); // never gone, never twice
    expect(await rest(`presence/${fox.uid}`)).toMatchObject({ on: true, n: 'Red_Fox' });
  });

  it('opening the link verifies the email, and the account takes its inbox', async () => {
    const fox = await account('Fox');
    expect(await fox.me.checkVerified()).toBe(false);
    await verifyByMail(fox.email);
    expect(await fox.me.checkVerified()).toBe(true);
    await until('ready', () => fox.me.state.step, (step) => step === 'ready');
    expect(await rest('em')).toEqual({ [emailKey(fox.email)]: fox.uid });

    // The same account on its next visit: nothing to claim any more.
    const again = createAccount({ client: fox.client, uid: fox.uid }, { store: null });
    await until('ready again', () => again.state.step, (step) => step === 'ready');
    again.stop();
  });

  it('an inbox that another account holds, and an address with a character that can\'t be used', async () => {
    const second = await account('Second');
    await rest(`em/${emailKey(second.email)}`, 'PUT', 'anotherAccount1');
    await verifyByMail(second.email);
    await second.me.checkVerified();
    await until('an answer', () => second.me.state.inbox, (inbox) => inbox !== 'checking');
    expect(second.me.state).toMatchObject({ step: 'inbox', inbox: 'taken' });
    expect(await rest(`em/${emailKey(second.email)}`)).toBe('anotherAccount1');

    const plus = await open();
    const email = newAddress('+scape');
    await plus.me.create({ email, password: PASSWORD, username: 'Plus' });
    await verifyByMail(email);
    await plus.me.checkVerified();
    await until('an answer', () => plus.me.state.inbox, (inbox) => inbox !== 'checking');
    expect(plus.me.state).toMatchObject({ step: 'inbox', inbox: 'character', username: 'Plus' });
  });

  it('two players want the same name at the same moment: one gets it, the other chooses again', async () => {
    const one = await account('First_1');
    const two = await open();
    const three = await open();
    const [a, b] = await Promise.all([
      two.me.create({ email: newAddress(), password: PASSWORD, username: 'Same' }),
      three.me.create({ email: newAddress(), password: PASSWORD, username: 'sAME' }),
    ]);
    const lost = [a, b].filter((created) => created.username !== null);
    expect(lost).toHaveLength(1);
    expect(lost[0].username?.problem).toBe('username-taken');
    const loser = a.username ? two : three;
    const winner = a.username ? three : two;
    expect(await rest('usernames/same')).toBe(winner.uid);
    expect(loser.me.state).toMatchObject({ step: 'username', username: null });
    expect(await rest(`presence/${loser.uid}/n`)).toMatch(/^Guest-/);
    expect(await problem(loser.me.claimUsername('first_l'))).toBe('username-taken'); // looks like First_1
    await loser.me.claimUsername('Other');
    await listedAs(loser, 'Other');
    expect(await problem(loser.me.claimUsername('Third'))).toBe('username-kept');
    expect(loser.me.state.username).toBe('Other');
    expect(one.me.state.username).toBe('First_1');
  });

  it('names that are reserved or taken are told before there is an account', async () => {
    await account('Fox');
    const guest = await open();
    expect(await problem(guest.me.create({ email: newAddress(), password: PASSWORD, username: 'F0x' }))).toBe('username-taken');
    expect(await problem(guest.me.create({ email: newAddress(), password: PASSWORD, username: 'Admin' }))).toBe('username-reserved');
    expect(guest.client.auth.currentUser?.isAnonymous).toBe(true);
    expect(guest.me.state.step).toBe('guest');
  });

  it('an address that has an account: the guest stays a guest', async () => {
    const fox = await account('Fox');
    const guest = await open();
    expect(await problem(guest.me.create({ email: fox.email, password: PASSWORD, username: 'Wolf' }))).toBe('email-in-use');
    expect(guest.client.auth.currentUser?.isAnonymous).toBe(true);
    expect(await rest('usernames/wolf')).toBeNull();
  });

  it('signing in: the guest leaves the queue and goes offline, then the page belongs to the account', async () => {
    const fox = await account('Fox');
    const guest = await open();
    await guest.mm.join();
    await until('in the queue', () => rest(`mm/q/${guest.uid}`), (entry) => entry !== null);

    expect(await problem(guest.me.signIn(fox.email, 'not-the-password', guest.mm))).toBe('wrong-login');
    expect(await problem(guest.me.signIn(newAddress(), PASSWORD, guest.mm))).toBe('wrong-login');
    expect(guest.mm.state().phase).toBe('searching'); // a wrong password changes nothing
    expect(await rest(`presence/${guest.uid}/on`)).toBe(true);
    expect(guest.reloads).toBe(0);

    await guest.me.signIn(fox.email, PASSWORD, guest.mm);
    expect(guest.client.auth.currentUser?.uid).toBe(fox.uid);
    expect(guest.reloads).toBe(1);
    expect(playerChanged(guest.client)).toBe(true);
    await until('the queue entry gone', () => rest(`mm/q/${guest.uid}`), (entry) => entry === null);
    expect(await rest(`presence/${guest.uid}/on`)).toBe(false);
  });

  it('signing out takes the account offline, and is refused in a match and while a ranked result is open', async () => {
    const fox = await account('Fox');
    await listedAs(fox, 'Fox');
    const meta = { a: fox.uid, b: 'someoneElse1', v: PROTOCOL_VERSION, at: Date.now() };
    await rest('', 'PATCH', { [`active/${fox.uid}`]: MID, [`matches/${MID}/meta`]: meta });
    expect(await problem(fox.me.signOut(fox.mm))).toBe('match-running');
    await rest('', 'PATCH', { [`active/${fox.uid}`]: null, [`rk/pend/${fox.uid}`]: MID });
    expect(await problem(fox.me.signOut(fox.mm))).toBe('result-open');
    expect(await rest(`presence/${fox.uid}/on`)).toBe(true);
    await rest(`rk/pend/${fox.uid}`, 'DELETE');

    await fox.me.signOut(fox.mm);
    expect(fox.client.auth.currentUser).toBeNull();
    expect(fox.reloads).toBe(1);
    expect(await rest(`presence/${fox.uid}`)).toMatchObject({ on: false, n: 'Fox' });
  });

  it('what a player armed on the server fires as that player, even if nothing was taken back', async () => {
    const fox = await account('Fox');
    const guest = await open();
    await guest.mm.join();
    expect(await rest(`mm/q/${guest.uid}`)).not.toBeNull();
    // As in a second tab: the SDK changes the user, and nobody asked this page first.
    await guest.client.sdk.auth.signInWithEmailAndPassword(guest.client.auth, fox.email, PASSWORD);
    await until('the guest offline', () => rest(`presence/${guest.uid}/on`), (on) => on === false);
    await until('the search ended', () => rest(`mm/q/${guest.uid}`), (entry) => entry === null);
    expect(playerChanged(guest.client)).toBe(true);
    expect(guest.presence.isConnected()).toBe(false);
  });

  it('a forgotten password: a link for a known address, the same answer for an unknown one, then the new password works', async () => {
    const fox = await account('Fox');
    const guest = await open();
    await expect(guest.me.forgotPassword(newAddress())).resolves.toBeUndefined();
    const other = await open();
    await expect(other.me.forgotPassword(fox.email)).resolves.toBeUndefined();
    await resetByMail(fox.email, 'another-password');
    expect(await problem(guest.me.signIn(fox.email, PASSWORD, guest.mm))).toBe('wrong-login');
    await guest.me.signIn(fox.email, 'another-password', guest.mm);
    expect(guest.client.auth.currentUser?.uid).toBe(fox.uid);
  });

  it('a profile that the owner of the game removes gives the guest name back, and the row stays online', async () => {
    const fox = await account('Fox');
    await listedAs(fox, 'Fox'); // or the row would still have the name it started with
    await rest('', 'PATCH', { [`profiles/${fox.uid}`]: null, 'usernames/fox': '-' });
    await until('the guest name', () => rest(`presence/${fox.uid}/n`), (n) => /^Guest-/.test(n));
    await until('the step', () => fox.me.state.step, (step) => step === 'username');
    expect(await rest(`presence/${fox.uid}/on`)).toBe(true);
    expect(await problem(fox.me.claimUsername('Fox'))).toBe('username-reserved');
  });

  it('the picture: in the profile, and in the row that the others see', async () => {
    const fox = await account('Fox');
    await listedAs(fox, 'Fox');
    await fox.me.setPicture('c4');
    expect(await rest(`profiles/${fox.uid}/i`)).toBe('c4');
    expect(fox.me.state.picture).toBe('c4');
    await until('the row', () => rest(`presence/${fox.uid}/i`), (i) => i === 'c4');
  });

  it('the gates follow the real rows: a full account may play ranked, until something stands in the way', async () => {
    const fox = await account('Fox', true);
    const ctx = { client: fox.client, uid: fox.uid, serverNow };
    let missing: Missing | null | undefined;
    const stop = watchMissing(ctx, 'ranked', (next) => { missing = next; });
    const is = (what: Missing['what'] | null) => until(`"${what}"`, () => missing, (now) => now !== undefined && (now?.what ?? null) === what);
    await is(null);
    const at = Date.now();
    await rest(`mod/rb/${fox.uid}`, 'PUT', { until: at + 60_000, why: 'a test', at, log: MID });
    await is('ban');
    await rest(`mod/rb/${fox.uid}`, 'DELETE');
    await is(null);
    await rest(`rk/dz/${fox.uid}`, 'PUT', { n: 3, m: MID });
    await is('disputes');
    await rest(`rk/dz/${fox.uid}`, 'DELETE');
    await rest(`rk/pend/${fox.uid}`, 'PUT', MID);
    await is('pending');
    await rest(`rk/pend/${fox.uid}`, 'DELETE');
    await rest(`ratings/${fox.uid}`, 'PUT', { r: 1200, g: 4, w: 4, l: 0, st: 4, bs: 4, best: 1200, dd: utcDay(serverNow()), dn: 4, at, m: MID });
    await is('limit');
    await rest('config/flags/ranked', 'PUT', false);
    await is('closed');
    stop();
    accountOf(ctx).stop();
  });

});
