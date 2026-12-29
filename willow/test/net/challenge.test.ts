// Challenges to friends on two pages (net/challenge.ts): the states of both, the clock, the races,
// answers that get lost, and what goes over the wire.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { atWillow, obstacleOf, ownChallenges, type ChallengeState, type ObstacleFacts } from '../../src/net/challenge';
import { CHALLENGE_NO, LIMITS, PROTOCOL_VERSION, activePath, challengePath, declineChallengeUpdate, metaPath, type PresenceStatus } from '../../src/net/contract';
import { LATENCY_MS } from './chat-fakes';
import { Friends, challengeMs, settle, type Player } from './challenge-fakes';
import { fakePresence } from './matchmaking.fakes';

let w: Friends;
let ann: Player;
let ben: Player;
beforeEach(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-28T12:00:00Z'));
  w = new Friends();
  [ann, ben] = [await w.player('Ann'), await w.player('Ben')];
});
afterEach(() => {
  for (const player of [ann, ben]) {
    player.challenges.dispose();
    expect(player.holds, `${player.name}'s holds on the connection`).toBe(0);
  }
  vi.useRealTimers();
});

const asPlayer = ({ uid, name }: Player) => ({ uid, name });
const phase = (player: Player) => player.challenges.state().phase;
const state = (player: Player) => player.challenges.state();
const row = (player: Player) => w.server.value(challengePath(player.uid));
const from = (player: Player) => player.challenges.incoming().map((one) => one.from);
const wrote = (player: Player) => player.page.log.filter((line) => /^(update|set|remove) /.test(line));
const ended = (player: Player) => {
  const now = state(player);
  return now.phase === 'ended' ? [now.why, now.with.name, ...(now.text ? [now.text] : [])] : now;
};
/** `one` challenges `other`, and both pages know. */
const challenged = async (one = ann, other = ben) => {
  void one.challenges.challenge(asPlayer(other));
  await settle();
  expect(phase(one)).toBe('waiting');
  expect(from(other)).toContainEqual(asPlayer(one));
};
/** Both pages go to the one match there is, and it names both. */
const bothStart = (one = ann, other = ben) => {
  const all = w.matches();
  expect(all).toHaveLength(1);
  const [[mid, a, b]] = all;
  expect([a, b].sort()).toEqual([one.uid, other.uid].sort());
  expect([state(one), state(other)]).toEqual([{ phase: 'starting', with: asPlayer(other), mid }, { phase: 'starting', with: asPlayer(one), mid }]);
  return mid;
};

