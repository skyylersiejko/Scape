// rate.ts: what the player's own rows allow, and limitedAct(), one act of a limited kind from start
// to end: gaps, the day, races, refusals, a lost connection. On the fake database of chat-fakes.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { configOf, readConfig } from '../../src/net/config';
import { DAY_MS, utcDay } from '../../src/net/contract';
import {
  GIVE_UP_MS,
  RETRIES,
  allowanceOf,
  dayUsedText,
  limitedAct,
  rateLimitsOf,
  ratesOf,
  timeText,
  type ActResult,
  type LimitedAct,
  type Wait,
} from '../../src/net/rate';
import {
  LOBBY_HEAD_SEED,
  RATE_KINDS,
  blockUpdate,
  isSlowMode,
  lobbyHeadPath,
  lobbyMessagesPath,
  lobbyPostUpdate,
  ringMessages,
  type LobbyHead,
  type LobbyMessage,
} from '../../src/net/social-contract';
import { ANSWER_MS } from '../../src/net/waiting';
import { CHAT_LIMITS, FakeServer, chatConfig, chatRules, guest, poster, settle, type FakePage } from './chat-fakes';

const NOON = Date.UTC(2026, 11, 17, 12, 0);
const LIMITS = { gap: 2_000, perDay: 5 };
const row = (at: number, n: number) => ({ at, d: utcDay(at), n });

describe('what the limits allow', () => {
  it('reads both limits of every kind from /config, and closes the kind while one is missing', () => {
    const config = readConfig({ limits: CHAT_LIMITS });
    expect(Object.fromEntries(RATE_KINDS.map((kind) => [kind, rateLimitsOf(config, kind)]))).toEqual({
      chat: { gap: 2_000, perDay: 5 }, mchat: { gap: 1_000, perDay: 5 }, dm: { gap: 1_000, perDay: 5 }, dmn: { gap: 0, perDay: 3 }, fr: { gap: 2_000, perDay: 3 },
      rep: { gap: 5_000, perDay: 3 }, blk: { gap: 500, perDay: 5 }, disp: { gap: 1_000, perDay: 5 }, chal: { gap: 1_000, perDay: 5 },
    });
    const { dmDay: _, ...rest } = CHAT_LIMITS;
    expect(rateLimitsOf(readConfig({ limits: rest }), 'dm')).toBeNull();
    expect(rateLimitsOf(readConfig({ limits: rest }), 'chat')).not.toBeNull();
  });

  it('a first act may go at once, the next one after the gap', () => {
    expect(allowanceOf(null, LIMITS, NOON)).toEqual({ left: 5, nextAt: 0 });
    expect(allowanceOf(row(NOON - 500, 2), LIMITS, NOON)).toEqual({ left: 3, nextAt: NOON + 1_500 });
  });

  it('with none left, the next one may go when the UTC day ends', () => {
    expect(allowanceOf(row(NOON - 60_000, 5), LIMITS, NOON)).toEqual({ left: 0, nextAt: Date.UTC(2026, 11, 18) });
    expect(allowanceOf(row(NOON - 60_000, 9), LIMITS, NOON).left).toBe(0); // the owner lowered the limit
  });

  it('a new day starts the count again, but not the gap', () => {
    const lastNight = row(Date.UTC(2026, 11, 18) - 300, 5);
    expect(allowanceOf(lastNight, LIMITS, Date.UTC(2026, 11, 18) + 200)).toEqual({ left: 5, nextAt: lastNight.at + 2_000 });
  });

  it('believes a row that the server stamped on the next day already', () => {
    const midnight = Date.UTC(2026, 11, 18);
    expect(allowanceOf(row(midnight + 10, 5), LIMITS, midnight - 80)).toEqual({ left: 0, nextAt: midnight + DAY_MS });
  });

  it('says when there are more, in the player\'s own time', () => {
    const limits = { gap: 0, perDay: 200 };
    const reset = Date.UTC(2026, 11, 18);
    expect(dayUsedText('chat', limits, { left: 0, nextAt: reset }, NOON)).toBe(`You've used up today's lobby messages (200). More from ${timeText(reset, NOON)}`);
    expect(dayUsedText('fr', { gap: 0, perDay: 20 }, { left: 0, nextAt: reset }, NOON)).toContain("today's friend requests (20)");
  });

  it('writes a time that can be copied into a message', () => {
    const narrow = vi.spyOn(Date.prototype, 'toLocaleTimeString').mockReturnValue('3:45\u202fPM');
    expect(timeText(NOON, NOON)).toBe('3:45 PM');
    narrow.mockRestore();
    expect(timeText(NOON + 3 * DAY_MS, NOON)).not.toBe(timeText(NOON, NOON)); // another day names the day
  });

  it('names the year of a time in another year, and only then', () => {
    for (const at of [NOON, NOON - 3 * DAY_MS, Date.UTC(2026, 0, 2, 12)]) expect(timeText(at, NOON)).not.toContain('2026');
    for (const [at, year] of [[Date.UTC(2028, 2, 1, 12), '2028'], [Date.UTC(2025, 11, 20, 12), '2025']] as const) {
      expect(timeText(at, NOON)).toContain(year);
      expect(timeText(at, NOON)).not.toContain('\u202f');
    }
  });
});

