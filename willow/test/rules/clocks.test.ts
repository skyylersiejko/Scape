// The clocks of a head (CONTRACT.md §4.7, §6.8). ws and pw: since when the match waits for the
// player to act, and since when it waited for the other one before that. ta and tb: how long a
// and b were asked in all the waits before those two. The rules work them out from the head
// before and the server's time, so nobody can shorten their own time or lengthen the other
// player's, and they know to the millisecond when a game clock is over: then that player can't
// play on. When a turn clock is over they don't know, but take a claim's own word for it (due).
//
// The suite keeps a list of its own of each match's waits and works out from it what a head has
// to say, so it doesn't lean on the contract's headAfter(). The rules under test have the
// production limits: the waits lie in the past, and nothing here sits through one.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ActionType } from '../../src/game/actions/types';
import {
  LIMITS, actionPath, claimPath, headPath, matchPresencePath, moveUpdate, pickPath, pickUpdate, startUpdate, type LogWhy, type MatchHead,
} from '../../src/net/contract';
import { ANC_A, ANC_B, DB_EMU, SKEW, TS, cast, dig, laterPick, matchNode, newMid, openSuite, payload, sleep, type Db, type Suite, type Times } from './helpers';
import { attempt } from './ranked-world';

type Seat = 'a' | 'b';
type Fields = Record<string, unknown>;
const TIMES = ['ws', 'pw', 'ta', 'tb'] as const;
const other = (who: Seat): Seat => (who === 'a' ? 'b' : 'a');
const ago = (ms: number) => Date.now() - ms;

const GRACE = LIMITS.turnGraceMs;
/** Asked for this long in all, a player has lost on time, and the other one may say so. */
const OVER = LIMITS.gameClockMs + GRACE;

// ---------------------------------------------------------------------------
// The waits of a match, and what a head says about them.

/** The match waits for `who` from `from` on, until the next wait begins. */
interface Wait { who: Seat; from: number }

/** What a head says while the last of these waits runs. */
const timesOf = (waits: Wait[]): Times => {
  const running = waits.length - 1;
  const before = Math.max(0, running - 1);
  const took = (who: Seat) => waits.slice(0, before).reduce((ms, w, i) => ms + (w.who === who ? waits[i + 1].from - w.from : 0), 0);
  return { ws: waits[running].from, pw: waits[before].from, ta: took('a'), tb: took('b') };
};

/** The waits after a move at `at`: the match goes on waiting for the same player, or begins to wait for the other one. */
const waitsAfter = (waits: Wait[], toAct: Seat, at: number): Wait[] =>
  waits[waits.length - 1].who === toAct ? waits : [...waits, { who: toAct, from: at }];

/** What the head says after a move at `at`. The end asks nobody: ws and pw go on to it, ta and tb stay. */
const timesAfter = (waits: Wait[], toAct: Seat | '', at: number): Times => {
  if (toAct !== '') return timesOf(waitsAfter(waits, toAct, at));
  const { ws, ta, tb } = timesOf(waits);
  return { ws: at, pw: ws, ta, tb };
};

/** One way in which a match goes on. */
interface Step { by: Seat; t: ActionType; toAct: Seat | ''; claim?: { w: Seat; why: LogWhy }; due?: unknown }

/** All of them while it waits for p: by p, and by the other one, who may claim p's timeout or leave. */
const stepsFrom = (p: Seat, q = other(p)): Step[] => [
  { by: p, t: 'passPriority', toAct: p },
  { by: p, t: 'passPriority', toAct: q },
  { by: p, t: 'playCard', toAct: '', claim: { w: p, why: 'game' } },
  { by: q, t: 'claimTimeout', toAct: p },
  { by: q, t: 'claimTimeout', toAct: q },
  { by: q, t: 'claimTimeout', toAct: '', claim: { w: q, why: 'afk' } },
  { by: q, t: 'concede', toAct: '', claim: { w: p, why: 'concede' } },
];

/** Waits by how many ms ago they began. The last of them runs. */
type Began = Array<[who: Seat, ms: number]>;
/** p was asked for `ms` in two waits, of which the second has run for `running`. */
const inAll = (p: Seat, ms: number, running: number): Began => [[p, ms + 60_000], [other(p), running + 60_000], [p, running]];

/** A match in play. */
interface Game { m: string; waits: Wait[] }

