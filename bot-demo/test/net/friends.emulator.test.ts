// Friends and private messages against the emulators: real Auth users and the real rules, with a
// small ring for the threads. The whole life of a friendship, requests that cross, chats between
// players who are no friends, a block in the middle of a chat, a muted player, the opt-out, old
// requests, and the day's limits with the test values of tools/config/config.test.json.
//
// Skipped unless FIREBASE_DATABASE_EMULATOR_HOST is set, e.g. from bot-demo/:
//   FIREBASE_DATABASE_EMULATOR_HOST=127.0.0.1:9100 FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9199 \
//     nice -n 19 npx vitest run --maxWorkers=1 test/net/friends.emulator.test.ts
// FRIENDS_PROJECT_ID=demo-scape-<id> picks another project (and namespace) than demo-scape-friends.
// It clears that namespace, and deletes the Auth users it made, by uid.
//
// Two players at most write at a time.
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { OnlineContext } from '../../src/main';
import { accountOf } from '../../src/net/account';
import { ensureGuest } from '../../src/net/auth';
import { DAY_MS, LIMITS } from '../../src/net/contract';
import { DmHeads, DmThread } from '../../src/net/dm';
import { createFirebaseClient, deleteFirebaseClient, resolveOnlineConfig, type FirebaseClient, type OnlineConfig } from '../../src/net/firebase';
import { FriendStatuses, createFriends, type PageFriends } from '../../src/net/friends';
import { startPresence } from '../../src/net/presence';
import { limitedAct } from '../../src/net/rate';
import { serverNow, watchServerTime } from '../../src/net/serverTime';
import { dmUpdate, type Rings } from '../../src/net/social-contract';
import { memoryStore } from '../../src/net/store';
import { buildRulesText } from '../../tools/rules/lib/rules.mjs';
import { AUTH_HOST, deleteUsers, verifyByMail } from './account-emulator';

const DB_HOST = process.env.FIREBASE_DATABASE_EMULATOR_HOST ?? '';
const PROJECT_ID = process.env.FRIENDS_PROJECT_ID || 'demo-scape-friends';
if (!PROJECT_ID.startsWith('demo-scape-')) throw new Error(`FRIENDS_PROJECT_ID must start with demo-scape-, not ${PROJECT_ID}`);
const NS = `${PROJECT_ID}-default-rtdb`;
const tool = (file: string) => JSON.parse(readFileSync(new URL(`../../tools/config/${file}`, import.meta.url), 'utf8'));
/** A thread keeps four messages: the ring begins again soon. */
const RINGS: Rings = { lobby: 24, dm: 4, mchat: 4 };
const CONFIG = tool('config.test.json');
const RUN = `${Date.now() % 100_000_000}`;

/** What a test does at the moment when a page writes. */
interface Hand {
  /** Runs once, before the page's next update goes out. */
  before: (() => Promise<unknown>) | null;
  /** The updates that the rules refused. */
  refused: number;
}
interface Player {
  readonly ctx: OnlineContext;
  readonly uid: string;
  readonly client: FirebaseClient;
  readonly hand: Hand;
}

