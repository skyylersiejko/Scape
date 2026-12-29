// Challenges to friends: the row, the one answer, and the match that a yes brings. CONTRACT.md §4.20.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CHALLENGES_QUERY_MAX,
  CHALLENGE_NO,
  acceptChallengeUpdate,
  activePath,
  challengeAnswerPath,
  challengePath,
  challengeUpdate,
  declineChallengeUpdate,
  metaPath,
  pairUpdate,
  presencePath,
  queueEntryPath,
  rankedQueueEntryPath,
  ratingPath,
  type ChallengeInput,
} from '../../src/net/contract';
import { blockPath, friendPath, ratePath, rateStamp, type RateRow } from '../../src/net/social-contract';
import { DB_EMU, L, TS, V, newMid, sleep, testRules, waitFor, type Player } from './helpers';
import { bentRows, byField, changed, loadRules, openSocial, opened, today, without, type Update, type Who, type World } from './social-world';

describe.skipIf(!DB_EMU)('challenges to friends', () => {
  let w: World;
  beforeAll(async () => {
    w = await openSocial('challenge');
  });
  afterAll(() => w?.close());

  const online = (...players: Player[]) => w.s.patch(Object.fromEntries(players.map((p) => [presencePath(p.uid), { on: true, at: Date.now(), n: p.n, st: 'lobby' }])));
  /** Two friends in the lobby. */
  const friends = async (): Promise<[Player, Player]> => {
    const [a, b] = [await w.player('ann'), await w.player('ben')];
    await w.befriend(a, b);
    await online(a, b);
    return [a, b];
  };
  /** The update of a challenge, from what is stored now. */
  const ask = async (from: Player, to: Who, more: Partial<ChallengeInput> = {}): Promise<Update> =>
    challengeUpdate({ from: from.uid, n: from.n, to: to.uid, day: today(), rate: await w.s.get(ratePath(from.uid, 'chal')), ...more }, TS);
  /** `me` says yes to `from`. */
  const yes = (me: Who, from: Who, mid = newMid()): Update => acceptChallengeUpdate(mid, me.uid, from.uid, TS);
  /** A challenge that is out, by the owner's hand. */
  const out = (from: Player, to: Who, ageMs = 0, more: Update = {}) =>
    w.s.put(challengePath(from.uid), { to: to.uid, n: from.n, at: Date.now() - ageMs, v: V, ...more });
  const waits = (who: Who, path = queueEntryPath(who.uid)) => w.s.put(path, { at: Date.now(), v: V });
  const row = (from: Who) => w.s.get(challengePath(from.uid));
  /** While `values` are stored, each update is refused; then what was there comes back. */
  const refusedWhile = async (who: Who, values: Update, updates: Record<string, Update>) => {
    const before = Object.fromEntries(await Promise.all(Object.keys(values).map(async (path) => [path, await w.s.get(path)])));
    await w.s.patch(values);
    await w.refuses(who, updates);
    await w.s.patch(before);
  };

  describe('the challenge', () => {
    it('goes out to a friend, with its stamp, and takes its writer out of both queues', async () => {
      const [a, b] = await friends();
      await waits(a);
      await waits(a, rankedQueueEntryPath(a.uid));
      await w.takes(a, await ask(a, b));
      expect(await row(a)).toEqual({ to: b.uid, n: a.n, at: expect.any(Number), v: V });
      expect(await w.s.get(ratePath(a.uid, 'chal'))).toEqual({ at: expect.any(Number), d: today(), n: 1, x: b.uid });
      expect([await w.s.get(queueEntryPath(a.uid)), await w.s.get(rankedQueueEntryPath(a.uid))]).toEqual([null, null]);
    });

    it('denied: bent in any way, for somebody else, or without its stamp', async () => {
      const [a, b] = await friends();
      const cyd = await w.player('cyd');
      await w.befriend(a, cyd);
      const good = await ask(a, b);
      const [path, stamp] = [challengePath(a.uid), ratePath(a.uid, 'chal')];
      await w.refusesThenTakes(a, good, {
        ...bentRows(good, a.uid, { rows: [path] }),
        'no stamp': without(good, stamp),
        'a stamp for another friend': changed(good, stamp, { x: cyd.uid }),
        "another player's name": changed(good, path, { n: b.n }),
        'an older version': changed(good, path, { v: V - 1 }),
        'with its answer': changed(good, path, { r: CHALLENGE_NO }),
        'with a match as its answer': changed(good, path, { r: newMid() }),
        'to an id that is none': { ...changed(good, path, { to: 'no-uid/x' }), [stamp]: { ...good[stamp], x: 'no-uid/x' } },
        'to themselves': { ...changed(good, path, { to: a.uid }), [stamp]: { ...good[stamp], x: a.uid } },
      });
      await w.refuses(b, { 'by the friend': good });
      await w.refuses(cyd, { "in another player's name": { [path]: good[path], [ratePath(cyd.uid, 'chal')]: good[stamp] } });
      await w.refuses(a, {
        'a new time without a stamp': { [`${path}/at`]: TS },
        'another friend without a stamp': { [`${path}/to`]: cyd.uid },
        'a new time, field by field, with the name left out': byField(changed(await ask(a, b), path, { n: b.n }), path, ['to', 'v']),
      });
    });

    it('goes to friends only, and never past a block', async () => {
      const [a, b] = await friends();
      const good = await ask(a, b);
      const guest = w.guest();
      await w.refuses(a, { 'to a player who is no friend': await ask(a, await w.player('cyd')), 'to a guest': await ask(a, guest) });
      await refusedWhile(a, { [friendPath(b.uid, a.uid)]: null }, { 'half a friendship': good });
      await refusedWhile(a, { [friendPath(a.uid, b.uid)]: null }, { 'the other half': good });
      await refusedWhile(a, { [blockPath(a.uid, b.uid)]: { at: 1 } }, { 'past their own block': good, 'lifting it in the same update': { ...good, [blockPath(a.uid, b.uid)]: null } });
      await refusedWhile(a, { [blockPath(b.uid, a.uid)]: { at: 1 } }, { 'past the block of the friend': good });
      await w.mute(a);
      await w.takes(a, good, 'a muted player may challenge: it carries no words');
    });

    it('denied while one of the two plays or the friend is in a queue', async () => {
      const [a, b] = await friends();
      const good = await ask(a, b);
      for (const p of [a, b]) await refusedWhile(a, { [activePath(p.uid)]: newMid() }, { [`${p.n} plays`]: good });
      for (const path of [queueEntryPath, rankedQueueEntryPath]) {
        await refusedWhile(a, { [path(b.uid)]: { at: Date.now(), v: V } }, { 'the friend waits': good });
        await refusedWhile(a, { [path(a.uid)]: { at: Date.now(), v: V } }, { 'their own place in the queue is kept': without(good, path(a.uid)) });
      }
      await w.takes(a, good);
    });

    it('denied while it is switched off, or while a value of /config is missing', async () => {
      const [a, b] = await friends();
      const good = await ask(a, b);
      const values = { 'config/flags/challenge': [false, null, 'yes'], 'config/limits/chalMs': [null, 'x'], 'config/limits/chalDay': [null, 0], 'config/limits/chalAgainMs': [null, 'x'] };
      for (const [path, bad] of Object.entries(values)) for (const value of bad) await refusedWhile(a, { [path]: value }, { [`${path} = ${value}`]: good });
      await w.takes(a, good);
    });

    it('comes only so often: a gap, a longer one for the same friend, and so many a day', async () => {
      const [a, b] = await friends();
      const cyd = await w.player('cyd');
      await w.befriend(a, cyd);
      await w.config({ 'limits/chalMs': 300, 'limits/chalAgainMs': 1_500, 'limits/chalDay': 3 });
      try {
        await w.takes(a, await ask(a, b));
        await w.refuses(a, { 'at once': await ask(a, cyd) });
        await sleep(350);
        await w.takes(a, { [challengePath(a.uid)]: null }, 'taking it back');
        await w.refuses(a, { 'the same friend too soon, although it was taken back': await ask(a, b) });
        await sleep(1_300);
        await w.takes(a, await ask(a, b), 'the same friend later');
        await sleep(350);
        await w.takes(a, await ask(a, cyd), 'another friend, in place of the first');
        expect((await row(a)).to).toBe(cyd.uid);
        await sleep(1_600);
        await w.refuses(a, { "one more than today's": await ask(a, b) });
      } finally {
        await w.config({ 'limits/chalMs': 0, 'limits/chalAgainMs': 0, 'limits/chalDay': 1e6 });
      }
    });

    it('its stamp never goes alone: it would wipe out who was challenged last, and the pause with it', async () => {
      const [a, b] = await friends();
      await w.takes(a, await ask(a, b));
      const stamp = ratePath(a.uid, 'chal');
      const row = await w.s.get(stamp);
      await w.refuses(a, {
        'without a target': { [stamp]: rateStamp(without(row, 'x') as RateRow, today(), TS) },
        'for another player': { [stamp]: rateStamp(row, today(), TS, w.guest().uid) },
        'as the challenge is taken back': { [stamp]: rateStamp(row, today(), TS, 'nobody'), [challengePath(a.uid)]: null },
      });
      expect(await w.s.get(stamp)).toEqual(row);
    });
  });

  describe('a yes', () => {
    it('makes the casual match of the two, locks both, uses the challenge up and clears what the friend had out', async () => {
      const [a, b] = await friends();
      await w.takes(a, await ask(a, b));
      await out(b, a);
      await waits(b);
      await waits(b, rankedQueueEntryPath(b.uid));
      const mid = newMid();
      await w.takes(b, yes(b, a, mid));
      expect(await w.s.get(metaPath(mid))).toEqual({ a: b.uid, b: a.uid, mode: 'casual', v: V, at: expect.any(Number) });
      expect([await w.s.get(activePath(a.uid)), await w.s.get(activePath(b.uid))]).toEqual([mid, mid]);
      expect((await row(a)).r).toBe(mid);
      expect([await row(b), await w.s.get(queueEntryPath(b.uid)), await w.s.get(rankedQueueEntryPath(b.uid))]).toEqual([null, null, null]);
      await w.refuses(b, { 'the same challenge again': yes(b, a), 'an answer after it': declineChallengeUpdate(a.uid) });
    });

    it('denied: with any part of it missing or pointing elsewhere', async () => {
      const [a, b] = await friends();
      await out(a, b);
      const [mid, other] = [newMid(), newMid()];
      const good = yes(b, a, mid);
      await w.refuses(b, {
        ...bentRows(good, b.uid, { rows: [metaPath(mid)] }),
        ...Object.fromEntries([metaPath(mid), challengeAnswerPath(a.uid), activePath(a.uid), activePath(b.uid)].flatMap((path) => [[`without ${path}`, without(good, path)]])),
        ...Object.fromEntries([challengeAnswerPath(a.uid), activePath(a.uid), activePath(b.uid)].map((path) => [`${path} names another match`, { ...good, [path]: other }])),
        'answered with a no': { ...good, [challengeAnswerPath(a.uid)]: CHALLENGE_NO },
        'a ranked match': changed(good, metaPath(mid), { mode: 'ranked', ra: 1_200, rb: 1_200, ga: 0, gb: 0, qa: 'r0', qb: 'r0', sa: 16, sb: 16, pl: false }),
        'an older version': changed(good, metaPath(mid), { v: V - 1 }),
        'the challenger in the first seat': { ...good, [metaPath(mid)]: { ...good[metaPath(mid)], a: a.uid, b: b.uid } },
      });
      await out(a, b);
      await w.takes(b, good);
    });

    it('only by the friend who was asked, not by the challenger and not by a third player', async () => {
      const [a, b] = await friends();
      const cyd = await w.player('cyd');
      await w.befriend(a, cyd);
      await w.befriend(b, cyd);
      await online(cyd);
      await out(a, b);
      await w.refuses(cyd, { 'a third player for themselves': yes(cyd, a), 'a third player for the two': yes(b, a), 'a third player pairs the friend': yes(cyd, b) });
      await w.refuses(a, { 'the challenger for the friend': yes(b, a), 'the challenger in the first seat': yes(a, b) });
      await w.refuses({ uid: b.uid, db: w.s.anon() }, { 'a stranger': yes(b, a) });
      await w.takes(b, yes(b, a));
    });

    it('denied: a challenge that is too old, taken back, answered, damaged or of another version', async () => {
      const [a, b] = await friends();
      await w.refuses(b, { 'nobody asked': yes(b, a) });
      await out(a, b, L.challengeMs + 50);
      await w.refuses(b, { 'too old': yes(b, a), 'made new in the same update': { ...yes(b, a), [`${challengePath(a.uid)}/at`]: TS } });
      for (const [what, more] of Object.entries({ 'answered no': { r: CHALLENGE_NO }, 'answered yes': { r: newMid() }, 'no time': { at: 'x' }, 'an older version': { v: V - 1 } })) {
        await out(a, b, 0, more);
        await w.refuses(b, { [what]: yes(b, a) });
      }
      await out(a, b, L.challengeMs - 1_000);
      await w.takes(b, yes(b, a), 'just in time');
    });

    it('denied while one of the two plays, waits in a queue, has gone, or is no friend any more', async () => {
      const [a, b] = await friends();
      const good = yes(b, a);
      const fresh = () => out(a, b);
      await fresh();
      await refusedWhile(b, { [activePath(a.uid)]: newMid() }, { 'the challenger plays': good });
      await refusedWhile(b, { [activePath(b.uid)]: newMid() }, { 'the friend plays': good });
      await refusedWhile(b, { [presencePath(a.uid)]: { on: false, at: 1 } }, { 'the challenger has gone': good });
      await fresh();
      for (const path of [queueEntryPath, rankedQueueEntryPath]) {
        await refusedWhile(b, { [path(b.uid)]: { at: Date.now(), v: V } }, { 'the friend stays in a queue': without(good, path(b.uid)) });
        await refusedWhile(b, { [path(a.uid)]: { at: Date.now(), v: V } }, { 'the challenger is in a queue': good });
      }
      await fresh();
      await refusedWhile(b, { [friendPath(b.uid, a.uid)]: null, [friendPath(a.uid, b.uid)]: null }, { 'no friends any more': good });
      for (const [x, y] of [[a, b], [b, a]]) await refusedWhile(b, { [blockPath(x.uid, y.uid)]: { at: 1 } }, { [`${x.n} blocks ${y.n}`]: good });
      await refusedWhile(b, { 'config/flags/challenge': false }, { 'switched off': good });
      await fresh();
      await w.takes(b, good);
    });

    it("a challenge is no way into anybody's ranked game, and a queue is no way past it", async () => {
      const [a, b] = await friends();
      await out(a, b);
      // The pairing of the casual queue asks for the entries of both, and a challenger has none.
      await waits(b);
      await w.refuses(b, { 'paired as from the queue': pairUpdate(newMid(), b.uid, a.uid, TS) });
    });
  });

  describe('the answer', () => {
    it('a no is said once, by the friend; then the challenger takes the row away', async () => {
      const [a, b] = await friends();
      const cyd = await w.player('cyd');
      await out(a, b);
      const no = declineChallengeUpdate(a.uid);
      const path = challengeAnswerPath(a.uid);
      await w.refuses(a, { 'by the challenger': no });
      await w.refuses(cyd, { 'by a third player': no });
      await w.refuses(b, {
        'another word': { [path]: 'no' },
        'true': { [path]: true },
        'an object': { [path]: { no: 1 } },
        'a priority': { [path]: { '.value': CHALLENGE_NO, '.priority': 'x' } },
        'a match that is not made': { [path]: newMid() },
        'words beside it': { ...no, [`${challengePath(a.uid)}/t`]: 'hello' },
        'another time beside it': { ...no, [`${challengePath(a.uid)}/at`]: TS },
      });
      await w.takes(b, no);
      expect((await row(a)).r).toBe(CHALLENGE_NO);
      await w.refuses(b, { 'twice': no, 'a yes after the no': yes(b, a), 'the answer taken back': { [path]: null } });
      await w.takes(a, { [challengePath(a.uid)]: null });
      await w.refuses(b, { 'an answer to nothing': no });
    });

    it('denied: a match of others as the answer', async () => {
      const [a, b] = await friends();
      const mid = await w.match(a, b);
      await out(a, b);
      await w.refuses(b, { 'an old match of the two': { [challengeAnswerPath(a.uid)]: mid } });
    });
  });

  describe('beside the two queues', () => {
    const joined = (who: Who): Update => ({ [queueEntryPath(who.uid)]: { at: TS, v: V }, [`rate/${who.uid}/q`]: { at: TS } });
    const joinedRanked = (who: Who, r: number): Update => ({ [rankedQueueEntryPath(who.uid)]: { at: TS, v: V, r } });

    it('nobody joins a queue while their own challenge is out; a join that takes it back passes', async () => {
      const [a, b] = await friends();
      const r = 1_200;
      await w.s.put(ratingPath(a.uid), { r, g: 0, w: 0, l: 0, st: 0, bs: 0, best: r, dd: 0, dn: 0, at: 1 });
      for (const join of [joined(a), joinedRanked(a, r)]) {
        for (const more of [{}, { r: CHALLENGE_NO }]) {
          await out(a, b, 0, more);
          await w.refuses(a, { 'the challenge stays': join });
        }
        await w.takes(a, { ...join, [challengePath(a.uid)]: null });
        await w.refuses(b, { 'a yes after it': yes(b, a) });
        await w.s.patch({ [queueEntryPath(a.uid)]: null, [rankedQueueEntryPath(a.uid)]: null, [`rate/${a.uid}/q`]: null });
      }
      await out(a, b);
      await w.takes(b, joined(b), 'the friend may join: only what a player has out themselves counts');
    });

    it('a challenge and a join of the same player at once leave one of the two', async () => {
      for (let round = 0; round < 8; round += 1) {
        const [a, b] = await friends();
        const [challenge, join] = [await ask(a, b), { ...joined(a), [challengePath(a.uid)]: null }];
        const other = w.s.asAccount(a.uid, { email: a.email }); // a second device
        await Promise.all(round % 2 ? [w.send(a, challenge), w.send({ uid: a.uid, db: other }, join)] : [w.send({ uid: a.uid, db: other }, join), w.send(a, challenge)]);
        expect([await row(a), await w.s.get(queueEntryPath(a.uid))].filter((x) => x !== null)).toHaveLength(1);
      }
    });
  });

  describe('at the same moment', () => {
    /** Both locks and the matches of the two, which must fit each other. */
    const matchOf = async (a: Who, b: Who): Promise<string | null> => {
      const [x, y] = [await w.s.get(activePath(a.uid)), await w.s.get(activePath(b.uid))];
      expect(x).toBe(y);
      const all: Array<[string, Update]> = Object.entries((await w.s.get('matches')) ?? {});
      const theirs = all.filter(([, m]) => [m.meta.a, m.meta.b].some((u) => u === a.uid || u === b.uid)).map(([mid]) => mid);
      expect(theirs).toEqual(x ? [x] : []);
      return x;
    };

    it('a yes and the challenge taken back: a match, or none and no challenge', async () => {
      const seen = new Set<boolean>();
      for (let round = 0; round < 12; round += 1) {
        const [a, b] = await friends();
        await out(a, b);
        const back = () => w.send(a, { [challengePath(a.uid)]: null });
        const accept = () => w.send(b, yes(b, a));
        const [first, second] = await Promise.all(round % 2 ? [accept(), back()] : [back(), accept()]);
        const [accepted, takenBack] = round % 2 ? [first, second] : [second, first];
        expect(takenBack).toBe('ok');
        expect((await matchOf(a, b)) !== null).toBe(accepted === 'ok');
        expect(await row(a)).toBeNull();
        seen.add(accepted === 'ok');
      }
      expect(seen.size, 'both orders came up').toBe(2);
    });

    it('two devices of the friend say yes: one match', async () => {
      for (let round = 0; round < 6; round += 1) {
        const [a, b] = await friends();
        await out(a, b);
        const second = { uid: b.uid, db: w.s.asAccount(b.uid, { email: b.email }) };
        const got = await Promise.all([w.send(b, yes(b, a)), w.send(second, yes(b, a))]);
        expect(got.sort()).toEqual(['denied', 'ok']);
        expect(await matchOf(a, b)).not.toBeNull();
      }
    });

    it('both challenge each other, and both say yes: one match, and no challenge is left to answer', async () => {
      for (let round = 0; round < 6; round += 1) {
        const [a, b] = await friends();
        const crossed = await Promise.all([w.send(a, await ask(a, b)), w.send(b, await ask(b, a))]);
        expect(crossed).toEqual(['ok', 'ok']);
        const got = await Promise.all([w.send(a, yes(a, b)), w.send(b, yes(b, a))]);
        expect(got.sort()).toEqual(['denied', 'ok']);
        const mid = await matchOf(a, b);
        const rows = [await row(a), await row(b)].filter((x) => x !== null);
        expect(rows).toHaveLength(1);
        expect(rows[0].r).toBe(mid);
      }
    });

    it('a yes and the queue that pairs the friend: one match, for whichever was first', async () => {
      for (let round = 0; round < 6; round += 1) {
        const [a, b] = await friends();
        const cyd = await w.player('cyd');
        await online(cyd);
        await out(a, b);
        await waits(b);
        await waits(cyd);
        const mid = newMid();
        const got = await Promise.all(round % 2
          ? [w.send(b, yes(b, a, mid)), w.send(cyd, pairUpdate(newMid(), cyd.uid, b.uid, TS))]
          : [w.send(cyd, pairUpdate(newMid(), cyd.uid, b.uid, TS)), w.send(b, yes(b, a, mid))]);
        expect(got.sort()).toEqual(['denied', 'ok']);
        const locks = await Promise.all([a, b, cyd].map((p) => w.s.get(activePath(p.uid))));
        expect(locks[1]).not.toBeNull();
        expect(locks).toEqual(locks[1] === mid ? [mid, mid, null] : [null, locks[1], locks[1]]);
      }
    });

    it('the connection of the challenger drops: the challenge goes with it, and a yes comes too late', async () => {
      const [a, b] = await friends();
      const db = w.s.asAccount(a.uid, { email: a.email });
      await db.ref(challengePath(a.uid)).onDisconnect().remove();
      await db.ref().update(await ask(a, b));
      expect(await row(a)).not.toBeNull();
      db.goOffline();
      await waitFor(async () => ((await row(a)) === null ? true : undefined));
      await w.refuses(b, { 'a yes too late': yes(b, a) });
    }, 20_000);
  });

  // One update carries the match, the answer and both locks, and each has its rule. What one of them
  // refuses here, it refuses by itself: the other one is open to everybody.
  describe('each rule by itself', () => {
    afterAll(() => loadRules(w.s.ns, testRules()));

    it('the answer names the match that this same update makes of the writer and the challenger', async () => {
      await loadRules(w.s.ns, opened(['matches/$m/meta']));
      const [a, b] = await friends();
      const cyd = w.guest().uid;
      await out(a, b);
      const old = await w.match(b, a);
      const answered = (x: string, y: string, mid = newMid()): Update => ({ [`matches/${mid}/meta`]: { a: x, b: y, mode: 'casual', v: V, at: TS }, [challengeAnswerPath(a.uid)]: mid });
      await w.refusesThenTakes(b, answered(b.uid, a.uid), {
        'a match that was there': answered(b.uid, a.uid, old),
        'without the writer': answered(cyd, a.uid),
        'without the challenger': answered(b.uid, cyd),
        'an id that is none': answered(b.uid, a.uid, 'match'),
      });
    });

    it('the match asks for a challenge to the writer that nobody has answered', async () => {
      await loadRules(w.s.ns, opened(['chal/$from/r']));
      const [a, b] = await friends();
      await out(a, w.guest());
      await w.refuses(b, { 'a challenge to somebody else': yes(b, a) });
      await out(a, b, 0, { r: CHALLENGE_NO });
      await w.refuses(b, { 'an answered one': yes(b, a) });
      await out(a, b);
      await w.takes(b, yes(b, a));
    });
  });

  describe('who takes a row away, and who reads', () => {
    it('the challenger, also where none is, and the friend; nobody else', async () => {
      const [a, b] = await friends();
      const cyd = await w.player('cyd');
      const gone = { [challengePath(a.uid)]: null };
      await w.takes(a, gone, 'nothing there');
      for (const who of [a, b]) {
        await out(a, b);
        await w.refuses(cyd, { 'a third player': gone });
        await w.refuses({ uid: a.uid, db: w.s.anon() }, { 'a stranger': gone });
        await w.takes(who, gone);
      }
    });

    it('each player reads the challenges to them and their own row, and no other', async () => {
      const [a, b] = await friends();
      const cyd = await w.player('cyd');
      await out(a, b);
      await out(cyd, b);
      const to = (who: Who, target: Who, n = CHALLENGES_QUERY_MAX) => who.db.ref('chal').orderByChild('to').equalTo(target.uid).limitToFirst(n).once('value');
      expect(Object.keys((await to(b, b)).val()).sort()).toEqual([a.uid, cyd.uid].sort());
      expect((await a.db.ref(challengePath(a.uid)).once('value')).val()).toMatchObject({ to: b.uid });
      const refused = {
        "somebody else's": () => to(cyd, b),
        'more than the cap': () => to(b, b, CHALLENGES_QUERY_MAX + 1),
        'without a cap': () => b.db.ref('chal').orderByChild('to').equalTo(b.uid).once('value'),
        'the whole list': () => b.db.ref('chal').once('value'),
        'the list by key': () => b.db.ref('chal').limitToFirst(5).once('value'),
        "another player's row": () => cyd.db.ref(challengePath(a.uid)).once('value'),
        'a stranger': () => w.s.anon().ref('chal').orderByChild('to').equalTo(b.uid).limitToFirst(5).once('value'),
      };
      for (const [what, read] of Object.entries(refused)) await expect(read(), what).rejects.toThrow(/permission.denied/i);
    });
  });
});
