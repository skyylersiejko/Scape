// Signing up for the Saturday Cup as a page knows it (src/net/cupSignUp.ts): what it reads and when, and
// what it sends, on the fake database of chat-fakes.ts. The real rules: cup.emulator.test.ts,
// test/rules/cup.test.ts; what the player sees: test/screens/cup-panel.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { accountOf } from '../../src/net/account';
import { CUP_SIGN_UP_GAP_MS, cupCountPath, cupEntryPath, cupStampPath } from '../../src/net/contract';
import { cupOf, cupsAt } from '../../src/net/cup';
import { cupSignUpOf, cupToJoin, type CupSignUp } from '../../src/net/cupSignUp';
import { ANSWER_MS } from '../../src/net/waiting';
import { productionConfig } from '../../tools/config/lib/config.mjs';
import { CLOCK_AHEAD_MS, FakeServer, guest, poster, settle, type FakePage } from './chat-fakes';

const HOUR = 3_600_000;
const WEEK = 7 * 24 * HOUR;
/** Noon of two Saturdays in Los Angeles. */
const [TODAY, LATER] = [Date.UTC(2026, 11, 19, 20), Date.UTC(2026, 11, 26, 20)];
const [K, NEXT] = ['2026-12-19', '2026-12-26'];
const times = (from: number) => ({ from, to: from + 3 * HOUR, end: from + 4 * HOUR });
const [COUNT, ENTRY, STAMP] = [cupCountPath(K), cupEntryPath(K, 'me1'), cupStampPath('me1')];

let server: FakeServer;
const opened: Array<() => void> = [];
/** The page's sign-up, which nobody looks at yet. */
async function open(page: FakePage): Promise<CupSignUp> {
  page.clockBehindMs = CLOCK_AHEAD_MS; // one clock for the page: it has not asked for the server's
  const signUp = cupSignUpOf(page.ctx);
  opened.push(() => {
    signUp.stop();
    cupOf(page.ctx).stop();
    accountOf(page.ctx).stop();
  });
  await settle();
  return signUp;
}
/** The same with somebody who looks at it. */
async function look(page: FakePage): Promise<CupSignUp> {
  const signUp = await open(page);
  opened.push(signUp.subscribe(() => {}));
  await settle();
  return signUp;
}
/** What comes of it, once it is through. */
async function change(signUp: CupSignUp, to: boolean): Promise<unknown> {
  let result: unknown = 'no answer yet';
  void signUp.change(to).then((problem) => { result = problem; });
  await settle(1_000);
  return result;
}
const asked = () => server.asked.map(({ updates }) => Object.keys(updates)).filter((paths) => paths.some((path) => path.startsWith('cup/')));
const kept = () => [server.value(COUNT), server.value(ENTRY), server.value(STAMP)];
/** Of the real rules, the one that a change sent twice meets: a row comes only where there is none, and goes only where there is one. */
const ONE_ROW: FakeServer['rule'] = ({ updates, root }) => !(ENTRY in updates) || (root(ENTRY) === null) !== (updates[ENTRY] === null);

