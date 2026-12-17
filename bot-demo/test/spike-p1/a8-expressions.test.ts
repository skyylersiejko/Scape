// A8 (PLAN §5.1): the expression forms the Phase 1 rules rely on, each alone in
// a tiny rule: ring slot keys, boolean equality, negation, ternaries that
// return a path fragment, $variable === config value, and string <.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PROD, TEST } from '../../tools/rules/spike-p1/lib/params.mjs';
import { DB_EMU, closeAll, openSpace, type Client, type Space } from './helpers';

const RINGS = [...new Set([...Object.values(PROD.rings), ...Object.values(TEST.rings)])] as number[];
const A = 'auth != null && ';
const w = (expr: string) => ({ '.write': A + expr });
const X = "root.child('x').val()";
const SEAT = "(root.child('meta/a').val() === auth.uid ? 'a' : 'b')";

const RULES = JSON.stringify({
  rules: {
    '.read': false,
    '.write': false,
    ring: Object.fromEntries(RINGS.map((R) => [`r${R}`, { $batch: { $slot: w(`newData.isNumber() && $slot === 'k' + (newData.val() % ${R})`) } }])),
    log: { $k: w("newData.isNumber() && $k === 'g' + newData.val()") },
    won: { $uid: w("newData.val() === (root.child('winner').val() === $uid)") },
    neg: { minus: w(`newData.val() === -${X}`), sub: w(`newData.val() === 0 - ${X}`), tern: w(`newData.val() === (root.child('won').val() === true ? ${X} : -${X})`) },
    seat: w(`newData.val() === root.child('seats/' + ${SEAT} + '/v').val()`),
    seatNr: { v: w(`newData.val() === newData.parent().child('new/' + ${SEAT}).val()`), new: { $s: w('true') } },
    board: { $s: { $uid: w("$s === root.child('config/season/k').val()") } },
    order: { $lo: { $hi: w('$lo < $hi') } },
    orderData: { $lo: { $hi: w('newData.val() < $hi && $lo <= newData.val()') } },
  },
});

