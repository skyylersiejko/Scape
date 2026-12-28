// account.ts, the page's account: making one, the username, the verified email, its inbox, signing
// in and out. The servers are a stand-in (account-fakes.ts); account.emulator.test.ts runs the same
// against the real rules. What a player may do (the gates) is in account-gates.test.ts.
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ACCOUNT_MARK_KEY,
  AccountError,
  MAIL_WAIT_MS,
  VERIFY_LOOK_FOR_MS,
  VERIFY_LOOK_MS,
  accountErrorOf,
  accountOf,
  createAccount,
  firstMissing,
  type Account,
  type AccountProblem,
  type GateFacts,
  type PageAccount,
} from '../../src/net/account';
import { achievementsOfPage } from '../../src/net/achievements';
import { DEVICE_LINEAGE_KEY, writeLineage } from '../../src/net/lineageRecord';
import { GUEST_NAME_STORAGE_KEY, GUEST_PICTURE_STORAGE_KEY, isGuestName, keepGuestPicture } from '../../src/net/auth';
import { readConfig } from '../../src/net/config';
import { ANCIENT_IDS, PRESENCE_GAP_MS } from '../../src/net/contract';
import { SANCTION_FOREVER } from '../../src/net/social-contract';
import { startPresence } from '../../src/net/presence';
import { NO_SKIN, keepSkin, keptSkin } from '../../src/net/skins';
import { ANSWER_MS } from '../../src/net/waiting';
import { FakeWorld, authError, denied } from './account-fakes';
import { SERVER_TS, deferred } from './fakes';

const EMAIL = 'fox@test.invalid';
const PASSWORD = 'the right one';
const MID = '-NabcdefghijklmnopqZ';
const guest = { uid: 'u1' };
const account = { uid: 'u1', email: EMAIL };
const verified = { uid: 'u1', email: EMAIL, verified: true };
const FOX = { 'usernames/fox': 'u1', 'profiles/u1': { n: 'Fox', k: 'fox', at: 1 } };
const INBOX = { 'em/fox@test,invalid': 'u1' };

const store = new Map<string, string>();
const memory = {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => void store.set(key, value),
  removeItem: (key: string) => void store.delete(key),
};
let opened: PageAccount[] = [];

/** Lets everything that waits only for promises happen. */
const settle = () => vi.advanceTimersByTimeAsync(0);
/** Lets the row's next write go: the page has just announced the player, and keeps a gap between two. */
const gap = () => vi.advanceTimersByTimeAsync(PRESENCE_GAP_MS + 200);
const problemOf = (error: unknown) => (error instanceof AccountError ? error.problem : error);
const problem = (asked: Promise<unknown>): Promise<AccountProblem | unknown> => asked.then(() => 'none', problemOf);

