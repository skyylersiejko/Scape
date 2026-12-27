// chat.ts, the lobby chat without a screen: what is read and when, what happens to it while the
// page listens, and posting. On the fake database of chat-fakes.ts; the gaps, races and refusals
// themselves are in rate.test.ts, the real rules in chat.emulator.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { accountOf } from '../../src/net/account';
import { LOBBY_WINDOW, LobbyChat } from '../../src/net/chat';
import { utcDay } from '../../src/net/contract';
import { timeText, type ActResult } from '../../src/net/rate';
import { LOBBY_HEAD_SEED, SANCTION_FOREVER } from '../../src/net/social-contract';
import { FakeServer, chatConfig, chatReads, chatRules, guest, poster, settle, type FakePage } from './chat-fakes';

const NOON = Date.UTC(2026, 11, 17, 12, 0);
const WINDOW = `chat/g/m?orderByChild=s&limitToLast=${LOBBY_WINDOW}`;

let server: FakeServer;
let chats: LobbyChat[] = [];

function message(s: number, by = 'eve', t = `m${s}`) {
  return { s, by, n: by, t, at: NOON - 60_000 + s };
}
/** The lobby with the messages `from` to `to`, as its ring holds them, and its head. */
function filled(from: number, to: number): Record<string, unknown> {
  const rows = Array.from({ length: to - from + 1 }, (_, i) => message(from + i));
  return {
    'chat/g/m': Object.fromEntries(rows.map((row) => [`k${row.s % 500}`, row])),
    'chat/g/h': { s: to, at: NOON - 60_000 + to, d: utcDay(NOON), dn: to },
  };
}
/** Somebody who isn't on a page of the test posts. */
function posts(s: number, by = 'eve'): void {
  server.put({ [`chat/g/m/k${s % 500}`]: message(s, by), 'chat/g/h': { s, at: server.now(), d: utcDay(server.now()), dn: s } });
}