describe.skipIf(!DB_EMU)('A8 expression forms', () => {
  let s: Space;
  let c: Client;
  beforeAll(async () => {
    s = await openSpace('a8', RULES);
    c = s.guest('exprsp1');
  });
  afterAll(closeAll);

  it.each(RINGS)('ring of %i: every s from 1 to 1,200 has its one slot, k0 at each multiple', async (R) => {
    // $batch holds one turn of the ring, so one update can carry 400 different s.
    for (let from = 1; from <= 1200; from += 400) {
      const upd: Record<string, number> = {};
      for (let n = from; n < from + 400; n++) upd[`ring/r${R}/b${Math.floor(n / R)}/k${n % R}`] = n;
      expect(Object.keys(upd)).toHaveLength(400);
      expect(await c.update(upd)).toBe('ok');
    }
    expect(await s.get(`ring/r${R}/b1/k0`)).toBe(R);
    // Every wrong slot is refused, around each wrap.
    for (const n of [1, R - 1, R, R + 1, 2 * R - 1, 2 * R, 1199, 1200]) {
      const right = `k${n % R}`;
      for (const slot of new Set([`k${(n + 1) % R}`, `k${(n + R - 1) % R}`, `k${n}`, 'k', `k0${n % R}`, `${n % R}`, `K${n % R}`, `k${n % R}_0`])) {
        if (slot !== right) expect(await c.set(`ring/r${R}/deny/${slot}`, n), `s ${n} in ${slot}`).toBe('denied');
      }
    }
    // s must be a number; a fraction or text never matches an integer slot.
    for (const bad of [1.5, '1', '501', true, { v: 1 }]) expect(await c.set(`ring/r${R}/deny/k1`, bad)).toBe('denied');
  }, 30_000);

  it("'g' + s (the delete log key) and 'k' + s % 500 for large s: where the text form stops being plain digits", async () => {
    const plain: string[] = [];
    const other: string[] = [];
    for (const n of [0, 1, 500, 999_999, 1_000_000, 9_999_999, 10_000_000, 123_456_789, 2 ** 31 - 1, 2 ** 31, 2 ** 32 + 5, 1e12, 1e15, 2 ** 53 - 1]) {
      (await c.set(`log/g${n}`, n)) === 'ok' ? plain.push(String(n)) : other.push(String(n));
      expect(await c.set(`ring/r500/big/k${n % 500}`, n), `s ${n}`).toBe('ok');
    }
    console.log(`[A8] 'g' + s is plain digits for ${plain.join(', ')}; not for ${other.join(', ') || 'none of those tried'}`);
    expect(other).toEqual([]);
  });

  it('boolean equality: newData.val() === (x === $uid)', async () => {
    await s.put('winner', 'annsp1');
    expect(await c.set('won/annsp1', true)).toBe('ok');
    expect(await c.set('won/annsp1', false)).toBe('denied');
    expect(await c.set('won/bensp1', false)).toBe('ok');
    expect(await c.set('won/bensp1', true)).toBe('denied');
    for (const v of ['true', 1, 0, 'annsp1']) {
      expect(await c.set('won/annsp1', v)).toBe('denied');
      expect(await c.set('won/bensp1', v)).toBe('denied');
    }
    await s.put('winner', null); // null === $uid is false, not an error
    expect(await c.set('won/annsp1', false)).toBe('ok');
    expect(await c.set('won/annsp1', true)).toBe('denied');
  });

  it('negation: -x and 0 - x agree with JavaScript, also inside a ternary; missing or text x denies', async () => {
    for (const x of [13, 1, 0, -7, 32, 2.5]) {
      await s.patch({ x, won: false });
      const minus = x === 0 ? 0 : -x;
      for (const form of ['minus', 'sub', 'tern']) {
        expect(await c.set(`neg/${form}`, minus), `${form} ${x}`).toBe('ok');
        expect(await c.set(`neg/${form}`, minus + 1), `${form} ${x}`).toBe('denied');
        if (x !== 0) expect(await c.set(`neg/${form}`, x), `${form} ${x}`).toBe('denied');
      }
      await s.put('won', true);
      expect(await c.set('neg/tern', x)).toBe('ok');
      if (x !== 0) expect(await c.set('neg/tern', -x)).toBe('denied');
    }
    for (const x of [null, '13', true]) {
      await s.patch({ x, won: false });
      for (const form of ['minus', 'sub', 'tern']) for (const v of [-13, 0, 13]) expect(await c.set(`neg/${form}`, v), `${form} of ${x}`).toBe('denied');
    }
  });

  it('a ternary that returns a path fragment, on root and on the new tree', async () => {
    await s.patch({ 'meta/a': 'exprsp1', seats: { a: { v: 'left' }, b: { v: 'right' } } });
    const other = s.guest('exprsp2');
    expect([await c.set('seat', 'left'), await c.set('seat', 'right')]).toEqual(['ok', 'denied']);
    expect([await other.set('seat', 'right'), await other.set('seat', 'left')]).toEqual(['ok', 'denied']);
    expect(await c.update({ 'seatNr/v': 5, 'seatNr/new/a': 5, 'seatNr/new/b': 6 })).toBe('ok');
    expect(await c.update({ 'seatNr/v': 6, 'seatNr/new/a': 5, 'seatNr/new/b': 6 })).toBe('denied');
    expect(await other.update({ 'seatNr/v': 6, 'seatNr/new/a': 5, 'seatNr/new/b': 6 })).toBe('ok');
  });

  it('$s === root…val(): only the current season; none while the season is missing or not text', async () => {
    await s.put('config/season/k', 'S1');
    expect(await c.set('board/S1/u1', 1)).toBe('ok');
    for (const k of ['S2', 's1', 'S', 'S11', 'null']) expect(await c.set(`board/${k}/u1`, 1), k).toBe('denied');
    for (const v of [null, 1, true]) {
      await s.put('config/season/k', v);
      for (const k of ['S1', 'null', '1', 'true']) expect(await c.set(`board/${k}/u1`, 1), `${k} while ${v}`).toBe('denied');
    }
  });

  it('information: string < between $variables and data compares like JavaScript', async () => {
    const ids = ['0', '9', 'A', 'Z', 'a', 'z', 'a0', 'aa', 'aA', 'ab', 'Zz', 'zZ9', 'abc', 'abcd', 'é', '日'];
    const differ: string[] = [];
    let n = 0;
    for (const lo of ids) for (const hi of ids) {
      n++;
      if (((await c.set(`order/${lo}/${hi}`, 1)) === 'ok') !== lo < hi) differ.push(`${lo} < ${hi}`);
      if (((await c.set(`orderData/${lo}/${hi}`, lo)) === 'ok') !== lo < hi) differ.push(`data ${lo} < ${hi}`);
    }
    console.log(`[A8] string <: ${n} pairs, ${differ.length} differ from JavaScript ${differ.slice(0, 8).join('; ')}`);
    expect(differ).toEqual([]);
  }, 30_000);
});
