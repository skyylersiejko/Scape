// The lobby chat and the chat of a match against the emulators: real Auth users, the real rules with
// small rings, and what can't be shown on a fake database. Two players post at the same moment, one
// of them is too late, the connection goes in the middle of a post, the ring begins again at its
// first slot, and the switch goes off and on while people read.
//
// Skipped unless FIREBASE_DATABASE_EMULATOR_HOST is set, e.g. from bot-demo/:
//   FIREBASE_DATABASE_EMULATOR_HOST=127.0.0.1:9100 FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9199 \
//     nice -n 19 npx vitest run --maxWorkers=1 test/net/chat.emulator.test.ts
// CHAT_PROJECT_ID=demo-scape-<id> picks another project (and namespace) than demo-scape-chat.
// It clears that namespace, and deletes the Auth users it made, by uid.
//
// Two players at most write at a time.
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { LIMITS, PROTOCOL_VERSION, utcDay } from '../../src/net/contract';
import type { OnlineContext } from '../../src/main';
import { accountOf } from '../../src/net/account';
import { ensureGuest } from '../../src/net/auth';
import { LobbyChat } from '../../src/net/chat';
import { createFirebaseClient, deleteFirebaseClient, resolveOnlineConfig, type FirebaseClient, type OnlineConfig } from '../../src/net/firebase';
import { MatchRoom, chatMutes } from '../../src/net/mchat';
import { startPresence } from '../../src/net/presence';
import { serverNow, watchServerTime } from '../../src/net/serverTime';
import { LOBBY_HEAD_SEED, SANCTION_FOREVER, emoteText, lobbyMessagePath, premiumPath, type LobbyMessage, type Rings } from '../../src/net/social-contract';
import { memoryStore } from '../../src/net/store';
import { buildRulesText } from '../../tools/rules/lib/rules.mjs';
import { AUTH_HOST, deleteUsers, verifyByMail } from './account-emulator';

const DB_HOST = process.env.FIREBASE_DATABASE_EMULATOR_HOST ?? '';
const PROJECT_ID = process.env.CHAT_PROJECT_ID || 'demo-scape-chat';
if (!PROJECT_ID.startsWith('demo-scape-')) throw new Error(`CHAT_PROJECT_ID must start with demo-scape-, not ${PROJECT_ID}`);
const NS = `${PROJECT_ID}-default-rtdb`;
const tool = (file: string) => JSON.parse(readFileSync(new URL(`../../tools/config/${file}`, import.meta.url), 'utf8'));
/** The lobby's ring is a little larger than what a page keeps up to date (20 messages), so there are older ones too. */
const RINGS: Rings = { lobby: 24, dm: 4, mchat: 4 };
const CONFIG = tool('config.test.json');
Object.assign(CONFIG.limits, { chatDay: 20, mchatDay: 20, mchatOpenMs: 3_600_000 });
const MID = '-NabcdefghijklmnopqC';
const SAID = { ok: true };

/** What a test does at the moment when a page writes. */
interface Hand {
  /** Runs once, when the page has read all it needs and before its next update goes out. */
  before: (() => Promise<unknown>) | null;
  /** Runs once, right after the next update went out. */
  after: (() => void) | null;
  /** The updates that the rules refused. */
  refused: number;
}
interface Player {
  readonly ctx: OnlineContext;
  readonly uid: string;
  readonly client: FirebaseClient;
  readonly hand: Hand;
}