async function page(world: FakeWorld, data: Record<string, unknown> = {}) {
  world.put(data);
  const reload = vi.fn(() => { world.log.push('page loads again'); });
  const presence = startPresence(world.client, { uid: world.user!.uid, name: 'Guest-1234' });
  await settle();
  world.put({ '.info/connected': true });
  const me = createAccount({ client: world.client, uid: world.user!.uid }, { store: memory, reload });
  opened.push(me);
  await settle();
  world.log.length = 0;
  const mm = { cancel: vi.fn(async () => { world.log.push('search cancelled'); }) };
  return { world, me, presence, reload, mm, log: world.log };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('localStorage', memory); // the guest name
  keepGuestPicture(null, null); // what an earlier test's page remembers
  keepSkin(NO_SKIN, null);
  store.clear();
  store.set(GUEST_NAME_STORAGE_KEY, 'Guest-1234');
  opened = [];
});
afterEach(() => {
  for (const me of opened) me.stop();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('the steps', () => {
  it('a guest', async () => {
    const { me } = await page(new FakeWorld(guest));
    expect(me.state).toEqual({ step: 'guest', username: null, picture: null, skin: null, shownSkin: null, email: null, verified: false, inbox: 'checking', signedOut: false });
  });

  it('a guest is known to be one before the server has answered; an account is not', () => {
    const asGuest = createAccount({ client: new FakeWorld(guest).client, uid: 'u1' }, { store: memory });
    const asAccount = createAccount({ client: new FakeWorld(account).client, uid: 'u1' }, { store: memory });
    opened.push(asGuest, asAccount);
    expect(asGuest.state.step).toBe('guest');
    expect(asAccount.state.step).toBe('loading');
  });

  it('an account without a username', async () => {
    const { me } = await page(new FakeWorld(account));
    expect(me.state).toMatchObject({ step: 'username', email: EMAIL, username: null });
  });

  it('a username, but the email is not verified', async () => {
    const { me } = await page(new FakeWorld(account), { ...FOX, 'profiles/u1/i': 'b3' });
    expect(me.state).toMatchObject({ step: 'verify', username: 'Fox', picture: 'b3', verified: false });
  });

  it('a verified email whose inbox is this account\'s', async () => {
    const { me, log } = await page(new FakeWorld(verified), { ...FOX, ...INBOX });
    expect(me.state).toMatchObject({ step: 'ready', username: 'Fox', verified: true, inbox: 'mine' });
    expect(log).toEqual([]); // nothing was written
  });

  it('a verified email claims its inbox by itself', async () => {
    const world = new FakeWorld(verified);
    world.mayRead = (path) => !path.startsWith('em/') || world.value(path) === 'u1';
    const { me } = await page(world, FOX);
    expect(world.value('em/fox@test,invalid')).toBe('u1');
    expect(me.state).toMatchObject({ step: 'ready', inbox: 'mine' });
  });

  it('an inbox that another account holds', async () => {
    const world = new FakeWorld(verified);
    world.mayRead = (path) => !path.startsWith('em/');
    world.rule = (writes) => !('em/fox@test,invalid' in writes);
    const { me } = await page(world, { ...FOX, 'em/fox@test,invalid': 'u2' });
    expect(me.state).toMatchObject({ step: 'inbox', inbox: 'taken' });
    expect(world.value('em/fox@test,invalid')).toBe('u2');
  });

  it('an address with a character that Scape can\'t use asks nothing', async () => {
    const world = new FakeWorld({ uid: 'u1', email: 'fox+scape@test.invalid', verified: true });
    const asked = vi.fn(() => true);
    world.rule = asked;
    const { me } = await page(world, FOX);
    expect(me.state).toMatchObject({ step: 'inbox', inbox: 'character' });
    expect(asked.mock.calls.flat().filter((writes) => Object.keys(writes as object).some((path) => path.startsWith('em/')))).toEqual([]);
  });

  it('is shared by the whole page, and tells its listeners only about changes', async () => {
    const world = new FakeWorld(account);
    const me = accountOf({ client: world.client, uid: 'u1' });
    opened.push(me);
    expect(accountOf({ client: world.client, uid: 'u1' })).toBe(me);
    const seen: string[] = [];
    const off = me.subscribe((state) => seen.push(state.step));
    await settle();
    world.emitToken();
    await settle();
    world.put(FOX);
    off();
    world.put({ 'profiles/u1/i': 'a0' });
    expect(seen).toEqual(['loading', 'username', 'verify']);
  });
});

describe('a guest makes an account', () => {
  const input = { email: ` ${EMAIL} `, password: 'eight chars', username: ' Fox ' };

  it('keeps the uid, takes the new token, sends the email, claims the name and shows it, in this order', async () => {
    const { me, log, presence, world } = await page(new FakeWorld(guest));
    const created = me.create(input);
    await settle();
    await expect(created).resolves.toEqual({ mail: null, username: null });
    await gap();
    expect(log).toEqual([
      'link', 'new token', 'mail verify',
      'update usernames/fox profiles/u1',
      'set presence/u1',
    ]);
    expect(world.value('profiles/u1')).toEqual({ n: 'Fox', k: 'fox', at: SERVER_TS });
    expect(world.value('presence/u1')).toMatchObject({ on: true, n: 'Fox' });
    expect(presence.name).toBe('Fox');
    expect(me.state).toMatchObject({ step: 'verify', username: 'Fox', email: EMAIL });
  });

  it.each<[string, Partial<typeof input>, AccountProblem]>([
    ['a name that is too short', { username: 'Fo' }, 'username-format'],
    ['a name with a space', { username: 'Red Fox' }, 'username-format'],
    ['a guest\'s name', { username: 'Guest_12' }, 'username-format'],
    ['no email address', { email: 'fox' }, 'email'],
    ['a short password', { password: 'seven c' }, 'password-short'],
  ])('%s is refused before anything is sent', async (_what, change, expected) => {
    const { me, log } = await page(new FakeWorld(guest));
    const refused = problem(me.create({ ...input, ...change }));
    await settle();
    expect(await refused).toBe(expected);
    expect(log).toEqual([]);
    expect(me.state.step).toBe('guest');
  });

  it.each<[string, string, AccountProblem]>([
    ['taken', 'u2', 'username-taken'],
    ['reserved', '-', 'username-reserved'],
  ])('a name that is %s is refused while there is no account yet', async (_what, owner, expected) => {
    const { me, log } = await page(new FakeWorld(guest), { 'usernames/fox': owner });
    const refused = problem(me.create(input));
    await settle();
    expect(await refused).toBe(expected);
    expect(log).toEqual([]);
  });

  it('an address that has an account says so, and the guest stays a guest', async () => {
    const world = new FakeWorld(guest);
    world.records.set(EMAIL, { uid: 'u2', password: PASSWORD, verified: true });
    const { me } = await page(world);
    const refused = me.create(input).catch((error: unknown) => error);
    await settle();
    const error = (await refused) as AccountError;
    expect(error.problem).toBe('email-in-use');
    expect(error.message).toContain('Sign in to that account instead');
    expect(error.message).not.toContain('fox');
    expect(me.state.step).toBe('guest');
  });

  it('without a connection nothing is tried', async () => {
    const { me, log, world } = await page(new FakeWorld(guest));
    world.put({ '.info/connected': false });
    const refused = problem(me.create(input));
    await settle();
    expect(await refused).toBe('offline');
    expect(log).toEqual([]);
  });

  it('a name lost to somebody faster is a step left to do, not a failed account', async () => {
    const world = new FakeWorld(guest);
    const { me, presence } = await page(world);
    world.rule = (writes) => !('usernames/fox' in writes);
    world.taken = { 'usernames/fox': 'u2' };
    const created = me.create(input);
    await settle();
    expect(await created).toEqual({ mail: null, username: expect.objectContaining({ problem: 'username-taken' }) });
    expect(me.state).toMatchObject({ step: 'username', email: EMAIL });
    expect(presence.name).toBe('Guest-1234');
    expect(world.value('presence/u1')).toMatchObject({ on: true, n: 'Guest-1234' });
  });

  it('an email that could not be sent is a step left to do as well, and can be sent at once', async () => {
    const { me, world } = await page(new FakeWorld(guest));
    world.fail('sendEmailVerification', authError('auth/too-many-requests'));
    const created = me.create(input);
    await settle();
    expect(await created).toEqual({ mail: expect.objectContaining({ problem: 'too-many' }), username: null });
    expect(me.state).toMatchObject({ step: 'verify', username: 'Fox' });
    expect(me.mailWait('verify')).toBe(0);
  });

  it('a new token that does not come does not stop the rest', async () => {
    const { me, world } = await page(new FakeWorld(guest));
    world.fail('getIdToken', authError('auth/network-request-failed'));
    const created = me.create(input);
    await settle();
    expect(await created).toEqual({ mail: null, username: null });
    expect(me.state).toMatchObject({ step: 'verify', username: 'Fox' });
  });
});

describe('the username', () => {
  it('is tried again with a new token when the first try is refused', async () => {
    const { me, log, world } = await page(new FakeWorld(account));
    let first = true;
    world.rule = (writes) => {
      if (!('usernames/fox' in writes) || !first) return true;
      first = false;
      return false;
    };
    const claimed = me.claimUsername('Fox');
    await settle();
    await expect(claimed).resolves.toBeUndefined();
    await gap();
    expect(log).toEqual([
      'update usernames/fox profiles/u1', 'new token', 'update usernames/fox profiles/u1',
      'set presence/u1',
    ]);
    expect(me.state).toMatchObject({ step: 'verify', username: 'Fox' });
  });

  it('is not tried for ever', async () => {
    const { me, log, world } = await page(new FakeWorld(account));
    world.rule = (writes) => !('usernames/fox' in writes);
    const refused = problem(me.claimUsername('Fox'));
    await settle();
    expect(await refused).toBe('unknown');
    expect(log.filter((entry) => entry.startsWith('update usernames'))).toHaveLength(2);
    expect(me.state).toMatchObject({ step: 'username', username: null });
  });

  it('is not shown to anybody before the server has said yes', async () => {
    const { me, log, presence, world } = await page(new FakeWorld(account));
    const answer = deferred();
    world.holdWrite = answer.promise;
    const claimed = me.claimUsername('Fox');
    await settle();
    expect(world.value('profiles/u1')).toMatchObject({ n: 'Fox' }); // the SDK shows our own write
    expect(me.state.username).toBeNull();
    expect(presence.name).toBe('Guest-1234');
    expect(log).toEqual(['update usernames/fox profiles/u1']);
    answer.resolve();
    await claimed;
    expect(presence.name).toBe('Fox');
  });

  it('that another tab has claimed meanwhile is the account\'s name', async () => {
    const { me, presence, world } = await page(new FakeWorld(account));
    world.rule = (writes) => !('usernames/fox' in writes);
    world.taken = { 'profiles/u1': { n: 'Wolf', k: 'wolf', at: 1 } };
    const refused = problem(me.claimUsername('Fox'));
    await settle();
    expect(await refused).toBe('username-kept');
    expect(me.state).toMatchObject({ step: 'verify', username: 'Wolf' });
    expect(presence.name).toBe('Wolf');
  });

  it('claimed in another tab reaches this tab\'s row too', async () => {
    const { me, presence, world } = await page(new FakeWorld(account));
    world.put(FOX);
    await settle();
    expect(me.state.username).toBe('Fox');
    expect(presence.name).toBe('Fox');
    await gap();
    expect(world.value('presence/u1')).toMatchObject({ on: true, n: 'Fox' });
  });

  it('that the owner of the game has removed gives the guest name back, and a new one may be chosen', async () => {
    const { me, presence, world } = await page(new FakeWorld(account), FOX);
    expect(presence.name).toBe('Fox');
    world.put({ 'profiles/u1': null });
    await settle();
    expect(me.state.step).toBe('username');
    expect(presence.name).toBe('Guest-1234');
  });

  it('can be looked up without claiming it, by its lookalike key', async () => {
    const { me } = await page(new FakeWorld(guest), { 'usernames/fox': 'u2', 'usernames/adm1n': '-', 'usernames/admln': '-' });
    expect(await me.checkUsername('F0X')).toBe('username-taken');
    expect(await me.checkUsername('Admin')).toBe('username-reserved');
    expect(await me.checkUsername('Wolf')).toBeNull();
    expect(await me.checkUsername('x')).toBe('username-format');
  });
});

describe('the verified email', () => {
  it('is what the token says, after a new one was asked for', async () => {
    const { me, log, world } = await page(new FakeWorld(account), FOX);
    world.records.get(EMAIL)!.verified = true;
    const checked = me.checkVerified();
    await settle();
    expect(await checked).toBe(true);
    expect(log.slice(0, 2)).toEqual(['reload user', 'new token']);
    expect(me.state).toMatchObject({ step: 'ready', verified: true, inbox: 'mine' });
  });

  it('is not what user.emailVerified says', async () => {
    const world = new FakeWorld(account);
    world.user!.emailVerified = true;
    const { me } = await page(world, FOX);
    expect(me.state).toMatchObject({ step: 'verify', verified: false });
  });

  it('asks for no new token while the link has not been opened', async () => {
    const { me, log } = await page(new FakeWorld(account), FOX);
    const checked = me.checkVerified();
    await settle();
    expect(await checked).toBe(false);
    expect(log).toEqual(['reload user']);
  });

  it('two questions at once are one', async () => {
    const { me, log } = await page(new FakeWorld(account), FOX);
    void me.checkVerified();
    void me.checkVerified();
    await settle();
    expect(log).toEqual(['reload user']);
  });

  it('without a connection says so', async () => {
    const { me, world } = await page(new FakeWorld(account), FOX);
    world.fail('reload', authError('auth/network-request-failed'));
    const refused = problem(me.checkVerified());
    await settle();
    expect(await refused).toBe('offline');
  });

  it('is looked for at once, every 15 seconds and for 10 minutes', async () => {
    const { me, log } = await page(new FakeWorld(account), FOX);
    me.followVerification();
    await settle();
    expect(log).toEqual(['reload user']);
    await vi.advanceTimersByTimeAsync(VERIFY_LOOK_MS * 3);
    expect(log).toHaveLength(4);
    await vi.advanceTimersByTimeAsync(VERIFY_LOOK_FOR_MS * 2);
    expect(log).toHaveLength(1 + VERIFY_LOOK_FOR_MS / VERIFY_LOOK_MS);
  });

  it('is not looked for any more once it is there, or when nobody looks', async () => {
    const { me, log, world } = await page(new FakeWorld(account), FOX);
    const stop = me.followVerification();
    await vi.advanceTimersByTimeAsync(VERIFY_LOOK_MS);
    stop();
    await vi.advanceTimersByTimeAsync(VERIFY_LOOK_MS * 4);
    expect(log).toHaveLength(2);
    me.followVerification();
    world.records.get(EMAIL)!.verified = true;
    await vi.advanceTimersByTimeAsync(VERIFY_LOOK_MS);
    const asked = log.length;
    await vi.advanceTimersByTimeAsync(VERIFY_LOOK_MS * 4);
    expect(me.state.step).toBe('ready');
    expect(log).toHaveLength(asked);
  });

  it('is asked for when the player comes back to the tab', async () => {
    const tab = Object.assign(new EventTarget(), { visibilityState: 'hidden' });
    vi.stubGlobal('document', tab);
    const { log, me } = await page(new FakeWorld(account), FOX);
    tab.dispatchEvent(new Event('visibilitychange'));
    expect(log).toEqual([]);
    tab.visibilityState = 'visible';
    tab.dispatchEvent(new Event('visibilitychange'));
    await settle();
    expect(log).toEqual(['reload user']);
    me.stop();
    tab.dispatchEvent(new Event('visibilitychange'));
    await settle();
    expect(log).toEqual(['reload user']);
  });
});

describe('the inbox', () => {
  it('without an answer is tried again, and is not called a refusal', async () => {
    const world = new FakeWorld(verified);
    world.fail('get em/fox@test,invalid', new Error('network'));
    const { me } = await page(world, { ...FOX, ...INBOX });
    expect(me.state).toMatchObject({ step: 'inbox', inbox: 'checking' });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(me.state).toMatchObject({ step: 'ready', inbox: 'mine' });
  });

  it('that this account claimed in another tab a moment ago is its own', async () => {
    const world = new FakeWorld(verified);
    let claimed = false;
    world.mayRead = (path) => !path.startsWith('em/') || claimed;
    world.rule = (writes) => {
      if (!('em/fox@test,invalid' in writes)) return true;
      claimed = true;
      world.taken = INBOX;
      return false;
    };
    const { me } = await page(world, FOX);
    expect(me.state).toMatchObject({ step: 'ready', inbox: 'mine' });
  });
});

describe('emails', () => {
  it('are sent at most once a minute', async () => {
    const { me, log } = await page(new FakeWorld(account), FOX);
    await me.sendVerification();
    expect(me.mailWait('verify')).toBe(MAIL_WAIT_MS);
    expect(await problem(me.sendVerification())).toBe('mail-wait');
    expect(me.mailWait('reset')).toBe(0);
    await vi.advanceTimersByTimeAsync(MAIL_WAIT_MS);
    await me.sendVerification();
    expect(log.filter((entry) => entry === 'mail verify')).toHaveLength(2);
  });

  it('a forgotten password gets the same answer for a known and an unknown address', async () => {
    const known = await page(new FakeWorld(account));
    await expect(known.me.forgotPassword(EMAIL)).resolves.toBeUndefined();
    const unknown = await page(new FakeWorld(guest));
    await expect(unknown.me.forgotPassword('nobody@test.invalid')).resolves.toBeUndefined();
    expect(unknown.me.mailWait('reset')).toBe(known.me.mailWait('reset'));
    expect(await problem(unknown.me.forgotPassword('nobody@test.invalid'))).toBe('mail-wait');
  });

  it('a forgotten password still says what the player can do something about', async () => {
    const { me, world } = await page(new FakeWorld(guest));
    expect(await problem(me.forgotPassword('nobody'))).toBe('email');
    world.fail('sendPasswordResetEmail', authError('auth/network-request-failed'));
    expect(await problem(me.forgotPassword(EMAIL))).toBe('offline');
    world.fail('sendPasswordResetEmail', authError('auth/too-many-requests'));
    expect(await problem(me.forgotPassword(EMAIL))).toBe('too-many');
    // The free plan sends 1,000 verification and 150 password emails a day: "wait a few minutes" would be wrong.
    world.fail('sendPasswordResetEmail', authError('auth/quota-exceeded'));
    expect(await problem(me.forgotPassword(EMAIL))).toBe('quota');
    expect(me.mailWait('reset')).toBe(0);
  });
});

describe('signing in', () => {
  const guestWithAccount = () => {
    const world = new FakeWorld(guest);
    world.records.set(EMAIL, { uid: 'a1', password: PASSWORD, verified: true });
    return world;
  };

  it('takes everything back as the old player, then changes the user, then loads the page again', async () => {
    const { me, log, mm, world } = await page(guestWithAccount());
    const done = me.signIn(` ${EMAIL}`, PASSWORD, mm);
    await settle();
    await expect(done).resolves.toBeUndefined();
    expect(log).toEqual([
      'password', 'search cancelled',
      'disarm presence/u1', 'update presence/u1/on presence/u1/at',
      'offline', 'user a1', 'page loads again',
    ]);
    expect(world.value('presence/u1')).toMatchObject({ on: false });
    expect(store.get(GUEST_NAME_STORAGE_KEY)).toBe('Guest-1234');
  });

  it('from one account straight to another keeps the guest name: no guest shows in between', async () => {
    const world = new FakeWorld(verified);
    world.records.set('owl@test.invalid', { uid: 'a2', password: PASSWORD, verified: true });
    const { me, log, mm } = await page(world, { ...FOX, ...INBOX });
    const done = me.signIn('owl@test.invalid', PASSWORD, mm);
    await settle();
    await expect(done).resolves.toBeUndefined();
    expect(log.slice(-2)).toEqual(['user a2', 'page loads again']);
    expect(store.get(GUEST_NAME_STORAGE_KEY)).toBe('Guest-1234');
  });

  it('a wrong password touches nothing: the player stays online and goes on', async () => {
    const { me, log, mm, presence, reload } = await page(guestWithAccount());
    const refused = problem(me.signIn(EMAIL, 'the wrong one', mm));
    await settle();
    expect(await refused).toBe('wrong-login');
    expect(log).toEqual(['password']);
    expect(presence.isConnected()).toBe(true);
    expect(reload).not.toHaveBeenCalled();
  });

  it('gives the same answer for an unknown address as for a wrong password', async () => {
    const { me, mm } = await page(guestWithAccount());
    const wrong = me.signIn(EMAIL, 'the wrong one', mm).catch((error: Error) => error.message);
    const unknown = me.signIn('nobody@test.invalid', PASSWORD, mm).catch((error: Error) => error.message);
    await settle();
    expect(await unknown).toBe(await wrong);
  });

  it.each<[string, Record<string, unknown>, AccountProblem]>([
    ['a match is running', { 'active/u1': MID, [`matches/${MID}/meta`]: { a: 'u1', b: 'u2', at: 1 } }, 'match-running'],
    ['a ranked result is open', { 'rk/pend/u1': MID }, 'result-open'],
  ])('is refused while %s, before the password is sent', async (_what, data, expected) => {
    const { me, log, mm } = await page(guestWithAccount(), data);
    const refused = problem(me.signIn(EMAIL, PASSWORD, mm));
    await settle();
    expect(await refused).toBe(expected);
    expect(log).toEqual([]);
  });

  it('is refused when the search ends in a match at the last moment', async () => {
    const world = guestWithAccount();
    const { me, log, presence, reload } = await page(world);
    const mm = {
      cancel: async () => {
        world.put({ 'active/u1': MID, [`matches/${MID}/meta`]: { a: 'u2', b: 'u1', at: 1 } });
      },
    };
    const refused = problem(me.signIn(EMAIL, PASSWORD, mm));
    await settle();
    expect(await refused).toBe('match-running');
    expect(log).toEqual(['password']);
    expect(world.user!.uid).toBe('u1');
    expect(presence.isConnected()).toBe(true);
    expect(reload).not.toHaveBeenCalled();
  });

  it('does not wait for ever for the server to take the player offline', async () => {
    const world = guestWithAccount();
    const { me, log, mm } = await page(world);
    world.holdWrite = new Promise(() => {}); // presence off: no answer
    const done = me.signIn(EMAIL, PASSWORD, mm);
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(done).resolves.toBeUndefined();
    expect(log.slice(-3)).toEqual(['offline', 'user a1', 'page loads again']);
  });

  it('that fails half-way loads the page again: the player is offline already', async () => {
    const world = guestWithAccount();
    const { me, log, mm, reload } = await page(world);
    Object.defineProperty(world, 'user', { get: () => user, set: () => { throw authError('auth/internal-error'); } });
    const user = Object.assign(Object.create(null), { uid: 'u1' });
    const refused = problem(me.signIn(EMAIL, PASSWORD, mm));
    await settle();
    expect(await refused).toBe('unknown');
    expect(log).toContain('offline');
    expect(reload).toHaveBeenCalledTimes(1);
  });
});

describe('signing out', () => {
  it('takes everything back, forgets the account and loads the page again', async () => {
    const { me, log, mm } = await page(new FakeWorld(verified), { ...FOX, ...INBOX });
    expect(store.get(ACCOUNT_MARK_KEY)).toBe('1');
    const done = me.signOut(mm);
    await settle();
    await done;
    expect(log).toEqual([
      'sign out', 'search cancelled',
      'disarm presence/u1', 'update presence/u1/on presence/u1/at',
      'offline', 'user nobody', 'page loads again',
    ]);
    expect(store.has(ACCOUNT_MARK_KEY)).toBe(false);
  });

  it('gives the browser a new guest name: the lobby saw the old one turn into the username', async () => {
    const { me, mm } = await page(new FakeWorld(verified), { ...FOX, ...INBOX });
    const done = me.signOut(mm);
    await settle();
    await done;
    const next = store.get(GUEST_NAME_STORAGE_KEY);
    expect([isGuestName(next), next === 'Guest-1234']).toEqual([true, false]);
  });

  it('leaves the next guest none of the account\'s achievements, nor its card back, nor what Willow learned from it', async () => {
    const { me, mm } = await page(new FakeWorld(verified), { ...FOX, ...INBOX });
    const achievements = achievementsOfPage();
    achievements.belongTo('u1', { win1: 5 });
    achievements.beatWillow();
    keepSkin({ of: 'u1', skin: '13469' }, memory);
    writeLineage(memory, { of: 'u1', on: true, v: 3, e: {}, dirty: [] });
    const done = me.signOut(mm);
    await settle();
    await done;
    expect(achievements.record).toEqual({ of: null, got: {}, willow: 0, willowGames: 0, willowPast: [], combat: 0 });
    expect(keptSkin(memory)).toEqual(NO_SKIN);
    expect(store.has(DEVICE_LINEAGE_KEY)).toBe(false);
  });

  it('is refused while a match is running, and the account is not forgotten', async () => {
    const { me, log, mm } = await page(new FakeWorld(account), {
      ...FOX, 'active/u1': MID, [`matches/${MID}/meta`]: { a: 'u1', b: 'u2', at: 1 },
    });
    const refused = problem(me.signOut(mm));
    await settle();
    expect(await refused).toBe('match-running');
    expect(log).toEqual([]);
    expect(store.get(ACCOUNT_MARK_KEY)).toBe('1');
    expect(store.get(GUEST_NAME_STORAGE_KEY)).toBe('Guest-1234');
  });

  it('refused when the search ends in a match at the last moment keeps the account; the new guest name stays', async () => {
    const world = new FakeWorld(account);
    const { me, presence, reload } = await page(world, FOX);
    achievementsOfPage().belongTo('u1', { win1: 5 });
    const mm = {
      cancel: async () => {
        world.put({ 'active/u1': MID, [`matches/${MID}/meta`]: { a: 'u2', b: 'u1', at: 1 } });
      },
    };
    const refused = problem(me.signOut(mm));
    await settle();
    expect(await refused).toBe('match-running');
    expect(achievementsOfPage().record).toMatchObject({ of: 'u1', got: { win1: 5 } });
    expect([world.user?.uid, presence.isConnected(), reload.mock.calls.length, store.get(ACCOUNT_MARK_KEY)]).toEqual(['u1', true, 0, '1']);
    const next = store.get(GUEST_NAME_STORAGE_KEY);
    expect([isGuestName(next), next === 'Guest-1234']).toEqual([true, false]);
  });

  it('is not for a guest, who could never come back', async () => {
    const { me, log, mm } = await page(new FakeWorld(guest));
    expect(await problem(me.signOut(mm))).toBe('unknown');
    expect(log).toEqual([]);
  });

  it('that nobody asked for is told: this browser had an account, and now it is a guest', async () => {
    store.set(ACCOUNT_MARK_KEY, '1');
    const { me } = await page(new FakeWorld(guest));
    expect(me.state).toMatchObject({ step: 'guest', signedOut: true });
    achievementsOfPage().belongTo('u9', { win1: 5 });
    keepSkin({ of: 'u9', skin: '13469' }, memory);
    writeLineage(memory, { of: 'u9', on: true, v: 3, e: {}, dirty: [] });
    me.stayGuest();
    expect(me.state).toMatchObject({ step: 'guest', signedOut: false, skin: null });
    expect(store.has(ACCOUNT_MARK_KEY)).toBe(false);
    expect(achievementsOfPage().record.got).toEqual({});
    expect(store.has(DEVICE_LINEAGE_KEY)).toBe(false);
  });
});

describe('the picture', () => {
  it('of an account is in its profile, and in the row that the others see', async () => {
    const { me, log, world, presence } = await page(new FakeWorld(account), { ...FOX, 'profiles/u1/i': 'a1' });
    expect([me.state.picture, presence.picture]).toEqual(['a1', 'a1']);
    await me.setPicture('b2');
    expect([me.state.picture, presence.picture]).toEqual(['b2', 'b2']);
    await gap();
    expect(log).toEqual(['set profiles/u1/i', 'set presence/u1']);
    expect(world.value('presence/u1')).toMatchObject({ n: 'Fox', i: 'b2' });
    expect(store.has(GUEST_PICTURE_STORAGE_KEY)).toBe(false);
  });

  it('that is refused goes back to what it was', async () => {
    const { me, presence, world } = await page(new FakeWorld(account), { ...FOX, 'profiles/u1/i': 'a1' });
    world.rule = () => false;
    expect(await problem(me.setPicture('b2'))).toBe('unknown');
    expect([me.state.picture, presence.picture]).toEqual(['a1', 'a1']);
    world.rule = () => true;
    for (const picture of ['', 'b', 'g0', 'b7']) expect(await problem(me.setPicture(picture)), picture).toBe('unknown');
    world.put({ '.info/connected': false });
    expect(await problem(me.setPicture('b2'))).toBe('offline');
  });

  it('of a guest stays on the device, and the others see it', async () => {
    const { me, log, presence, world } = await page(new FakeWorld(guest));
    await me.setPicture('e6');
    expect([me.state.picture, presence.picture, store.get(GUEST_PICTURE_STORAGE_KEY)]).toEqual(['e6', 'e6', 'e6']);
    await gap();
    expect(log).toEqual(['set presence/u1']);
    expect(world.value('presence/u1')).toMatchObject({ n: 'Guest-1234', i: 'e6' });
  });

  it('of a guest goes into the account that the guest makes; the next guest has none', async () => {
    store.set(GUEST_PICTURE_STORAGE_KEY, 'e6');
    const { me, mm, presence, world } = await page(new FakeWorld(guest));
    const created = me.create({ email: EMAIL, password: 'eight chars', username: 'Fox' });
    await settle();
    expect(await created).toEqual({ mail: null, username: null });
    expect(world.value('profiles/u1')).toEqual({ n: 'Fox', k: 'fox', at: SERVER_TS, i: 'e6' });
    expect([me.state.picture, presence.picture, store.get(GUEST_PICTURE_STORAGE_KEY)]).toEqual(['e6', 'e6', '']);
    const done = me.signOut(mm);
    await settle();
    await done;
    expect(store.get(GUEST_PICTURE_STORAGE_KEY)).toBe('');
  });

  it('chosen between the account and its username goes into the profile too', async () => {
    const { me, world } = await page(new FakeWorld(account));
    await me.setPicture('d0');
    const claimed = me.claimUsername('Fox');
    await settle();
    await claimed;
    expect(world.value('profiles/u1/i')).toBe('d0');
  });

  it('until the server has answered it is the one that the page started with', () => {
    const { client } = new FakeWorld(account);
    startPresence(client, { uid: 'u1', name: 'Fox', picture: 'f3' });
    const me = createAccount({ client, uid: 'u1' }, { store: memory });
    opened.push(me);
    expect(me.state).toMatchObject({ step: 'loading', picture: 'f3' });
  });
});

describe('the card back', () => {
  const FREE = '13469';
  /** With the bug, which opens once Willow is beaten. */
  const EARNED = '13463';
  const kept = () => keptSkin(memory);

  it('of an account is in its profile, with a copy on the device; null takes it off', async () => {
    const { me, log, world } = await page(new FakeWorld(account), { ...FOX, 'profiles/u1/s': EARNED });
    expect([me.state.skin, me.state.shownSkin, kept()]).toEqual([EARNED, EARNED, { of: 'u1', skin: EARNED }]);
    await me.setSkin(FREE);
    expect([me.state.skin, world.value('profiles/u1/s'), kept()]).toEqual([FREE, FREE, { of: 'u1', skin: FREE }]);
    await me.setSkin(null);
    expect([me.state.skin, world.value('profiles/u1'), kept()]).toEqual([null, { n: 'Fox', k: 'fox', at: 1 }, { of: 'u1', skin: null }]);
    expect(log).toEqual(['set profiles/u1/s', 'set profiles/u1/s']); // nobody else has to hear of it
  });

  it('that is refused goes back to what it was, the copy too', async () => {
    const { me, world } = await page(new FakeWorld(account), { ...FOX, 'profiles/u1/s': FREE });
    const heard: Array<string | null> = [];
    me.subscribe(({ skin }) => heard.push(skin));
    world.rule = () => false;
    expect(await problem(me.setSkin(EARNED))).toBe('unknown');
    expect([me.state.skin, kept(), heard]).toEqual([FREE, { of: 'u1', skin: FREE }, [FREE, EARNED, FREE]]);
    expect(await problem(me.setSkin(null))).toBe('unknown'); // off at once, too, and on again
    expect([me.state.skin, kept(), heard.slice(3)]).toEqual([FREE, { of: 'u1', skin: FREE }, [null, FREE]]);
    world.rule = () => true;
    for (const none of ['', '1346', 'zzzzz']) expect(await problem(me.setSkin(none)), none).toBe('unknown');
    world.put({ '.info/connected': false });
    expect(await problem(me.setSkin(EARNED))).toBe('offline');
    expect(world.value('profiles/u1/s')).toBe(FREE);
  });

  it('changed on another device changes here', async () => {
    const { me, world } = await page(new FakeWorld(account), FOX);
    await me.setSkin(FREE);
    world.put({ 'profiles/u1/s': '2cbe6' });
    expect([me.state.skin, kept()]).toEqual(['2cbe6', { of: 'u1', skin: '2cbe6' }]);
    world.put({ 'profiles/u1/s': null });
    expect([me.state.skin, kept()]).toEqual([null, { of: 'u1', skin: null }]);
    world.put({ 'profiles/u1/s': 'what' }); // of a newer version, say
    expect(me.state.skin).toBeNull();
  });

  it('of a guest stays on the device; opponents see one of free parts only', async () => {
    const { me, log } = await page(new FakeWorld(guest));
    await me.setSkin(EARNED);
    expect([me.state.skin, me.state.shownSkin, kept()]).toEqual([EARNED, null, { of: null, skin: EARNED }]);
    await me.setSkin(FREE);
    expect([me.state.skin, me.state.shownSkin]).toEqual([FREE, FREE]);
    expect(log).toEqual([]);
  });

  it('of a guest goes into the account, once it has the rows that its parts ask for', async () => {
    const { me, world } = await page(new FakeWorld(account));
    await me.setSkin(EARNED);
    await me.handInSkin({ willow: 5 }); // no username yet, so no profile either
    expect(world.value('profiles/u1')).toBeNull();
    const claimed = me.claimUsername('Fox');
    await settle();
    await claimed;
    await me.handInSkin({ ritual: 5 });
    expect([world.value('profiles/u1/s'), me.state.skin, me.state.shownSkin, kept().of]).toEqual([null, EARNED, null, null]);
    const chosen = me.setSkin(FREE); // the player is faster
    await me.handInSkin({ willow: 5 });
    await chosen;
    expect(world.value('profiles/u1/s')).toBe(FREE);
    world.put({ 'profiles/u1/s': null });
    store.set('scape_card_back_v1', JSON.stringify({ of: null, skin: '13467' })); // the eye asks for five rows
    await me.handInSkin(Object.fromEntries(ANCIENT_IDS.slice(1).map((id) => [id, 5])));
    expect(world.value('profiles/u1/s')).toBeNull();
    store.set('scape_card_back_v1', JSON.stringify({ of: null, skin: EARNED }));
    world.rule = () => false;
    expect(await problem(me.handInSkin({ willow: 5 }))).toBe('unknown');
    expect([me.state.skin, kept()]).toEqual([EARNED, { of: null, skin: EARNED }]); // still there for the next try
    world.rule = () => true;
    await me.handInSkin({ ritual: 5, willow: 5 });
    expect([world.value('profiles/u1/s'), me.state.skin, me.state.shownSkin, kept().of]).toEqual([EARNED, EARNED, EARNED, 'u1']);
  });

  it('of a guest with bought parts, which no guest can have, is not handed in', async () => {
    store.set('scape_card_back_v1', JSON.stringify({ of: null, skin: '0g000' }));
    const { me, log } = await page(new FakeWorld(account), FOX);
    await me.handInSkin({});
    expect([log, me.state.skin, me.state.shownSkin]).toEqual([[], '0g000', null]);
  });

  it('is handed in only where the account has none of its own, and only a guest\'s', async () => {
    store.set('scape_card_back_v1', JSON.stringify({ of: null, skin: FREE }));
    const own = await page(new FakeWorld(account), { ...FOX, 'profiles/u1/s': '2cbe6' });
    await own.me.handInSkin({});
    expect([own.log, own.me.state.skin, kept()]).toEqual([[], '2cbe6', { of: 'u1', skin: '2cbe6' }]);
    store.set('scape_card_back_v1', JSON.stringify({ of: 'u9', skin: FREE })); // left by another account
    const other = await page(new FakeWorld(account), FOX);
    await other.me.handInSkin({});
    expect([other.log, other.me.state.skin, kept()]).toEqual([[], null, { of: 'u1', skin: null }]);
    store.set('scape_card_back_v1', JSON.stringify({ of: 'u9', skin: FREE }));
    const nameless = await page(new FakeWorld(account));
    await nameless.me.handInSkin({});
    expect(kept()).toEqual({ of: 'u9', skin: FREE });
    keepSkin(NO_SKIN, memory);
    await nameless.me.handInSkin({});
    expect([nameless.log, kept()]).toEqual([[], NO_SKIN]);
  });

  it('the game\'s own, chosen before the guest\'s was handed in, stays', async () => {
    store.set('scape_card_back_v1', JSON.stringify({ of: null, skin: EARNED }));
    const { me, world } = await page(new FakeWorld(account), FOX);
    expect(me.state.skin).toBe(EARNED);
    await me.setSkin(null);
    await me.handInSkin({ willow: 5 });
    expect([me.state.skin, world.value('profiles/u1/s')]).toEqual([null, null]);
  });

  it('until the server has answered it is the copy, which opponents may see; another account\'s is not theirs to see', () => {
    for (const [of, shown] of [['u1', EARNED], ['u9', null]] as const) {
      store.set('scape_card_back_v1', JSON.stringify({ of, skin: EARNED }));
      const me = createAccount({ client: new FakeWorld(account).client, uid: 'u1' }, { store: memory });
      opened.push(me);
      expect(me.state).toMatchObject({ step: 'loading', skin: EARNED, shownSkin: shown });
    }
  });
});

describe('what went wrong', () => {
  it('an answer that never comes counts as no connection', async () => {
    const { me, world } = await page(new FakeWorld(account));
    world.holdWrite = new Promise(() => {});
    const refused = problem(me.claimUsername('Fox'));
    await vi.advanceTimersByTimeAsync(ANSWER_MS);
    expect(await refused).toBe('offline');
  });

  it('the page of a player who is not signed in any more says so', async () => {
    const { me, world, mm } = await page(new FakeWorld(account), FOX);
    world.user = null;
    for (const asked of [me.claimUsername('Fox'), me.checkVerified(), me.sendVerification(), me.signIn(EMAIL, PASSWORD, mm)]) {
      expect(await problem(asked)).toBe('changed');
    }
  });

  it('never repeats what an Auth error carries', () => {
    const error = authError('auth/some-new-code', { message: `Bad address ${EMAIL}`, customData: { email: EMAIL, _tokenResponse: { idToken: 'abc' } } });
    const told = accountErrorOf(error);
    expect(told.problem).toBe('unknown');
    expect(told.message).toBe('Something went wrong. Try again. (auth/some-new-code)');
    expect(Object.keys(told)).toEqual(['problem', 'name']);
    expect(accountErrorOf(new Error(`secret ${EMAIL}`)).message).toBe('Something went wrong. Try again.');
    expect(accountErrorOf(Object.assign(new Error(''), { code: `x ${EMAIL}` })).message).toBe('Something went wrong. Try again.');
    expect(accountErrorOf(denied()).message).toBe('Something went wrong. Try again. (PERMISSION_DENIED)');
    expect(accountErrorOf(told)).toBe(told);
  });

  it('nothing is written to the console with an address in it', async () => {
    const said: string[] = [];
    for (const kind of ['log', 'info', 'warn', 'error'] as const) {
      vi.spyOn(console, kind).mockImplementation((...args: unknown[]) => { said.push(args.map(String).join(' ')); });
    }
    const world = new FakeWorld(verified);
    world.mayRead = (path) => !path.startsWith('em/');
    world.rule = (writes) => !Object.keys(writes).some((path) => path.startsWith('em/') || path.startsWith('usernames/'));
    const { me, mm } = await page(world);
    await problem(me.claimUsername('Fox'));
    await problem(me.signIn(EMAIL, 'the wrong one', mm));
    world.failListener('profiles/u1');
    await settle();
    expect(said.length).toBeGreaterThan(0);
    expect(said.join('\n')).not.toMatch(/fox|test.invalid|the (right|wrong) one/i);
  });
});

describe("a sanction's reason in the player's sentence (review social, S3)", () => {
  // The gate's sentence quotes the reason that staff stored, which the rules take as any string.
  // It goes through displayText(), as every other stored text does (SOCIAL.md §6.5).
  const config = readConfig(JSON.parse(readFileSync(new URL('../../tools/config/config.prod.json', import.meta.url), 'utf8')));
  const ready: Account = { step: 'ready', username: 'Fox', picture: null, skin: null, shownSkin: null, email: EMAIL, verified: true, inbox: 'mine', signedOut: false };
  const said = (feature: 'chat' | 'dm' | 'ranked', change: Partial<GateFacts>) =>
    firstMissing(feature, { account: ready, config, now: Date.UTC(2026, 11, 17, 12, 0), mute: null, ban: null, disputes: null, pending: null, rating: null, ...change })?.text;

  it.each([
    ['an override (U+202E)', '‮spam 7 days'],
    ['an isolate (U+2067 … U+2069)', '⁧spam 7 days⁩'],
    ['an isolate, then a mark and a zero-width space, as the staff dialog lets them through', '⁧‏spam​ 7 days⁩'],
  ])('one that starts with %s turns nothing around in the mute and ban sentences', (_, why) => {
    expect(said('chat', { mute: { mu: SANCTION_FOREVER, why } })).toBe("You're muted permanently (spam 7 days)");
    expect(said('dm', { mute: { mu: SANCTION_FOREVER, why } })).toBe("You're muted permanently (spam 7 days)");
    expect(said('ranked', { ban: { until: SANCTION_FOREVER, why } })).toBe("You can't play ranked any more (spam 7 days)");
  });

  it('one with nothing left to see is no reason', () => {
    for (const why of ['', '   ', '‮', '⁦​⁩']) {
      expect(said('chat', { mute: { mu: SANCTION_FOREVER, why } })).toBe("You're muted permanently");
      expect(said('ranked', { ban: { until: SANCTION_FOREVER, why } })).toBe("You can't play ranked any more");
    }
  });
});
