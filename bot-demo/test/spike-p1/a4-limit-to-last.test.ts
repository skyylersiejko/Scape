// A4 (PLAN §2, §5.1): `query.orderByChild === x && query.limitToLast <= n` as a
// read rule, for every list P1 reads from the end: the board, history, lobby
// chat, DMs (under wildcard parents), friend requests, reports, the mod log and
// dispute records. get(), onValue, child events and endAt paging; and no limit,
// a larger limit, limitToFirst and other orders are refused.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { setLogLevel } from 'firebase/app';
import {
  endAt, endBefore, get, limitToFirst, limitToLast, onChildAdded, onChildRemoved, onValue, orderByChild, orderByKey, orderByValue, query, ref, startAt,
  type DataSnapshot, type Query,
} from 'firebase/database';
import { p1RulesText } from '../../tools/rules/spike-p1/lib/index.mjs';
import { DB_EMU, closeAll, openSpace, outcome, sleep, waitFor, type Client, type Space } from './helpers';
import { CONFIG } from './world';

interface Shape {
  name: string;
  path: string;
  child: 'r' | 'at' | 's';
  max: number;
  reader: (s: Space) => Client;
  /** A signed-in client that must not read it even with the right query; null when every signed-in user may. */
  stranger: ((s: Space) => Client) | null;
}
const anyone = (s: Space) => s.guest('readerp1');
const admin = (s: Space) => s.account('adminp1');
const mod = (s: Space) => s.account('modp1');

const SHAPES: Shape[] = [
  { name: 'lb/{season} by r', path: 'lb/S1', child: 'r', max: 100, reader: anyone, stranger: null },
  { name: 'history/{uid} by at', path: 'history/histp1', child: 'at', max: 50, reader: anyone, stranger: null },
  { name: 'chat/g/m by s', path: 'chat/g/m', child: 's', max: 50, reader: anyone, stranger: null },
  { name: 'dm/{lo}/{hi}/m by s', path: 'dm/amyp1/zoep1/m', child: 's', max: 50, reader: (s) => s.account('zoep1'), stranger: anyone },
  { name: 'freq/{to} by at', path: 'freq/amyp1', child: 'at', max: 50, reader: (s) => s.account('amyp1'), stranger: (s) => s.account('zoep1') },
  { name: 'mod/reports by at', path: 'mod/reports', child: 'at', max: 100, reader: mod, stranger: anyone },
  { name: 'mod/log by at', path: 'mod/log', child: 'at', max: 200, reader: mod, stranger: anyone },
  { name: 'mod/disputes by at', path: 'mod/disputes', child: 'at', max: 100, reader: admin, stranger: mod },
];

const EXTRA = 30;
/** Row i of max + EXTRA; keys run against the sort value, so key order can't pass by luck. */
const keyOf = (i: number, n: number) => `row${String(n - i).padStart(4, '0')}`;
const val = (i: number) => 1000 + i;
const keysDown = (snap: DataSnapshot): number[] => {
  const out: number[] = [];
  snap.forEach((c) => void out.push((c.val() as { v: number }).v));
  return out;
};
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