describe.skipIf(!DB_EMU)('the clocks of a head', () => {
  let s: Suite;
  /** The two players of every match here, and an outsider. */
  const { a, b, c } = cast();
  const uids = { a, b, '': '' };
  let db: Record<Seat | 'c', Db>;
  beforeAll(async () => {
    s = await openSuite('clocks', LIMITS);
    db = { a: s.as(a), b: s.as(b), c: s.as(c) };
  });
  afterAll(() => s?.close());

  const send = (by: Seat | 'c', update: Fields) => attempt(db[by].ref().update(update));
  const headOf = (m: string): Promise<MatchHead> => s.get(headPath(m));

  /** A match with these waits. Its last move came `age` ms ago: it began the last wait, or came later in it. */
  const matchWith = (began: Began, age = began[began.length - 1][1], now = Date.now()) => {
    const waits = began.map(([who, ms]) => ({ who, from: now - ms }));
    const pending = waits[waits.length - 1].who;
    const node = matchNode({ a, b, stage: 'started' });
    node.head = { seq: 8, by: uids[other(pending)], at: now - age, toAct: uids[pending], h: dig('s8'), na: 4, nb: 4, ...timesOf(waits) };
    return { waits, node };
  };
  async function game(...args: Parameters<typeof matchWith>): Promise<Game> {
    const { waits, node } = matchWith(...args);
    const m = newMid();
    await s.put(`matches/${m}`, node);
    return { m, waits };
  }

  /** The step as the contract builds it on this head, with `wrong` written over what the new head says. */
  const build = (m: string, head: MatchHead, { by, t, toAct, claim, due }: Step, wrong: Fields = {}): Fields => {
    const seq = head.seq + 1;
    const move = {
      mid: m, seq, by: uids[by], a: payload(t), h: dig(`s${seq}`), toAct: uids[toAct], claim: claim && { w: uids[claim.w], why: claim.why }, due: due as number | undefined,
    };
    const update = moveUpdate(move, TS, { meta: { a, b }, head });
    return { ...update, [headPath(m)]: { ...(update[headPath(m)] as object), ...wrong } };
  };
  /** The whole head that the step has to leave behind it, for a move that the server stamped `at`. */
  const headAt = (head: MatchHead, waits: Wait[], { by, toAct }: Step, at: number): MatchHead => ({
    seq: head.seq + 1, by: uids[by], at, toAct: uids[toAct], h: dig(`s${head.seq + 1}`),
    na: head.na + (by === 'a' ? 1 : 0), nb: head.nb + (by === 'b' ? 1 : 0), ...timesAfter(waits, toAct, at),
  });

  // -------------------------------------------------------------------------
  describe('the start marker', () => {
    /** Both have picked: one of them 9 s ago, `late` 4 s ago. */
    const picked = async (late: Seat) => {
      const m = newMid();
      const [first, last] = [ago(9_000), ago(4_000)];
      const node = matchNode({ a, b, stage: 'picked' });
      node.setup.anc[uids[other(late)]].at = first;
      node.setup.anc[uids[late]].at = last;
      await s.put(`matches/${m}`, node);
      return { m, first, last };
    };
    const start = (m: string, by: Seat, toAct: Seat, times: Fields): Fields => {
      const update = startUpdate(m, uids[by], uids[toAct], dig('start'), TS);
      return { ...update, [headPath(m)]: { ...(update[headPath(m)] as object), ...times } };
    };
    const NOBODY_YET = { ta: 0, tb: 0 };
    /** As if somebody had been asked before the first wait. */
    const asked = (gap: number): Fields[] => [1, -1, gap, -gap, '0', false, null, TS].flatMap((v) => [{ ta: v }, { tb: v }, { ta: v, tb: v }]);

    it('the first wait began with the later pick, whoever made it and whoever writes the marker', async () => {
      for (const late of ['a', 'b'] as const) {
        for (const by of ['a', 'b'] as const) {
          for (const toAct of ['a', 'b'] as const) {
            const { m, last } = await picked(late);
            const right = { ws: last, pw: last, ...NOBODY_YET };
            expect([late, by, toAct, await send(by, start(m, by, toAct, right))]).toEqual([late, by, toAct, 'accepted']);
            const head = await headOf(m);
            expect(head).toEqual({ seq: 0, by: uids[by], at: head.at, toAct: uids[toAct], h: dig('start'), na: 0, nb: 0, ...right });
            expect(Math.abs(head.at - Date.now())).toBeLessThan(SKEW);
          }
        }
      }
    });

    it('denied: now, the earlier pick, a millisecond off, a time in the future, time asked before, or a field missing', async () => {
      for (const late of ['a', 'b'] as const) {
        const { m, first, last } = await picked(late);
        const right = { ws: last, pw: last, ...NOBODY_YET };
        const wrong: Fields[] = [
          ...[TS, first, last - 1, last + 1, last + 0.5, last - SKEW, Date.now() + SKEW, Date.now() - SKEW, 0, String(last), null, true]
            .flatMap((v) => [{ ws: v }, { pw: v }, { ws: v, pw: v }]),
          ...asked(last - first),
          { pw: null, ta: null, tb: null },
          { ws: null, pw: null, ta: null, tb: null },
        ];
        for (const by of ['a', 'b'] as const) {
          for (const lie of wrong) expect([late, by, lie, await send(by, start(m, by, 'a', { ...right, ...lie }))]).toEqual([late, by, lie, 'denied']);
        }
        // Nor can a pick be moved along with it.
        for (const x of ['a', 'b'] as const) {
          const now = start(m, x, 'a', { ...NOBODY_YET, ws: TS, pw: TS });
          expect(await send(x, { ...now, [`${pickPath(m, uids[x])}/at`]: TS })).toBe('denied');
        }
        expect(await headOf(m)).toBeNull();
        expect(await send('a', start(m, 'a', 'a', right))).toBe('accepted');
      }
    });

    it('with the second pick in the same update: the stamp, which is that pick\'s own time', async () => {
      for (const second of ['a', 'b'] as const) {
        const first = other(second);
        const m = newMid();
        await s.put(`matches/${m}`, matchNode({ a, b, stage: 'revealed' }));
        expect(await send(first, pickUpdate(m, uids[first], ANC_A, TS))).toBe('accepted');
        await sleep(20);
        const earlier = (await laterPick(s, m))!;
        const both = (times: Fields) => ({ ...pickUpdate(m, uids[second], ANC_B, TS), ...start(m, second, 'b', times) });
        const right = { ws: TS, pw: TS, ...NOBODY_YET };
        const wrong: Fields[] = [
          ...[earlier, earlier + 1, Date.now() - SKEW, Date.now() + SKEW, 0, null].flatMap((v) => [{ ws: v }, { pw: v }, { ws: v, pw: v }]),
          ...asked(Date.now() - earlier).filter((x) => !Object.values(x).includes(0)),
        ];
        for (const lie of wrong) expect([second, lie, await send(second, both({ ...right, ...lie }))]).toEqual([second, lie, 'denied']);
        expect(await send(second, both(right))).toBe('accepted');
        const head = await headOf(m);
        expect(head).toMatchObject({ ws: head.at, pw: head.at, ta: 0, tb: 0 });
        expect(await s.get(`${pickPath(m, uids[second])}/at`)).toBe(head.at);
        expect(head.at).toBeGreaterThan(earlier);
      }
    });

    it('denied, whatever it says: while a pick has no readable time', async () => {
      for (const x of ['a', 'b'] as const) {
        for (const damaged of [null, 'soon', { ms: 1 }]) {
          const { m, first, last } = await picked('b');
          await s.put(`${pickPath(m, uids[x])}/at`, damaged);
          for (const v of [TS, first, last, 0, null]) expect(await send('a', start(m, 'a', 'a', { ...NOBODY_YET, ws: v, pw: v }))).toBe('denied');
        }
      }
    });
  });

  // -------------------------------------------------------------------------
  describe('every move', () => {
    it('played from the start: the exact times after each move, through many changes of turn, whoever acts first', async () => {
      for (const p of ['a', 'b'] as const) {
        const q = other(p);
        const m = newMid();
        await s.put(`matches/${m}`, matchNode({ a, b, stage: 'revealed' }));
        for (const x of [q, p]) {
          expect(await send(x, pickUpdate(m, uids[x], ANC_A, TS))).toBe('accepted');
          await sleep(5);
        }
        expect(await send(q, startUpdate(m, uids[q], uids[p], dig('start'), TS, await laterPick(s, m)))).toBe('accepted');
        let waits: Wait[] = [{ who: p, from: await s.get(`${pickPath(m, uids[p])}/at`) }];
        let head = await headOf(m);
        expect(head).toMatchObject(timesOf(waits));
        const walk: Array<[by: Seat, toAct: Seat | '']> = [
          [p, p], [p, q], [q, q], [q, q], [q, p], [p, q], [q, p], [p, p], [q, p], [q, q], [q, q], [p, q], [p, p], [p, q], [q, p], [p, ''],
        ];
        for (const [by, toAct] of walk) {
          await sleep(3 + head.seq);
          const late = by !== waits[waits.length - 1].who; // the waiting player claims the timeout, long after the last move
          if (late) await s.put(`${headPath(m)}/at`, ago(GRACE + SKEW));
          const step: Step = { by, t: late ? 'claimTimeout' : 'passPriority', toAct, ...(toAct === '' && { claim: { w: by, why: 'game' } }) };
          expect([step, await send(by, build(m, head, step))]).toEqual([step, 'accepted']);
          const next = await headOf(m);
          expect(Math.abs(next.at - Date.now())).toBeLessThan(SKEW);
          expect([step, next]).toEqual([step, headAt(head, waits, step, next.at)]);
          if (toAct !== '') waits = waitsAfter(waits, toAct, next.at);
          head = next;
        }
        expect(waits).toHaveLength(9); // eight changes of turn
        // Nobody's time got lost on the way: all the waits together are the whole game.
        const { ta, tb, ws, pw } = timesOf(waits);
        expect(ta + tb + (ws - pw)).toBe(waits[8].from - waits[0].from);
      }
    });

    /** Heads that say something else about the clocks than the truth: each field alone, and several that agree with each other. */
    const lies = (head: MatchHead, p: Seat, right: Fields): Fields[] => {
      const now = Date.now();
      const { ws, pw } = head;
      const [lastWait, running] = [ws - pw, now - ws];
      const [mine, theirs] = [`t${p}`, `t${other(p)}`] as ['ta', 'tb'];
      const near = Object.fromEntries(TIMES.map((f) => [f, right[f] === TS ? now : right[f]])) as unknown as Times;
      const alone = TIMES.flatMap((f) => [
        // A guess at the server's time may be right, so none of them comes near it.
        ...[...(right[f] === TS ? [] : [1, -1, 0.5]), SKEW, -SKEW, lastWait, -lastWait, running, -running].map((d) => near[f] + d),
        0, ws, pw, head.ta, head.tb, TS, { '.sv': { increment: 1 } }, { '.sv': { increment: -lastWait } }, String(near[f]), null, true, { ms: near[f] },
      ].map((v): Fields => ({ [f]: v })));
      const together: Fields[] = [
        { ws, pw, ta: head.ta, tb: head.tb }, // as if it went on waiting for the same player
        { ws: TS, pw: ws, [mine]: head[mine], [theirs]: head[theirs] + lastWait }, // as if the other one were asked now
        { ws: TS, pw: ws, [mine]: head[mine] + running, [theirs]: head[theirs] }, // the wait that ends now has joined already
        { ws: TS, pw: ws, ta: head.ta, tb: head.tb }, // as at the end
        { ws: TS, pw: TS, ta: head.ta, tb: head.tb },
        { ws: TS, pw: TS, ta: 0, tb: 0 }, // as in a start marker
        { ta: near.tb, tb: near.ta },
        { ws: near.pw, pw: near.ws },
        { ws: 0, pw: 0, ta: 0, tb: 0 },
        { pw: null, ta: null, tb: null },
        { ws: null, pw: null, ta: null, tb: null },
        ...[1, -1, SKEW, -SKEW, 30_000, -30_000].flatMap((d): Fields[] => [
          { ta: near.ta + d, tb: near.tb - d }, // time moved from one player to the other
          { [mine]: near[mine] + d, ws: ws + d }, // the same time in all for the one who is asked
          { [theirs]: near[theirs] + d, pw: near.pw + d }, // and for the other one
          { ws: ws + d, pw: pw + d },
        ]),
      ];
      return [...alone, ...together].filter((lie) => Object.entries(lie).some(([f, v]) => v !== right[f]));
    };

    it.each(['a', 'b'] as const)('while the match waits for %s: every other time is refused, by a millisecond or by a whole wait, for either player', async (p) => {
      const q = other(p);
      let tried = 0;
      for (const step of stepsFrom(p)) {
        // p was asked for 70 s, 30 s and now 41 s, the other one for 130 s and 229 s.
        const { m, waits } = await game([[p, 500_000], [q, 430_000], [p, 300_000], [q, 270_000], [p, 41_000]], GRACE + 5_000);
        const head = await headOf(m);
        const all = lies(head, p, build(m, head, step)[headPath(m)] as Fields);
        tried += all.length;
        const says = await Promise.all(all.map((wrong) => send(step.by, build(m, head, step, wrong))));
        expect([step, all.filter((_lie, i) => says[i] !== 'denied')]).toEqual([step, []]);
        expect(await headOf(m)).toEqual(head);
        expect([step, await send(step.by, build(m, head, step))]).toEqual([step, 'accepted']);
        const next = await headOf(m);
        expect([step, next]).toEqual([step, headAt(head, waits, step, next.at)]);
      }
      expect(tried).toBeGreaterThan(500);
    });

    it('a wait begins at the server\'s own time: a number in its place gets in only when it is right to the millisecond', async () => {
      for (const p of ['a', 'b'] as const) {
        const step: Step = { by: p, t: 'passPriority', toAct: other(p) };
        let took = 5; // ms from a move to its answer: the server looks at it somewhere in between
        for (let k = 0; k < 16; k++) {
          const { m } = await game([[p, 60_000]]);
          const head = await headOf(m);
          for (let says = 'denied', i = 0; says === 'denied'; i++) {
            // The guesses come up to that time from below in one match, and from above in the next one.
            const [sent, near] = [Date.now(), i % (took + 2)];
            says = await send(p, build(m, head, step, { ws: sent + (k % 2 ? near : took + 1 - near) }));
            took = Date.now() - sent;
          }
          const next = await headOf(m);
          expect(next).toMatchObject({ seq: head.seq + 1, ws: next.at });
        }
      }
    });

    it('denied: a time changed without a move or after the end, and an older head put back, by either player', async () => {
      for (const p of ['a', 'b'] as const) {
        const { m } = await game([[p, 90_000], [other(p), 60_000], [p, 20_000]]);
        const first = await headOf(m);
        const unmoved = async (what: string, writes: Fields[]) => {
          const before = await headOf(m);
          for (const write of writes) for (const by of ['a', 'b'] as const) expect([what, write, await send(by, write)]).toEqual([what, write, 'denied']);
          expect(await headOf(m)).toEqual(before);
        };
        const changes = (head: MatchHead): Fields[] => [
          ...TIMES.flatMap((f) => [head[f] + 1, head[f] - 1, 0, TS, null].map((v) => ({ [`${headPath(m)}/${f}`]: v }))),
          ...['a', 'b'].map((by) => ({ [headPath(m)]: { ...head, by: uids[by as Seat], at: TS, ws: TS } })),
        ];
        await unmoved('no move', changes(first));
        const step: Step = { by: p, t: 'passPriority', toAct: other(p) };
        expect(await send(p, build(m, first, step))).toBe('accepted');
        await unmoved('the head before', [{ [headPath(m)]: first }, { [headPath(m)]: { ...first, at: TS } }, build(m, first, step)]);
        expect(await send(other(p), build(m, await headOf(m), { by: other(p), t: 'playCard', toAct: '', claim: { w: p, why: 'game' } }))).toBe('accepted');
        const end = await headOf(m);
        await unmoved('after the end', [...changes(end), ...(['a', 'b'] as const).map((by) => build(m, { ...end, toAct: uids[by] }, { by, t: 'passPriority', toAct: by }))]);
      }
    });
  });

  // -------------------------------------------------------------------------
  describe('when time is up', () => {
    /** The waiting player claims p's timeout: the match goes on waiting for `toAct`, or p has lost on time. */
    const timeout = (p: Seat, toAct: Seat): Step => ({ by: other(p), t: 'claimTimeout', toAct });
    const onTime = (p: Seat): Step => ({ by: other(p), t: 'claimTimeout', toAct: '', claim: { w: other(p), why: 'time' } });

    it('the waiting player may claim a timeout turnGraceMs after the last move or the end of the game clock, and the win on time only after the second', async () => {
      const [yes, no] = ['accepted', 'denied'];
      for (const p of ['a', 'b'] as const) {
        const q = other(p);
        const cases: Array<[what: string, began: Began, age: number, timeout: string, win: string]> = [
          ['asked just now', [[p, 0]], 0, no, no],
          ['the last move is a second too young', [[p, 100_000]], GRACE - SKEW, no, no],
          ['the last move is old enough', [[p, 100_000]], GRACE + SKEW, yes, no],
          ['the game clock is over, the grace is not', [[p, OVER - SKEW]], 0, no, no],
          ['the same, long after the last move', [[p, OVER - SKEW]], GRACE + SKEW, yes, no],
          ['the game clock and the grace are over, the last move came just now', [[p, OVER + SKEW]], 0, yes, yes],
          ['the same in two waits, the second of which began just now', inAll(p, OVER + SKEW, 0), 0, yes, yes],
          ['two seconds less in these two waits', inAll(p, OVER - SKEW, 0), 0, no, no],
          ['the game clock of the other player is over, by their last wait', [[q, 3_000_000], [p, 1_000]], 0, no, no],
          ['the same, by the wait before that one', [...inAll(q, 3_000_000, 61_000), [p, 1_000]], 0, no, no],
          ['the same, long after the last move', [...inAll(q, 3_000_000, 200_000), [p, 100_000]], GRACE + SKEW, yes, no],
        ];
        for (const [what, began, age, may, wins] of cases) {
          for (const [step, says] of [[timeout(p, p), may], [timeout(p, q), may], [onTime(p), wins]] as const) {
            const { m } = await game(began, age);
            expect([p, what, step, await send(q, build(m, await headOf(m), step))]).toEqual([p, what, step, says]);
          }
        }
      }
    });

    it.each(['a', 'b'] as const)('while the match waits for %s: from the very millisecond on, and not one sooner', async (p) => {
      const ways: Array<[what: string, began: Began, age: number, step: (due: number) => Step, ends?: true]> = [
        ['a timeout, by the last move', [[p, 100_000]], GRACE, () => timeout(p, other(p))],
        ['a timeout, by the game clock', inAll(p, OVER, 1_000), 500, () => timeout(p, p)],
        ['a timeout, by its own word', [[p, 100_000]], GRACE + 60_000, (due) => ({ ...timeout(p, other(p)), due })],
        ['the win on time', inAll(p, OVER, 100_000), GRACE + 60_000, () => onTime(p)],
        ['the player\'s own moves, which end there', inAll(p, OVER, 1_000), 500, () => ({ by: p, t: 'passPriority', toAct: p }), true],
      ];
      for (const [what, began, age, stepAt, ends = false] of ways) {
        // Matches that are due one after another, each tried around its own time, until that time was hit from
        // both sides: refused by a server whose clock stood one millisecond before it, and accepted in it. What
        // ends there is accepted one millisecond before it, and refused from then on.
        const seen = new Set<number>();
        for (let round = 0; round < 40 && !(seen.has(-1) && seen.has(0)); round++) {
          const first = Date.now() + 40;
          const tries = Array.from({ length: 12 }, (_, i) => {
            const [m, twin] = [newMid(), newMid()];
            const due = first + 12 * i;
            const { node } = matchWith(began, age, due);
            const step = stepAt(due);
            return { m, twin, due, node, by: step.by, sendAt: due - (i % 3), update: build(m, node.head, step) };
          });
          await s.patch(Object.fromEntries(tries.flatMap(({ m, twin, node }) => [[`matches/${m}`, node], [`matches/${twin}`, node]])));
          const says: Array<ReturnType<typeof attempt>> = [];
          const stamps: Array<Promise<unknown>> = [];
          for (const { m, twin, by, sendAt, update } of tries) {
            await sleep(Math.max(0, sendAt - 1 - Date.now()));
            while (Date.now() < sendAt) { /* the last millisecond */ }
            // One connection: the server stamps a presence, looks at the move, and stamps another presence.
            const stamp = (at: string) => db[by].ref(matchPresencePath(at, uids[by])).set({ on: true, at: TS });
            const before = stamp(twin);
            says.push(send(by, update));
            stamps.push(Promise.all([before, stamp(m)]));
          }
          for (const [i, { m, twin, by, due }] of tries.entries()) {
            const ok = (await says[i]) === 'accepted';
            await stamps[i];
            const stampOf = (at: string): Promise<number> => s.get(`${matchPresencePath(at, uids[by])}/at`);
            const [came, before, after] = [(await headOf(m)).at - due, (await stampOf(twin)) - due, (await stampOf(m)) - due];
            // An accepted move says itself when it came. A refused one came between the two stamps.
            const late = ok ? came : ends ? after : before;
            expect([what, late, ok]).toEqual([what, late, (late >= 0) !== ends]);
            if (ok || (before >= 0) === ends) seen.add(ok ? came : before);
          }
        }
        expect([what, seen.has(-1), seen.has(0)]).toEqual([what, true, true]);
      }
    }, 30_000);

    it('what a claim allows it allows to the waiting player alone, and no other move', async () => {
      for (const p of ['a', 'b'] as const) {
        const q = other(p);
        const { m } = await game([[p, OVER + SKEW]], 0);
        const head = await headOf(m);
        for (const t of ['passPriority', 'endTurn', 'playCard', 'claimAbandon'] as const) {
          expect([t, await send(q, build(m, head, { by: q, t, toAct: q }))]).toEqual([t, 'denied']);
        }
        for (const step of [timeout(p, q), onTime(p)]) {
          for (const by of [p, 'c'] as const) expect(await send(by, build(m, head, step))).toBe('denied');
          expect(await attempt(s.anon().ref().update(build(m, head, step)))).toBe('denied');
        }
        expect(await send(q, build(m, head, onTime(p)))).toBe('accepted');
        expect(await s.get(claimPath(m))).toMatchObject({ w: uids[q], why: 'time', by: uids[q], seq: 9 });
      }
    });

    it('until the grace after their game clock is over a player goes on as before, but no move of theirs keeps the other one\'s claim out', async () => {
      for (const p of ['a', 'b'] as const) {
        const q = other(p);
        const { m } = await game([[p, OVER - 1_500]], 0);
        for (const [by, toAct] of [[p, p], [p, p], [p, q], [q, p], [p, p]] as const) {
          expect(await send(by, build(m, await headOf(m), { by, t: 'passPriority', toAct }))).toBe('accepted');
        }
        expect(await send(q, build(m, await headOf(m), onTime(p)))).toBe('denied');
        const { ws, [`t${p}` as 'ta' | 'tb']: before } = await headOf(m);
        await sleep(Math.max(0, ws + OVER - before - Date.now()) + 20);
        expect(await send(p, build(m, await headOf(m), { by: p, t: 'passPriority', toAct: q }))).toBe('denied');
        expect(await send(q, build(m, await headOf(m), onTime(p)))).toBe('accepted');
      }
    });

    it('after it the rules take of that player only that their time is up, or that they concede; the other one\'s clock makes no difference', async () => {
      const all: ActionType[] = ['passPriority', 'endTurn', 'advancePhase', 'playCard', 'sacrificeLandscape', 'discard', 'useAncient'];
      for (const p of ['a', 'b'] as const) {
        const q = other(p);
        for (const began of [[[p, OVER + SKEW]], inAll(p, OVER + SKEW, 0)] as Began[]) {
          const { m } = await game(began, 0);
          const head = await headOf(m);
          for (const t of all) {
            for (const toAct of [p, q]) expect([p, t, toAct, await send(p, build(m, head, { by: p, t, toAct }))]).toEqual([p, t, toAct, 'denied']);
            const won: Step = { by: p, t, toAct: '', claim: { w: p, why: 'game' } };
            expect([p, t, 'to win', await send(p, build(m, head, won))]).toEqual([p, t, 'to win', 'denied']);
          }
          expect(await headOf(m)).toEqual(head);
        }
        const ends: Step[] = [
          { by: p, t: 'claimTimeout', toAct: '', claim: { w: q, why: 'time' } },
          { by: p, t: 'claimTimeout', toAct: q },
          { by: p, t: 'concede', toAct: '', claim: { w: q, why: 'concede' } },
          { by: q, t: 'concede', toAct: '', claim: { w: p, why: 'concede' } },
        ];
        for (const step of ends) {
          const { m } = await game([[p, OVER + SKEW]], 0);
          expect([step, await send(step.by, build(m, await headOf(m), step))]).toEqual([step, 'accepted']);
        }
        // The other player's clock is over, by the waits before: the one who is asked moves as always.
        const { m } = await game([...inAll(q, OVER + SKEW, 61_000), [p, 1_000]], 0);
        expect(await send(p, build(m, await headOf(m), { by: p, t: 'playCard', toAct: p }))).toBe('accepted');
      }
    });

    it('a timeout that says from when on it is due is refused before that, whoever writes it, and one that says nothing, or an earlier time, goes by the other rules alone', async () => {
      for (const p of ['a', 'b'] as const) {
        const says = async (began: Began, age: number, step: Step) => {
          const { m } = await game(began, age);
          return [await send(step.by, build(m, await headOf(m), step)), await s.get(`${actionPath(m, 9)}/due`)];
        };
        const old: [Began, number] = [[[p, 100_000]], GRACE + SKEW]; // by the last move
        const over: [Began, number] = [[[p, OVER + SKEW]], 0]; // by the game clock
        const q = other(p);
        const own: Step[] = [{ by: p, t: 'claimTimeout', toAct: p }, { by: p, t: 'claimTimeout', toAct: q }, { by: p, t: 'claimTimeout', toAct: '', claim: { w: q, why: 'time' } }];
        for (const [when, step] of [[old, timeout(p, p)], [old, timeout(p, q)], [over, timeout(p, q)], [over, onTime(p)], ...own.flatMap((x) => [[old, x], [over, x]] as const)] as const) {
          for (const due of [Date.now() + SKEW, Date.now() + 60_000, 2 ** 53]) expect([step, await says(...when, { ...step, due })]).toEqual([step, ['denied', null]]);
          for (const due of [ago(SKEW), ago(60_000), 0, -1, ago(SKEW) + 0.5]) expect([step, await says(...when, { ...step, due })]).toEqual([step, ['accepted', due]]);
          expect([step, await says(...when, step)]).toEqual([step, ['accepted', null]]);
        }
        // It allows nothing by itself.
        expect(await says([[p, 100_000]], GRACE - SKEW, { ...timeout(p, p), due: ago(60_000) })).toEqual(['denied', null]);
        expect(await says([[p, OVER - SKEW]], GRACE + SKEW, { ...onTime(p), due: ago(60_000) })).toEqual(['denied', null]);
      }
    });

    it('denied: a due that is no number, on any other move, or written afterwards', async () => {
      for (const p of ['a', 'b'] as const) {
        const q = other(p);
        const { m } = await game([[p, 100_000]], GRACE + SKEW);
        const head = await headOf(m);
        for (const due of [String(ago(SKEW)), '', true, false, { at: 1 }]) {
          expect([due, await send(q, build(m, head, { ...timeout(p, p), due }))]).toEqual([due, 'denied']);
        }
        for (const step of stepsFrom(p).filter((x) => x.t !== 'claimTimeout')) {
          expect([step, await send(step.by, build(m, head, { ...step, due: ago(SKEW) }))]).toEqual([step, 'denied']);
        }
        expect(await send(q, build(m, head, timeout(p, p)))).toBe('accepted');
        for (const by of ['a', 'b'] as const) for (const due of [ago(SKEW), TS]) expect(await send(by, { [`${actionPath(m, 9)}/due`]: due })).toBe('denied');
        expect(await s.get(actionPath(m, 9))).toMatchObject({ by: q, a: payload('claimTimeout') });
        expect(await s.get(`${actionPath(m, 9)}/due`)).toBeNull();
      }
    });
  });

  // -------------------------------------------------------------------------
  it('random games, with random heads tried before every move: whatever the rules accept is the truth', async () => {
    let seedling = 20261227;
    const rnd = (n: number) => {
      seedling = (seedling * 1103515245 + 12345) % 2147483648;
      return Math.floor((seedling / 2147483648) * n);
    };
    const pick = <T>(xs: readonly T[]): T => xs[rnd(xs.length)];
    let moves = 0;
    for (let i = 0; i < 8; i++) {
      // One to six waits of up to 200 s each.
      const lengths = Array.from({ length: 1 + rnd(6) }, () => rnd(200_000));
      const first = pick(['a', 'b'] as const);
      const began: Began = lengths.map((_ms, k) => [k % 2 === 0 ? first : other(first), lengths.slice(k).reduce((x, y) => x + y, 0)]);
      const { m, waits: before } = await game(began);
      let waits = before;
      for (let k = 0; k < 8; k++) {
        const head = await headOf(m);
        const p = waits[waits.length - 1].who;
        const steps = stepsFrom(p).filter((x) => k === 7 || x.toAct !== '');
        const lie = (right: Fields): Fields => {
          const known = [Date.now(), ...TIMES.flatMap((f) => [head[f], right[f]])].filter((v) => typeof v === 'number');
          const off = [0, 0, 1, SKEW, head.ws - head.pw, Date.now() - head.ws];
          const value = () => (rnd(6) === 0 ? TS : pick(known) + pick([1, -1]) * pick(off));
          return Object.fromEntries(TIMES.filter(() => rnd(2) === 0).map((f) => [f, value()]));
        };
        const tries = Array.from({ length: 10 }, () => {
          const step = pick(steps);
          return { step, update: build(m, head, step, lie(build(m, head, step)[headPath(m)] as Fields)) };
        });
        const says = await Promise.all(tries.map(({ step, update }) => send(step.by, update)));
        let won = tries[says.indexOf('accepted')]?.step; // one of them was true
        if (!won) {
          expect(await headOf(m)).toEqual(head);
          won = pick(steps.filter((x) => x.by === p));
          expect([won, await send(p, build(m, head, won))]).toEqual([won, 'accepted']);
        }
        const next = await headOf(m);
        expect([won, next]).toEqual([won, headAt(head, waits, won, next.at)]);
        moves += 1;
        if (won.toAct === '') break;
        waits = waitsAfter(waits, won.toAct, next.at);
      }
    }
    expect(moves).toBe(64);
  }, 30_000);
});