describe('from the press to the match', () => {
  it('goes out, shows up with the name and the time that is left, and a yes starts the match on both pages', async () => {
    const news = vi.fn();
    ann.challenges.subscribe(news);
    const pressed = ann.challenges.challenge(asPlayer(ben));
    expect(state(ann)).toEqual({ phase: 'sending', to: asPlayer(ben) });
    expect(ann.holds).toBe(1);
    await settle();
    await pressed;
    const { at } = row(ann);
    expect(row(ann)).toEqual({ to: ben.uid, n: 'Ann', at, v: PROTOCOL_VERSION });
    expect(state(ann)).toEqual({ phase: 'waiting', to: asPlayer(ben), until: at + challengeMs });
    expect(ben.challenges.incoming()).toEqual([{ from: asPlayer(ann), at, until: at + challengeMs }]);

    void ben.challenges.accept(ann.uid);
    expect(state(ben)).toEqual({ phase: 'accepting', from: asPlayer(ann) });
    expect(from(ben)).toEqual([]);
    await settle();
    bothStart();
    expect([row(ann), row(ben)]).toEqual([null, null]);
    expect(news).toHaveBeenCalled();
    for (const player of [ann, ben]) {
      player.challenges.reset();
      expect(state(player)).toEqual({ phase: 'idle' });
      expect(player.holds).toBe(0);
    }
  });

  it('the row never stands without its onDisconnect: that goes out first', async () => {
    await challenged();
    const at = (start: string) => ann.page.log.findIndex((line) => line.startsWith(start));
    expect(at(`armed ${challengePath(ann.uid)}`)).toBeGreaterThan(-1);
    expect(at(`armed ${challengePath(ann.uid)}`)).toBeLessThan(at('update chal/'));
    expect(ann.page.log.filter((line) => line.startsWith('armed'))).toHaveLength(1);
  });

  it('a no ends it on both pages, at once where it was pressed', async () => {
    await challenged();
    void ben.challenges.decline(ann.uid);
    expect(from(ben)).toEqual([]);
    await settle();
    expect(ended(ann)).toEqual(['declined', 'Ben']);
    expect(row(ann)).toBeNull();
    expect(state(ben)).toEqual({ phase: 'idle' });
    expect(w.matches()).toEqual([]);
  });

  it('is never open for longer than its time, where the page\'s clock is behind the servers\'', async () => {
    ann.page.clockBehindMs = 700;
    await challenged();
    const { until } = state(ann) as Extract<ChallengeState, { phase: 'waiting' }>;
    expect(until - ann.page.ctx.serverNow()).toBeLessThanOrEqual(challengeMs);
    expect(until).toBeLessThan(row(ann).at + challengeMs);
  });

  it('without an answer it runs out: at the friend with its time, at the challenger a second later', async () => {
    await challenged();
    const { until } = ben.challenges.incoming()[0];
    const news = vi.fn();
    ben.challenges.subscribe(news);
    await vi.advanceTimersByTimeAsync(until - w.server.now() - 1);
    expect(from(ben)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(from(ben)).toEqual([]);
    expect(news).toHaveBeenCalled();
    expect(phase(ann)).toBe('waiting');
    await settle(1_500);
    expect(ended(ann)).toEqual(['expired', 'Ben']);
    expect(row(ann)).toBeNull();
  });

  it('taken back: the friend sees nothing any more; one that has not gone out yet never does', async () => {
    await challenged();
    void ann.challenges.takeBack();
    await settle();
    expect(ended(ann)).toEqual(['takenBack', 'Ben']);
    expect([row(ann), from(ben)]).toEqual([null, []]);

    const cyd = await w.player('Cyd');
    const before = wrote(ann).length;
    void ann.challenges.challenge(asPlayer(cyd)); // the gap of five seconds is not over
    await settle();
    expect(phase(ann)).toBe('sending');
    void ann.challenges.takeBack();
    await settle(20_000);
    expect(ended(ann)).toEqual(['takenBack', 'Cyd']);
    expect(wrote(ann)).toHaveLength(before);
    cyd.challenges.dispose();
  });

  it('ends with the friendship: theirs gets a no, and mine is taken back', async () => {
    await challenged();
    ben.challenges.partWith('somebody');
    await settle();
    expect([phase(ann), from(ben)]).toEqual(['waiting', [asPlayer(ann)]]);
    ben.challenges.partWith(ann.uid);
    await settle();
    expect([ended(ann), from(ben), row(ann)]).toEqual([['declined', 'Ben'], [], null]);

    await challenged(ben, ann);
    ben.challenges.partWith('somebody');
    await settle();
    expect(phase(ben)).toBe('waiting');
    ben.challenges.partWith(ann.uid);
    await settle();
    expect([ended(ben), from(ann), row(ben)]).toEqual([['takenBack', 'Ann'], [], null]);
  });

  it('taken back while it is on its way: it goes as soon as it has arrived', async () => {
    void ann.challenges.challenge(asPlayer(ben));
    await settle(3 * LATENCY_MS); // the rate rows are read, and the update is on its way
    expect(wrote(ann)).toHaveLength(1);
    expect(phase(ann)).toBe('sending');
    void ann.challenges.takeBack();
    await settle();
    expect(ended(ann)).toEqual(['takenBack', 'Ben']);
    expect(row(ann)).toBeNull();
  });

  it('one at a time: another press while one is under way does nothing', async () => {
    const cyd = await w.player('Cyd');
    await challenged();
    await ann.challenges.challenge(asPlayer(cyd));
    await settle();
    expect(state(ann)).toMatchObject({ phase: 'waiting', to: asPlayer(ben) });
    expect(from(cyd)).toEqual([]);
    cyd.challenges.dispose();
  });
});

describe('at the same moment', () => {
  // As in the lobby, which follows the own match: then get() answers from what that listener has heard.
  beforeEach(() => {
    for (const { page, uid } of [ann, ben]) {
      const { onValue, ref } = page.client.sdk.database;
      onValue(ref(page.client.db, activePath(uid)), () => {});
    }
  });

  it('a yes that the server takes before the challenge is taken back counts, on both pages', async () => {
    await challenged();
    void ben.challenges.accept(ann.uid);
    await vi.advanceTimersByTimeAsync(1);
    void ann.challenges.takeBack();
    await settle(2_000);
    bothStart();
    expect(row(ann)).toBeNull();
  });

  it('a yes that was faster counts too when the first look for the match fails', async () => {
    await challenged();
    void ben.challenges.accept(ann.uid);
    await settle(LATENCY_MS);
    const [[mid]] = w.matches();
    ann.page.failReads.set(metaPath(mid), new Error('no answer'));
    void ann.challenges.takeBack();
    await settle(2_000);
    bothStart();
    expect(ann.errors.map(([, what]) => what)).toEqual(['read']);
  });

  it('a yes that comes after it does not', async () => {
    await challenged();
    void ann.challenges.takeBack();
    await vi.advanceTimersByTimeAsync(1);
    void ben.challenges.accept(ann.uid);
    await settle(2_000);
    expect([ended(ann), ended(ben)]).toEqual([['takenBack', 'Ben'], ['takenBack', 'Ann']]);
    expect(w.matches()).toEqual([]);
    expect([w.server.value(activePath(ann.uid)), w.server.value(activePath(ben.uid))]).toEqual([null, null]);
  });

  it('a yes in the last moment counts, and one after the end says so', async () => {
    await challenged();
    await vi.advanceTimersByTimeAsync(ben.challenges.incoming()[0].until - w.server.now() - 2 * LATENCY_MS);
    void ben.challenges.accept(ann.uid);
    await settle(3_000);
    bothStart();
    for (const player of [ann, ben]) player.challenges.reset();

    w.server.put({ active: null, matches: null });
    await challenged();
    await vi.advanceTimersByTimeAsync(ben.challenges.incoming()[0].until - w.server.now() - 1);
    void ben.challenges.accept(ann.uid);
    await settle(3_000);
    expect([ended(ben), ended(ann)]).toEqual([['expired', 'Ann'], ['expired', 'Ben']]);
    expect(w.matches()).toEqual([]);
  });

  it('two friends who challenge each other have both said yes: one match, without another press', async () => {
    const asked: unknown[] = [];
    for (const player of [ann, ben]) player.challenges.subscribe(() => asked.push(...from(player)));
    void ann.challenges.challenge(asPlayer(ben));
    void ben.challenges.challenge(asPlayer(ann));
    await settle(3_000);
    expect(asked).toEqual([]); // there is nothing to ask either of them any more
    bothStart();
    expect([row(ann), row(ben)]).toEqual([null, null]);
  });

  it('when the page that would go first does not, the other one says yes', async () => {
    await challenged();
    ann.challenges.dispose(); // its row is still there, and it does nothing more
    w.server.put({ [challengePath(ann.uid)]: null });
    await settle();
    void ben.challenges.challenge(asPlayer(ann));
    await settle();
    expect(phase(ben)).toBe('waiting');
    w.server.put({ [challengePath(ann.uid)]: { to: ben.uid, n: 'Ann', at: w.server.now(), v: PROTOCOL_VERSION } });
    await settle(1_000);
    expect(phase(ben)).toBe('waiting');
    await settle(1_000);
    expect(phase(ben)).toBe('starting');
    expect(w.matches()).toHaveLength(1);
  });

  it('challenging a friend who has asked already is the yes', async () => {
    await challenged();
    void ben.challenges.challenge(asPlayer(ann));
    expect(phase(ben)).toBe('accepting');
    await settle();
    bothStart();
    expect(w.server.asked.filter(({ uid, updates }) => uid === ben.uid && challengePath(ben.uid) in updates && updates[challengePath(ben.uid)] !== null)).toEqual([]);
  });

  it('two devices say yes: both open the one match', async () => {
    const second = await w.player('Ben'); // the same uid, on another page
    await challenged();
    expect(from(second)).toEqual([asPlayer(ann)]);
    void ben.challenges.accept(ann.uid);
    void second.challenges.accept(ann.uid);
    await settle(2_000);
    const mid = bothStart();
    expect(state(second)).toEqual({ phase: 'starting', with: asPlayer(ann), mid });
    second.challenges.dispose();
  });

  it("a queue that pairs the friend first wins: there is no match out of the challenge", async () => {
    await challenged();
    w.server.put({ [activePath(ben.uid)]: '-Mother00000000000001', 'matches/-Mother00000000000001/meta': { a: 'uCyd', b: ben.uid, mode: 'casual', v: 9, at: 1 } });
    void ben.challenges.accept(ann.uid);
    await settle(1_000);
    expect(ended(ben)).toEqual(['failed', 'Ann']);
    expect(w.matches()).toHaveLength(1);
    expect(phase(ann)).toBe('waiting'); // until the friend's presence says that they play
    w.server.put({ [`presence/${ben.uid}/st`]: 'match' });
    await settle(6_000);
    expect(ended(ann)).toEqual(['busy', 'Ben']);
    expect(row(ann)).toBeNull();
  });
});

describe('with one of their own out', () => {
  let cyd: Player;
  beforeEach(async () => {
    cyd = await w.player('Cyd');
    await challenged(ann, ben);
    await challenged(cyd, ann);
  });
  afterEach(() => cyd.challenges.dispose());

  it("a yes to somebody else takes it back in the same update", async () => {
    void ann.challenges.accept(cyd.uid);
    await settle();
    bothStart(ann, cyd);
    expect([row(ann), from(ben)]).toEqual([null, []]);
    expect([ann.page.listening(challengePath(ann.uid)), ann.page.listening(`presence/${ben.uid}`)]).toEqual([0, 0]);
    const [last] = w.server.asked.filter(({ uid }) => uid === ann.uid).slice(-1);
    expect(last.updates).toHaveProperty([challengePath(ann.uid)], null);
  });

  it('a yes that comes too late takes it away all the same', async () => {
    w.server.put({ [challengePath(cyd.uid)]: null }); // not heard of yet
    void ann.challenges.accept(cyd.uid);
    await settle(2_000);
    expect(ended(ann)).toEqual(['takenBack', 'Cyd']);
    expect([row(ann), w.matches()]).toEqual([null, []]);
  });

  it('one that has not gone out yet never does', async () => {
    const dan = await w.player('Dan');
    void ann.challenges.takeBack();
    await settle();
    void ann.challenges.challenge(asPlayer(dan)); // the gap of five seconds is not over
    await settle();
    expect(phase(ann)).toBe('sending');
    void ann.challenges.accept(cyd.uid);
    await settle(20_000);
    expect(ann.challenges.state()).toMatchObject({ phase: 'starting', with: asPlayer(cyd) });
    expect(w.server.asked.filter(({ updates }) => (updates[challengePath(ann.uid)] as { to?: string } | null)?.to === dan.uid)).toEqual([]);
    dan.challenges.dispose();
  });

  it('the friend who was waited for says yes at that moment: that match starts', async () => {
    void ben.challenges.accept(ann.uid);
    await vi.advanceTimersByTimeAsync(1);
    void ann.challenges.accept(cyd.uid);
    await settle(2_000);
    bothStart(ann, ben);
    expect(row(ann)).toBeNull();
  });
});

describe('the connection', () => {
  const OFFLINE = 'No connection. Try again when it is back';

  it('drops for the challenger: the challenge has gone with it, and the page says so at once', async () => {
    await challenged();
    await ann.drop();
    expect(ended(ann)).toEqual(['failed', 'Ben', OFFLINE]);
    await settle();
    expect(from(ben)).toEqual([]);
    expect(ann.holds).toBe(1); // a yes may have been faster
    await ann.back();
    await settle(1_000);
    expect([ended(ann), ann.holds]).toEqual([['failed', 'Ben', OFFLINE], 0]);
  });

  it('drops right after the yes: the match is found when it is back', async () => {
    await challenged();
    await ann.drop({ late: true });
    void ben.challenges.accept(ann.uid);
    await settle();
    expect([phase(ann), phase(ben)]).toEqual(['ended', 'starting']);
    ann.challenges.reset(); // read, and put away
    ann.late(); // now the server notices, and removes the row with the answer in it
    await settle();
    await ann.back();
    await settle(1_000);
    bothStart();
    ann.challenges.reset();
    expect(ann.holds).toBe(0);
  });

  it('is back, and the player is busy with another friend: the match that was missed is left to the lobby', async () => {
    const cyd = await w.player('Cyd');
    await challenged();
    void cyd.challenges.challenge(asPlayer(ann));
    await settle();
    await ann.drop({ late: true });
    void ben.challenges.accept(ann.uid);
    await settle();
    const seen: string[] = [];
    ann.challenges.subscribe(() => void (seen.at(-1) === phase(ann) || seen.push(phase(ann))));
    void ann.back();
    void ann.challenges.accept(cyd.uid);
    await settle(1_000);
    expect(seen).toEqual(['ended', 'accepting', 'ended']);
    expect(ended(ann)).toEqual(['failed', 'Cyd']);
    expect(w.matches()).toHaveLength(1);
    cyd.challenges.dispose();
  });

  it('comes back when the match is void, or not at all: the page keeps nothing for it', async () => {
    await challenged();
    await ann.drop({ late: true });
    void ben.challenges.accept(ann.uid);
    await settle(LIMITS.noShowMs - 1_000);
    expect(ann.holds).toBe(1);
    await settle(2_000);
    expect(ann.holds).toBe(0);
    await ann.back();
    await settle(1_000);
    expect(phase(ann)).toBe('ended');
  });

  it('is away when the page goes: it is let go at once, and nothing is looked for', async () => {
    await challenged();
    await ann.drop();
    ann.challenges.dispose();
    expect(ann.holds).toBe(0);
    ann.page.log.length = 0;
    await ann.back();
    await settle(1_000);
    expect(ann.page.log).toEqual([]);
  });

  it('blinks: the challenge has ended, although the server hears late that the old connection has', async () => {
    await challenged();
    await ann.drop({ late: true });
    expect(from(ben)).toEqual([asPlayer(ann)]);
    await ann.back();
    await settle(1_000);
    expect(ended(ann)).toEqual(['failed', 'Ben', OFFLINE]);
    expect([row(ann), from(ben)]).toEqual([null, []]);
  });

  it('drops before the challenge is out: it goes out on the next one, which removes it at its end', async () => {
    const { database } = ann.page.client.sdk;
    const { onDisconnect } = database;
    let drops = 1;
    Object.assign(database, {
      onDisconnect: (...target: Parameters<typeof onDisconnect>) => ({
        remove: () => {
          const armed = onDisconnect(...target).remove();
          if (drops-- > 0) void ann.drop(); // the challenge itself is still to be sent
          return armed;
        },
      }),
    });
    void ann.challenges.challenge(asPlayer(ben));
    await settle();
    expect([phase(ann), row(ann)]).toEqual(['sending', null]);
    await ann.back();
    await settle();
    expect([phase(ann), from(ben)]).toEqual(['waiting', [asPlayer(ann)]]);
    await ann.drop();
    await settle();
    expect([row(ann), from(ben)]).toEqual([null, []]);
  });

  it('loses the answer to the challenge: it went with the connection, and that is what the page says', async () => {
    ann.page.loseAnswers = 1;
    void ann.challenges.challenge(asPlayer(ben));
    await settle();
    expect(phase(ann)).toBe('sending');
    await ann.drop();
    await ann.back();
    await settle(3_000);
    expect(ended(ann)).toEqual(['failed', 'Ben']);
    expect([row(ann), from(ben)]).toEqual([null, []]);
  });

  it('loses the answer to the yes: the match is there all the same, and only once', async () => {
    await challenged();
    ben.page.loseAnswers = 1;
    void ben.challenges.accept(ann.uid);
    await settle();
    expect([phase(ann), phase(ben)]).toEqual(['starting', 'accepting']);
    await ben.back();
    await settle(1_000);
    bothStart();
  });

  it('without one there is nothing to accept, and nothing goes out', async () => {
    await challenged();
    const news = vi.fn();
    ben.challenges.subscribe(news);
    await ben.drop();
    expect(ben.challenges.incoming()).toEqual([]);
    expect(news).toHaveBeenCalledTimes(1);
    const before = wrote(ben).length;
    await ben.challenges.accept(ann.uid);
    await ben.challenges.decline(ann.uid);
    void ben.challenges.challenge(asPlayer(ann));
    await settle();
    expect(ended(ben)).toEqual(['failed', 'Ann', OFFLINE]);
    expect(wrote(ben)).toHaveLength(before);
    await ben.back();
    expect(from(ben)).toEqual([asPlayer(ann)]);
  });

  it('of the friend: a blink ends nothing, a longer absence does', async () => {
    await challenged();
    await ben.drop();
    await settle(3_000);
    await ben.back();
    await settle(6_000);
    expect(phase(ann)).toBe('waiting');
    await ben.drop();
    await settle(6_000);
    expect(ended(ann)).toEqual(['gone', 'Ben']);
    expect(row(ann)).toBeNull();
  });
});

describe('beside the queue', () => {
  it('nobody challenges while they search', async () => {
    ann.search.on = true;
    void ann.challenges.challenge(asPlayer(ben));
    await settle();
    expect(ended(ann)).toEqual(['failed', 'Ben', "You're searching for a match"]);
    expect(wrote(ann)).toEqual([]);
  });

  it('a yes ends the search first', async () => {
    await challenged();
    ben.search.on = true;
    w.server.put({ [`mm/q/${ben.uid}`]: { at: w.server.now(), v: PROTOCOL_VERSION } });
    let left = () => {};
    ben.search.cancel.mockImplementation(() => new Promise((resolve) => { left = () => { ben.search.on = false; resolve(); }; }));
    void ben.challenges.accept(ann.uid);
    await settle();
    expect(ben.search.cancel).toHaveBeenCalledTimes(1);
    expect(wrote(ben)).toEqual([]);
    left();
    await settle();
    bothStart();
    expect(w.server.value(`mm/q/${ben.uid}`)).toBeNull();
  });

  it('a yes goes nowhere when the connection drops while the search ends', async () => {
    await challenged();
    ben.search.on = true;
    ben.search.cancel.mockImplementation(async () => void ben.page.setConnected(false));
    void ben.challenges.accept(ann.uid);
    await settle();
    expect(ended(ben)).toEqual(['failed', 'Ann', 'No connection. Try again when it is back']);
    expect(wrote(ben)).toEqual([]);
  });

  it('a search of the challenger takes the challenge back', async () => {
    await challenged();
    ann.search.on = true;
    const { update, ref } = ann.page.client.sdk.database as any;
    void update(ref(ann.page.client.db), { [`mm/q/${ann.uid}`]: { at: w.server.now(), v: PROTOCOL_VERSION }, [challengePath(ann.uid)]: null });
    await settle(1_000);
    expect(ended(ann)).toEqual(['takenBack', 'Ben']);
    expect(from(ben)).toEqual([]);
  });
});

describe('what the server refuses', () => {
  it('says that the friend has gone or plays, and otherwise only that it did not work', async () => {
    for (const [there, why, text] of [
      [{ on: false }, 'gone', undefined],
      [{ on: true, st: 'match' }, 'busy', undefined],
      [{ on: true, st: 'queue' }, 'busy', undefined],
      [{ on: true, st: 'lobby' }, 'failed', undefined],
      [{ on: true, st: 'willow' }, 'failed', undefined],
    ] as const) {
      w.server.put({ [`presence/${ben.uid}`]: there, [activePath(ben.uid)]: '-Mother00000000000002' });
      void ann.challenges.challenge(asPlayer(ben));
      await settle(2_000);
      expect(ended(ann)).toEqual([why, 'Ben', ...(text ? [text] : [])]);
    }
    expect(row(ann)).toBeNull();
  });

  it('the same friend again too soon: the page knows and says when, also after a no', async () => {
    await challenged();
    void ben.challenges.decline(ann.uid);
    await settle();
    expect(ann.challenges.readyAt(ben.uid)).toBeGreaterThan(w.server.now() + 28_000);
    expect(ann.challenges.readyAt('uCyd')).toBe(0);
    const before = wrote(ann).length;
    void ann.challenges.challenge(asPlayer(ben));
    await settle();
    expect(ended(ann)).toEqual(['failed', 'Ben', expect.stringMatching(/^You can challenge Ben again in (29|30) s$/)]);
    expect(wrote(ann)).toHaveLength(before);
    await settle(30_000);
    await challenged();
  });

  it("today's are used up", async () => {
    w.server.put({ 'config/limits/chalDay': 0 });
    await settle();
    void ann.challenges.challenge(asPlayer(ben));
    await settle();
    expect(ended(ann)).toEqual(['failed', 'Ben', expect.stringContaining("You've used up today's challenges (0)")]);
  });
});

describe('who hears of challenges', () => {
  const listens = (player: Player) => player.page.listening('chal');

  it('a page of an account, while they are switched on', async () => {
    expect(listens(ann)).toBe(1);
    await challenged();
    w.server.put({ 'config/flags/challenge': false });
    await settle();
    expect([listens(ann), listens(ben), from(ben), ben.challenges.isOpen()]).toEqual([0, 0, [], false]);
    void ben.challenges.challenge(asPlayer(ann));
    await settle();
    expect(ended(ben)).toEqual(['failed', 'Ann', 'Challenges are unavailable right now']);
    w.server.put({ 'config/flags/challenge': true, 'config/limits/chalAgainMs': null });
    await settle();
    expect([listens(ben), ben.challenges.isOpen()]).toEqual([0, false]);
    w.server.put({ 'config/limits/chalAgainMs': 0 });
    await settle();
    expect([listens(ben), ben.challenges.isOpen()]).toEqual([1, true]);
  });

  it('shows the newest first, and nothing that is answered, damaged, old or of another version', async () => {
    const now = w.server.now();
    const good = { to: ben.uid, n: 'Ann', at: now - 1_000, v: PROTOCOL_VERSION };
    w.server.put({
      'chal/uOne': good, 'chal/uTwo': { ...good, n: 'Two', at: now - 500 },
      'chal/uNo': { ...good, r: CHALLENGE_NO }, 'chal/uYes': { ...good, r: '-Mother00000000000003' },
      'chal/uOld': { ...good, at: now - challengeMs }, 'chal/uVersion': { ...good, v: PROTOCOL_VERSION + 1 },
      'chal/uNameless': { ...good, n: 7 }, 'chal/uTimeless': { ...good, at: 'now' }, 'chal/no-uid': good,
    });
    await settle();
    expect(from(ben).map(({ uid }) => uid)).toEqual(['uTwo', 'uOne']);
  });

  it('not a page of a guest: only accounts have friends', async () => {
    const gus = await w.player('Gus', false);
    expect(listens(gus)).toBe(0);
    gus.challenges.dispose();
  });

  it('takes a row away that nobody will ever take away, and tries that once', async () => {
    const gone = { to: ben.uid, n: 'Gone', at: w.server.now() - 4 * challengeMs, v: PROTOCOL_VERSION };
    w.server.put({ 'chal/uGone': gone });
    await settle();
    expect(w.server.value('chal/uGone')).toBeNull();
    w.server.rule = () => false;
    w.server.put({ 'chal/uStay': gone });
    await settle(5_000);
    expect(wrote(ben)).toEqual(['remove chal/uGone', 'remove chal/uStay']);
  });

  it('the page has one, until it is disposed of; then nothing is heard or written any more', async () => {
    expect(ownChallenges(ann.page.client)).toBe(ann.challenges);
    await challenged();
    const news = vi.fn();
    ann.challenges.subscribe(news);
    const before = wrote(ann).length;
    const followers = ann.page.presence.listenerCount();
    ann.challenges.dispose();
    expect(ownChallenges(ann.page.client)).toBeNull();
    expect(ann.page.presence.listenerCount()).toBe(followers - 1);
    expect([listens(ann), ann.page.listening(challengePath(ann.uid)), ann.page.listening(`presence/${ben.uid}`)]).toEqual([0, 0, 0]);
    void ben.challenges.decline(ann.uid);
    await settle(challengeMs * 2);
    expect(news).not.toHaveBeenCalled();
    expect(wrote(ann)).toHaveLength(before);
    expect(row(ann)?.r).toBe(CHALLENGE_NO); // its onDisconnect takes it away
    expect(declineChallengeUpdate(ann.uid)).toEqual({ [`${challengePath(ann.uid)}/r`]: CHALLENGE_NO });
  });
});

describe('atWillow', () => {
  /** Someone goes to Willow with this status; `mm()`: the matchmaker sets another one and tells its listeners. */
  function goes(status: PresenceStatus) {
    const presence = fakePresence();
    const heard = new Set<() => void>();
    const mm = (next: PresenceStatus) => {
      void presence.setStatus(next);
      for (const tell of [...heard]) tell();
    };
    mm(status);
    const leave = atWillow({ presence, mm: { subscribe: (tell) => { heard.add(tell as () => void); return () => { heard.delete(tell as () => void); }; } } });
    return { presence, mm, leave, heard };
  }

  it('says so for as long as the player is there', () => {
    const { presence, leave, heard } = goes('lobby');
    expect(presence.getStatus()).toBe('willow');
    leave();
    expect([presence.getStatus(), heard.size]).toEqual(['lobby', 0]);
  });

  it('whoever searches meanwhile searches, until the search ends there', () => {
    const { presence, mm, leave } = goes('queue');
    expect(presence.getStatus()).toBe('queue');
    mm('lobby');
    expect(presence.getStatus()).toBe('willow');
    leave();
    expect(presence.getStatus()).toBe('lobby');
  });

  it('leaves the status of a match that opens from there alone', () => {
    const { presence, mm, leave } = goes('lobby');
    mm('match');
    leave();
    expect(presence.getStatus()).toBe('match');
  });
});

describe('obstacleOf', () => {
  const free: ObstacleFacts = { state: { phase: 'idle' }, open: true, friend: true, activity: 'online', playing: false, searching: false, readyAt: 0, now: 1_000 };
  const ben = { uid: 'uBen', name: 'Ben' };

  it('nothing in the way', () => {
    expect(obstacleOf(free)).toBeNull();
    expect(obstacleOf({ ...free, activity: 'willow' })).toBeNull();
    expect(obstacleOf({ ...free, readyAt: 1_000 })).toBeNull();
    expect(obstacleOf({ ...free, state: { phase: 'ended', with: ben, why: 'declined', mine: true } })).toBeNull();
  });

  it.each<[string | null, Partial<ObstacleFacts>]>([
    ['closed', { open: false, friend: false }],
    ['notAFriend', { friend: false, playing: true }],
    ['youPlay', { playing: true, searching: true }],
    ['youSearch', { searching: true, activity: 'offline' }],
    ...(['sending', 'waiting', 'accepting', 'starting'] as const).map((p): [string, Partial<ObstacleFacts>] => ['youWait', { state: { phase: p, to: ben, from: ben, with: ben, until: 1, mid: 'm' } as unknown as ChallengeState }]),
    ['offline', { activity: 'offline', readyAt: 2_000 }],
    ['offline', { activity: null }],
    ['inMatch', { activity: 'match' }],
    ['searching', { activity: 'searching' }],
    ['tooSoon', { readyAt: 1_001 }],
  ])('%s', (what, facts) => {
    expect(obstacleOf({ ...free, ...facts })).toBe(what);
  });
});
