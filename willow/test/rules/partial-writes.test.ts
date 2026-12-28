// Can a row be written field by field, so that an old value stays in it? A
// field's own .validate runs only when that field is written (VERDICT-P1 A10).
// These writes leave every possible field out, or change one field afterwards.
// The rows of matches, the lobby and the casual queue; the chats, the apply and
// the other rows have the same attack in their own suites.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pairUpdate, resultDispute } from '../../src/net/contract';
import { DB_EMU, TS, V, cast, dig, hex64, key, logClaim, move, newMid, openSuite, seedMatch, upd, type Stage, type Suite } from './helpers';

type Update = Record<string, any>;

/** True when accepted, false when denied; any other error is the test's own. */
const accepted = async (p: Promise<unknown>): Promise<boolean> => {
  try {
    await p;
    return true;
  } catch (e) {
    if (!/permission.denied/i.test(String(e))) throw e;
    return false;
  }
};
/** The update with the row at `row` written as one path per field, without the fields in `omit`. */
const byField = (update: Update, row: string, omit: string[]): Update => {
  const { [row]: value, ...rest } = update;
  for (const [f, v] of Object.entries(value)) if (!omit.includes(f)) rest[`${row}/${f}`] = v;
  return rest;
};
const subsets = (xs: string[]): string[][] => Array.from({ length: 2 ** xs.length }, (_, i) => xs.filter((_x, j) => i & (1 << j)));

