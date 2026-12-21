// dm.ts, private messages without a screen: what a thread reads and when, sending in its races and
// refusals, and the unread marks this device keeps. On the fake database of chat-fakes.ts with the
// rules of friends-fakes.ts; the real rules are in friends.emulator.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { accountOf } from '../../src/net/account';
import { utcDay } from '../../src/net/contract';
import { DM_LIST_WINDOW, DM_WINDOW, DmHeads, DmThread, READ_STORE_PREFIX } from '../../src/net/dm';
import { createFriends, type PageFriends } from '../../src/net/friends';
import { timeText, type ActResult } from '../../src/net/rate';
import { RINGS, SANCTION_FOREVER, TEST_RINGS, type Rings } from '../../src/net/social-contract';
import { memoryStore } from '../../src/net/store';
import { FakeServer, chatConfig, guest, poster, settle, type Asked, type FakePage } from './chat-fakes';
import { befriend, friendsRules } from './friends-fakes';

const NOON = Date.UTC(2026, 11, 17, 12, 0);
const THREAD = 'dm/ann/bob';
const WINDOW = `${THREAD}/m?orderByChild=s&limitToLast=${DM_WINDOW}`;

let server: FakeServer;
let ends: Array<() => void> = [];

function message(s: number, by = 'bob', t = `m${s}`) {
  return { s, by, t, at: NOON - 600_000 + s };
}
/** The thread of ann and bob with the messages `from` to `to`, as a ring of `size` holds them, and its head. */
function filled(from: number, to: number, size = RINGS.dm): Record<string, unknown> {
  const rows = Array.from({ length: to - from + 1 }, (_, i) => message(from + i));
  return { [`${THREAD}/m`]: Object.fromEntries(rows.map((row) => [`k${row.s % size}`, row])), [`${THREAD}/h`]: { s: to, by: 'bob', at: NOON - 600_000 + to } };
}
/** Bob writes from a page that isn't in the test. */
function writes(s: number, t = `m${s}`, by = 'bob'): void {
  server.put({ [`${THREAD}/m/k${s % RINGS.dm}`]: { ...message(s, by, t), at: server.now() }, [`${THREAD}/h`]: { s, by, at: server.now() } });
}