// ── On a database ──

let server: FakeServer;

/** A page that has read /config. */
async function ready(page: FakePage): Promise<FakePage> {
  configOf(page.client);
  await settle();
  return page;
}

type Extra = Partial<Pick<LimitedAct<LobbyHead>, 'gate' | 'onWait' | 'signal'>>;

/** A lobby post made of the parts that limitedAct() is given: chat.ts does the same. */
function say(page: FakePage, text: string, extra: Extra = {}): Promise<ActResult> {
  const { db, sdk: { database } } = page.client;
  const { get, ref, query, orderByChild, equalTo, limitToLast } = database;
  return limitedAct<LobbyHead>(page.ctx, {
    kind: 'chat',
    message: {
      text,
      head: async () => (await get(ref(db, lobbyHeadPath()))).val() as LobbyHead | null,
      openAt: (head, now) => (head ? head.at + (isSlowMode(head, utcDay(now), server.value('config/limits/lobbySoftDay')) ? 60_000 : 250) : 0),
      read: async (s) => ringMessages<LobbyMessage>((await get(query(ref(db, lobbyMessagesPath()), orderByChild('s'), equalTo(s), limitToLast(1)))).val())[0] ?? null,
    },
    build: ({ rates, day, head }, ts) => lobbyPostUpdate({ by: page.uid, rates, day, n: page.uid, t: text, head: head! }, ts),
    ...extra,
  });
}