describe.skipIf(!DB_EMU)('A4 limitToLast query rules', () => {
  let s: Space;
  const warnings: string[] = [];
  beforeAll(async () => {
    setLogLevel('warn');
    vi.spyOn(console, 'warn').mockImplementation((...a: unknown[]) => void warnings.push(a.map(String).join(' ')));
    s = await openSpace('a4', p1RulesText());
    const patch: Record<string, unknown> = { config: CONFIG, 'admins/adminp1': true, 'mods/modp1': true };
    for (const x of SHAPES) {
      const n = x.max + EXTRA;
      for (let i = 1; i <= n; i++) patch[`${x.path}/${keyOf(i, n)}`] = { [x.child]: val(i), v: val(i), other: -i };
    }
    await s.patch(patch);
  }, 30_000);
  afterAll(async () => {
    vi.restoreAllMocks();
    setLogLevel('error');
    await closeAll();
  });

  describe.each(SHAPES)('$name (limit $max)', (x) => {
    const n = x.max + EXTRA;
    const top = val(n);
    const at = (c: Client) => ref(c.db, x.path);
    const last = (c: Client, k: number, ...more: Parameters<typeof query>[1][]): Query => query(at(c), orderByChild(x.child), ...more, limitToLast(k));

    it('allowed: get() at the limit and below it, in ascending order, newest last', async () => {
      const c = x.reader(s);
      expect(keysDown(await get(last(c, x.max)))).toEqual(range(top - x.max + 1, top));
      expect(keysDown(await get(last(c, 20)))).toEqual(range(top - 19, top));
      expect(keysDown(await get(last(c, 1)))).toEqual([top]);
    });

    it('allowed: paging back with endAt and with endBefore, without gaps or repeats', async () => {
      const c = x.reader(s);
      const page = Math.min(x.max, 40);
      const got: number[] = [];
      let oldest = top + 1;
      for (;;) {
        const rows = keysDown(await get(last(c, page, endAt(oldest - 1))));
        if (rows.length === 0) break;
        got.unshift(...rows);
        oldest = rows[0];
      }
      expect(got).toEqual(range(val(1), top));
      const cursor = val(10);
      expect(keysDown(await get(last(c, 5, endBefore(cursor, keyOf(10, n)))))).toEqual(range(val(5), val(9)));
    });

    it('allowed: live onValue and child events; a new row enters the window and the oldest leaves', async () => {
      const c = x.reader(s);
      const seen: number[][] = [];
      const added: number[] = [];
      const removed: number[] = [];
      const errors: string[] = [];
      const fail = (e: Error) => void errors.push(e.message);
      const q = last(c, 5);
      const offs = [
        onValue(q, (d) => void seen.push(keysDown(d)), fail),
        onChildAdded(q, (d) => void added.push((d.val() as { v: number }).v), fail),
        onChildRemoved(q, (d) => void removed.push((d.val() as { v: number }).v), fail),
      ];
      await waitFor(async () => (added.length === 5 || errors.length ? true : undefined));
      expect(errors).toEqual([]);
      await s.put(`${x.path}/row9999`, { [x.child]: top + 1, v: top + 1 });
      await waitFor(async () => (removed.length ? true : undefined));
      expect(added).toEqual([...range(top - 4, top), top + 1]);
      expect(removed).toEqual([top - 4]);
      expect(seen[seen.length - 1]).toEqual(range(top - 3, top + 1));
      offs.forEach((off) => off());
      await s.put(`${x.path}/row9999`, null);
    });

    it('denied: no limit, limit + 1, limitToFirst, another order, the plain node, a stranger, nobody signed in', async () => {
      const c = x.reader(s);
      const r = at(c);
      const bad: Array<[string, Query]> = [
        ['no limit', query(r, orderByChild(x.child))],
        ['endAt without a limit', query(r, orderByChild(x.child), endAt(top))],
        ['limit + 1', last(c, x.max + 1)],
        ['a huge limit', last(c, 1_000_000)],
        ['limitToFirst', query(r, orderByChild(x.child), limitToFirst(5))],
        ['startAt + limitToFirst', query(r, orderByChild(x.child), startAt(0), limitToFirst(5))],
        ['orderByKey + limitToLast', query(r, orderByKey(), limitToLast(5))],
        ['limitToLast alone', query(r, limitToLast(5))],
        ['orderByValue + limitToLast', query(r, orderByValue(), limitToLast(5))],
        ['another child', query(r, orderByChild('v'), limitToLast(5))],
        ['plain', r],
      ];
      for (const [label, q] of bad) expect(await outcome(get(q)), label).toBe('denied');
      // The same through a live listener: it is cancelled, not filtered.
      const cancelled = await new Promise<string>((done) => {
        onValue(last(c, x.max + 1), () => done('data'), (e) => done(e.message));
      });
      expect(cancelled).toMatch(/permission_denied/i);
      if (x.stranger) expect(await outcome(get(last(x.stranger(s), 5)))).toBe('denied');
      const out = await fetch(`http://${DB_EMU}/${x.path}.json?ns=${s.ns}&orderBy=${encodeURIComponent(`"${x.child}"`)}&limitToLast=5`);
      expect(out.status).toBe(401);
    });
  });

  it('ties sort by key, and endBefore(value, key) pages through them', async () => {
    const rows = Object.fromEntries(range(1, 12).map((i) => [`tie${String(i).padStart(2, '0')}`, { r: 1500, n: `T${i}`, v: i }]));
    await s.put('lb/S2', rows);
    const c = anyone(s);
    const q = (...more: Parameters<typeof query>[1][]) => query(ref(c.db, 'lb/S2'), orderByChild('r'), ...more, limitToLast(5));
    expect(keysDown(await get(q()))).toEqual([8, 9, 10, 11, 12]);
    expect(keysDown(await get(q(endBefore(1500, 'tie08'))))).toEqual([3, 4, 5, 6, 7]);
  });

  it('no query used an unspecified index; a rule without .indexOn would have been caught', async () => {
    await sleep(50);
    expect(warnings.filter((w) => /unspecified index|Index not defined/i.test(w))).toEqual([]);
    const bare = await openSpace('a4-noindex', JSON.stringify({ rules: { x: { '.read': "query.orderByChild === 'at' && query.limitToLast <= 5" } } }));
    await bare.put('x', { a: { at: 1 }, b: { at: 2 } });
    const c = bare.guest('readerp1');
    const q = query(ref(c.db, 'x'), orderByChild('at'), limitToLast(1));
    const err = await get(q).then(() => 'ok', (e: Error) => e.message);
    onValue(q, () => undefined, () => undefined);
    const live = await waitFor(async () => warnings.find((w) => /unspecified index/i.test(w)), 3_000);
    console.log(`[A4] without .indexOn: get() fails with "${err}"; a live listener warns "${live.replace(/\s+/g, ' ').slice(0, 170)}…"`);
    expect(err).toMatch(/Index not defined/);
  });
});