function open(page: FakePage): LobbyChat {
  const chat = new LobbyChat(page.ctx);
  chats.push(chat);
  return chat;
}
/** A chat that somebody looks at, with everything there. */
async function looking(page: FakePage): Promise<LobbyChat> {
  const chat = open(page);
  chat.follow(true);
  await settle();
  return chat;
}
const numbers = (chat: LobbyChat) => chat.view.messages.map(({ s }) => s);
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
async function done(asked: Promise<ActResult>, ms = 2_000): Promise<ActResult> {
  let result: ActResult | undefined;
  void asked.then((value) => { result = value; });
  await settle(ms);
  if (!result) throw new Error('the post has not ended');
  return result;
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOON });
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
  vi.spyOn(console, 'error');
  vi.spyOn(console, 'warn');
  server = new FakeServer();
  server.put({ ...chatConfig(), 'chat/g/h': LOBBY_HEAD_SEED });
  server.rule = chatRules();
  server.mayRead = chatReads(server);
});
afterEach(() => {
  for (const chat of chats.splice(0)) chat.dispose();
  for (const page of server.pages) accountOf(page.ctx).stop();
  expect(console.error).not.toHaveBeenCalled();
  expect(console.warn).not.toHaveBeenCalled();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('reading', () => {
  it('shows the newest messages in the order of their numbers, across the end of the ring', async () => {
    server.put(filled(485, 510)); // 500 sits in k0, 510 in k10
    const chat = await looking(guest(server, 'ann'));
    expect(chat.view.reading).toBe('open');
    expect(numbers(chat)).toEqual(range(491, 510));
    expect(chat.view.messages[0]).toEqual(message(491));
  });

  it('downloads nothing before somebody looks, nor after', async () => {
    server.put(filled(1, 5));
    const page = guest(server, 'ann');
    const chat = open(page);
    await settle();
    expect(page.log.join('\n')).not.toContain('chat/g');
    expect(chat.view.reading).toBe('loading');

    chat.follow(true);
    await settle();
    expect(numbers(chat)).toEqual(range(1, 5));
    chat.follow(false);
    expect(page.listening('chat/g/m')).toBe(0);
    posts(6);
    await settle();
    expect(numbers(chat)).toEqual(range(1, 5)); // still on the screen

    chat.follow(true);
    await settle();
    expect(numbers(chat)).toEqual(range(1, 6));
    expect(page.log.filter((entry) => entry === `listen ${WINDOW}`)).toHaveLength(2);
  });

  it('a new message joins, and what it pushes out of the window stays', async () => {
    server.put(filled(1, 30));
    const chat = await looking(guest(server, 'ann'));
    posts(31);
    await settle();
    expect(numbers(chat)).toEqual(range(11, 31));
  });

  it('a deleted message goes, and the older one that takes its place shows once', async () => {
    server.put(filled(1, 30));
    const chat = await looking(guest(server, 'ann'));
    posts(31);
    await settle();
    server.put({ 'chat/g/m/k20': null });
    await settle();
    expect(numbers(chat)).toEqual(range(11, 31).filter((s) => s !== 20));
    server.put({ 'chat/g/m/k11': null }); // in the window since then
    await settle();
    expect(numbers(chat)).toEqual(range(10, 31).filter((s) => s !== 20 && s !== 11));
  });

  it('loads older ones on request, until there are none', async () => {
    server.put(filled(101, 150)); // the ring has overwritten the ones before
    const page = guest(server, 'ann');
    const chat = await looking(page);
    expect(chat.view.older).toBe('some');
    const first = chat.loadMore();
    expect(chat.view.older).toBe('loading');
    await settle();
    await first;
    expect(numbers(chat)).toEqual(range(111, 150));
    expect(page.log.at(-1)).toBe('get chat/g/m?orderByChild=s&endAt=130&limitToLast=20');
    void chat.loadMore();
    await settle();
    expect(numbers(chat)).toEqual(range(101, 150));
    expect(chat.view.older).toBe('none');

    chat.follow(false);
    chat.follow(true);
    await settle();
    expect(chat.view.older).toBe('some'); // the list has begun again
  });

  it('shows no message twice when the window moves while older ones are loading', async () => {
    server.put(filled(1, 50));
    const chat = await looking(guest(server, 'ann'));
    void chat.loadMore();
    server.put({ 'chat/g/m/k31': null }); // number 30 comes into the window, and with the older ones too
    await settle();
    expect(numbers(chat)).toEqual(range(11, 50).filter((s) => s !== 31));
  });

  it('a list that has begun again takes no older ones from before', async () => {
    server.put(filled(1, 50));
    const chat = await looking(guest(server, 'ann'));
    void chat.loadMore();
    chat.follow(false);
    server.put(filled(60, 99));
    chat.follow(true);
    await settle();
    expect(numbers(chat)).toEqual(range(80, 99));
    expect(chat.view.older).toBe('some');
  });

  it('keeps no more than the ring does, however long somebody looks', async () => {
    server.put(filled(1, 20));
    const chat = await looking(guest(server, 'ann'));
    for (let newest = 40; newest <= 700; newest += 20) {
      server.put(filled(Math.max(1, newest - 499), newest));
      await settle(40);
    }
    expect(numbers(chat)).toEqual(range(181, 700));
  });

  it('says when older ones can\'t be loaded, and can try again', async () => {
    server.put(filled(1, 50));
    const page = guest(server, 'ann');
    const chat = await looking(page);
    vi.mocked(console.warn).mockImplementation(() => {});
    page.failReads.set('chat/g/m', new Error('Permission denied'));
    void chat.loadMore();
    await settle();
    expect(chat.view.older).toBe('failed');
    expect(console.warn).toHaveBeenCalledTimes(1);
    void chat.loadMore();
    await settle();
    expect(numbers(chat)).toEqual(range(11, 50));

    page.failReads.set('chat/g/m', new Error('Permission denied'));
    void chat.loadMore();
    await settle();
    chat.follow(false);
    chat.follow(true);
    await settle();
    expect(chat.view.older).toBe('some');
    vi.mocked(console.warn).mockClear();
  });

  it('has nothing older to offer when the window is not full, or begins with the first message', async () => {
    server.put(filled(1, LOBBY_WINDOW));
    expect((await looking(guest(server, 'ann'))).view.older).toBe('none');
    server.put({ 'chat/g/m/k1': null });
    expect((await looking(guest(server, 'cat'))).view.older).toBe('none');
    server.put({ 'chat/g/m': null });
    const empty = await looking(guest(server, 'bob'));
    expect(empty.view).toMatchObject({ reading: 'open', messages: [], older: 'none' });
  });

  it('begins again after a break: nobody knows what was deleted meanwhile', async () => {
    server.put(filled(1, 50));
    const chat = await looking(guest(server, 'ann'));
    void chat.loadMore();
    await settle();
    chat.follow(false);
    server.put({ 'chat/g/m/k15': null, 'chat/g/m/k45': null });
    chat.follow(true);
    await settle();
    expect(numbers(chat)).toEqual(range(30, 50).filter((s) => s !== 45));
  });

  it('forgets an older message that staff has deleted here', async () => {
    server.put(filled(1, 50));
    const chat = await looking(guest(server, 'ann'));
    void chat.loadMore();
    await settle();
    chat.forget(15);
    expect(numbers(chat)).toEqual(range(11, 50).filter((s) => s !== 15));
  });

  it('hides the messages of players whom this player has blocked, and only those', async () => {
    server.put({ ...filled(1, 4), 'chat/g/m/k2': message(2, 'mallory'), 'blocks/ann': { mallory: { at: 1 } } });
    const chat = await looking(guest(server, 'ann'));
    expect(numbers(chat)).toEqual([1, 3, 4]);
    server.put({ 'blocks/ann/mallory': null, 'blocks/ann/eve': { at: 2 } });
    await settle();
    expect(numbers(chat)).toEqual([2]);
  });

  it('leaves no timer behind', async () => {
    const page = guest(server, 'ann');
    accountOf(page.ctx);
    await settle();
    const before = vi.getTimerCount();
    server.mayRead = (path) => path !== 'chat/g/m'; // it will want to start again
    const chat = await looking(page);
    expect(vi.getTimerCount()).toBeGreaterThan(before);
    chat.dispose();
    expect(vi.getTimerCount()).toBe(before);
  });

  it('stops for good when it is disposed', async () => {
    const page = poster(server, 'ann', 'Ann');
    const chat = await looking(page);
    const heard = vi.fn();
    chat.subscribe(heard);
    chat.dispose();
    posts(1);
    server.put({ 'config/flags/chatRead': 'none' });
    await settle(60_000);
    expect(heard).not.toHaveBeenCalled();
    expect([page.listening('chat/g/m'), page.listening('blocks/ann'), page.listening('mod/s/ann')]).toEqual([0, 0, 0]);
  });
});

describe('the switch flags/chatRead', () => {
  it('off: the old messages go. On again: new ones arrive, though nobody told the page that its query was cut', async () => {
    server.put(filled(1, 5));
    const page = guest(server, 'ann');
    const chat = await looking(page);
    server.put({ 'config/flags/chatRead': 'none' });
    await settle();
    expect(chat.view).toMatchObject({ reading: 'closed', messages: [], older: 'none' });
    expect(page.listening('chat/g/m')).toBe(0);
    posts(6);
    server.put({ 'config/flags/chatRead': 'all' });
    await settle();
    expect(numbers(chat)).toEqual(range(1, 6));
    posts(7);
    await settle();
    expect(numbers(chat)).toEqual(range(1, 7));
  });

  it('off and on while nobody looks: the next look works', async () => {
    server.put(filled(1, 5));
    const chat = await looking(guest(server, 'ann'));
    chat.follow(false);
    server.put({ 'config/flags/chatRead': 'none' });
    await settle();
    expect(chat.view.reading).toBe('closed');
    server.put({ 'config/flags/chatRead': 'all' });
    await settle();
    expect(chat.view.reading).toBe('loading');
    chat.follow(true);
    await settle();
    expect(numbers(chat)).toEqual(range(1, 5));
  });

  it('accounts only: an account goes on reading, a guest reads as soon as it has made an account', async () => {
    server.put(filled(1, 5));
    const [ann, gus] = [poster(server, 'ann', 'Ann'), guest(server, 'gus')];
    const chats = [await looking(ann), await looking(gus)];
    server.put({ 'config/flags/chatRead': 'accounts' });
    await settle();
    posts(6);
    await settle();
    expect(numbers(chats[0])).toEqual(range(1, 6));
    expect(chats[1].view).toMatchObject({ reading: 'accounts', messages: [], missing: { what: 'account' } });

    const { auth, sdk } = gus.client;
    await sdk.auth.linkWithCredential(auth.currentUser!, sdk.auth.EmailAuthProvider.credential('gus@test.invalid', 'not-a-real-password'));
    await settle();
    expect(numbers(chats[1])).toEqual(range(1, 6));
  });

  it('a query that starts before the server knows the new sign-in is tried again', async () => {
    server.put(filled(1, 5));
    let known = false;
    server.mayRead = (path) => path !== 'chat/g/m' || known;
    const chat = await looking(guest(server, 'ann'));
    expect(chat.view.reading).toBe('loading');
    known = true;
    await settle(1_200);
    expect(numbers(chat)).toEqual(range(1, 5));
  });

  it('gives up in the end and says so; trying again works', async () => {
    server.put(filled(1, 5));
    server.mayRead = (path) => path !== 'chat/g/m';
    vi.mocked(console.warn).mockImplementation(() => {});
    const page = guest(server, 'ann');
    const chat = await looking(page);
    await settle(60_000);
    expect(chat.view.reading).toBe('failed');
    server.put({ 'config/limits/chatMs': 1 }); // nothing that would change the answer
    await settle(60_000);
    expect(page.log.filter((entry) => entry === `listen ${WINDOW}`)).toHaveLength(4);
    expect(console.warn).toHaveBeenCalledTimes(1);
    vi.mocked(console.warn).mockClear();
    server.mayRead = () => true;
    chat.retry();
    await settle();
    expect(numbers(chat)).toEqual(range(1, 5));
  });
});

it('a query that was refused now and then goes on for ever, as long as it works in between', async () => {
  server.put(filled(1, 5));
  const chat = open(guest(server, 'ann'));
  for (let i = 0; i < 6; i++) {
    server.mayRead = (path) => path !== 'chat/g/m';
    chat.follow(true);
    await settle();
    server.mayRead = () => true;
    await settle(1_200);
    expect(chat.view.reading).toBe('open');
    chat.follow(false);
  }
});

describe('posting', () => {
  it('an account posts under its username; the message shows once, when the server has it', async () => {
    const page = poster(server, 'ann', 'Ann');
    const chat = await looking(page);
    expect(chat.view).toMatchObject({ missing: null, maxLen: 280, sending: null });
    const seen: string[] = [];
    chat.subscribe(() => seen.push(`${chat.view.messages.length}${chat.view.sending ? ' sending' : ''}`));
    expect(await done(chat.post('hello'))).toEqual({ ok: true });
    expect(server.value('chat/g/m/k1')).toEqual({ s: 1, by: 'ann', n: 'Ann', t: 'hello', at: expect.any(Number) });
    expect(numbers(chat)).toEqual([1]);
    expect(new Set(seen)).toEqual(new Set(['0 sending', '1']));
  });

  it('two accounts post at once: both messages are there, each once, for both', async () => {
    const [ann, bob] = [poster(server, 'ann', 'Ann'), poster(server, 'bob', 'Bob')];
    const chats = [await looking(ann), await looking(bob)];
    const posted = chats.map((chat, i) => chat.post(`from ${i}`));
    expect(await Promise.all(posted.map((asked) => done(asked)))).toEqual([{ ok: true }, { ok: true }]);
    for (const chat of chats) expect(chat.view.messages.map(({ s, n, t }) => `${s} ${n} ${t}`)).toEqual(['1 Ann from 0', '2 Bob from 1']);
  });

  it.each<[string, () => FakePage, string, string]>([
    ['a guest', () => guest(server, 'ann'), 'account', 'Create an account to chat'],
    ['a muted player', () => {
      server.put({ 'mod/s/ann': { mu: SANCTION_FOREVER, why: 'spam', at: 1, log: 'x' } });
      return poster(server, 'ann', 'Ann');
    }, 'mute', "You're muted permanently (spam)"],
    ['anybody while posting is switched off', () => {
      server.put({ 'config/flags/chat': false });
      return poster(server, 'ann', 'Ann');
    }, 'closed', 'The chat is closed right now'],
    ['anybody while nobody may read', () => {
      server.put({ 'config/flags/chatRead': 'none' });
      return poster(server, 'ann', 'Ann');
    }, 'closed', 'The chat is closed right now'],
    ['anybody before the lobby was opened', () => {
      server.put({ 'chat/g/h': null });
      return poster(server, 'ann', 'Ann');
    }, 'closed', 'The chat is closed right now'],
  ])('%s hears why it can\'t', async (_who, makePage, what, text) => {
    const chat = await looking(makePage());
    expect(chat.view.missing).toMatchObject({ what, text });
    expect(await done(chat.post('hello'))).toEqual({ ok: false, why: 'gate', text });
    expect(server.asked).toEqual([]);
  });

  it('only a player with nothing else in the way costs the reads of its own limits', async () => {
    const page = guest(server, 'ann');
    await looking(page);
    expect(page.listening('rate/ann')).toBe(0);
    const account = poster(server, 'bob', 'Bob');
    const chat = await looking(account);
    expect(account.listening('rate/bob')).toBe(1);
    const heard = vi.fn();
    chat.subscribe(heard);
    server.put({ 'rate/bob/fr': { at: 1, d: 1, n: 1 } });
    await settle();
    expect(heard).toHaveBeenCalledTimes(1); // one subscription, however much has happened
  });

  it('says when today\'s are used up, and takes it back when the day is over', async () => {
    vi.setSystemTime(Date.UTC(2026, 11, 17, 23, 59));
    server.put({ 'rate/ann/chat': { at: server.now() - 60_000, d: utcDay(NOON), n: 5 } });
    const chat = await looking(poster(server, 'ann', 'Ann'));
    const midnight = timeText(Date.UTC(2026, 11, 18), server.now());
    expect(chat.view.missing).toEqual({ what: 'limit', text: `You've used up today's lobby messages (5). More from ${midnight}`, route: null });
    const heard = vi.fn();
    chat.subscribe(heard);
    await settle(75_000);
    expect(chat.view.missing).toBeNull();
    expect(heard).toHaveBeenCalled();
  });

  it('asks a new account to wait while the owner wants that', async () => {
    const page = poster(server, 'ann', 'Ann');
    server.put({ 'config/limits/chatMinAgeMs': 600_000, 'profiles/ann/at': server.now() - 540_000 });
    const from = timeText(server.now() + 60_000, server.now());
    const chat = open(page);
    const seen = new Set<string | undefined>();
    chat.subscribe(() => seen.add(chat.view.missing?.what));
    chat.follow(true);
    await settle();
    expect(seen).toEqual(new Set(['loading', 'limit'])); // never "go ahead"
    expect(chat.view.missing).toEqual({ what: 'limit', text: `New accounts can chat from ${from}`, route: null });
    await settle(75_000);
    expect(chat.view.missing).toBeNull();
    expect(page.log.filter((entry) => entry === 'get profiles/ann/at')).toHaveLength(1);
  });

  it('slow mode: the page counts along, says so, shows the wait, and it can be called off', async () => {
    server.put({ ...filled(1, 3), 'config/limits/lobbySoftDay': 5 });
    const page = poster(server, 'ann', 'Ann');
    const chat = await looking(page);
    expect(chat.view.slowGapMs).toBeNull();
    posts(4);
    posts(5);
    await settle();
    expect(chat.view.slowGapMs).toBe(60_000);
    expect(page.log.filter((entry) => entry === 'get chat/g/h')).toHaveLength(1); // counted, not asked

    const posted = chat.post('hello');
    await settle();
    expect(chat.view.sending).toEqual({ text: 'hello', wait: { until: expect.closeTo(server.now() + 59_600, -3), everybody: true } });
    chat.cancel();
    expect(await done(posted)).toMatchObject({ why: 'cancelled' });
    expect(chat.view.sending).toBeNull();

    const again = chat.post('hello again');
    expect(await done(again, 62_000)).toEqual({ ok: true });
    expect(server.value('chat/g/m/k6').t).toBe('hello again');
  });

  it('slow mode ends with the day', async () => {
    vi.setSystemTime(Date.UTC(2026, 11, 17, 23, 59, 30));
    server.put({ ...filled(1, 6), 'config/limits/lobbySoftDay': 5 });
    const chat = await looking(guest(server, 'ann'));
    expect(chat.view.slowGapMs).toBe(60_000);
    await settle(40_000);
    expect(chat.view.slowGapMs).toBeNull();
    server.put({ 'chat/g/m/k7': { ...message(7), at: server.now() }, 'chat/g/h': { s: 7, at: server.now(), d: utcDay(server.now()), dn: 1 } });
    await settle(); // the new day's first: the head is asked how it counts now
    expect(chat.view.slowGapMs).toBeNull();
    for (const s of [8, 9, 10, 11]) server.put({ [`chat/g/m/k${s}`]: { ...message(s), at: server.now() } });
    await settle();
    expect(chat.view.slowGapMs).toBe(60_000); // and from there the page counts along again
  });

  it('staff posts carry the badge, and only staff is asked about every time', async () => {
    server.put({ 'mods/ann': true });
    const [ann, bob] = [poster(server, 'ann', 'Ann'), poster(server, 'bob', 'Bob')];
    const chats = [await looking(ann), await looking(bob)];
    for (const chat of chats) {
      await done(chat.post('one'), 5_000);
      await done(chat.post('two'), 5_000);
    }
    expect([1, 2, 3, 4].map((s) => server.value(`chat/g/m/k${s}`)).map(({ by, st }) => [by, st])).toEqual([['ann', true], ['ann', true], ['bob', undefined], ['bob', undefined]]);
    expect([ann, bob].map((page) => page.log.filter((entry) => entry === `get mods/${page.uid}`).length)).toEqual([2, 1]);
  });

  it('leaving calls off a post that waits', async () => {
    const page = poster(server, 'ann', 'Ann');
    server.put({ 'rate/ann/chat': { at: server.now(), d: utcDay(NOON), n: 1 } });
    const chat = await looking(page);
    const posted = chat.post('hello');
    await settle();
    chat.dispose();
    expect(await done(posted, 10_000)).toMatchObject({ why: 'cancelled' });
    expect(server.asked).toEqual([]);
  });

  it('takes one post at a time', async () => {
    const chat = await looking(poster(server, 'ann', 'Ann'));
    const posted = [chat.post('one'), chat.post('two')];
    expect(await Promise.all(posted.map((asked) => done(asked)))).toEqual([{ ok: true }, { ok: false, why: 'cancelled', text: '' }]);
    expect(server.asked).toHaveLength(1);
  });
});