describe.skipIf(!DB_HOST)(`the chats on the emulators (${PROJECT_ID})`, { timeout: 60_000 }, () => {
  let config: OnlineConfig;
  let [ann, bob, gus]: Player[] = [];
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

  /** A page in a browser of its own, with a guest; with a username, the guest has made a full account. */
  async function open(name: string, username?: string): Promise<Player> {
    const real = await createFirebaseClient(config, { name: `chat-${name}`, persistence: 'memory' });
    real.sdk.app.setLogLevel('error'); // the SDK logs every refused write; some are the point here
    const { database } = real.sdk;
    const hand: Hand = { before: null, after: null, refused: 0 };
    const update = async (...[target, values]: Parameters<typeof database.update>) => {
      const { before } = hand;
      hand.before = null;
      await before?.();
      const written = database.update(target, values);
      const { after } = hand;
      hand.after = null;
      after?.();
      await written.catch((error: unknown) => {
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
    if (username) {
      const email = `chat-${Date.now() % 100_000_000}${name}@test.invalid`;
      const me = accountOf(ctx);
      expect(await me.create({ email, password: 'not-a-real-password', username })).toEqual({ mail: null, username: null });
      await verifyByMail(email);
      expect(await me.checkVerified()).toBe(true);
      await until('a full account', () => me.state.step, is('ready'));
    }
    hand.refused = 0;
    return { ctx, uid, client, hand };
  }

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
    ann = await open('ann', 'Ann');
    bob = await open('bob', 'Bob');
    gus = await open('gus');
  }, 120_000);

  beforeEach(async () => {
    await rest('', 'PATCH', { config: CONFIG, 'chat/g/m': null, 'chat/g/h': LOBBY_HEAD_SEED, rate: null, mchat: null, mods: null });
    for (const { hand } of [ann, bob, gus]) Object.assign(hand, { before: null, after: null, refused: 0 });
  });
  afterEach(() => {
    for (const close of closing.splice(0)) close();
  });
  afterAll(async () => {
    for (const player of [ann, bob, gus]) if (player) {
      accountOf(player.ctx).stop();
      await deleteFirebaseClient(player.client).catch(() => {});
    }
    await sleep(200);
    await rest('', 'DELETE');
    await deleteUsers(uids);
  });

  // ── The lobby ──

  /** The lobby chat on this player's page, with somebody looking at it. */
  async function lobby(player: Player): Promise<LobbyChat> {
    const chat = new LobbyChat(player.ctx, RINGS);
    closing.push(() => chat.dispose());
    chat.follow(true);
    await until('the messages', () => chat.view.reading, is('open'));
    return chat;
  }
  const said = (chat: LobbyChat) => chat.view.messages.map(({ s, n, t }) => `${s} ${n}: ${t}`);
  const shows = (chats: LobbyChat[], lines: string[]) =>
    Promise.all(chats.map((chat) => until(`${lines.length} messages`, () => said(chat), is(lines))));
  const row = (s: number, t = `m${s}`): LobbyMessage => ({ s, by: 'eveeveeveeve', n: 'Eve', t, at: Date.now() - 60_000 + s });

  it('two players post at the same moment, three times: all six arrive once, for everybody', async () => {
    const chats = [await lobby(ann), await lobby(bob), await lobby(gus)];
    for (const round of [1, 2, 3]) {
      expect(await Promise.all([chats[0].post(`ann ${round}`), chats[1].post(`bob ${round}`)])).toEqual([SAID, SAID]);
    }
    const texts = await until('six messages', () => chats[2].view.messages.map(({ t }) => t), ({ length }) => length === 6);
    expect(texts.toSorted()).toEqual(['ann 1', 'ann 2', 'ann 3', 'bob 1', 'bob 2', 'bob 3']);
    await shows(chats, said(chats[2]));
    const { h, m } = await rest('chat/g');
    expect([h.s, h.dn, Object.keys(m)]).toEqual([6, 6, ['k1', 'k2', 'k3', 'k4', 'k5', 'k6']]);
    expect([(await rest(`rate/${ann.uid}/chat`)).n, (await rest(`rate/${bob.uid}/chat`)).n]).toEqual([3, 3]);
  });

  it('a message that comes second in a race is sent again, and is there once', async () => {
    const [a, b, g] = [await lobby(ann), await lobby(bob), await lobby(gus)];
    ann.hand.before = () => b.post('bob was faster'); // Ann has read the head by now
    expect(await a.post('ann came second')).toEqual(SAID);
    expect([ann.hand.refused, bob.hand.refused]).toEqual([1, 0]);
    await shows([a, b, g], ['1 Bob: bob was faster', '2 Ann: ann came second']);
    expect(await rest(`rate/${ann.uid}/chat`)).toMatchObject({ n: 1 });
  });

  it('the connection goes after a post has arrived and before its answer: it is there once', async () => {
    const [a, g] = [await lobby(ann), await lobby(gus)];
    const { goOffline, goOnline } = ann.client.sdk.database;
    ann.hand.after = () => {
      goOffline(ann.client.db);
      void until('the post on the server', () => rest('chat/g/h/s'), is(1)).finally(() => goOnline(ann.client.db));
    };
    expect(await a.post('did it arrive?')).toEqual(SAID);
    expect(ann.hand.refused).toBe(1); // the SDK has sent it once more, which was once too often
    expect(await a.post('it did')).toEqual(SAID);
    await shows([a, g], ['1 Ann: did it arrive?', '2 Ann: it did']);
    expect(await rest(`rate/${ann.uid}/chat`)).toMatchObject({ n: 2 });
  });

  it('the ring begins again at its first slot, and nobody sees a number twice or out of order', async () => {
    const day = utcDay(Date.now());
    const seeded = Array.from({ length: 22 }, (_, i) => row(i + 1));
    await rest('', 'PATCH', { 'chat/g/h': { s: 22, at: row(22).at, d: day, dn: 0 }, ...Object.fromEntries(seeded.map((m) => [lobbyMessagePath(m.s, RINGS), m])) });
    const [a, b] = [await lobby(ann), await lobby(bob)];
    const numbers = (chat: LobbyChat) => chat.view.messages.map(({ s }) => s);
    const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
    expect(numbers(b)).toEqual(range(3, 22));
    await a.loadMore();
    expect([numbers(a), a.view.older]).toEqual([range(1, 22), 'none']);

    for (const [i, chat] of [a, b, a, b].entries()) expect(await chat.post(`new ${23 + i}`)).toEqual(SAID); // 24 goes into k0, 25 and 26 over 1 and 2
    expect((await rest('chat/g/m/k0')).s).toBe(24);
    expect((await rest('chat/g/m/k1')).t).toBe('new 25');
    await until('26 at the end', () => numbers(a).at(-1), is(26));
    await until('26 at the end', () => numbers(b).at(-1), is(26));
    expect(numbers(a)).toEqual(range(1, 26)); // the two that are gone were read by then
    expect(numbers(b)).toEqual(range(3, 26));

    const late = await lobby(gus);
    expect([numbers(late), late.view.older]).toEqual([range(7, 26), 'some']);
    await late.loadMore();
    expect([numbers(late), late.view.older]).toEqual([range(3, 26), 'none']);
    expect(late.view.messages.slice(-4).map(({ t }) => t)).toEqual(['new 23', 'new 24', 'new 25', 'new 26']);
  });

  it('the switch goes off, to accounts only and on again while three people read', async () => {
    const [a, b, g] = [await lobby(ann), await lobby(bob), await lobby(gus)];
    expect(await a.post('before')).toEqual(SAID);
    await shows([a, b, g], ['1 Ann: before']);

    await rest('config/flags/chatRead', 'PUT', 'none');
    for (const chat of [a, b, g]) {
      await until('a closed chat', () => chat.view.reading, is('closed'));
      expect(said(chat)).toEqual([]);
    }
    expect(await b.post('is anybody there?')).toEqual({ ok: false, why: 'gate', text: 'The chat is closed right now' });

    await rest('config/flags/chatRead', 'PUT', 'accounts');
    await shows([a, b], ['1 Ann: before']);
    expect(await b.post('only for accounts')).toEqual(SAID);
    await shows([a, b], ['1 Ann: before', '2 Bob: only for accounts']);
    expect([g.view.reading, said(g)]).toEqual(['accounts', []]);

    await rest('config/flags/chatRead', 'PUT', 'all');
    await shows([a, b, g], ['1 Ann: before', '2 Bob: only for accounts']);
    expect(await a.post('for everybody')).toEqual(SAID); // the queries are alive again
    await shows([a, b, g], ['1 Ann: before', '2 Bob: only for accounts', '3 Ann: for everybody']);
    expect(ann.hand.refused + bob.hand.refused).toBe(0);
  });

  it('waits: the player\'s own, and in slow mode, which begins while people look, everybody\'s together', async () => {
    const { chatMs, lobbySoftDay, lobbySlowGapMs } = CONFIG.limits;
    await rest('chat/g/h', 'PUT', { s: 0, at: 1, d: utcDay(Date.now()), dn: lobbySoftDay - 2 });
    const [a, b] = [await lobby(ann), await lobby(bob)];
    expect([await a.post('one'), b.view.slowGapMs, await a.post('two')]).toEqual([SAID, null, SAID]);
    await until('slow mode', () => b.view.slowGapMs, is(lobbySlowGapMs));
    const posted = b.post('three');
    expect((await until('the wait', () => b.view.sending?.wait))!.everybody).toBe(true);
    expect(await posted).toEqual(SAID);
    await shows([a], ['1 Ann: one', '2 Ann: two', '3 Bob: three']);
    const [one, two, three] = a.view.messages.map(({ at }) => at);
    expect(two - one).toBeGreaterThanOrEqual(chatMs);
    expect(three - two).toBeGreaterThanOrEqual(lobbySlowGapMs);
    expect(ann.hand.refused + bob.hand.refused).toBe(0); // nobody has asked too early
  });

  it('who may not: a guest, and an account that has used up its day', async () => {
    const [a, g] = [await lobby(ann), await lobby(gus)];
    expect(await g.post('hello')).toEqual({ ok: false, why: 'gate', text: 'Create an account to chat' });
    await rest('config/limits/chatDay', 'PUT', 1);
    expect(await a.post('the only one')).toEqual(SAID);
    expect(await a.post('one more')).toMatchObject({ ok: false, why: 'gate', text: expect.stringMatching(/^You've used up today's lobby messages \(1\)\. More from /) });
    await shows([a, g], ['1 Ann: the only one']);
    expect(ann.hand.refused + gus.hand.refused).toBe(0);
  });

  it('a moderator\'s messages carry the badge, as long as it is one', async () => {
    const [a, g] = [await lobby(ann), await lobby(gus)];
    const badges = () => g.view.messages.map(({ st }) => st === true);
    expect(await a.post('as a player')).toEqual(SAID);
    await rest(`mods/${ann.uid}`, 'PUT', true);
    const staff = await lobby(ann); // appointed: the next visit knows
    expect(await staff.post('as staff')).toEqual(SAID);
    await rest(`mods/${ann.uid}`, 'DELETE');
    expect(await staff.post('as a player again')).toEqual(SAID);
    await until('three messages', badges, is([false, true, false]));
    expect(ann.hand.refused).toBe(0);
  });

  // ── In a match ──

  /** Ann and Gus in a match that began a minute ago. Ann has premium, so she may type words; Gus is a guest. */
  async function match() {
    await rest(premiumPath(ann.uid), 'PUT', { until: SANCTION_FOREVER, by: ann.uid, why: 'tester', at: Date.now(), log: '-NabcdefghijklmnopqP' });
    const meta = { a: ann.uid, b: gus.uid, mode: 'casual' as const, v: PROTOCOL_VERSION, at: Date.now() - 60_000 };
    await rest(`matches/${MID}/meta`, 'PUT', meta);
    const enter = async (player: Player, opponent: Player) => {
      const room = new MatchRoom(player.ctx, { mid: MID, meta: () => meta, opponent: { uid: opponent.uid, name: null } }, chatMutes(memoryStore()), RINGS);
      const heard: string[] = [];
      closing.push(() => room.dispose(), room.onArrival(({ t }) => void heard.push(t)));
      await until('the match chat', () => room.view.reading, is('open'));
      return { room, heard };
    };
    const sides = { a: await enter(ann, gus), g: await enter(gus, ann) };
    await until('Ann may type', () => sides.a.room.view.missing, is(null));
    return sides;
  }
  const lines = ({ room }: { room: MatchRoom }) => room.view.messages.map(({ s, t }) => `${s} ${t}`);

  it('both say something at the same moment, over the end of the ring: each hears the other once', async () => {
    const { a, g } = await match();
    for (const round of [1, 2, 3]) {
      expect(await Promise.all([a.room.send(`typed ${round}`), g.room.send(emoteText('gg'))])).toEqual([SAID, SAID]);
    }
    await until('three emotes', () => a.heard, is([':gg:', ':gg:', ':gg:']));
    await until('three texts', () => g.heard, is(['typed 1', 'typed 2', 'typed 3']));
    const last = await until('the last four', () => lines(a), (rows) => rows.at(-1)?.startsWith('6 ') ?? false);
    expect(last.map((line) => line[0])).toEqual(['3', '4', '5', '6']);
    await until('the same', () => lines(g), is(last));
    expect((await rest(`mchat/${MID}/h`)).s).toBe(6);
  });

  it('in a lost race, and with the connection lost in the middle: once each', async () => {
    const { a, g } = await match();
    ann.hand.before = () => g.room.send(emoteText('hi'));
    expect(await a.room.send('second')).toEqual(SAID);
    expect(ann.hand.refused).toBe(1);
    const { goOffline, goOnline } = ann.client.sdk.database;
    ann.hand.after = () => {
      goOffline(ann.client.db);
      void until('the message on the server', () => rest(`mchat/${MID}/h/s`), is(3)).finally(() => goOnline(ann.client.db));
    };
    expect(await a.room.send('third')).toEqual(SAID);
    for (const side of [a, g]) await until('three messages', () => lines(side), is(['1 :hi:', '2 second', '3 third']));
    expect([a.heard, g.heard]).toEqual([[':hi:'], ['second', 'third']]);
  });

  it('a guest can\'t type, and nobody can say anything once the time is over', async () => {
    const { a, g } = await match();
    expect(await g.room.send('let me talk')).toEqual({ ok: false, why: 'gate', text: 'Create an account to type messages' });
    expect(await g.room.send(emoteText('ouch'))).toEqual(SAID);
    await rest('config/limits/mchatOpenMs', 'PUT', 1_000);
    const over = { ok: false, why: 'gate', text: 'The chat of this match is over' };
    await until('a closed chat', () => a.room.view.closed, is(over.text));
    expect([await a.room.send('gg'), await g.room.send(emoteText('gg'))]).toEqual([over, over]);
    expect(lines(a)).toEqual(['1 :ouch:']);
    expect(ann.hand.refused + gus.hand.refused).toBe(0);
  });
});