describe.skipIf(!DB_HOST)(`friends on the emulators (${PROJECT_ID})`, { timeout: 60_000 }, () => {
  let config: OnlineConfig;
  let [ann, bob]: Player[] = [];
  const uids = new Set<string>();
  const closing: Array<() => void> = [];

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
  const is = (wanted: unknown) => (value: unknown) => JSON.stringify(value) === JSON.stringify(wanted);

  /** A page in a browser of its own, with a full account: username, verified email, inbox. */
  async function open(name: string, username: string): Promise<Player> {
    const real = await createFirebaseClient(config, { name: `friends-${name}`, persistence: 'memory' });
    real.sdk.app.setLogLevel('error'); // the SDK logs every refused write; some are the point here
    const { database } = real.sdk;
    const hand: Hand = { before: null, refused: 0 };
    const update = async (...[target, values]: Parameters<typeof database.update>) => {
      const { before } = hand;
      hand.before = null;
      await before?.();
      await database.update(target, values).catch((error: unknown) => {
        hand.refused += 1;
        throw error;
      });
    };
    const client: FirebaseClient = { ...real, sdk: { ...real.sdk, database: { ...database, update: update as typeof database.update } } };
    const { uid, name: guestName } = await ensureGuest(client, { store: memoryStore(), page: null });
    uids.add(uid);
    watchServerTime(client);
    const presence = startPresence(client, { uid, name: guestName });
    await until('presence', () => rest(`presence/${uid}/on`));
    const ctx: OnlineContext = { client, uid, name: guestName, presence, serverNow, navigate() {} };
    const email = `friends-${RUN}${name}@test.invalid`;
    const me = accountOf(ctx);
    expect(await me.create({ email, password: 'not-a-real-password', username })).toEqual({ mail: null, username: null });
    await verifyByMail(email);
    expect(await me.checkVerified()).toBe(true);
    await until('a full account', () => me.state.step, is('ready'));
    hand.refused = 0;
    return { ctx, uid, client, hand };
  }

  /** The player's friends, read. */
  async function friendsOn(player: Player): Promise<PageFriends> {
    const friends = createFriends(player.ctx, { store: memoryStore() });
    closing.push(friends.hold(false));
    await until('the lists', () => friends.view.reading === 'open' && friends.view.missing === null);
    return friends;
  }
  /** The thread with `other` on this player's page, with somebody looking at it. */
  async function threadOn(player: Player, other: Player, friends: PageFriends): Promise<DmThread> {
    const thread = new DmThread(player.ctx, other.uid, friends, RINGS);
    closing.push(() => thread.dispose());
    thread.follow(true);
    await until('the messages', () => thread.view.reading, is('open'));
    return thread;
  }
  /** Friends since a minute ago, as an earlier request and its acceptance left them. */
  async function befriend(): Promise<void> {
    const at = Date.now() - 60_000;
    await rest('', 'PATCH', { [`friends/${ann.uid}/${bob.uid}`]: { at }, [`friends/${bob.uid}/${ann.uid}`]: { at } });
  }
  const lines = (thread: DmThread) => thread.view.messages.map(({ s, by, t }) => `${s} ${by === ann.uid ? 'ann' : 'bob'}: ${t}`);
  const names = (rows: ReadonlyArray<{ readonly name: string | null }>) => rows.map(({ name }) => name);

  beforeAll(async () => {
    const [host, dbPort] = DB_HOST.split(':');
    const resolved = resolveOnlineConfig({
      VITE_FB_MODE: 'emulator', VITE_FB_PROJECT_ID: PROJECT_ID, VITE_FB_EMULATOR_HOST: host,
      VITE_FB_DATABASE_PORT: dbPort, VITE_FB_AUTH_PORT: AUTH_HOST.split(':')[1],
    });
    if (!resolved.ok) throw new Error(resolved.reason);
    config = resolved.config;
    const rules: unknown = JSON.parse(buildRulesText({ limits: LIMITS, rings: RINGS }));
    await rest('.settings/rules', 'PUT', rules);
    expect(await rest('.settings/rules')).toEqual(rules);
    await rest('', 'DELETE');
    await rest('', 'PATCH', { ...tool('seed.json'), config: CONFIG });
    ann = await open('ann', `Ann${RUN.slice(-4)}`);
    bob = await open('bob', `Bob${RUN.slice(-4)}`);
  }, 120_000);

  beforeEach(async () => {
    await rest('', 'PATCH', { config: CONFIG, freq: null, friends: null, blocks: null, prefs: null, dm: null, dml: null, rate: null, 'mod/s': null });
    for (const { hand } of [ann, bob]) Object.assign(hand, { before: null, refused: 0 });
  });
  afterEach(() => {
    for (const close of closing.splice(0)) close();
  });
  afterAll(async () => {
    for (const player of [ann, bob]) if (player) {
      accountOf(player.ctx).stop();
      await deleteFirebaseClient(player.client).catch(() => {});
    }
    await sleep(200);
    await rest('', 'DELETE');
    await deleteUsers(uids);
  });

  // The first one: a page that has just done something for its player keeps its lists for a while, and one left
  // over from an earlier test would delete the old request as well, or already the new one.
  it('a request older than 30 days is not shown, and the page it was sent to deletes it', async () => {
    const bobName = accountOf(bob.ctx).state.username!;
    await rest(`freq/${ann.uid}/${bob.uid}`, 'PUT', { at: Date.now() - 31 * DAY_MS, n: bobName });
    const a = await friendsOn(ann);
    expect(a.view.incoming).toEqual([]);
    await until('the old request deleted', () => rest(`freq/${ann.uid}/${bob.uid}`), is(null));
    const b = await friendsOn(bob);
    expect(await b.request({ uid: ann.uid, name: accountOf(ann.ctx).state.username! })).toMatchObject({ ok: true });
    await until('the new one at Ann\'s', () => names(a.view.incoming), is([bobName]));
  });

  it('the whole life of a friendship: asked by name, accepted, messages both ways, unread, removed', async () => {
    const [a, b] = [await friendsOn(ann), await friendsOn(bob)];
    const bobName = accountOf(bob.ctx).state.username!;
    const annName = accountOf(ann.ctx).state.username!;
    expect(await a.requestByName(bobName.toLowerCase())).toEqual({ ok: true, text: `Friend request sent to ${bobName}` });
    expect(names(a.view.sent)).toEqual([bobName]);
    await until('the request at Bob\'s', () => names(b.view.incoming), is([annName]));
    expect(await b.accept(ann.uid)).toEqual({ ok: true, text: `You and ${annName} are friends now` });
    await until('friends on both pages', () => [names(a.view.friends), names(b.view.friends)], is([[bobName], [annName]]));
    expect([await rest(`freq/${bob.uid}/${ann.uid}`), a.view.sent]).toEqual([null, []]);

    const statuses = new FriendStatuses(ann.ctx, a, 'rows');
    closing.push(() => statuses.dispose());
    await until('Bob is online', () => statuses.statusOf(bob.uid).activity, (activity) => activity !== null && activity !== 'offline');

    const heads = new DmHeads(ann.ctx, a, memoryStore());
    closing.push(() => heads.dispose());
    const [at, bt] = [await threadOn(ann, bob, a), await threadOn(bob, ann, b)];
    expect(await at.send('hello Bob')).toEqual({ ok: true });
    await until('Ann\'s message at Bob\'s', () => lines(bt), is(['1 ann: hello Bob']));
    expect(await bt.send('hi Ann')).toEqual({ ok: true });
    await until('both at Ann\'s', () => lines(at), is(['1 ann: hello Bob', '2 bob: hi Ann']));
    await until('one unread', () => heads.unread(bob.uid), is(1));
    heads.markRead(bob.uid, 2);
    expect(heads.total()).toBe(0);

    expect(await b.remove(ann.uid)).toEqual({ ok: true, text: `${annName} is no longer your friend` });
    await until('no friends on either page', () => [a.view.friends, b.view.friends], is([[], []]));
    // The thread goes on, as a new chat of both lists.
    await until('Ann may write', () => at.view.missing, is(null));
    expect(await at.send('still there?')).toEqual({ ok: true });
    await until('all three at Bob\'s', () => lines(bt), is(['1 ann: hello Bob', '2 bob: hi Ann', '3 ann: still there?']));
    expect([await rest(`dml/${ann.uid}/${bob.uid}/n`), await rest(`dml/${bob.uid}/${ann.uid}/n`), await rest(`rate/${ann.uid}/dmn/x`)])
      .toEqual([bobName, annName, bob.uid]);
    await until('the chat on Ann\'s list', () => heads.chats().map(({ uid, s }) => [uid, s]), is([[bob.uid, 3]]));
    expect(ann.hand.refused + bob.hand.refused).toBe(0);
  });

  it('players who are no friends: a new chat, the day\'s new chats, and "Only friends can write to me"', async () => {
    const [a, b] = [await friendsOn(ann), await friendsOn(bob)];
    const [at, bt] = [await threadOn(ann, bob, a), await threadOn(bob, ann, b)];
    await until('Ann may write', () => at.view.missing, is(null));
    expect(await at.send('hello stranger')).toEqual({ ok: true });
    await until('the message at Bob\'s', () => lines(bt), is(['1 ann: hello stranger']));
    expect(await bt.send('hi')).toEqual({ ok: true }); // an answer is no new chat
    expect(await rest(`rate/${bob.uid}/dmn`)).toBeNull();
    // Bob writes only to friends now: Ann hears only "Couldn't send", Bob reads what he has.
    expect(await b.setOnlyFriends(true)).toMatchObject({ ok: true });
    await until('the switch on Bob\'s page', () => bt.view.missing?.text, is('You write only to friends now. Change it in your profile'));
    await sleep(1_500); // Ann's gap ended long ago: a refusal now isn't a difference between two clocks
    expect(await at.send('are you there?')).toEqual({ ok: false, why: 'refused', text: "Couldn't send" });
    expect(lines(bt)).toEqual(['1 ann: hello stranger', '2 bob: hi']);
    expect(await b.setOnlyFriends(false)).toMatchObject({ ok: true });
    await until('Bob may write again', () => bt.view.missing, is(null));
    expect(await at.send('there you are')).toEqual({ ok: true });
    // Three new chats a day with the test values: once they are used, a chat that isn't on Ann's list waits for tomorrow.
    const today = Date.now();
    await rest(`rate/${ann.uid}/dmn`, 'PUT', { n: 3, d: Math.floor(today / DAY_MS), at: today - 1_000, x: bob.uid });
    await rest(`dml/${ann.uid}/${bob.uid}`, 'DELETE');
    await until('the day\'s new chats used up', () => at.view.missing?.what, is('limit'));
  });

  it('requests that cross: both stand, and asking again accepts, with both requests gone', async () => {
    const [a, b] = [await friendsOn(ann), await friendsOn(bob)];
    const [annName, bobName] = [accountOf(ann.ctx).state.username!, accountOf(bob.ctx).state.username!];
    ann.hand.before = () => b.request({ uid: ann.uid, name: annName }); // Ann has looked: nobody has asked her yet
    expect(await a.request({ uid: bob.uid, name: bobName })).toEqual({ ok: true, text: `Friend request sent to ${bobName}` });
    expect([await rest(`freq/${ann.uid}/${bob.uid}/n`), await rest(`freq/${bob.uid}/${ann.uid}/n`)]).toEqual([bobName, annName]);
    await until('Bob\'s request at Ann\'s', () => a.relation(bob.uid), is('asked-me'));
    expect(await a.request({ uid: bob.uid, name: bobName })).toEqual({ ok: true, text: `${bobName} had asked you too. You are friends now` });
    expect([await rest(`freq/${ann.uid}`), await rest(`freq/${bob.uid}`)]).toEqual([null, null]);
    await until('friends at Bob\'s', () => b.relation(ann.uid), is('friend'));
    expect(b.view.sent).toEqual([]);
    expect(ann.hand.refused + bob.hand.refused).toBe(0);
  });

  it('a block in the middle of a chat: the other hears only "Couldn\'t send", and can\'t ask again', async () => {
    await befriend();
    const [a, b] = [await friendsOn(ann), await friendsOn(bob)];
    const [at, bt] = [await threadOn(ann, bob, a), await threadOn(bob, ann, b)];
    expect(await bt.send('see you')).toEqual({ ok: true });
    await until('Bob\'s message at Ann\'s', () => lines(at), is(['1 bob: see you']));
    ann.hand.before = () => b.block({ uid: ann.uid, name: accountOf(ann.ctx).state.username });
    expect(await at.send('wait, why?')).toEqual({ ok: false, why: 'refused', text: "Couldn't send" });
    expect([await rest(`blocks/${bob.uid}/${ann.uid}/at`), await rest(`friends/${ann.uid}`), await rest(`friends/${bob.uid}`)]).toEqual([expect.any(Number), null, null]);
    await until('no friends at Ann\'s', () => a.relation(bob.uid), is('none'));
    expect(at.view.missing).toBeNull(); // nothing on Ann's page says who blocked whom
    expect(await at.send('hello?')).toEqual({ ok: false, why: 'refused', text: "Couldn't send" });
    expect(lines(at)).toEqual(['1 bob: see you']);
    expect(await a.request({ uid: bob.uid, name: accountOf(bob.ctx).state.username! })).toEqual({ ok: false, why: 'refused', text: "Couldn't send" });
    expect(a.view.blocked).toEqual([]); // nothing on Ann's page says who blocked whom
    expect(await b.unblock(ann.uid)).toEqual({ ok: true, text: `${accountOf(ann.ctx).state.username} is no longer blocked` });
    expect(await rest(`friends/${bob.uid}`)).toBeNull(); // a block ends a friendship for good
  });

  it('a muted player reads on, but can\'t write, also past the page', async () => {
    await befriend();
    await rest(`mod/s/${ann.uid}`, 'PUT', { mu: Date.now() + 3_600_000, why: 'spam', at: Date.now(), log: '-Nabcdefghijklmnopq0' });
    const [a, b] = [await friendsOn(ann), await friendsOn(bob)];
    const [at, bt] = [await threadOn(ann, bob, a), await threadOn(bob, ann, b)];
    expect(await bt.send('are you there?')).toEqual({ ok: true });
    await until('Bob\'s message at Ann\'s', () => lines(at), is(['1 bob: are you there?']));
    const muted = await until('the mute', () => at.view.missing?.text ?? '', (text) => text.startsWith("You're muted until"));
    expect(muted).toMatch(/^You're muted until .+ \(spam\)$/);
    expect(await at.send('yes')).toEqual({ ok: false, why: 'gate', text: muted });
    const head = await rest(`dm/${[ann.uid, bob.uid].sort()[0]}/${[ann.uid, bob.uid].sort()[1]}/h`);
    const direct = await limitedAct(ann.ctx, {
      kind: 'dm',
      build: ({ rates, day }, ts) => dmUpdate({ by: ann.uid, rates, day, to: bob.uid, t: 'yes', head }, ts, RINGS),
    });
    expect(direct).toEqual({ ok: false, why: 'refused', text: "Couldn't send" });
    expect(ann.hand.refused).toBe(1);
    expect(lines(bt)).toEqual(['1 bob: are you there?']);
  });

  it('nobody may send me requests: refused without a reason, until it is off again', async () => {
    const [a, b] = [await friendsOn(ann), await friendsOn(bob)];
    const bobName = accountOf(bob.ctx).state.username!;
    expect(await b.setFrOff(true)).toEqual({ ok: true, text: 'Nobody can send you friend requests now' });
    expect(await a.request({ uid: bob.uid, name: bobName })).toEqual({ ok: false, why: 'refused', text: "Couldn't send" });
    expect(await b.setFrOff(false)).toEqual({ ok: true, text: 'Players can send you friend requests again' });
    expect(await a.request({ uid: bob.uid, name: bobName })).toEqual({ ok: true, text: `Friend request sent to ${bobName}` });
  });

  it('the day\'s limits: friend requests and messages, with the test values', async () => {
    const { frDay, dmDay } = CONFIG.limits;
    const [a, b] = [await friendsOn(ann), await friendsOn(bob)];
    const bobName = accountOf(bob.ctx).state.username!;
    for (let i = 0; i < frDay; i++) {
      expect(await a.request({ uid: bob.uid, name: bobName })).toMatchObject({ ok: true });
      expect(await a.cancel(bob.uid)).toMatchObject({ ok: true });
    }
    expect(await a.request({ uid: bob.uid, name: bobName })).toMatchObject({ ok: false, why: 'day', text: expect.stringMatching(new RegExp(`^You've used up today's friend requests \\(${frDay}\\)\\. More from `)) });

    await befriend();
    await until('friends', () => a.relation(bob.uid), is('friend'));
    const [at, bt] = [await threadOn(ann, bob, a), await threadOn(bob, ann, b)];
    for (let i = 1; i <= dmDay; i++) expect(await at.send(`message ${i}`)).toEqual({ ok: true });
    const used = await until('the day used up', () => at.view.missing?.text ?? '', (text) => text.startsWith("You've used up"));
    expect(used).toMatch(new RegExp(`^You've used up today's private messages \\(${dmDay}\\)\\. More from `));
    expect(await at.send('one more')).toEqual({ ok: false, why: 'gate', text: used });
    expect(await bt.send('my day is my own')).toEqual({ ok: true });
    expect(ann.hand.refused + bob.hand.refused).toBe(0);
  });

  it('the ring of a thread begins again at its first slot, and a late reader sees the newest in order', async () => {
    await befriend();
    const [a, b] = [await friendsOn(ann), await friendsOn(bob)];
    const [at, bt] = [await threadOn(ann, bob, a), await threadOn(bob, ann, b)];
    for (const [i, thread] of [at, bt, at, bt, at, bt].entries()) expect(await thread.send(`n${i + 1}`)).toEqual({ ok: true });
    const [lo, hi] = [ann.uid, bob.uid].sort();
    expect([(await rest(`dm/${lo}/${hi}/h`)).s, Object.keys(await rest(`dm/${lo}/${hi}/m`)).sort()]).toEqual([6, ['k0', 'k1', 'k2', 'k3']]);
    expect((await rest(`dm/${lo}/${hi}/m/k1`)).t).toBe('n5');
    await until('the newest four at Ann\'s', () => at.view.messages.map(({ s }) => s), is([3, 4, 5, 6])); // a window that isn't full holds all there is
    const late = await threadOn(ann, bob, a);
    expect([late.view.messages.map(({ t }) => t), late.view.older]).toEqual([['n3', 'n4', 'n5', 'n6'], 'none']);
    expect(ann.hand.refused + bob.hand.refused).toBe(0);
  });
});