beforeEach(() => {
  vi.useFakeTimers({ now: TODAY - HOUR });
  server = new FakeServer();
  server.put({ config: { ...productionConfig(), cups: { [K]: times(TODAY), [NEXT]: times(LATER) } } });
});
afterEach(() => {
  for (const stop of opened.splice(0)) stop();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it('the cup to sign up for: the one that is on until its hours are over, then the next one', () => {
  const calendar = [{ k: K, ...times(TODAY) }, { k: NEXT, ...times(LATER) }];
  const at = (now: number) => cupToJoin(cupsAt(calendar, now), now)?.k ?? null;
  expect([TODAY - WEEK, TODAY - 1, TODAY, TODAY + 3 * HOUR - 1].map(at)).toEqual([K, K, K, K]);
  expect([TODAY + 3 * HOUR, TODAY + 4 * HOUR, LATER + 3 * HOUR - 1].map(at)).toEqual([NEXT, NEXT, NEXT]);
  expect(at(LATER + 3 * HOUR)).toBeNull();
});

describe('what is known', () => {
  it('the number, and for an account whether it is in: read only while somebody looks', async () => {
    server.put({ [COUNT]: 4, [ENTRY]: 5 });
    const page = poster(server, 'me1', 'Fox');
    const signUp = await open(page);
    expect(cupSignUpOf(page.ctx)).toBe(signUp);
    expect([page.listening(COUNT), page.listening(ENTRY), signUp.cup?.k]).toEqual([0, 0, K]);
    const heard = vi.fn();
    const offs = [signUp.subscribe(heard), signUp.subscribe(() => {})];
    expect([signUp.count, signUp.isIn]).toEqual([null, null]); // not known yet
    await settle();
    expect([signUp.count, signUp.isIn]).toEqual([4, true]);
    heard.mockClear();
    server.put({ [COUNT]: 7 });
    await settle();
    expect([signUp.count, heard.mock.calls.length]).toEqual([7, 1]);
    offs[0]();
    expect([page.listening(COUNT), page.listening(ENTRY)]).toEqual([1, 1]);
    offs[1]();
    expect([page.listening(COUNT), page.listening(ENTRY)]).toEqual([0, 0]);
    expect(page.log.filter((entry) => /^get .*cup/.test(entry))).toEqual([]);
  });

  it('no number there: nobody has; nor is a damaged one shown', async () => {
    const signUp = await look(poster(server, 'me1', 'Fox'));
    for (const [n, shown] of [[null, 0], [3, 3], [-2, 0], ['7', 0], [{ x: 1 }, 0]] as const) {
      server.put({ [COUNT]: n });
      await settle();
      expect([n, signUp.count]).toEqual([n, shown]);
    }
  });

  it('a guest: the number alone, and the own row from the moment of the account', async () => {
    server.put({ [COUNT]: 4 });
    const page = guest(server, 'me1');
    const signUp = await look(page);
    expect([signUp.count, signUp.isIn, page.listening(ENTRY)]).toEqual([4, null, 0]);
    const { sdk, auth } = page.client;
    await sdk.auth.linkWithCredential(auth.currentUser!, sdk.auth.EmailAuthProvider.credential('gus@test.invalid', 'not-a-real-password'));
    await settle();
    expect([signUp.count, signUp.isIn, page.listening(COUNT), page.listening(ENTRY)]).toEqual([4, false, 1, 1]);
  });

  it('when the hours are over it is about the next cup, and at no moment with the number of the last one', async () => {
    vi.setSystemTime(TODAY + 2 * HOUR);
    server.put({ [COUNT]: 9, [ENTRY]: 5, [cupCountPath(NEXT)]: 2 });
    const page = poster(server, 'me1', 'Fox');
    const signUp = await look(page);
    const seen = new Set<string>();
    signUp.subscribe(() => seen.add(`${signUp.cup?.k} ${signUp.count} ${signUp.isIn}`));
    await settle(HOUR);
    expect([...seen]).toEqual([`${K} 9 true`, `${NEXT} null null`, `${NEXT} 2 null`, `${NEXT} 2 false`]);
    expect([page.listening(COUNT), page.listening(ENTRY), page.listening(cupCountPath(NEXT)), page.listening(cupEntryPath(NEXT, 'me1'))]).toEqual([0, 0, 1, 1]);
  });

  it('no cup in the calendar: nothing to read, and nothing to sign up for', async () => {
    server.put({ 'config/cups': null });
    const page = poster(server, 'me1', 'Fox');
    const signUp = await look(page);
    expect([signUp.cup, signUp.count, await change(signUp, true), asked()]).toEqual([null, null, null, []]);
    expect(page.log.filter((entry) => /^listen cup/.test(entry))).toEqual([]);
  });

  it('a number that can\'t be read stays unknown', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    server.mayRead = (path) => path !== COUNT;
    const signUp = await look(poster(server, 'me1', 'Fox'));
    expect([signUp.count, signUp.isIn, warn.mock.calls.length]).toEqual([null, false, 1]);
  });
});

describe('signing up, and taking it back', () => {
  it('the row, the number and the time in one update; another player sees the number move', async () => {
    server.put({ [COUNT]: 4 });
    const [mine, theirs] = [await look(poster(server, 'me1', 'Fox')), await look(guest(server, 'gus1'))];
    const before = server.now();
    expect(await change(mine, true)).toBeNull();
    expect([asked(), kept()]).toEqual([[[ENTRY, COUNT, STAMP]], [5, expect.any(Number), { at: expect.any(Number) }]]);
    expect(server.value(ENTRY)).toBeGreaterThanOrEqual(before);
    expect(server.value(`${STAMP}/at`)).toBe(server.value(ENTRY));
    expect([mine.isIn, mine.count, theirs.count, theirs.isIn]).toEqual([true, 5, 5, null]);
    expect(await change(mine, false)).toBeNull();
    expect([asked()[1], kept()]).toEqual([[ENTRY, COUNT], [4, null, { at: expect.any(Number) }]]);
    expect([mine.isIn, mine.count, theirs.count]).toEqual([false, 4, 4]);
  });

  it('again within a minute: nothing is sent; after it, it is', async () => {
    const page = poster(server, 'me1', 'Fox');
    const signUp = await look(page);
    server.put({ [STAMP]: { at: server.now() } });
    vi.advanceTimersByTime(CUP_SIGN_UP_GAP_MS); // by the server's clock; this page's is behind
    expect([await change(signUp, true), asked(), signUp.isIn, signUp.busy]).toEqual(['early', [], false, false]);
    await settle(CLOCK_AHEAD_MS);
    expect([await change(signUp, true), asked().length, signUp.isIn]).toEqual([null, 1, true]);
  });

  it('taking it back is free: nothing is read for it', async () => {
    server.put({ [COUNT]: 4, [ENTRY]: 5, [STAMP]: { at: server.now() } });
    const page = poster(server, 'me1', 'Fox');
    const signUp = await look(page);
    page.log.length = 0;
    expect([await change(signUp, false), page.log, server.value(COUNT)]).toEqual([null, [`update ${ENTRY} ${COUNT}`], 3]);
  });

  it('without a connection nothing is sent, then or later', async () => {
    const page = poster(server, 'me1', 'Fox');
    const signUp = await look(page);
    page.setConnected(false);
    expect([await change(signUp, true), signUp.isIn, signUp.busy]).toEqual(['offline', false, false]);
    page.setConnected(true);
    await settle(1_000);
    expect(asked()).toEqual([]);
  });

  it('the connection goes meanwhile: after 15 s the page says that no answer has come, and nothing else goes out until it has', async () => {
    const page = poster(server, 'me1', 'Fox');
    const signUp = await look(page);
    server.rule = ONE_ROW;
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const state = () => [signUp.busy, signUp.unanswered, signUp.isIn];
    for (const [to, count] of [[true, 1], [false, null]] as const) {
      page.loseAnswers = 1; // the server has taken it, and nobody hears of it
      server.asked.length = 0;
      expect([await change(signUp, to), ...state()]).toEqual(['no answer yet', true, false, to]);
      await settle(ANSWER_MS);
      expect([...state(), server.value(COUNT) || null]).toEqual([true, true, to, count]);
      expect([await change(signUp, !to), asked().length]).toEqual([null, 1]);
      page.setConnected(true); // the SDK sends it again, and the server has it already
      await settle();
      expect([...state(), asked().length, server.value(COUNT) || null]).toEqual([false, false, to, 2, count]);
    }
  });

  it('a line that has gone silent without the page knowing it: the change goes out when it is back, and the page has said so', async () => {
    server.put({ [COUNT]: 4, [ENTRY]: 5 });
    const page = poster(server, 'me1', 'Fox');
    const signUp = await look(page);
    page.setConnected(false);
    vi.spyOn(page.presence, 'isConnected').mockReturnValue(true);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await change(signUp, false)).toBe('no answer yet');
    await settle(ANSWER_MS);
    expect([signUp.unanswered, signUp.isIn, server.value(COUNT)]).toEqual([true, false, 4]);
    page.setConnected(true);
    await settle();
    expect([signUp.busy, signUp.unanswered, signUp.isIn, server.value(COUNT)]).toEqual([false, false, false, 3]);
  });

  it('a refusal: what the page showed at once is taken back, and it says so', async () => {
    server.put({ [COUNT]: 4 });
    const warn = vi.spyOn(console, 'warn');
    const signUp = await look(poster(server, 'me1', 'Fox'));
    server.rule = () => false;
    const seen: unknown[] = [];
    signUp.subscribe(() => seen.push(signUp.count));
    expect(await change(signUp, true)).toBe('refused');
    expect([seen.includes(5), signUp.count, signUp.isIn, warn.mock.calls.length]).toEqual([true, 4, false, 0]);
  });

  it('two tabs of one player at the same moment: one is refused, and both say that the player is in', async () => {
    const tabs = [await look(poster(server, 'me1', 'Fox')), await look(poster(server, 'me1', 'Fox'))];
    server.rule = ONE_ROW;
    for (const [to, count] of [[true, 1], [false, null]] as const) {
      server.asked.length = 0;
      const all = tabs.map((tab) => tab.change(to));
      await settle(1_000);
      expect([await Promise.all(all), server.asked.map(({ ok }) => ok)]).toEqual([[null, null], [true, false]]);
      expect([server.value(COUNT) || null, ...tabs.map((tab) => tab.isIn)]).toEqual([count, to, to]);
    }
  });

  it('a double click is one change: the second one is not even looked at, however fast the server is', async () => {
    const signUp = await look(poster(server, 'me1', 'Fox'));
    const first = signUp.change(true);
    expect(signUp.busy).toBe(true);
    await settle(300); // answered long ago
    expect([signUp.isIn, signUp.busy, await signUp.change(false)]).toEqual([true, true, null]);
    await settle(200);
    expect([await first, signUp.busy, asked().length, signUp.isIn]).toEqual([null, false, 1, true]);
  });
});
