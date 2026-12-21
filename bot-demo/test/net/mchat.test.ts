// mchat.ts, the chat of a match without a screen: who may send what, what counts as news, muting on
// this device. On the fake database of chat-fakes.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { utcDay, type MatchMeta } from '../../src/net/contract';
import { PREMIUM_LOCK, accountOf } from '../../src/net/account';
import { MUTED_KEPT, MUTED_STORAGE_KEY, MatchRoom, chatMutes, type ChatMutes } from '../../src/net/mchat';
import type { ActResult } from '../../src/net/rate';
import { emoteText, type ThreadMessage } from '../../src/net/social-contract';
import { memoryStore } from '../../src/net/store';
import { MID } from '../screens/lobby-fakes';
import { FakeServer, chatConfig, chatRules, guest, poster, premium, settle, type FakePage } from './chat-fakes';

const NOON = Date.UTC(2026, 11, 17, 12, 0);
const GG = emoteText('gg');

let server: FakeServer;
let rooms: MatchRoom[] = [];
let meta: MatchMeta;

function enter(page: FakePage, opponent: string, mutes: ChatMutes = chatMutes(memoryStore())) {
  const room = new MatchRoom(page.ctx, { mid: MID, meta: () => meta, opponent: { uid: opponent, name: null } }, mutes);
  rooms.push(room);
  const news: string[] = [];
  room.onArrival(({ t }) => news.push(t));
  return { room, news };
}
/** Ann, with an account and premium, and Bob, a guest, in a match that has just begun. */
async function annAndBob() {
  const pages = [poster(server, 'ann', 'Ann'), guest(server, 'bob')] as const;
  premium(server, 'ann');
  const [ann, bob] = [enter(pages[0], 'bob'), enter(pages[1], 'ann')];
  await settle();
  return { ann, bob, pages };
}
const said = (room: MatchRoom) => room.view.messages.map(({ s, by, t }) => `${s} ${by} ${t}`);
async function done(asked: Promise<ActResult>, ms = 3_000): Promise<ActResult> {
  let result: ActResult | undefined;
  void asked.then((value) => { result = value; });
  await settle(ms);
  if (!result) throw new Error('the message has not ended');
  return result;
}
function stored(s: number, by: string, t = `m${s}`): Record<string, unknown> {
  return { [`mchat/${MID}/h`]: { s, by, at: server.now() }, [`mchat/${MID}/m/k${s % 32}`]: { s, by, t, at: server.now() } };
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOON });
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
  vi.spyOn(console, 'error');
  vi.spyOn(console, 'warn');
  server = new FakeServer();
  meta = { a: 'ann', b: 'bob', mode: 'casual', v: 2, at: server.now() - 60_000 };
  server.put({ ...chatConfig(), [`matches/${MID}/meta`]: meta });
  server.rule = chatRules();
});
afterEach(() => {
  for (const room of rooms.splice(0)) room.dispose();
  for (const page of server.pages) accountOf(page.ctx).stop();
  expect(console.error).not.toHaveBeenCalled();
  expect(console.warn).not.toHaveBeenCalled();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('sending', () => {
  it('an account types, and the opponent hears of it once', async () => {
    const { ann, bob } = await annAndBob();
    expect(ann.room.view).toMatchObject({ reading: 'open', closed: null, missing: null, maxLen: 140 });
    expect(await done(ann.room.send('hello there'))).toEqual({ ok: true });
    expect(said(ann.room)).toEqual(['1 ann hello there']);
    expect(said(bob.room)).toEqual(['1 ann hello there']);
    expect([ann.news, bob.news]).toEqual([[], ['hello there']]);
    expect(server.value('rate/ann/mchat')).toMatchObject({ n: 1, x: MID });
  });

  it('a guest sends emotes and no text', async () => {
    const { ann, bob } = await annAndBob();
    expect(bob.room.view.missing).toMatchObject({ what: 'account', text: 'Create an account to type messages' });
    expect(await done(bob.room.send('hello'))).toEqual({ ok: false, why: 'gate', text: 'Create an account to type messages' });
    expect(server.asked).toEqual([]);
    expect(await done(bob.room.send(GG))).toEqual({ ok: true });
    expect(ann.news).toEqual([':gg:']);
  });

  it('a muted account still has its emotes', async () => {
    server.put({ 'mod/s/ann': { mu: server.now() + 3_600_000, why: 'spam', at: 1, log: 'x' } });
    const { ann } = await annAndBob();
    expect(await done(ann.room.send('hello'))).toMatchObject({ why: 'gate', text: expect.stringMatching(/^You're muted until .* \(spam\)$/) });
    expect(await done(ann.room.send(GG))).toEqual({ ok: true });
  });

  it('both at once: both messages are there once, in one order, without a second message by the faster one', async () => {
    const { ann, bob } = await annAndBob();
    const sent = [ann.room.send('from ann'), bob.room.send(GG)];
    expect(await Promise.all(sent.map((asked) => done(asked)))).toEqual([{ ok: true }, { ok: true }]);
    for (const { room } of [ann, bob]) expect(said(room)).toEqual(['1 ann from ann', '2 bob :gg:']);
    expect([ann.news, bob.news]).toEqual([[':gg:'], ['from ann']]); // also for the one whose own number 1 was refused
  });

  it('shows the player\'s own message when the server has it, not before', async () => {
    const { ann } = await annAndBob();
    const seen: string[] = [];
    ann.room.subscribe(() => seen.push(`${said(ann.room).length}${ann.room.view.sending ? ' sending' : ''}`));
    await done(ann.room.send('hello'));
    expect(new Set(seen)).toEqual(new Set(['0 sending', '1']));
  });

  it('a second message waits for the gap; it can be called off', async () => {
    const { ann } = await annAndBob();
    await done(ann.room.send('one'), 200);
    const second = ann.room.send('two');
    await settle(100);
    expect(ann.room.view.sending).toEqual({ text: 'two', wait: { until: expect.any(Number), everybody: false } });
    ann.room.cancel();
    expect(await done(second)).toMatchObject({ why: 'cancelled' });
    expect(await done(ann.room.send('three'))).toEqual({ ok: true });
    expect(said(ann.room)).toEqual(['1 ann one', '2 ann three']);
    expect(await Promise.all([done(ann.room.send('four')), done(ann.room.send('five'))])).toEqual([{ ok: true }, { ok: false, why: 'cancelled', text: '' }]);
  });

  it('an opponent who has blocked the player isn\'t given away', async () => {
    server.put({ 'blocks/bob/ann': { at: 1 } });
    const { ann } = await annAndBob();
    expect(await done(ann.room.send('hello'))).toEqual({ ok: false, why: 'refused', text: "Couldn't send" });
    expect(server.asked).toHaveLength(1);
  });

  it('goes on past the end of the ring', async () => {
    server.put(stored(31, 'bob'));
    const { ann } = await annAndBob();
    for (const text of ['32nd', '33rd']) expect(await done(ann.room.send(text))).toEqual({ ok: true });
    expect(said(ann.room)).toEqual(['31 bob m31', '32 ann 32nd', '33 ann 33rd']);
    expect(server.value(`mchat/${MID}/m/k1`).t).toBe('33rd');
  });

  it('a message whose answer was lost is not sent twice', async () => {
    const { ann, pages } = await annAndBob();
    pages[0].loseAnswers = 1;
    const sent = ann.room.send('hello');
    await settle();
    pages[0].setConnected(true);
    expect(await done(sent)).toEqual({ ok: true });
    expect(said(ann.room)).toEqual(['1 ann hello']);
  });

  it('a slot that is used again is not taken for the lost message', async () => {
    const { ann, pages } = await annAndBob();
    pages[0].loseAnswers = 1;
    const sent = ann.room.send('hello');
    await settle();
    server.put(stored(33, 'bob', 'much later')); // sits where number 1 was
    pages[0].setConnected(true);
    expect(await done(sent)).toEqual({ ok: true });
    expect(server.asked).toHaveLength(2);
  });
});

describe('when nothing can be sent', () => {
  it('the chat of a match is over after a while, by itself', async () => {
    meta = { ...meta, at: server.now() - 21_600_000 + 20_000 };
    const { ann } = await annAndBob();
    expect(ann.room.view.closed).toBeNull();
    const heard = vi.fn();
    ann.room.subscribe(heard);
    await settle(31_000);
    expect(ann.room.view.closed).toBe('The chat of this match is over');
    expect(heard).toHaveBeenCalled();
    expect(await done(ann.room.send(GG))).toEqual({ ok: false, why: 'gate', text: 'The chat of this match is over' });
  });

  it('is unavailable without its limits, for emotes too', async () => {
    server.put({ 'config/limits/mchatDay': null });
    const { bob } = await annAndBob();
    expect(bob.room.view.closed).toBe('The chat is unavailable right now');
    expect(await done(bob.room.send(GG))).toMatchObject({ why: 'gate' });
    expect(server.asked).toEqual([]);
  });

  it('waits for the values before it says anything', async () => {
    const { room } = enter(guest(server, 'bob'), 'ann');
    expect(room.view).toMatchObject({ reading: 'loading', closed: 'One moment…' });
    await settle();
    expect(room.view).toMatchObject({ reading: 'open', closed: null });
  });
});

describe('reading', () => {
  it('what was said before the screen opened is no news', async () => {
    server.put(stored(1, 'bob', 'old'));
    const { ann } = await annAndBob();
    expect(said(ann.room)).toEqual(['1 bob old']);
    expect(ann.news).toEqual([]);
    server.put(stored(2, 'bob', 'new'));
    await settle();
    expect(ann.news).toEqual(['new']);
  });

  it('several that come together are all news, in order', async () => {
    const { ann } = await annAndBob();
    server.put({ ...stored(1, 'bob'), ...stored(2, 'ann'), ...stored(3, 'bob') });
    await settle();
    expect(ann.news).toEqual(['m1', 'm3']);
  });

  it('tries again after a refusal, and says so when it gives up', async () => {
    server.put(stored(1, 'bob'));
    server.mayRead = (path) => !path.startsWith('mchat');
    const page = poster(server, 'ann', 'Ann');
    const { room } = enter(page, 'bob');
    await settle(500);
    expect(room.view.reading).toBe('loading');
    server.mayRead = () => true;
    await settle(1_000);
    expect(said(room)).toEqual(['1 bob m1']);

    vi.mocked(console.warn).mockImplementation(() => {});
    server.mayRead = (path) => !path.startsWith('mchat');
    server.put({});
    await settle(60_000);
    expect(room.view).toMatchObject({ reading: 'failed', messages: [] });
    expect(page.log.filter((entry) => entry === `listen mchat/${MID}`)).toHaveLength(2 + 3); // it counts from the start again
    expect(console.warn).toHaveBeenCalledTimes(1);
    vi.mocked(console.warn).mockClear();
  });

  it('ends with the screen', async () => {
    const { ann, pages } = await annAndBob();
    const waiting = ann.room.send('one').then(() => ann.room.send('two'));
    await settle(200);
    ann.room.dispose();
    expect(await done(waiting, 10_000)).toMatchObject({ why: 'cancelled' });
    expect(pages[0].listening(`mchat/${MID}`)).toBe(0);
    server.put(stored(2, 'bob'));
    await settle();
    expect(ann.news).toEqual([]);
  });

  it('leaves no timer behind, also while it waits to try again', async () => {
    const page = guest(server, 'bob');
    accountOf(page.ctx);
    await settle();
    const before = vi.getTimerCount();
    server.mayRead = (path) => !path.startsWith('mchat');
    const { room } = enter(page, 'ann');
    await settle();
    room.dispose();
    expect(vi.getTimerCount()).toBe(before);
  });
});

describe('premium', () => {
  it('without it an account sends emotes and its words wait; given, they go; once it ends they wait again', async () => {
    const page = poster(server, 'ann', 'Ann');
    const { room } = enter(page, 'bob');
    await settle();
    const lock = { what: 'premium', text: PREMIUM_LOCK, route: null };
    expect(room.view.missing).toEqual(lock);
    expect(await done(room.send('hello'))).toEqual({ ok: false, why: 'gate', text: PREMIUM_LOCK });
    expect(await done(room.send(GG))).toEqual({ ok: true });
    premium(server, 'ann', server.now() + 20_000);
    await settle();
    expect(room.view.missing).toBeNull();
    expect(await done(room.send('hello'))).toEqual({ ok: true });
    expect(said(room)).toEqual([`1 ann ${GG}`, '2 ann hello']);
    await settle(40_000); // it ends by itself: nobody writes then
    expect(room.view.missing).toEqual(lock);
  });
});

describe('muting the opponent on this device', () => {
  it('hides what they say and have said, until it is taken back', async () => {
    const store = memoryStore();
    const page = poster(server, 'ann', 'Ann');
    premium(server, 'ann');
    const { room, news } = enter(page, 'bob', chatMutes(store));
    await settle();
    server.put(stored(1, 'bob'));
    await settle();
    room.mute(true);
    expect(room.view).toMatchObject({ muted: true, messages: [] });
    server.put(stored(2, 'bob'));
    await settle();
    await done(room.send('hello'));
    expect(said(room)).toEqual(['3 ann hello']);
    expect(news).toEqual(['m1']);

    const next = enter(page, 'bob', chatMutes(store)); // the next match against them
    await settle();
    expect(next.room.view.muted).toBe(true);
    next.room.mute(false);
    expect(said(next.room)).toEqual(['1 bob m1', '2 bob m2', '3 ann hello']);
    expect(next.news).toEqual([]);
    expect(server.asked.every(({ updates }) => Object.keys(updates).every((path) => /^(mchat|rate)\//.test(path)))).toBe(true); // nobody is told
  });

  it('keeps the last ones, whatever is stored, and goes on where nothing can be', () => {
    const store = memoryStore({ [MUTED_STORAGE_KEY]: 'not json' });
    const mutes = chatMutes(store);
    for (let i = 0; i <= MUTED_KEPT; i++) mutes.set(`p${i}`, true);
    mutes.set('p5', true); // once more: it is one of the last again
    const saved = JSON.parse(store.getItem(MUTED_STORAGE_KEY)!) as string[];
    expect([saved.length, saved.at(-1), mutes.has('p0'), mutes.has('p5')]).toEqual([MUTED_KEPT, 'p5', false, true]);
    mutes.set('p5', false);
    expect(chatMutes(store).has('p5')).toBe(false);

    const blocked = { ...memoryStore(), getItem: () => { throw new Error('no'); }, setItem: () => { throw new Error('no'); } };
    const page = chatMutes(blocked);
    page.set('bob', true);
    expect(page.has('bob')).toBe(true);
  });
});

it('a day\'s messages can be used up in matches too', async () => {
  server.put({ 'rate/bob/mchat': { at: server.now() - 60_000, d: utcDay(NOON), n: 5, x: '-Nother' } });
  const { bob } = await annAndBob();
  expect(await done(bob.room.send(GG))).toMatchObject({ why: 'day', text: expect.stringContaining("today's match messages (5)") });
});

/** A stored message has no more than its four fields (a message with a name in it would be refused). */
it('writes exactly what the contract lists', async () => {
  const { ann } = await annAndBob();
  await done(ann.room.send('hello'));
  expect(Object.keys(server.value(`mchat/${MID}/m/k1`) as ThreadMessage).sort()).toEqual(['at', 'by', 's', 't']);
});