/** Ann and Bob, friends; the page is Ann's. */
function friendsPair(): FakePage {
  const ann = poster(server, 'ann', 'Ann');
  poster(server, 'bob', 'Bob');
  befriend(server, 'ann', 'bob');
  return ann;
}
function friendsOf(page: FakePage): PageFriends {
  const friends = createFriends(page.ctx, { store: memoryStore() });
  ends.push(friends.hold());
  return friends;
}
/** A thread that somebody looks at, with everything there. */
async function looking(page: FakePage, friend = 'bob', rings?: Rings): Promise<DmThread> {
  const thread = new DmThread(page.ctx, friend, friendsOf(page), rings);
  ends.push(() => thread.dispose());
  thread.follow(true);
  await settle(1_000);
  return thread;
}
const numbers = (thread: DmThread) => thread.view.messages.map(({ s }) => s);
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
async function done(asked: Promise<ActResult>, ms = 3_000): Promise<ActResult> {
  let result: ActResult | undefined;
  void asked.then((value) => { result = value; });
  await settle(ms);
  if (!result) throw new Error('the message has not ended');
  return result;
}
const isDm = ({ updates }: Pick<Asked, 'updates'>) => Object.keys(updates).some((path) => path.startsWith('dm/'));
const dmWrites = (uid = 'ann') => server.asked.filter((asked) => asked.uid === uid && isDm(asked)).map(({ ok }) => ok);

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
  for (const end of ends.splice(0)) end();
  for (const page of server.pages) accountOf(page.ctx).stop();
  expect(console.error).not.toHaveBeenCalled();
  expect(console.warn).not.toHaveBeenCalled();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('reading', () => {
  it('shows the newest messages in the order of their numbers, across the end of the ring', async () => {
    server.put(filled(41, 140));
    const page = friendsPair();
    const thread = await looking(page);
    expect(page.log).toContain(`listen ${WINDOW}`);
    expect(numbers(thread)).toEqual(range(111, 140));
    expect(thread.view).toMatchObject({ reading: 'open', older: 'some', missing: null, maxLen: 500, sending: null });
  });

  it('downloads nothing before somebody looks, nor after', async () => {
    server.put(filled(1, 3));
    const page = friendsPair();
    const thread = new DmThread(page.ctx, 'bob', friendsOf(page));
    ends.push(() => thread.dispose());
    await settle(1_000);
    expect([page.listening(`${THREAD}/m`), thread.view.reading]).toEqual([0, 'loading']);
    thread.follow(true);
    await settle();
    expect([page.listening(`${THREAD}/m`), numbers(thread)]).toEqual([1, [1, 2, 3]]);
    thread.follow(false);
    expect(page.listening(`${THREAD}/m`)).toBe(0);
  });

  it('a new message joins, and what it pushes out of the window stays', async () => {
    server.put(filled(1, DM_WINDOW));
    const thread = await looking(friendsPair());
    expect(thread.view.older).toBe('none'); // it begins with the first message
    writes(DM_WINDOW + 1);
    await settle();
    expect(numbers(thread)).toEqual(range(1, DM_WINDOW + 1));
    expect(thread.view.older).toBe('none');
  });

  it('loads 30 older ones at a time, until there are none', async () => {
    server.put(filled(1, 75));
    const page = friendsPair();
    const thread = await looking(page);
    expect(numbers(thread)).toEqual(range(46, 75));
    void thread.loadMore();
    expect(thread.view.older).toBe('loading');
    await settle();
    expect(page.log).toContain(`get ${THREAD}/m?orderByChild=s&endAt=45&limitToLast=30`);
    expect([numbers(thread), thread.view.older]).toEqual([range(16, 75), 'some']);
    void thread.loadMore();
    await settle();
    expect([numbers(thread), thread.view.older]).toEqual([range(1, 75), 'none']);
  });

  it('after the ring has gone round, its oldest message is the end', async () => {
    server.put(filled(51, 150));
    const thread = await looking(friendsPair());
    for (let i = 0; i < 3; i++) {
      expect(thread.view.older).toBe('some');
      void thread.loadMore();
      await settle();
    }
    expect([numbers(thread), thread.view.older]).toEqual([range(51, 150), 'none']);
  });

  it('says when the messages or older ones can\'t be loaded, and can try again', async () => {
    server.put(filled(1, 40));
    server.mayRead = (path) => path !== `${THREAD}/m`;
    const page = friendsPair();
    const thread = await looking(page);
    expect(thread.view.reading).toBe('loading'); // a fresh sign-in may still be on its way
    await settle(20_000);
    expect([thread.view.reading, page.log.filter((entry) => entry === `listen ${WINDOW}`).length]).toEqual(['failed', 4]);
    server.mayRead = () => true;
    thread.retry();
    await settle();
    expect([thread.view.reading, numbers(thread)]).toEqual(['open', range(11, 40)]);
    page.failReads.set(`${THREAD}/m`, new Error('Permission denied'));
    void thread.loadMore();
    await settle();
    expect(thread.view.older).toBe('failed');
    void thread.loadMore();
    await settle();
    expect([numbers(thread), thread.view.older]).toEqual([range(1, 40), 'none']);
    expect(console.warn).toHaveBeenCalledTimes(2);
    vi.mocked(console.warn).mockClear();
  });

  it('begins again after a break: what was loaded before goes', async () => {
    server.put(filled(1, 75));
    const thread = await looking(friendsPair());
    void thread.loadMore();
    await settle();
    expect(numbers(thread)).toEqual(range(16, 75));
    thread.follow(false);
    thread.follow(true);
    await settle();
    expect(numbers(thread)).toEqual(range(46, 75));
  });

  it('stops for good when it is disposed, and lets go of the friends', async () => {
    server.put(filled(1, 3));
    const page = friendsPair();
    const friends = createFriends(page.ctx, { store: memoryStore() });
    const thread = new DmThread(page.ctx, 'bob', friends);
    thread.follow(true);
    await settle(1_000);
    expect(page.listening('friends/ann')).toBe(1);
    thread.dispose();
    await settle(10_000);
    expect([page.listening(`${THREAD}/m`), page.listening('friends/ann')]).toEqual([0, 0]);
    expect(() => new DmThread(page.ctx, 'ann', friends)).toThrow();
  });
});