const lobby = () => ringMessages<LobbyMessage>(server.value('chat/g/m')).map(({ s, by, t }) => `${s} ${by} ${t}`);
const tries = (uid: string) => server.asked.filter((asked) => asked.uid === uid && 'chat/g/h' in asked.updates);
/** The result, or undefined while there is none. */
function track(asked: Promise<ActResult>): { readonly result: ActResult | undefined } {
  const seen: { result: ActResult | undefined } = { result: undefined };
  void asked.then((result) => { seen.result = result; });
  return seen;
}
/** What the act says while it waits: the rest of the time, and for whom the wait is. */
function waits(): { readonly list: Array<[ms: number, everybody: boolean] | 'on'>; readonly onWait: (wait: Wait | null) => void } {
  const list: Array<[number, boolean] | 'on'> = [];
  return { list, onWait: (wait) => void list.push(wait ? [wait.until - server.now(), wait.everybody] : 'on') };
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOON });
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
  vi.spyOn(console, 'error');
  server = new FakeServer();
  server.put({ ...chatConfig(), 'chat/g/h': LOBBY_HEAD_SEED });
  server.rule = chatRules();
});
afterEach(() => {
  expect(console.error).not.toHaveBeenCalled();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('ratesOf', () => {
  it('is one listener for the page, and follows what any part of it does', async () => {
    const page = await ready(guest(server, 'ann'));
    const rates = ratesOf(page.ctx);
    expect(rates.rows).toBeUndefined();
    const heard = vi.fn();
    const stop = rates.subscribe(heard);
    const first = ratesOf(page.ctx).ready();
    await settle();
    expect(await first).toBeNull();
    server.put({ 'rate/ann/fr': row(NOON, 1) });
    await settle();
    expect(rates.rows).toEqual({ fr: row(NOON, 1) });
    expect(heard).toHaveBeenCalledTimes(2);
    expect(page.listening('rate/ann')).toBe(1);
    expect(page.log.filter((entry) => entry === 'listen rate/ann')).toHaveLength(1);

    stop();
    server.put({ 'rate/ann/fr': row(NOON + 1, 2) });
    await settle();
    expect(heard).toHaveBeenCalledTimes(2);
    expect(await rates.ready()).toEqual({ fr: row(NOON + 1, 2) }); // still right for the next act
  });

  it('tells who waits that the rows can\'t be read, and asks again the next time', async () => {
    const page = await ready(guest(server, 'ann'));
    server.mayRead = () => false;
    const failed = ratesOf(page.ctx).ready().then(() => 'read', () => 'refused');
    await settle();
    expect(await failed).toBe('refused');
    server.mayRead = () => true;
    const again = ratesOf(page.ctx).ready();
    await settle();
    expect(await again).toBeNull();
  });
});

describe('limitedAct', () => {
  it('writes once, with the next number and the next stamp', async () => {
    server.put({ 'chat/g/h': { s: 41, at: NOON - 9_000, d: utcDay(NOON), dn: 7 }, 'rate/ann/chat': row(NOON - 9_000, 2) });
    const page = await ready(guest(server, 'ann'));
    const said = track(say(page, 'hello'));
    await settle();
    expect(said.result).toEqual({ ok: true });
    expect(lobby()).toEqual(['42 ann hello']);
    expect(server.value('chat/g/h')).toMatchObject({ s: 42, dn: 8 });
    expect(server.value('rate/ann/chat')).toMatchObject({ n: 3 });
    expect(tries('ann')).toHaveLength(1);
  });

  it('waits for the rest of the player\'s own gap instead of failing', async () => {
    const page = await ready(guest(server, 'ann'));
    server.put({ 'rate/ann/chat': row(server.now() - 600, 1) });
    const { list, onWait } = waits();
    const said = track(say(page, 'hello', { onWait }));
    await settle(1_000);
    expect(said.result).toBeUndefined();
    expect(tries('ann')).toEqual([]);
    await settle(1_000);
    expect(said.result).toEqual({ ok: true });
    expect(tries('ann')).toHaveLength(1);
    expect(list).toEqual([[expect.closeTo(1_360, -2), false], 'on']);
  });

  it('waits for the gap that everybody shares, and says that it is one', async () => {
    const page = await ready(guest(server, 'ann'));
    server.put({ 'config/limits/lobbySoftDay': 3, 'chat/g/h': { s: 3, at: server.now() - 20_000, d: utcDay(NOON), dn: 3 } });
    const { list, onWait } = waits();
    const said = track(say(page, 'hello', { onWait }));
    await settle(39_000);
    expect(said.result).toBeUndefined();
    await settle(1_500);
    expect(said.result).toEqual({ ok: true });
    expect(list[0]).toEqual([expect.closeTo(39_960, -2), true]);
  });

  it('writes nothing without a connection, also when it comes back', async () => {
    const page = await ready(guest(server, 'ann'));
    page.setConnected(false);
    const said = track(say(page, 'hello'));
    await settle();
    expect(said.result).toMatchObject({ ok: false, why: 'offline', text: 'No connection. Try again when it is back' });
    page.setConnected(true);
    await settle(60_000);
    expect(server.asked).toEqual([]);
  });

  it('writes nothing when the connection goes while it waits or reads', async () => {
    const page = await ready(guest(server, 'ann'));
    server.put({ 'rate/ann/chat': row(server.now(), 1) });
    const waiting = track(say(page, 'one'));
    await settle(500);
    page.setConnected(false);
    await settle(5_000);
    expect(waiting.result).toMatchObject({ why: 'offline' });
    page.setConnected(true);
    await settle();
    const reading = track(say(page, 'two'));
    await settle(1);
    page.setConnected(false);
    await settle();
    expect(reading.result).toMatchObject({ why: 'offline' });
    expect(server.asked).toEqual([]);
  });

  it('asks the gate first', async () => {
    const page = await ready(guest(server, 'ann'));
    const said = track(say(page, 'hello', { gate: () => "You're muted" }));
    await settle();
    expect(said.result).toEqual({ ok: false, why: 'gate', text: "You're muted" });
    expect(server.asked).toEqual([]);
  });

  it('writes nothing while /config has no limit for it, or once today\'s are used up', async () => {
    const page = await ready(guest(server, 'ann'));
    server.put({ 'rate/ann/chat': row(server.now() - 60_000, 5) });
    const said = track(say(page, 'hello'));
    await settle();
    expect(said.result).toEqual({ ok: false, why: 'day', text: `You've used up today's lobby messages (5). More from ${timeText(Date.UTC(2026, 11, 18), NOON)}` });
    server.put({ 'config/limits/chatDay': null });
    await settle();
    const closed = track(say(page, 'hello'));
    await settle();
    expect(closed.result).toMatchObject({ why: 'closed' });
    expect(server.asked).toEqual([]);
  });

  it('somebody was faster: it goes on with the next number, and is there exactly once', async () => {
    const [ann, bob] = [await ready(guest(server, 'ann')), await ready(guest(server, 'bob'))];
    const said = [track(say(ann, 'from ann')), track(say(bob, 'from bob'))];
    await settle(2_000);
    expect(said.map(({ result }) => result)).toEqual([{ ok: true }, { ok: true }]);
    expect(lobby()).toEqual(['1 ann from ann', '2 bob from bob']);
    expect([tries('ann').length, tries('bob').length]).toEqual([1, 2]);
    expect(server.value('rate/bob/chat/n')).toBe(1);
  });

  it(`gives up after ${RETRIES} more tries, and leaves nothing behind`, async () => {
    const page = await ready(guest(server, 'ann'));
    server.rule = (asked) => {
      if (asked.uid !== 'ann') return true;
      const s = server.value('chat/g/h/s') + 1; // somebody else takes the number at the last moment
      server.put({ 'chat/g/h': { s, at: server.now() - 250, d: utcDay(NOON), dn: s }, [`chat/g/m/k${s}`]: { s, by: 'eve', n: 'Eve', t: 'spam', at: server.now() } });
      return false;
    };
    const said = track(say(page, 'hello'));
    await settle(10_000);
    expect(said.result).toEqual({ ok: false, why: 'busy', text: 'Chat is busy, try again' });
    expect(tries('ann')).toHaveLength(1 + RETRIES);
    expect(lobby().filter((line) => line.includes('ann'))).toEqual([]);
    expect(server.value('rate/ann')).toBeNull();
  });

  it('a refusal that nothing explains is not tried again: it may be a block', async () => {
    const page = await ready(guest(server, 'ann'));
    server.rule = () => false;
    const said = track(say(page, 'hello'));
    await settle(10_000);
    expect(said.result).toEqual({ ok: false, why: 'refused', text: "Couldn't send" });
    expect(tries('ann')).toHaveLength(1);
  });

  it('a mute that comes with the refusal is what the player hears about', async () => {
    const page = await ready(guest(server, 'ann'));
    let muted: string | null = null;
    server.rule = () => {
      muted = "You're muted until 14:30 (spam)";
      return false;
    };
    const said = track(say(page, 'hello', { gate: () => muted }));
    await settle(10_000);
    expect(said.result).toEqual({ ok: false, why: 'gate', text: "You're muted until 14:30 (spam)" });
    expect(tries('ann')).toHaveLength(1);
  });

  it.each<[string, number]>([['before', -60], ['after', 40]])('a refusal just %s midnight can be the two clocks: the first attempt fails, the second one counts', async (_when, ms) => {
    vi.setSystemTime(Date.UTC(2026, 11, 18) + ms - 5_000 - 320);
    const page = await ready(guest(server, 'ann'));
    const rule = server.rule;
    let first = true;
    server.rule = (asked) => {
      if (!first) return rule(asked);
      first = false;
      return false;
    };
    const said = track(say(page, 'happy new day'));
    await settle(2_000);
    expect(said.result).toEqual({ ok: true });
    expect(lobby()).toEqual(['1 ann happy new day']);
    expect(tries('ann')).toHaveLength(2);
  });

  it('a refusal right at the end of a gap can be the two clocks too', async () => {
    const page = await ready(guest(server, 'ann'));
    server.put({ 'rate/ann/chat': row(server.now(), 1) });
    const rule = chatRules();
    server.rule = (asked) => rule({ ...asked, now: asked.now - 200 }) || (asked.now - server.value('rate/ann/chat/at') >= 2_200 && rule(asked));
    const said = track(say(page, 'hello'));
    await settle(4_000);
    expect(said.result).toEqual({ ok: true });
    expect(tries('ann')).toHaveLength(2);
    expect(lobby()).toHaveLength(1);
  });

  it('a page whose clock is fast waits a little longer, so that the first try counts', async () => {
    const page = await ready(guest(server, 'ann'));
    page.clockBehindMs = -60;
    server.put({ 'rate/ann/blk': row(server.now(), 1) });
    server.rule = ({ root, now }) => now - root('rate/ann/blk/at') >= 500;
    const said = track(limitedAct(page.ctx, { kind: 'blk', build: ({ rates, day }, ts) => blockUpdate({ by: 'ann', uid: 'bob', rates, day }, ts) }));
    await settle(2_000);
    expect(said.result).toEqual({ ok: true });
    expect(server.asked).toHaveLength(1);
  });

  it('a page whose clock is slow learns the day from the rows it reads', async () => {
    vi.setSystemTime(Date.UTC(2026, 11, 18) + 3_000 - 5_000);
    const page = await ready(guest(server, 'ann'));
    page.clockBehindMs = 20_000;
    server.put({ 'chat/g/h': { s: 7, at: server.now() - 1_000, d: utcDay(server.now()), dn: 1 } });
    const said = track(say(page, 'hello'));
    await settle(1_000);
    expect(said.result).toEqual({ ok: true });
    expect(tries('ann')).toHaveLength(1);
    expect(server.value('chat/g/h')).toMatchObject({ s: 8, dn: 2 });
  });

  it('counts a message whose answer was lost with the connection, and never sends it twice', async () => {
    const page = await ready(guest(server, 'ann'));
    page.loseAnswers = 1;
    const said = track(say(page, 'hello'));
    await settle(5_000);
    expect(said.result).toBeUndefined(); // nobody knows yet
    expect(lobby()).toEqual(['1 ann hello']);
    page.setConnected(true); // the SDK sends it again, and the rules refuse the second one
    await settle(5_000);
    expect(said.result).toEqual({ ok: true });
    expect(tries('ann').map(({ ok }) => ok)).toEqual([true, false]);
    expect(lobby()).toEqual(['1 ann hello']);
  });

  it('knows that a message counted even if the connection goes again right after', async () => {
    const page = await ready(guest(server, 'ann'));
    page.loseAnswers = 1;
    const said = track(say(page, 'hello'));
    await settle();
    page.setConnected(true);
    await settle(60); // the second answer is there: refused
    page.setConnected(false);
    await settle(10_000);
    expect(tries('ann').map(({ ok }) => ok)).toEqual([true, false]);
    expect(said.result).toEqual({ ok: true });
  });

  it('a message that staff deleted before its answer came is not sent again', async () => {
    const page = await ready(guest(server, 'ann'));
    page.loseAnswers = 1;
    const said = track(say(page, 'something bad'));
    await settle();
    server.put({ 'chat/g/m/k1': null });
    page.setConnected(true);
    await settle(5_000);
    expect(said.result).toEqual({ ok: true });
    expect(lobby()).toEqual([]);
  });

  it('a post of the same player in another tab is not taken for this one', async () => {
    const [tab, other] = [await ready(guest(server, 'ann')), await ready(guest(server, 'ann'))];
    const said = [track(say(tab, 'first tab')), track(say(other, 'second tab'))];
    await settle(5_000);
    expect(said.map(({ result }) => result)).toEqual([{ ok: true }, { ok: true }]);
    expect(lobby()).toEqual(['1 ann first tab', '2 ann second tab']);
    expect(server.value('rate/ann/chat/n')).toBe(2);
  });

  it('a wait that is called off sends nothing', async () => {
    const page = await ready(guest(server, 'ann'));
    server.put({ 'rate/ann/chat': row(server.now(), 1) });
    const stop = new AbortController();
    const said = track(say(page, 'hello', { signal: stop.signal }));
    await settle(500);
    const read = page.log.length;
    stop.abort();
    await settle(0);
    expect(said.result).toEqual({ ok: false, why: 'cancelled', text: '' });
    await settle(60_000);
    expect(page.log).toHaveLength(read);
    expect(server.asked).toEqual([]);
  });

  it('called off while the server says no, it is not tried again', async () => {
    const page = await ready(guest(server, 'ann'));
    const stop = new AbortController();
    server.rule = () => {
      stop.abort();
      server.put({ 'chat/g/h': { s: 1, at: server.now(), d: utcDay(NOON), dn: 1 } }); // else it would go on with number 2
      return false;
    };
    const said = track(say(page, 'hello', { signal: stop.signal }));
    await settle(5_000);
    expect(said.result).toMatchObject({ why: 'cancelled' });
    expect(tries('ann')).toHaveLength(1);
  });

  it('sends nothing after the computer has slept through the wait', async () => {
    const page = await ready(guest(server, 'ann'));
    server.put({ 'rate/ann/chat': row(server.now(), 1) });
    const said = track(say(page, 'good night'));
    await settle(500);
    vi.setSystemTime(Date.now() + 8 * 3_600_000); // the timers stood still meanwhile
    await settle(5_000);
    expect(said.result).toEqual({ ok: false, why: 'busy', text: 'Chat is busy, try again' });
    expect(server.asked).toEqual([]);
  });

  it('does not wait longer than anybody would', async () => {
    const page = await ready(guest(server, 'ann'));
    server.put({ 'config/limits/chatMs': 10 * 60_000, 'rate/ann/chat': row(server.now(), 1) });
    const said = track(say(page, 'hello'));
    await settle();
    expect(said.result).toEqual({ ok: false, why: 'busy', text: 'Chat is busy, try again in 10 minutes' });
    expect(GIVE_UP_MS).toBeLessThan(10 * 60_000);
  });

  it('takes one after the other, so that each stamp counts on from the last', async () => {
    const page = await ready(guest(server, 'ann'));
    const said = [track(say(page, 'one')), track(say(page, 'two'))];
    await settle(5_000);
    expect(said.map(({ result }) => result)).toEqual([{ ok: true }, { ok: true }]);
    expect(lobby()).toEqual(['1 ann one', '2 ann two']);
    expect(tries('ann')).toHaveLength(2); // no refusal
    expect(server.value('rate/ann/chat/n')).toBe(2);
  });

  it('ends when what it depends on can\'t be read, or is never answered', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const page = await ready(guest(server, 'ann'));
    page.failReads.set('chat/g/h', new Error('Permission denied'));
    const refused = track(say(page, 'hello'));
    await settle();
    expect(refused.result).toEqual({ ok: false, why: 'error', text: "Couldn't send. Try again" });
    const { database } = page.client.sdk;
    (database as { get: unknown }).get = () => new Promise(() => {});
    const silent = track(say(page, 'hello'));
    await settle(ANSWER_MS + 100);
    expect(silent.result).toMatchObject({ why: 'error' });
    expect(warn).toHaveBeenCalledTimes(2);
    expect(server.asked).toEqual([]);
  });

  it('any other error is no refusal, and is not tried again', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const page = await ready(guest(server, 'ann'));
    const update = vi.fn(() => Promise.reject(new Error('disk full')));
    (page.client.sdk.database as { update: unknown }).update = update;
    const said = track(say(page, 'hello'));
    await settle(5_000);
    expect(said.result).toMatchObject({ why: 'error' });
    expect(update).toHaveBeenCalledTimes(1);
  });

  it('two tabs block two players at once: both are blocked', async () => {
    const tabs = [await ready(poster(server, 'ann', 'Ann')), await ready(poster(server, 'ann', 'Ann'))];
    server.rule = ({ root, next }) => next('rate/ann/blk/n') === (root('rate/ann/blk/n') ?? 0) + 1;
    const said = tabs.map((tab, i) => track(limitedAct(tab.ctx, {
      kind: 'blk', build: ({ rates, day }, ts) => blockUpdate({ by: 'ann', uid: ['bob', 'cat'][i], rates, day }, ts),
    })));
    await settle(5_000);
    expect(said.map(({ result }) => result)).toEqual([{ ok: true }, { ok: true }]);
    expect(Object.keys(server.value('blocks/ann'))).toEqual(['bob', 'cat']);
  });

  it('an act without a chat: a block whose answer was lost counts once', async () => {
    const page = await ready(poster(server, 'ann', 'Ann'));
    page.loseAnswers = 1;
    let first = true;
    server.rule = () => {
      const ok = first;
      first = false;
      return ok;
    };
    const block = limitedAct(page.ctx, { kind: 'blk', build: ({ rates, day }, ts) => blockUpdate({ by: 'ann', uid: 'bob', rates, day }, ts) });
    const said = track(block);
    await settle();
    page.setConnected(true);
    await settle(2_000);
    expect(said.result).toEqual({ ok: true });
    expect(server.value('blocks/ann')).toHaveProperty('bob');

    server.rule = () => false;
    const again = track(limitedAct(page.ctx, { kind: 'blk', build: ({ rates, day }, ts) => blockUpdate({ by: 'ann', uid: 'cat', rates, day }, ts) }));
    await settle(5_000);
    expect(again.result).toEqual({ ok: false, why: 'refused', text: "That didn't work" });
  });
});
