// Gaps, daily limits and slow mode: how often a player may act, whatever client it
// uses. SOCIAL.md §4.1 and the head of §4.3.
//
// The emulator's clock can't be set, so the gaps are really waited out, with the
// short test values of /config, and another day is a row of yesterday that the
// owner writes. A gap is tried again and again until it opens: every try that is
// over before its end must be refused, and the first one that begins after it must
// pass. That holds on a busy machine too.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { challengeUpdate } from '../../src/net/contract';
import * as C from '../../src/net/social-contract';
import { testConfig } from '../../tools/config/lib/config.mjs';
import { DB_EMU, RINGS, TS, sleep, type Player } from './helpers';
import { awayFromMidnight, byField, changed, openSocial, outcome, pushId, today, without, type Outcome, type Update, type Who, type World } from './social-world';

const LIMITS: Record<string, number> = { ...testConfig().limits };

/** Tries until the act is allowed, which must be at `time`. Returns how many tries were too early, and refused. */
async function opensAt(time: number, attempt: () => Promise<Outcome>): Promise<number> {
  for (let early = 0; ; ) {
    const begin = Date.now();
    const got = await attempt();
    const end = Date.now();
    if (begin >= time) {
      expect([got, `${begin - time} ms after it opened`]).toEqual(['ok', `${begin - time} ms after it opened`]);
      return early;
    }
    if (end < time) {
      expect([got, `${time - end} ms too early`]).toEqual(['denied', `${time - end} ms too early`]);
      early += 1;
    } else if (got === 'ok') return early; // the try was under way when it opened
    await sleep(25);
  }
}

