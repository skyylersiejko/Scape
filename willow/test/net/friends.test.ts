// friends.ts, friends without a screen: the lists, every act on them, what stays on the device, and
// who is online. On the fake database of chat-fakes.ts with the rules of friends-fakes.ts; the real
// rules are in friends.emulator.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { accountOf } from '../../src/net/account';
import { createChallenges } from '../../src/net/challenge';
import { DAY_MS, usernameKey } from '../../src/net/contract';
import {
  FriendStatuses,
  LIST_WAIT_MS,
  RELEASE_MS,
  STORE_PREFIX,
  createFriends,
  statusOfRow,
  statusText,
  type FriendsResult,
  type PageFriends,
} from '../../src/net/friends';
import { timeText } from '../../src/net/rate';
import { REQUEST_MAX_AGE_MS } from '../../src/net/social-contract';
import { memoryStore } from '../../src/net/store';
import { snapshotOf, user } from '../screens/lobby-fakes';
import { FakeServer, chatConfig, guest, poster, settle, type FakePage } from './chat-fakes';
import { asks, befriend, friendsRules } from './friends-fakes';

const NOON = Date.UTC(2026, 11, 17, 12, 0);
const HOSTILE = '<img src=x onerror=alert(1)>‮';

let server: FakeServer;
let models: Array<{ readonly page: FakePage; readonly friends: PageFriends; readonly release: () => void }> = [];

/** A poster whose username is also its key in usernames/, as the real claim writes it. */
function player(uid: string, name: string, verified = true): FakePage {
  const page = poster(server, uid, name);
  server.put({ [`usernames/${name.toLowerCase()}`]: null, [`usernames/${usernameKey(name)}`]: uid });
  if (!verified) page.world.user!.token.verified = page.world.user!.emailVerified = false;
  return page;
}

/** The page's friends, held, with everything read. */
async function open(page: FakePage, store = memoryStore()): Promise<PageFriends> {
  const friends = createFriends(page.ctx, { store });
  models.push({ page, friends, release: friends.hold() });
  await settle(1_000);
  return friends;
}

async function done(asked: Promise<FriendsResult>, ms = 3_000): Promise<FriendsResult> {
  let result: FriendsResult | undefined;
  void asked.then((value) => { result = value; });
  await settle(ms);
  if (!result) throw new Error('the act has not ended');
  return result;
}