describe.skipIf(!DB_EMU)('rows written field by field', () => {
  let s: Suite;
  beforeAll(async () => {
    s = await openSuite('partial');
  });
  afterAll(() => s?.close());

  it('head: a move that leaves out any set of its fields is refused, or every field is the new move\'s', async () => {
    const bad: string[] = [];
    let passed = 0;
    for (const next of ['a', 'b'] as const) {
      for (const omit of subsets(['seq', 'by', 'at', 'toAct', 'h'])) {
        const { a, b } = cast();
        const m = newMid();
        await seedMatch(s, m, { a, b, stage: 'started' });
        await upd(s.as(a), move(m, 1, a, b)); // now head.by is a, and b is to act
        const ok = await accepted(upd(s.as(b), byField(move(m, 2, b, next === 'a' ? a : b), `matches/${m}/head`, omit)));
        const head = await s.get(`matches/${m}/head`);
        const entry = await s.get(`matches/${m}/actions/${key(2)}`);
        if (!ok) {
          if (head.seq !== 1 || entry !== null) bad.push(`refused without [${omit}], but changed`);
          continue;
        }
        passed += 1;
        if (!(head.seq === 2 && head.by === b && head.at === entry.at && head.h === entry.h && [a, b].includes(head.toAct))) bad.push(`accepted without [${omit}]: ${JSON.stringify(head)}`);
      }
    }
    expect(bad).toEqual([]);
    expect(passed).toBeGreaterThanOrEqual(2); // the whole moves among them
  });

  it('rows written once: refused without any one of their fields, and no field changes afterwards, by either player', async () => {
    const bad: string[] = [];
    const check = async (name: string, by: string, other: string, row: string, full: Update, seed: () => Promise<void>) => {
      for (const f of Object.keys(full[row])) {
        await seed();
        if (await accepted(upd(s.as(by), byField(full, row, [f])))) bad.push(`${name}: created without ${f}`);
      }
      await seed();
      if (!(await accepted(upd(s.as(by), full)))) bad.push(`${name}: the whole row was refused`);
      const before = await s.get(row);
      for (const who of [by, other]) {
        for (const [f, v] of Object.entries(full[row])) {
          for (const x of [v, null, typeof before[f] === 'number' ? before[f] + 1 : 'x']) {
            const ok = await accepted(upd(s.as(who), { [`${row}/${f}`]: x }));
            if (ok && JSON.stringify(await s.get(row)) !== JSON.stringify(before)) bad.push(`${name}: ${f} became ${JSON.stringify(x)}, by ${who === by ? 'its writer' : 'the other player'}`);
          }
        }
      }
    };
    const match = (stage: Stage) => {
      const { a, b } = cast();
      const m = newMid();
      const seed = async () => {
        await s.put(`matches/${m}`, null);
        await seedMatch(s, m, { a, b, stage });
      };
      return { a, b, m, at: (path: string) => `matches/${m}/${path}`, seed };
    };
    {
      const x = match('started');
      await check('action', x.a, x.b, x.at(`actions/${key(1)}`), move(x.m, 1, x.a, x.b), x.seed);
    }
    {
      const x = match('meta');
      const row = x.at(`setup/c/${x.a}`);
      await check('commit', x.a, x.b, row, { [row]: { h: hex64('q'), at: TS } }, x.seed);
    }
    {
      const x = match('committed');
      const row = x.at(`setup/r/${x.a}`);
      await check('reveal', x.a, x.b, row, { [row]: { s: hex64('q'), at: TS } }, x.seed);
    }
    {
      const x = match('revealed');
      const row = x.at(`setup/anc/${x.a}`);
      await check('pick', x.a, x.b, row, { [row]: { d: 'misty_isle', at: TS } }, x.seed);
    }
    {
      const x = match('started');
      const update = move(x.m, 1, x.a, '', { t: 'concede', claim: logClaim(x.b, 'concede', x.a, 1) });
      await check('claim', x.a, x.b, x.at('result/claim'), update, x.seed);
    }
    {
      const x = match('started');
      const row = x.at(`result/dispute/${x.b}`);
      const seed = async () => {
        await x.seed();
        await upd(s.as(x.a), move(x.m, 1, x.a, '', { t: 'lastBreath', claim: logClaim(x.a, 'game', x.a, 1, dig('s1')) }));
      };
      await check('dispute', x.b, x.a, row, { [row]: resultDispute({ seq: 1, why: 'claim' }, TS) }, seed);
    }
    {
      const { a, b } = cast();
      const m = newMid();
      const seed = () =>
        s.patch({
          [`matches/${m}`]: null,
          [`active/${a}`]: null,
          [`active/${b}`]: null,
          [`mm/q/${a}`]: { at: Date.now() - 500, v: V },
          [`mm/q/${b}`]: { at: Date.now() - 400, v: V },
          [`presence/${a}`]: { on: true, at: Date.now(), n: 'Guest-1' },
          [`presence/${b}`]: { on: true, at: Date.now(), n: 'Guest-2' },
        });
      await check('meta', a, b, `matches/${m}/meta`, pairUpdate(m, a, b, TS), seed);
    }
    expect(bad).toEqual([]);
  });

  it('rows a player may rewrite: only its own, and match presence never without a fresh time', async () => {
    const { a, b, c } = cast();
    const m = newMid();
    const old = Date.now() - 50_000;
    const bad: string[] = [];
    const attempt = async (who: string, path: string, v: unknown, what: string) => {
      if (await accepted(upd(s.as(who), { [path]: v }))) bad.push(`${what} = ${JSON.stringify(v)}`);
    };
    await seedMatch(s, m, { a, b, stage: 'started', presence: { a: [true, old], b: [true, old] } });
    await s.patch({ [`presence/${a}`]: { on: true, at: old, n: 'Guest-11' }, [`mm/q/${c}`]: { at: old, v: V } });
    for (const who of [b, c]) {
      for (const f of ['on', 'at', 'n', 'st', 'i']) for (const v of [true, false, TS, 'Guest-99', 'lobby', 'a0', null]) await attempt(who, `presence/${a}/${f}`, v, `presence/${f} of another player`);
      for (const f of ['on', 'at']) for (const v of [false, TS]) await attempt(who, `matches/${m}/presence/${a}/${f}`, v, `match presence/${f} of another player`);
    }
    for (const v of [true, false]) await attempt(a, `matches/${m}/presence/${a}/on`, v, 'match presence without a new time: on');
    await attempt(a, `mm/q/${c}/at`, TS, 'the queue time of another player');
    expect(bad).toEqual([]);
    expect(await s.get(`presence/${a}`)).toEqual({ on: true, at: old, n: 'Guest-11' });
    expect(await s.get(`mm/q/${c}`)).toEqual({ at: old, v: V });
  });
});