describe.skipIf(!DB_EMU)('gaps, daily limits and slow mode', () => {
  let w: World;
  let ann: Player;
  beforeAll(async () => {
    await awayFromMidnight(60_000);
    w = await openSocial('limits');
    ann = await w.player('ann');
  });
  beforeEach(() => awayFromMidnight(20_000));
  afterAll(() => w?.close());

  // ---------------------------------------------------------------------------

  /** An act of each kind, always at another target: who is limited is the player, not what it aims at. */
  interface Kind {
    actor(): Promise<Who & { n?: string }>;
    act(who: Who & { n?: string }, i: number): Promise<Update>;
  }
  const partners = new Map<string, Player[]>();
  /** Two friends of the player, or two matches with them, by turns. */
  const partner = async (who: Who, i: number): Promise<Player> => {
    if (!partners.has(who.uid)) partners.set(who.uid, [await w.player('left'), await w.player('right')]);
    return (partners.get(who.uid) as Player[])[i % 2];
  };
  const matches = new Map<string, string>();
  const matchWith = async (who: Who, i: number): Promise<[string, Player]> => {
    const p = await partner(who, i);
    const key = `${who.uid}/${p.uid}`;
    if (!matches.has(key)) matches.set(key, await w.match(who, p));
    return [matches.get(key) as string, p];
  };
  const KINDS: Record<C.RateKind, Kind> = {
    chat: { actor: () => w.player('pat'), act: (who, i) => w.post(who, `post ${i}`) },
    mchat: { actor: async () => w.guest(), act: async (who, i) => w.say(who, (await matchWith(who, i))[0], C.emoteText('gg')) },
    dm: {
      actor: () => w.player('pat'),
      act: async (who, i) => {
        const p = await partner(who, i);
        await w.befriend(who, p);
        return w.dm(who, p, `message ${i}`);
      },
    },
    // Each act starts a chat with a player who is no friend.
    dmn: { actor: () => w.player('pat'), act: async (who, i) => w.chat(who, await w.player('new'), `hello ${i}`) },
    fr: { actor: () => w.player('pat'), act: async (who) => w.ask(who, await w.player('new')) },
    rep: {
      actor: async () => w.guest(),
      act: async (who, i) => {
        const [mid, p] = await matchWith(who, i);
        return w.report(who, p.uid, { k: 'player', mid });
      },
    },
    blk: { actor: async () => w.guest(), act: async (who, i) => w.block(who, `rude${i}`) },
    // The record of a casual dispute is a rule of mod/disputes; here its stamp alone.
    disp: { actor: async () => w.guest(), act: async (who) => ({ [C.ratePath(who.uid, 'disp')]: C.rateStamp(await w.s.get(C.ratePath(who.uid, 'disp')), today(), TS, pushId()) }) },
    chal: {
      actor: () => w.player('pat'),
      act: async (who) => {
        const friend = await w.player('new');
        await w.befriend(who, friend);
        return challengeUpdate({ from: who.uid, n: who.n as string, to: friend.uid, day: today(), rate: await w.s.get(C.ratePath(who.uid, 'chal')) }, TS);
      },
    },
  };
  const kinds = Object.keys(KINDS) as C.RateKind[];
  const rowOf = (who: Who, kind: C.RateKind): Promise<C.RateRow | null> => w.s.get(C.ratePath(who.uid, kind));
  /** This kind with its real test values, every other one without limits. */
  const only = (kind: C.RateKind, what: Array<'Ms' | 'Day'>) => w.config(Object.fromEntries(what.map((x) => [`limits/${kind}${x}`, LIMITS[`${kind}${x}`]])));
  const free = (kind: C.RateKind) => w.config({ [`limits/${kind}Ms`]: 0, [`limits/${kind}Day`]: 1e6 });

  it('the contract, the test config and this table know the same kinds', () => {
    expect(kinds).toEqual([...C.RATE_KINDS]);
    for (const kind of kinds) expect([kind, LIMITS[`${kind}Ms`] > 0, LIMITS[`${kind}Day`] > 1]).toEqual([kind, true, true]);
  });

  it.each(kinds)('%s: the next act waits for the gap after the last one, whomever it is aimed at', async (kind) => {
    const who = await KINDS[kind].actor();
    const gap = LIMITS[`${kind}Ms`];
    await only(kind, ['Ms']);
    await w.takes(who, await KINDS[kind].act(who, 0), 'the first one waits for nothing');
    let tries = 0;
    for (let i = 1; i <= 2; i++) {
      const next = await KINDS[kind].act(who, i);
      tries += await opensAt(((await rowOf(who, kind))?.at as number) + gap, () => w.send(who, next));
      expect((await rowOf(who, kind))?.n).toBe(i + 1);
    }
    expect(tries).toBeGreaterThan(2); // it was really tried too early
    // The gap is this player's own.
    const other = await KINDS[kind].actor();
    await w.takes(other, await KINDS[kind].act(other, 0), 'another player at once');
    await free(kind);
  });

  it.each(kinds)('%s: the day ends at its limit, and no lie about the count or the day goes past it', async (kind) => {
    const who = await KINDS[kind].actor();
    const cap = LIMITS[`${kind}Day`];
    await only(kind, ['Day']);
    for (let i = 1; i <= cap; i++) {
      await w.takes(who, await KINDS[kind].act(who, i), `act ${i} of ${cap}`);
      expect(await rowOf(who, kind)).toMatchObject({ d: today(), n: i });
    }
    const stamp = C.ratePath(who.uid, kind);
    const next = await KINDS[kind].act(who, cap + 1);
    const lie = (values: Update) => changed(next, stamp, values);
    expect(next[stamp].n).toBe(cap + 1);
    await w.refuses(who, {
      'one too many': next,
      'the same count again': lie({ n: cap }),
      'a count from 1': lie({ n: 1 }),
      'no count yet': lie({ n: 0 }),
      'below zero': lie({ n: -1 }),
      'half a step': lie({ n: cap + 0.5 }),
      'a word': lie({ n: String(cap) }),
      'the first of yesterday': lie({ n: 1, d: today() - 1 }),
      'the first of tomorrow': lie({ n: 1, d: today() + 1 }),
      ...(Object.keys(next).length > 1 ? { 'without a stamp': without(next, stamp) } : {}),
    });
    // Nobody else is at the limit, and the owner can move it at any time.
    const other = await KINDS[kind].actor();
    await w.takes(other, await KINDS[kind].act(other, 1), 'another player');
    await w.config({ [`limits/${kind}Day`]: cap + 1 });
    await w.takes(who, await KINDS[kind].act(who, cap + 1), 'after the owner has raised the limit');
    await w.config({ [`limits/${kind}Day`]: 0 });
    const fresh = await KINDS[kind].actor();
    await w.refuses(fresh, { 'a limit of 0 closes the kind': await KINDS[kind].act(fresh, 1) });
    await free(kind);
  });

  it.each(kinds)('%s: a new UTC day counts from 1 again, and the gap goes on over midnight', async (kind) => {
    const who = await KINDS[kind].actor();
    const [gap, cap] = [LIMITS[`${kind}Ms`], LIMITS[`${kind}Day`]];
    const stamp = C.ratePath(who.uid, kind);
    await only(kind, ['Ms', 'Day']);
    // The last act was long ago, and yesterday's allowance is used up.
    await w.s.put(stamp, { at: Date.now() - 10_000, d: today() - 1, n: cap });
    const next = await KINDS[kind].act(who, 0);
    expect(next[stamp]).toMatchObject({ d: today(), n: 1 });
    await w.refusesThenTakes(who, next, {
      'one more of yesterday': changed(next, stamp, { d: today() - 1, n: cap + 1 }),
      "yesterday's count goes on": changed(next, stamp, { n: cap + 1 }),
      'the second of today': changed(next, stamp, { n: 2 }),
    });
    // The last act was just before midnight.
    const at = Date.now();
    await w.s.put(stamp, { at, d: today() - 1, n: 1 });
    const after = await KINDS[kind].act(who, 1);
    expect(await opensAt(at + gap, () => w.send(who, after))).toBeGreaterThan(0);
    expect(await rowOf(who, kind)).toMatchObject({ d: today(), n: 1 });
    await free(kind);
  });

  // The stamp of a challenge never goes alone: challenge.test.ts.
  it.each(kinds.filter((kind) => kind !== 'chal'))('%s: the owner of a stamp can spend it, and nothing else', async (kind) => {
    const who = await KINDS[kind].actor();
    const stamp = C.ratePath(who.uid, kind);
    await w.takes(who, await KINDS[kind].act(who, 0));
    const row = (await rowOf(who, kind)) as C.RateRow;
    const next: Update = { [stamp]: C.rateStamp(row, today(), TS, row.x) };
    const bad: Record<string, Update> = {
      'delete it': { [stamp]: null },
      'delete all of them': { [C.ratesPath(who.uid)]: null },
      ...Object.fromEntries(['at', 'd', 'n'].map((f) => [`delete ${f}`, { [`${stamp}/${f}`]: null }])),
      'an older time': changed(next, stamp, { at: 1 }),
      'the time left as it was': { [`${stamp}/n`]: row.n + 1 },
      'the count left as it was': { [`${stamp}/at`]: TS },
      // The next one would count from 1 again.
      'the right count on the day before': changed(next, stamp, { d: today() - 1 }),
      'the right count on the day after': changed(next, stamp, { d: today() + 1 }),
      'a target that is too long': changed(next, stamp, { x: 'x'.repeat(C.RATE_TARGET_MAX_LEN + 1) }),
      'a target that is no text': changed(next, stamp, { x: 7 }),
      'a field too many': changed(next, stamp, { zz: 1 }),
      'a bare string': { [stamp]: 'x'.repeat(5_000) },
      'a kind that does not exist': { [`${C.ratesPath(who.uid)}/${kind}x`]: next[stamp] },
      'the kind in capitals': { [`${C.ratesPath(who.uid)}/${kind.toUpperCase()}`]: next[stamp] },
    };
    await w.refuses(ann, { "somebody else's": next });
    await w.refuses({ uid: who.uid, db: w.s.anon() }, { "a stranger's": next });
    await w.refusesThenTakes(who, next, bad);
    await w.takes(who, changed({ [stamp]: C.rateStamp(await rowOf(who, kind), today(), TS) }, stamp, { x: 'x'.repeat(C.RATE_TARGET_MAX_LEN) }), 'a stamp alone only costs its owner');
  });

  // The missing limits of the other kinds are in the suites of their acts.
  it.each(['dispMs', 'dispDay'])('a missing or damaged limits/%s closes the stamp of a casual dispute', async (key) => {
    const who = w.guest();
    const good = await KINDS.disp.act(who, 0);
    const before = (await w.s.get('config/limits'))[key];
    for (const v of [null, String(before), true]) {
      await w.config({ [`limits/${key}`]: v });
      await w.refuses(who, { [`${key} = ${v}`]: good });
    }
    await w.config({ [`limits/${key}`]: before });
    await w.takes(who, good);
  });

  it('one kind does not use up another one', async () => {
    const who = await w.player('pat');
    await w.befriend(who, await partner(who, 0));
    await w.config(Object.fromEntries(C.RATE_KINDS.flatMap((k) => [[`limits/${k}Ms`, 60_000], [`limits/${k}Day`, 1]])));
    // A new chat is a DM as well, so it needs one of the day's DMs too: it goes first.
    const order = ['dmn', ...kinds.filter((k) => k !== 'dmn' && k !== 'dm')] as C.RateKind[];
    for (const kind of order) await w.takes(who, await KINDS[kind].act(who, 0), kind);
    for (const kind of [...order, 'dm'] as C.RateKind[]) await w.refuses(who, { [`${kind} again`]: await KINDS[kind].act(who, 0) });
    for (const kind of kinds) await free(kind);
  });

  it.each(kinds.filter((k) => k !== 'disp' && k !== 'chal'))('%s: a stamp that was made before serves nothing later', async (kind) => {
    const who = await KINDS[kind].actor();
    const stamp = C.ratePath(who.uid, kind);
    const act = await KINDS[kind].act(who, 0);
    await w.takes(who, { [stamp]: act[stamp] }, 'the stamp alone');
    await w.refuses(who, { 'the act, a moment later': without(act, stamp) });
    await w.takes(who, { ...act, [stamp]: C.rateStamp(await rowOf(who, kind), today(), TS, act[stamp].x) });
  });

  /** Two messages of one player, the second without a stamp of its own. */
  const PAIRS: Record<string, (who: Player, i: number) => Promise<[Update, Update]>> = {
    chat: async (who, i) => {
      const first = await w.post(who, `first ${i}`);
      return [first, without(await w.post(who, `second ${i}`, { head: first[C.lobbyHeadPath()] }), C.ratePath(who.uid, 'chat'))];
    },
    mchat: async (who, i) => {
      const [mid] = await matchWith(who, 0);
      const first = await w.say(who, mid, `first ${i}`);
      return [first, without(await w.say(who, mid, `second ${i}`, { head: first[C.mchatHeadPath(mid)] }), C.ratePath(who.uid, 'mchat'))];
    },
    dm: async (who, i) => {
      const to = await partner(who, 0);
      await w.befriend(who, to);
      const first = await w.dm(who, to, `first ${i}`);
      return [first, without(await w.dm(who, to, `second ${i}`, { head: first[C.dmHeadPath(who.uid, to.uid)] }), C.ratePath(who.uid, 'dm'))];
    },
  };
  it.each(Object.keys(PAIRS))('%s: a stamp serves one update: the next one of the same millisecond can not use it too', async (kind) => {
    const who = await w.player('pat');
    await w.premium(who); // for the words in a match; the other chats don't ask
    let passed = 0;
    for (let i = 0; i < 25; i++) {
      const [first, second] = await PAIRS[kind](who, i);
      // Back to back on one connection, most such pairs are handled within one millisecond.
      const got = await Promise.all([outcome(who.db.ref().update(first)), outcome(who.db.ref().update(second))]);
      expect(got[0]).toBe('ok');
      if (got[1] === 'ok') passed += 1;
      await sleep(2);
    }
    expect(passed).toBe(0);
  });

  // ---------------------------------------------------------------------------

  describe('the lobby as a whole', () => {
    const HEAD = C.lobbyHeadPath();
    const lobby = (more: Record<string, number> = {}) => w.config(Object.fromEntries(Object.entries({ lobbyGapMs: LIMITS.lobbyGapMs, lobbySoftDay: LIMITS.lobbySoftDay, lobbySlowGapMs: LIMITS.lobbySlowGapMs, ...more }).map(([k, v]) => [`limits/${k}`, v])));
    const headNow = (): Promise<C.LobbyHead> => w.s.get(HEAD);
    /** Posts as soon as the lobby takes it, and returns how many tries were too early. */
    const postWhenOpen = async (who: Player, gap: number): Promise<number> => {
      const next = await w.post(who, 'next');
      return opensAt((await headNow()).at + gap, () => w.send(who, next));
    };
    afterAll(() => w.config({ 'limits/lobbyGapMs': 0, 'limits/lobbySoftDay': 1e6, 'limits/lobbySlowGapMs': 0 }));

    it('between two posts by anyone lies the lobby\'s gap, and it can\'t be skipped by keeping the old time', async () => {
      await lobby({ lobbyGapMs: 600, lobbySoftDay: 1e6 });
      const [pat, rob] = [await w.player('pat'), await w.player('rob')];
      await sleep(600);
      await w.takes(pat, await w.post(pat, 'one'));
      const next = await w.post(rob, 'two');
      await w.refuses(rob, { 'at once': next, 'at once, with the old time': byField(next, HEAD, ['at']), 'a clock of his own': changed(next, HEAD, { at: Date.now() + 600 }) });
      expect(await postWhenOpen(rob, 600)).toBeGreaterThan(0);
      // Nor may the old time stay once the gap is over: the next post could follow at once.
      await sleep(600);
      const third = await w.post(pat, 'three');
      await w.refusesThenTakes(pat, third, { 'the old time': byField(third, HEAD, ['at']) });
    });

    it('slow mode: after lobbySoftDay posts of everyone together, each further one waits lobbySlowGapMs, staff included', async () => {
      await lobby();
      const writers = [await w.player('pat'), await w.player('rob'), await w.mod(), await w.admin()];
      await w.s.put(HEAD, { s: 800, at: Date.now() - 5_000, d: today(), dn: LIMITS.lobbySoftDay - 2 });
      const early: number[] = [];
      for (let i = 0; i < 4; i++) {
        const slow = C.isSlowMode(await headNow(), today(), LIMITS.lobbySoftDay);
        expect([i, slow]).toEqual([i, i >= 2]); // the contract's function says when
        early.push(await postWhenOpen(writers[i], slow ? LIMITS.lobbySlowGapMs : LIMITS.lobbyGapMs));
      }
      expect((await headNow()).dn).toBe(LIMITS.lobbySoftDay + 2);
      expect(early[0]).toBe(0); // the post before was five seconds ago
      expect(Math.min(...early.slice(1))).toBeGreaterThan(0);
    });

    it('slow mode ends with the UTC day, the gap does not', async () => {
      await lobby({ lobbyGapMs: 400, lobbySlowGapMs: 60_000 });
      const pat = await w.player('pat');
      const at = Date.now();
      await w.s.put(HEAD, { s: 900, at, d: today() - 1, dn: 5_000 });
      const next = await w.post(pat, 'good morning');
      expect(next[HEAD]).toMatchObject({ d: today(), dn: 1 });
      await w.refuses(pat, { 'the count of yesterday goes on': changed(next, HEAD, { dn: 5_001 }), 'still yesterday': changed(next, HEAD, { d: today() - 1, dn: 5_001 }) });
      expect(await opensAt(at + 400, () => w.send(pat, next))).toBeGreaterThan(0);
      expect(await headNow()).toMatchObject({ s: 901, d: today(), dn: 1 });
    });

    it('a day\'s count of 0 posts means slow mode from the second post on', async () => {
      await lobby({ lobbyGapMs: 0, lobbySoftDay: 0, lobbySlowGapMs: 60_000 });
      const pat = await w.player('pat');
      await w.s.put(HEAD, { s: 950, at: Date.now(), d: today() - 1, dn: 3 });
      await w.takes(pat, await w.post(pat, 'the first one of the day'));
      await w.refuses(pat, { 'the second one': await w.post(pat, 'too soon') });
      await w.config({ 'limits/lobbySlowGapMs': 0 });
      await w.takes(pat, await w.post(pat, 'the owner can end it'));
    });

    it('with all test values at once: two players fill the lobby\'s day and meet their own limit and slow mode', async () => {
      await w.config(Object.fromEntries(Object.entries(LIMITS).map(([k, v]) => [`limits/${k}`, v])));
      const players = [await w.player('pat'), await w.player('rob')];
      const start = Date.now() - 5_000;
      await w.s.put(HEAD, { s: 1_000, at: start, d: today() - 1, dn: 40 });
      for (let i = 0; i <= LIMITS.lobbySoftDay; i++) {
        const who = players[i % 2];
        const head = await headNow();
        const own = (await rowOf(who, 'chat'))?.at ?? start;
        const gap = C.isSlowMode(head, today(), LIMITS.lobbySoftDay) ? LIMITS.lobbySlowGapMs : LIMITS.lobbyGapMs;
        const next = await w.post(who, `post ${i + 1}`);
        // The player's own gap and the lobby's both count.
        await opensAt(Math.max(own + LIMITS.chatMs, head.at + gap), () => w.send(who, next));
      }
      expect(await headNow()).toMatchObject({ s: 1_000 + LIMITS.lobbySoftDay + 1, d: today(), dn: LIMITS.lobbySoftDay + 1 });
      // pat has had four posts, the day's allowance; rob has one left, and the lobby is slow.
      await sleep(LIMITS.lobbySlowGapMs + 20);
      await w.refuses(players[0], { "pat's fifth": await w.post(players[0], 'one too many') });
      await w.takes(players[1], await w.post(players[1], "rob's fourth"));
      const ring = C.ringMessages<C.LobbyMessage>(await w.s.get(C.lobbyMessagesPath()));
      expect(ring.map((m) => m.t)).toEqual([...Array.from({ length: LIMITS.lobbySoftDay + 1 }, (_, i) => `post ${i + 1}`), "rob's fourth"].slice(-RINGS.lobby));
    });
  });
});