/** Updates of this area: the account's own writes don't count. */
const social = () => server.asked.filter(({ updates }) => Object.keys(updates).some((path) => /^(freq|friends|blocks|prefs|rate|dm)\//.test(path)));
const writes = (uid: string, top: string) => server.asked.filter((asked) => asked.uid === uid && Object.keys(asked.updates).some((path) => path.startsWith(top)));
const names = (rows: ReadonlyArray<{ readonly name: string | null }>) => rows.map(({ name }) => name);

beforeEach(() => {
  vi.useFakeTimers({ now: NOON });
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
  vi.spyOn(console, 'error');
  vi.spyOn(console, 'warn');
  server = new FakeServer();
  server.put(chatConfig());
  server.rule = friendsRules(server);
});
afterEach(() => {
  for (const { release } of models.splice(0)) release();
  for (const page of server.pages) accountOf(page.ctx).stop();
  expect(console.error).not.toHaveBeenCalled();
  expect(console.warn).not.toHaveBeenCalled();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('the lists', () => {
  it('friends by name, requests newest first, blocks with the name this device remembers', async () => {
    const ann = player('ann', 'Ann');
    for (const [uid, name] of [['zed', 'Zed'], ['bob', 'bob'], ['cat', 'Cat'], ['dan', 'Dan'], ['eve', 'Eve']]) player(uid, name);
    befriend(server, 'ann', 'zed');
    befriend(server, 'ann', 'bob');
    asks(server, 'cat', 'ann', server.now() - 3_000);
    asks(server, 'dan', 'ann', server.now() - 1_000);
    server.put({ 'blocks/ann/eve': { at: 1 }, 'blocks/ann/gus': { at: 2 } });
    const store = memoryStore({ [`${STORE_PREFIX}ann`]: JSON.stringify({ names: { gus: 'Guest-77' } }) });
    const friends = await open(ann, store);
    const { view } = friends;
    expect(view.reading).toBe('open');
    expect(view.friends.map(({ uid, name }) => `${uid} ${name}`)).toEqual(['bob bob', 'zed Zed']);
    expect(names(view.incoming)).toEqual(['Dan', 'Cat']);
    expect(view.blocked.map(({ uid, name }) => `${uid} ${name}`)).toEqual(['gus Guest-77', 'eve Eve']);
    expect(view.frOff).toBe(false);
    expect(view.missing).toBeNull();
    expect(['zed', 'cat', 'eve', 'nobody', 'ann'].map((uid) => friends.relation(uid))).toEqual(['friend', 'asked-me', 'blocked', 'none', 'me']);
  });

  it('a guest has blocks and nothing else to read', async () => {
    const gus = guest(server, 'gus');
    const friends = await open(gus);
    expect(friends.view.reading).toBe('open');
    expect(friends.view.missing?.text).toBe('Create an account to add friends');
    expect(gus.log.filter((entry) => entry.startsWith('listen ')).map((entry) => entry.split('?')[0])).toEqual(
      expect.arrayContaining(['listen blocks/gus']));
    expect(gus.log.some((entry) => /listen (friends|freq|prefs)\//.test(entry))).toBe(false);
  });

  it('hides requests older than 30 days, and the recipient deletes them', async () => {
    const ann = player('ann', 'Ann');
    player('cat', 'Cat');
    player('dan', 'Dan');
    asks(server, 'cat', 'ann', server.now() - REQUEST_MAX_AGE_MS - 1_000);
    asks(server, 'dan', 'ann', server.now() - REQUEST_MAX_AGE_MS + 60_000);
    const friends = await open(ann);
    expect(names(friends.view.incoming)).toEqual(['Dan']);
    expect(server.value('freq/ann')).toEqual({ dan: expect.anything() });
  });

  it('listens while somebody holds it, and a little longer', async () => {
    const ann = player('ann', 'Ann');
    const friends = createFriends(ann.ctx, { store: memoryStore() });
    await settle();
    expect(ann.listening('friends/ann')).toBe(0);
    const first = friends.hold();
    const second = friends.hold();
    await settle();
    expect(ann.listening('friends/ann')).toBe(1);
    first();
    second();
    second();
    await settle(RELEASE_MS - 500);
    expect(ann.listening('friends/ann')).toBe(1); // e.g. on the way from the lobby to #/friends
    const third = friends.hold();
    await settle(RELEASE_MS);
    expect(ann.listening('friends/ann')).toBe(1);
    third();
    await settle(RELEASE_MS + 100);
    expect(['friends/ann', 'blocks/ann', 'prefs/ann'].map((path) => ann.listening(path))).toEqual([0, 0, 0]);
  });
});

describe('a request', () => {
  it('goes to the username as typed, look-alike letters too, and stays on this device', async () => {
    const [ann] = [player('ann', 'Ann'), player('fox', 'Fox_Wolf')];
    const store = memoryStore();
    const friends = await open(ann, store);
    expect(await done(friends.requestByName('  F0x_WOLF '))).toEqual({ ok: true, text: 'Friend request sent to Fox_Wolf' });
    expect(server.value('freq/fox/ann')).toEqual({ at: expect.any(Number), n: 'Ann' });
    expect(server.value('rate/ann/fr')).toMatchObject({ n: 1, x: 'fox' });
    expect(friends.view.sent.map(({ uid, name }) => `${uid} ${name}`)).toEqual(['fox Fox_Wolf']);
    expect(friends.relation('fox')).toBe('sent');
    expect(JSON.parse(store.getItem(`${STORE_PREFIX}ann`)!).sent.fox.n).toBe('Fox_Wolf');
  });

  it('asks nothing of the server for a name that is not one, nobody has, is reserved or is the player\'s own', async () => {
    const ann = player('ann', 'Ann');
    server.put({ 'usernames/admln': '-' });
    const friends = await open(ann);
    const before = social().length;
    expect(await done(friends.requestByName('no'))).toEqual({ ok: false, why: 'nobody', text: 'A username has 3 to 16 letters, digits or _' });
    expect(await done(friends.requestByName('Guest_7'))).toMatchObject({ why: 'nobody' });
    expect(await done(friends.requestByName(HOSTILE))).toMatchObject({ why: 'nobody' });
    expect(await done(friends.requestByName('Nobody'))).toEqual({ ok: false, why: 'nobody', text: 'Nobody is called Nobody' });
    expect(await done(friends.requestByName('admin'))).toEqual({ ok: false, why: 'nobody', text: 'Nobody is called admin' });
    expect(await done(friends.requestByName('ANN'))).toEqual({ ok: false, why: 'nobody', text: "That's you" });
    expect(social().length).toBe(before);
  });

  it('a player without everything gets the account\'s sentence, and nothing is written', async () => {
    player('fox', 'Fox');
    const [gus, unverified] = [guest(server, 'gus'), player('ann', 'Ann', false)];
    for (const [page, text] of [[gus, 'Create an account to add friends'], [unverified, 'Verify your email to add friends']] as const) {
      const friends = await open(page);
      expect(await done(friends.requestByName('Fox'))).toEqual({ ok: false, why: 'gate', text });
      expect(await done(friends.request({ uid: 'fox', name: 'Fox' }))).toEqual({ ok: false, why: 'gate', text });
    }
    expect(social()).toEqual([]);
  });

  it('accepts instead when the other one has asked already: crossing requests end in one friendship', async () => {
    const [ann, bob] = [player('ann', 'Ann'), player('bob', 'Bob')];
    const [a, b] = [await open(ann), await open(bob)];
    expect(await done(a.request({ uid: 'bob', name: 'Bob' }))).toMatchObject({ ok: true });
    expect(await done(b.request({ uid: 'ann', name: 'Ann' }))).toEqual({ ok: true, text: 'Ann had asked you too. You are friends now' });
    expect([server.value('friends/ann/bob'), server.value('friends/bob/ann')]).toEqual([expect.anything(), expect.anything()]);
    expect(server.value('freq')).toBeNull();
    await settle();
    expect([a.relation('bob'), b.relation('ann'), a.view.sent.length]).toEqual(['friend', 'friend', 0]);
  });

  it('a request that stands is not sent again; one that nobody sees any more is taken back and sent anew', async () => {
    const [ann] = [player('ann', 'Ann'), player('fox', 'Fox')];
    asks(server, 'ann', 'fox', server.now() - 5_000);
    const friends = await open(ann);
    expect(await done(friends.request({ uid: 'fox', name: 'Fox' }))).toEqual({ ok: true, text: 'You have asked Fox already' });
    expect(writes('ann', 'freq')).toHaveLength(0);
    expect(friends.relation('fox')).toBe('sent'); // the device knows it again

    asks(server, 'ann', 'fox', server.now() - REQUEST_MAX_AGE_MS - 1);
    expect(await done(friends.request({ uid: 'fox', name: 'Fox' }))).toEqual({ ok: true, text: 'Friend request sent to Fox' });
    expect(writes('ann', 'freq').map(({ updates }) => Object.keys(updates).sort().join(' '))).toEqual(['freq/fox/ann', 'freq/fox/ann rate/ann/fr']);
    expect(server.value('freq/fox/ann/at')).toBeGreaterThan(server.now() - 5_000);
  });

  it('to a friend, or to a player this one blocked, nothing is sent', async () => {
    const [ann] = [player('ann', 'Ann'), player('fox', 'Fox'), player('eve', 'Eve')];
    befriend(server, 'ann', 'fox');
    server.put({ 'blocks/ann/eve': { at: 1 } });
    const friends = await open(ann);
    expect(await done(friends.request({ uid: 'fox', name: 'Fox' }))).toEqual({ ok: true, text: 'Fox is already your friend' });
    expect(await done(friends.request({ uid: 'eve', name: 'Eve' }))).toEqual({ ok: false, why: 'blocked', text: 'You have blocked Eve. Unblock them first' });
    expect(social()).toEqual([]);
  });

  it('refused by a block or the other one\'s switch: "Couldn\'t send", once, and nothing is kept', async () => {
    const [ann] = [player('ann', 'Ann'), player('fox', 'Fox'), player('eve', 'Eve')];
    server.put({ 'blocks/fox/ann': { at: 1 }, 'prefs/eve': { frOff: true } });
    const friends = await open(ann);
    for (const [uid, name] of [['fox', 'Fox'], ['eve', 'Eve']]) {
      expect(await done(friends.request({ uid, name }), 5_000)).toEqual({ ok: false, why: 'refused', text: "Couldn't send" });
    }
    expect(writes('ann', 'freq').map(({ ok }) => ok)).toEqual([false, false]);
    expect(friends.view.sent).toEqual([]);
    expect(server.value('rate/ann/fr')).toBeNull();
  });

  it('a first try refused because the clocks disagree at the end of the gap goes again, and counts once', async () => {
    const [ann] = [player('ann', 'Ann'), player('fox', 'Fox')];
    const friends = await open(ann);
    ann.clockBehindMs = -400; // the page's clock is ahead: it thinks the 2 s gap is over a little before the server does
    server.put({ 'rate/ann/fr': { at: server.now() - 1_700, d: Math.floor(server.now() / DAY_MS), n: 1, x: 'cat' } });
    expect(await done(friends.request({ uid: 'fox', name: 'Fox' }), 5_000)).toEqual({ ok: true, text: 'Friend request sent to Fox' });
    expect(writes('ann', 'freq').map(({ ok }) => ok)).toEqual([false, true]);
    expect(server.value('rate/ann/fr')).toMatchObject({ n: 2, x: 'fox' });
  });

  it('three a day with the test limits; the fourth says when there are more', async () => {
    const ann = player('ann', 'Ann');
    for (const name of ['Bea', 'Cat', 'Dan', 'Eve']) player(name.toLowerCase(), name);
    const friends = await open(ann);
    for (const name of ['Bea', 'Cat', 'Dan']) expect(await done(friends.requestByName(name), 4_000)).toMatchObject({ ok: true });
    const reset = (Math.floor(server.now() / DAY_MS) + 1) * DAY_MS;
    expect(await done(friends.requestByName('Eve'))).toEqual({
      ok: false, why: 'day', text: `You've used up today's friend requests (3). More from ${timeText(reset, server.now())}`,
    });
    expect(server.value('freq/eve')).toBeNull();
  });

  it('without a connection nothing is written', async () => {
    const [ann] = [player('ann', 'Ann'), player('fox', 'Fox')];
    const friends = await open(ann);
    ann.setConnected(false);
    expect(await done(friends.request({ uid: 'fox', name: 'Fox' }), 20_000)).toEqual({
      ok: false, why: 'offline', text: 'No connection. Try again when it is back',
    });
    ann.setConnected(true);
    await settle(5_000);
    expect(server.value('freq')).toBeNull();
  });
});

describe('answering and the rest', () => {
  it('accepting makes both friends and uses up the request', async () => {
    const [ann] = [player('ann', 'Ann'), player('cat', 'Cat')];
    asks(server, 'cat', 'ann');
    const friends = await open(ann);
    expect(await done(friends.accept('cat'))).toEqual({ ok: true, text: 'You and Cat are friends now' });
    expect(server.value('friends')).toEqual({ ann: { cat: { at: expect.any(Number) } }, cat: { ann: { at: expect.any(Number) } } });
    expect(server.value('freq')).toBeNull();
    await settle();
    expect(friends.view.incoming).toEqual([]);
    expect(names(friends.view.friends)).toEqual(['Cat']);
  });

  it('two accept each other\'s request at the same moment: one is refused, and both are friends', async () => {
    const [ann, bob] = [player('ann', 'Ann'), player('bob', 'Bob')];
    asks(server, 'ann', 'bob');
    asks(server, 'bob', 'ann');
    const [a, b] = [await open(ann), await open(bob)];
    const both = await Promise.all([done(a.accept('bob')), done(b.accept('ann'))]);
    expect(both).toEqual([{ ok: true, text: 'You and Bob are friends now' }, { ok: true, text: 'You and Ann are friends now' }]);
    expect(writes('ann', 'friends').concat(writes('bob', 'friends')).map(({ ok }) => ok).sort()).toEqual([false, true]);
  });

  it('an unverified account can\'t accept, and is told why', async () => {
    const [ann] = [player('ann', 'Ann', false), player('cat', 'Cat')];
    asks(server, 'cat', 'ann');
    const friends = await open(ann);
    expect(friends.view.incoming).toHaveLength(1);
    expect(await done(friends.accept('cat'))).toEqual({ ok: false, why: 'gate', text: 'Verify your email to add friends' });
    expect(social()).toEqual([]);
  });

  it('a request taken back meanwhile can\'t be accepted', async () => {
    const [ann] = [player('ann', 'Ann'), player('cat', 'Cat')];
    asks(server, 'cat', 'ann');
    const friends = await open(ann);
    server.put({ 'freq/ann/cat': null });
    expect(await done(friends.accept('cat'))).toEqual({ ok: false, why: 'gone', text: 'This request is no longer there' });
  });

  it('declining, taking back and removing delete what they should, and the device forgets', async () => {
    const [ann] = [player('ann', 'Ann'), player('cat', 'Cat'), player('fox', 'Fox'), player('zed', 'Zed')];
    asks(server, 'cat', 'ann');
    befriend(server, 'ann', 'zed');
    const store = memoryStore();
    const friends = await open(ann, store);
    await done(friends.request({ uid: 'fox', name: 'Fox' }));
    expect(await done(friends.decline('cat'))).toEqual({ ok: true, text: 'Request declined' });
    expect(await done(friends.cancel('fox'))).toEqual({ ok: true, text: 'Request taken back' });
    expect(await done(friends.remove('zed'))).toEqual({ ok: true, text: 'Zed is no longer your friend' });
    expect([server.value('freq'), server.value('friends')]).toEqual([null, null]);
    expect(friends.view.sent).toEqual([]);
    expect(JSON.parse(store.getItem(`${STORE_PREFIX}ann`)!).sent).toEqual({});
  });

  it('a block ends the friendship and both requests in one update, and keeps the name on this device', async () => {
    const [ann] = [player('ann', 'Ann'), player('zed', 'Zed')];
    befriend(server, 'ann', 'zed');
    asks(server, 'zed', 'ann');
    asks(server, 'ann', 'zed');
    const store = memoryStore();
    const friends = await open(ann, store);
    expect(await done(friends.block({ uid: 'zed', name: 'Zed' }))).toEqual({ ok: true, text: 'You have blocked Zed' });
    expect(writes('ann', 'blocks')).toHaveLength(1);
    expect(Object.keys(writes('ann', 'blocks')[0].updates).sort()).toEqual(
      ['blocks/ann/zed', 'freq/ann/zed', 'freq/zed/ann', 'friends/ann/zed', 'friends/zed/ann', 'rate/ann/blk']);
    expect([server.value('friends'), server.value('freq')]).toEqual([null, null]);
    expect(friends.relation('zed')).toBe('blocked');
    expect(JSON.parse(store.getItem(`${STORE_PREFIX}ann`)!).names).toEqual({ zed: 'Zed' });

    expect(await done(friends.block({ uid: 'zed', name: 'Zed' }))).toMatchObject({ ok: true });
    expect(writes('ann', 'blocks')).toHaveLength(1); // blocked already: no second stamp
    expect(await done(friends.unblock('zed'))).toEqual({ ok: true, text: 'Zed is no longer blocked' });
    await settle();
    expect([friends.relation('zed'), server.value('friends')]).toEqual(['none', null]); // the friendship stays over
  });

  it('who is removed or blocked is told to the challenges, once it is done', async () => {
    const [ann] = [player('ann', 'Ann'), player('zed', 'Zed'), player('cat', 'Cat')];
    for (const uid of ['zed', 'cat']) befriend(server, 'ann', uid);
    const friends = await open(ann);
    const challenges = createChallenges(ann.ctx);
    const parted = vi.spyOn(challenges, 'partWith').mockImplementation(() => {});
    server.rule = () => false;
    expect(await done(friends.remove('zed'))).toMatchObject({ ok: false });
    expect(await done(friends.block({ uid: 'cat', name: 'Cat' }))).toMatchObject({ ok: false });
    expect(parted).not.toHaveBeenCalled();
    server.rule = friendsRules(server);
    expect(await done(friends.remove('zed'))).toMatchObject({ ok: true });
    expect(await done(friends.block({ uid: 'cat', name: 'Cat' }))).toMatchObject({ ok: true });
    expect(parted.mock.calls).toEqual([['zed'], ['cat']]);
    challenges.dispose();
  });

  it('a guest may block, from a name it only knows from the chat', async () => {
    const gus = guest(server, 'gus');
    const friends = await open(gus);
    expect(await done(friends.block({ uid: 'troll', name: 'Guest-666' }))).toEqual({ ok: true, text: 'You have blocked Guest-666' });
    await settle();
    expect(friends.view.blocked.map(({ uid, name }) => `${uid} ${name}`)).toEqual(['troll Guest-666']);
  });

  it('the two switches are written and read back, each keeping the other', async () => {
    const ann = player('ann', 'Ann');
    const friends = await open(ann);
    expect(await done(friends.setFrOff(true))).toEqual({ ok: true, text: 'Nobody can send you friend requests now' });
    expect(server.value('prefs/ann')).toEqual({ frOff: true, onlyFriends: false });
    await settle();
    expect(friends.view.frOff).toBe(true);
    expect(await done(friends.setOnlyFriends(true))).toEqual({ ok: true, text: 'Only your friends can write to you now' });
    expect(server.value('prefs/ann')).toEqual({ frOff: true, onlyFriends: true });
    await settle();
    expect([friends.view.frOff, friends.view.onlyFriends]).toEqual([true, true]);
    expect(await done(friends.setFrOff(false))).toEqual({ ok: true, text: 'Players can send you friend requests again' });
    expect(server.value('prefs/ann')).toEqual({ frOff: false, onlyFriends: true });
    await settle();
    expect(await done(friends.setOnlyFriends(false))).toEqual({ ok: true, text: 'Every player can write to you again' });
    expect(server.value('prefs/ann')).toEqual({ frOff: false, onlyFriends: false });
  });

  it('hostile names never reach a sentence, and the device\'s memory is checked before it is used', async () => {
    const ann = player('ann', 'Ann');
    const store = memoryStore({
      [`${STORE_PREFIX}ann`]: JSON.stringify({ sent: { evil: { n: HOSTILE, at: server.now() }, 'bad/uid': { n: 'x', at: 1 } }, names: { evil: HOSTILE, x: 5 } }),
    });
    const friends = await open(ann, store);
    expect(friends.view.sent.map(({ uid, name }) => `${uid} ${name}`)).toEqual([`evil ${HOSTILE}`]); // the screen shows it as text
    expect(await done(friends.block({ uid: 'evil', name: HOSTILE }))).toEqual({ ok: true, text: 'You have blocked this player' });
    expect(await done(friends.remove('evil'))).toEqual({ ok: true, text: 'This player is no longer your friend' });
    expect(createFriends(ann.ctx, { store: memoryStore({ [`${STORE_PREFIX}ann`]: '{not json' }) }).view.sent).toEqual([]);
  });
});

describe('who is online', () => {
  const statuses: FriendStatuses[] = [];
  afterEach(() => {
    for (const one of statuses.splice(0)) one.dispose();
  });

  async function withFriends(): Promise<{ readonly page: FakePage; readonly friends: PageFriends }> {
    const page = player('ann', 'Ann');
    for (const uid of ['bob', 'cat', 'dan']) {
      player(uid, uid.toUpperCase());
      befriend(server, 'ann', uid);
    }
    return { page, friends: await open(page) };
  }

  it('in the lobby: from its list, without reading a single row', async () => {
    const { page, friends } = await withFriends();
    const one = new FriendStatuses(page.ctx, friends, 'list');
    statuses.push(one);
    one.setOnline(snapshotOf([user('bob', 'BOB', 'queue'), user('cat', 'CAT', null), user('xyz', 'X')]));
    await settle(LIST_WAIT_MS * 2);
    const texts = ['bob', 'cat', 'dan'].map((uid) => statusText(one.statusOf(uid), server.now()));
    expect(texts).toEqual(['Searching', 'Online', 'Offline']);
    expect(page.log.some((entry) => entry.startsWith('listen presence/'))).toBe(false);
    expect(one.following).toEqual([]);
  });

  it('a full list tells nothing about those it leaves out: their rows are read, and only theirs', async () => {
    const { page, friends } = await withFriends();
    server.put({ 'presence/cat': { on: true, at: 5, n: 'CAT', st: 'match' }, 'presence/dan': { on: false, at: NOON - 3_600_000, n: 'DAN' } });
    const one = new FriendStatuses(page.ctx, friends, 'list');
    statuses.push(one);
    one.setOnline(snapshotOf([user('bob', 'BOB', 'willow')], { capped: true, limit: 1 }));
    await settle();
    expect(one.following.toSorted()).toEqual(['cat', 'dan']);
    expect(['bob', 'cat', 'dan'].map((uid) => statusText(one.statusOf(uid), server.now()))).toEqual(
      ['Playing Willow', 'In a match', `Offline since ${timeText(NOON - 3_600_000, server.now())}`]);
    one.setOnline(snapshotOf([user('bob', 'BOB'), user('cat', 'CAT')]));
    await settle();
    expect(one.following).toEqual([]);
    expect(page.listening('presence/cat')).toBe(0);
  });

  it('without a list for a while, also one that has failed, every friend\'s row is read until there is one; #/friends reads them at once', async () => {
    const { page, friends } = await withFriends();
    const lobby = new FriendStatuses(page.ctx, friends, 'list');
    statuses.push(lobby);
    for (const again of [false, true]) {
      if (again) lobby.setOnline(null);
      await settle(LIST_WAIT_MS - 500);
      expect([again, lobby.following]).toEqual([again, []]);
      expect(statusText(lobby.statusOf('bob'), server.now())).toBe('');
      await settle(1_000);
      expect(lobby.following.toSorted()).toEqual(['bob', 'cat', 'dan']);
      if (again) break;
      lobby.setOnline(snapshotOf([user('cat', 'CAT', 'queue')]));
      expect([lobby.following, ...['bob', 'cat'].map((uid) => statusText(lobby.statusOf(uid), server.now()))]).toEqual([[], 'Offline', 'Searching']);
    }
    lobby.dispose();
    expect(page.listening('presence/bob')).toBe(0);

    const screen = new FriendStatuses(page.ctx, friends, 'rows');
    statuses.push(screen);
    await settle();
    expect(screen.following.toSorted()).toEqual(['bob', 'cat', 'dan']);
    server.put({ 'presence/bob': { on: true, at: 9, n: 'BOB', st: 'lobby' } });
    await settle();
    expect(statusText(screen.statusOf('bob'), server.now())).toBe('Online');
    server.put({ 'friends/ann/bob': null, 'friends/bob/ann': null });
    await settle();
    expect(screen.following.toSorted()).toEqual(['cat', 'dan']);
  });

  it('reads a row as the rules keep it, and anything else as offline', () => {
    expect([
      statusOfRow({ on: true, at: 1, n: 'X', st: 'lobby' }), statusOfRow({ on: true, at: 1, n: 'X', st: 'dancing' }),
      statusOfRow({ on: false, at: 7, n: 'X', st: 'match' }), statusOfRow(null), statusOfRow('on'),
    ]).toEqual([
      { activity: 'online', since: null }, { activity: 'online', since: null },
      { activity: 'offline', since: 7 }, { activity: 'offline', since: null }, { activity: 'offline', since: null },
    ]);
  });

  it('says the year of a friend who has not been here since last year', () => {
    const since = Date.UTC(2025, 11, 20, 12);
    expect(statusText(statusOfRow({ on: false, at: since, n: 'X' }), NOON)).toContain('2025');
    expect(statusText(statusOfRow({ on: false, at: NOON - 3 * DAY_MS, n: 'X' }), NOON)).not.toContain('2026');
  });
});