describe('sending', () => {
  it('one update holds the head, the slot and the stamp; the message shows once, when the server has it', async () => {
    const thread = await looking(friendsPair());
    const seen: string[] = [];
    thread.subscribe(() => seen.push(`${thread.view.messages.length}${thread.view.sending ? ' sending' : ''}`));
    expect(await done(thread.send('hello'))).toEqual({ ok: true });
    const [asked] = server.asked.filter(isDm);
    expect(Object.keys(asked.updates).sort()).toEqual([`${THREAD}/h`, `${THREAD}/m/k1`, 'rate/ann/dm']);
    expect(server.value(`${THREAD}/m/k1`)).toEqual({ s: 1, by: 'ann', t: 'hello', at: expect.any(Number) });
    expect(server.value('rate/ann/dm')).toMatchObject({ n: 1, x: 'bob' });
    expect(thread.view.messages.map(({ s, by, t }) => `${s} ${by} ${t}`)).toEqual(['1 ann hello']);
    expect(new Set(seen)).toEqual(new Set(['0 sending', '1']));
  });

  it('one thread for the two, in the order of their ids as strings', async () => {
    const zed = poster(server, 'Zed', 'Zed');
    poster(server, 'ann', 'Ann');
    befriend(server, 'Zed', 'ann');
    const thread = await looking(zed, 'ann');
    expect(await done(thread.send('hi'))).toEqual({ ok: true });
    expect(server.value('dm/Zed/ann/h')).toMatchObject({ s: 1, by: 'Zed' });
    expect(server.value('rate/Zed/dm')).toMatchObject({ x: 'ann' });
  });

  it('the friend takes the number first: the first try is refused, the next goes out with the next one', async () => {
    const rules = server.rule;
    let raced = false;
    server.rule = (asked) => {
      if (raced || asked.uid !== 'ann' || !isDm(asked)) return rules(asked);
      raced = true;
      writes(1, 'faster');
      return false;
    };
    const thread = await looking(friendsPair());
    expect(await done(thread.send('mine'))).toEqual({ ok: true });
    expect(dmWrites()).toEqual([false, true]);
    expect(thread.view.messages.map(({ s, by, t }) => `${s} ${by} ${t}`)).toEqual(['1 bob faster', '2 ann mine']);
  });

  it('both write at once: both messages are there, each once, for both', async () => {
    const ann = friendsPair();
    const bob = server.pages.find(({ uid }) => uid === 'bob')!;
    const threads = [await looking(ann), await looking(bob, 'ann')];
    const sent = threads.map((thread, i) => thread.send(`from ${i}`));
    expect(await Promise.all(sent.map((asked) => done(asked)))).toEqual([{ ok: true }, { ok: true }]);
    for (const thread of threads) {
      expect(thread.view.messages.map(({ by, t }) => `${by} ${t}`).sort()).toEqual(['ann from 0', 'bob from 1']);
      expect(numbers(thread)).toEqual([1, 2]);
    }
  });

  it('the ring\'s slots are used again', async () => {
    server.rule = friendsRules(server, TEST_RINGS);
    const thread = await looking(friendsPair(), 'bob', TEST_RINGS);
    for (let i = 1; i <= 5; i++) {
      expect(await done(thread.send(`n${i}`), 1_500)).toEqual({ ok: true });
    }
    expect(server.value(`${THREAD}/m/k1`)).toMatchObject({ s: 5, t: 'n5' });
    expect(numbers(thread)).toEqual([2, 3, 4, 5]);
    expect(thread.view.older).toBe('none');
  });

  it('text goes as it was typed and comes back the same: showing it safely is the screen\'s job', async () => {
    const thread = await looking(friendsPair());
    const hostile = '<img src=x onerror=alert(1)> & "quotes" \'n\' 𝕏';
    expect(await done(thread.send(hostile))).toEqual({ ok: true });
    expect(thread.view.messages.at(-1)?.t).toBe(hostile);
  });

  it.each<[string, () => FakePage, string, string]>([
    ['a guest', () => guest(server, 'ann'), 'account', 'Create an account to write messages'],
    ['an account that hasn\'t verified its email', () => {
      const page = friendsPair();
      page.world.user!.token.verified = page.world.user!.emailVerified = false;
      return page;
    }, 'verify', 'Verify your email to write messages'],
    ['a muted player', () => {
      server.put({ 'mod/s/ann': { mu: SANCTION_FOREVER, why: 'spam', at: 1, log: 'x' } });
      return friendsPair();
    }, 'mute', "You're muted permanently (spam)"],
    ['anybody while messages are switched off', () => {
      server.put({ 'config/flags/dm': false });
      return friendsPair();
    }, 'closed', 'Private messages are closed right now'],
    ['a player who writes only to friends, to one who is none', () => {
      poster(server, 'bob', 'Bob');
      server.put({ 'prefs/ann': { frOff: false, onlyFriends: true } });
      return poster(server, 'ann', 'Ann');
    }, 'closed', 'You write only to friends now. Change it in your profile'],
    ['a player who has blocked the other one', () => {
      poster(server, 'bob', 'Bob');
      server.put({ 'blocks/ann/bob': { at: 1 } });
      return poster(server, 'ann', 'Ann');
    }, 'closed', 'Unblock this player to write to them'],
    ['a player who writes to somebody without an account', () => {
      guest(server, 'bob');
      return poster(server, 'ann', 'Ann');
    }, 'closed', "This player can't get messages"],
  ])('%s hears why it can\'t', async (_who, makePage, what, text) => {
    const thread = await looking(makePage());
    expect(thread.view.missing).toMatchObject({ what, text });
    expect(await done(thread.send('hello'))).toEqual({ ok: false, why: 'gate', text });
    expect(server.asked.filter(isDm)).toEqual([]);
  });

  it('a block in the middle: what was on its way says "Couldn\'t send", and nothing says who blocked whom', async () => {
    const rules = server.rule;
    server.rule = (asked) => {
      if (asked.uid === 'ann' && isDm(asked) && server.value('blocks/bob/ann') === null) {
        // Bob's block (blockUpdate) gets there first.
        server.put({ 'blocks/bob/ann': { at: server.now() }, 'friends/ann/bob': null, 'friends/bob/ann': null });
      }
      return server.value('blocks/bob/ann') !== null && isDm(asked) ? false : rules(asked);
    };
    server.put(filled(1, 2));
    const thread = await looking(friendsPair());
    expect(await done(thread.send('still there?'))).toEqual({ ok: false, why: 'refused', text: "Couldn't send" });
    await settle();
    // No longer friends, she may try as with anybody, and hears the same.
    expect(thread.view.missing).toBeNull();
    expect(await done(thread.send('hello?'))).toEqual({ ok: false, why: 'refused', text: "Couldn't send" });
    expect(numbers(thread)).toEqual([1, 2]); // still readable
    expect(JSON.stringify(thread.view)).not.toMatch(/block/i);
  });

  it('a friendship that ends: the thread goes on as a chat of the two lists', async () => {
    server.put(filled(1, 2));
    const thread = await looking(friendsPair());
    server.put({ 'friends/ann/bob': null, 'friends/bob/ann': null });
    await settle();
    expect(thread.view).toMatchObject({ reading: 'open', missing: null });
    expect(await done(thread.send('still friends?'))).toEqual({ ok: true });
    expect(numbers(thread)).toEqual([1, 2, 3]);
    expect([server.value('dml/ann/bob'), server.value('dml/bob/ann')]).toMatchObject([{ s: 3, by: 'ann', n: 'Bob' }, { s: 3, by: 'ann', n: 'Ann' }]);
    expect(server.value('rate/ann/dmn')).toMatchObject({ n: 1, x: 'bob' });
  });

  it('a player who is no friend: the first message is a new chat, the answer is none', async () => {
    const ann = poster(server, 'ann', 'Ann');
    const bob = poster(server, 'bob', 'Bob');
    const mine = await looking(ann);
    expect(mine.view.missing).toBeNull();
    expect(await done(mine.send('good game!'))).toEqual({ ok: true });
    expect(server.value('rate/ann/dmn')).toMatchObject({ n: 1, x: 'bob' });
    const theirs = await looking(bob, 'ann');
    expect(theirs.view.messages.map(({ t }) => t)).toEqual(['good game!']);
    expect(await done(theirs.send('thanks'))).toEqual({ ok: true });
    expect(server.value('rate/bob/dmn')).toBeNull();
    expect(server.value('dml/ann/bob')).toMatchObject({ s: 2, by: 'bob', n: 'Bob' });
    await settle();
    expect(mine.view.messages.map(({ t }) => t)).toEqual(['good game!', 'thanks']);
  });

  it('today\'s new chats used up: says so before a new one, while the chats of the list go on', async () => {
    const ann = poster(server, 'ann', 'Ann');
    poster(server, 'bob', 'Bob');
    const catPage = poster(server, 'cat', 'Cat');
    server.put({ 'rate/ann/dmn': { at: server.now() - 60_000, d: utcDay(NOON), n: 3, x: 'dan' } });
    const fresh = await looking(ann);
    const text = `You've used up today's new chats (3). More from ${timeText(Date.UTC(2026, 11, 18), server.now())}`;
    expect(fresh.view.missing).toEqual({ what: 'limit', text, route: null });
    expect(await done(fresh.send('hi'))).toEqual({ ok: false, why: 'gate', text });
    // Cat wrote first: her chat is in Ann's list, and Ann answers.
    const cat = await looking(catPage, 'ann');
    expect(await done(cat.send('hello Ann'))).toEqual({ ok: true });
    const listed = await looking(ann, 'cat');
    expect(listed.view.missing).toBeNull();
    expect(await done(listed.send('hello Cat'))).toEqual({ ok: true });
  });

  it('says when today\'s are used up, and takes it back when the day is over', async () => {
    vi.setSystemTime(Date.UTC(2026, 11, 17, 23, 59));
    server.put({ 'rate/ann/dm': { at: server.now() - 60_000, d: utcDay(NOON), n: 5, x: 'bob' } });
    const thread = await looking(friendsPair());
    const midnight = timeText(Date.UTC(2026, 11, 18), server.now());
    const text = `You've used up today's private messages (5). More from ${midnight}`;
    expect(thread.view.missing).toEqual({ what: 'limit', text, route: null });
    expect(await done(thread.send('one more'))).toEqual({ ok: false, why: 'gate', text });
    await settle(75_000);
    expect(thread.view.missing).toBeNull();
    expect(await done(thread.send('one more'))).toEqual({ ok: true });
  });

  it('without a connection nothing goes out', async () => {
    const page = friendsPair();
    const thread = await looking(page);
    page.setConnected(false);
    expect(await done(thread.send('hello'))).toEqual({ ok: false, why: 'offline', text: 'No connection. Try again when it is back' });
    expect(server.asked.filter(isDm)).toEqual([]);
  });

  it('an answer lost with the connection: the message is there once, and it counts as sent', async () => {
    const page = friendsPair();
    const thread = await looking(page);
    page.loseAnswers = 1;
    const sent = thread.send('once');
    await settle(500);
    page.setConnected(true);
    expect(await done(sent)).toEqual({ ok: true });
    expect(dmWrites()).toEqual([true, false]);
    expect(thread.view.messages.map(({ s, t }) => `${s} ${t}`)).toEqual(['1 once']);
  });

  it('one at a time; a message that waits for its gap can be called off', async () => {
    const thread = await looking(friendsPair());
    expect(await done(thread.send('first'), 200)).toEqual({ ok: true });
    const waiting = thread.send('second');
    await settle(100);
    expect(thread.view.sending).toEqual({ text: 'second', wait: { until: expect.any(Number), everybody: false } });
    expect(await done(thread.send('third'), 0)).toEqual({ ok: false, why: 'cancelled', text: '' });
    thread.cancel();
    expect(await done(waiting, 100)).toEqual({ ok: false, why: 'cancelled', text: '' });
    expect(thread.view.sending).toBeNull();
    expect(numbers(thread)).toEqual([1]);
  });
});

describe('unread', () => {
  function heads(page: FakePage, store = memoryStore()): DmHeads {
    const heads = new DmHeads(page.ctx, friendsOf(page), store);
    ends.push(() => heads.dispose());
    return heads;
  }

  it('counts the friend\'s messages after the last one read on this device', async () => {
    const ann = friendsPair();
    poster(server, 'cat', 'Cat');
    befriend(server, 'ann', 'cat');
    server.put({ ...filled(1, 3), 'dm/ann/cat/h': { s: 2, by: 'ann', at: 1 } });
    const store = memoryStore();
    const unread = heads(ann, store);
    await settle(1_000);
    expect([unread.unread('bob'), unread.unread('cat'), unread.total()]).toEqual([3, 0, 3]);
    unread.markRead('bob', 3);
    expect([unread.unread('bob'), unread.total()]).toEqual([0, 0]);
    expect(JSON.parse(store.getItem(`${READ_STORE_PREFIX}ann`)!)).toEqual({ cat: 2, bob: 3 });
    writes(4);
    writes(5);
    await settle();
    expect(unread.unread('bob')).toBe(2);
  });

  it('whoever wrote last has read what came before', async () => {
    const ann = friendsPair();
    server.put(filled(1, 3));
    const unread = heads(ann);
    await settle(1_000);
    writes(4, 'from my phone', 'ann');
    await settle();
    writes(5);
    await settle();
    expect(unread.unread('bob')).toBe(1);
  });

  it('marks stay on the device, for the next page; broken ones are left alone', async () => {
    const ann = friendsPair();
    server.put(filled(1, 9));
    const store = memoryStore({ [`${READ_STORE_PREFIX}ann`]: JSON.stringify({ bob: 7, 'not a uid': 1, cat: 'x' }) });
    const unread = heads(ann, store);
    await settle(1_000);
    expect(unread.unread('bob')).toBe(2);
    unread.markRead('bob', 5); // never backwards
    expect(unread.unread('bob')).toBe(2);
    const broken = heads(ann, memoryStore({ [`${READ_STORE_PREFIX}ann`]: '{' }));
    await settle();
    expect(broken.unread('bob')).toBe(9);
  });

  it('counts the chats with players who are no friends from the list, without friends and blocked players', async () => {
    const ann = poster(server, 'ann', 'Ann');
    poster(server, 'bob', 'Bob');
    server.put({
      'dml/ann/bob': { s: 3, by: 'bob', n: 'Bob', at: NOON - 1_000 },
      'dml/ann/cat': { s: 2, by: 'ann', n: 'Cat', at: NOON - 2_000 },
      'dml/ann/dan': { s: 5, by: 'dan', n: 'Dan', at: NOON - 500 },
      'blocks/ann/dan': { at: 1 },
    });
    const unread = heads(ann);
    await settle(1_000);
    expect(ann.listening('dml/ann')).toBe(1);
    expect(ann.log).toContain(`listen dml/ann?orderByChild=at&limitToLast=${DM_LIST_WINDOW}`);
    expect(unread.chats().map(({ uid, n }) => [uid, n])).toEqual([['bob', 'Bob'], ['cat', 'Cat']]);
    expect([unread.unread('bob'), unread.unread('cat'), unread.unread('dan'), unread.total()]).toEqual([3, 0, 0, 3]);
    unread.markRead('bob', 3);
    expect(unread.total()).toBe(0);
    // Bob writes again; then the two become friends, and his thread counts by its head, once.
    server.put({ 'dml/ann/bob': { s: 4, by: 'bob', n: 'Bob', at: NOON }, 'dm/ann/bob/h': { s: 4, by: 'bob', at: NOON } });
    await settle();
    expect(unread.total()).toBe(1);
    befriend(server, 'ann', 'bob');
    await settle();
    expect([unread.chats().map(({ uid }) => uid), unread.unread('bob'), unread.total()]).toEqual([['cat'], 1, 1]);
  });

  it('a guest has no list to follow', async () => {
    const page = guest(server, 'gus');
    heads(page);
    await settle(1_000);
    expect(page.listening('dml/gus')).toBe(0);
  });

  it('follows one head per friend, only while they are friends', async () => {
    const ann = friendsPair();
    const unread = heads(ann);
    await settle(1_000);
    expect(ann.listening(`${THREAD}/h`)).toBe(1);
    server.put({ 'friends/ann/bob': null, 'friends/bob/ann': null });
    await settle();
    expect(ann.listening(`${THREAD}/h`)).toBe(0);
    befriend(server, 'ann', 'bob');
    await settle();
    expect(ann.listening(`${THREAD}/h`)).toBe(1);
    unread.dispose();
    expect(ann.listening(`${THREAD}/h`)).toBe(0);
  });
});
