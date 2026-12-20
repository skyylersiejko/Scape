// T0-3 (D2 §8): write-once action slots keyed by sequence number. Do integer-like
// keys work with `$n === … + ''` rules, do they come back as arrays, and which key
// scheme is best: integer (D2), 's' + 6 zero-padded digits (D3), or 's' + (1000000 + n)?
// Rules: tools/rules/spike/t03-keys.rules.json
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { get, orderByKey, query, ref, startAt, update } from 'firebase/database';
import { adminGet, clearNs, closeAll, DB_EMU, dbClient, loadRules, nsFor, outcome, type Client } from './helpers';

const NS = nsFor('t03');
const pad = (n: number) => `s${String(n).padStart(6, '0')}`;
const off = (n: number) => `s${1_000_000 + n}`;

describe.skipIf(!DB_EMU)('T0-3 numeric action keys', () => {
  let u: Client;
  const w = (path: string, data: object) => outcome(update(ref(u.db, path), data));

  beforeAll(async () => {
    await loadRules(NS, 't03-keys.rules.json');
    await clearNs(NS);
    u = dbClient(NS, 'u1');
  });
  afterAll(closeAll);

  it("allowed: keys 0,1,2 via update({['actions/' + n]: …}), rule $n === (old head/seq + 1) + '' (pre-write data)", async () => {
    for (const n of [0, 1, 2]) expect(await w('kdata/m1', { [`actions/${n}`]: { n }, 'head/seq': n })).toBe('ok');
  });

  it('denied: data variant, skipped slot or reused slot', async () => {
    expect(await w('kdata/m1', { 'actions/5': { n: 5 }, 'head/seq': 5 })).toBe('denied');
    expect(await w('kdata/m1', { 'actions/2': { n: 2 }, 'head/seq': 2 })).toBe('denied');
  });

  it("allowed: keys 0,1,2, rule $n === NEW head/seq + '' (newData variant)", async () => {
    for (const n of [0, 1, 2]) expect(await w('knew/m1', { [`actions/${n}`]: { n }, 'head/seq': n })).toBe('ok');
  });

  it('denied: newData variant, key differs from the new head/seq', async () => {
    expect(await w('knew/m1', { 'actions/4': { n: 4 }, 'head/seq': 3 })).toBe('denied');
  });

  it("allowed: D2 form $n === newData.child('n').val() + '' for 0, 1, 2, 1000, 123456", async () => {
    for (const n of [0, 1, 2, 1000, 123456]) expect(await w('kn/m1', { [`actions/${n}`]: { n } })).toBe('ok');
  });

  it("denied: D2 form with key '01' or a key that differs from n", async () => {
    expect(await w('kn/m1', { 'actions/01': { n: 1 } })).toBe('denied');
    expect(await w('kn/m1', { 'actions/7': { n: 8 } })).toBe('denied');
  });

  it("allowed: 's' + 6 zero-padded digits built in rules by a ternary chain (D3 s000123)", async () => {
    for (const n of [0, 1, 2, 9, 10, 99, 100, 999, 1000, 12345, 123456]) {
      expect(await w('kpad/m1', { [`actions/${pad(n)}`]: { n } }), pad(n)).toBe('ok');
    }
  });

  it('denied: padded keys of the wrong width', async () => {
    expect(await w('kpad/m1', { 'actions/s3': { n: 3 } })).toBe('denied');
    expect(await w('kpad/m1', { 'actions/s0000003': { n: 3 } })).toBe('denied');
  });

  it("allowed: 's' + (1000000 + n) keys, no padding logic needed", async () => {
    for (const n of [0, 1, 2, 3000, 123456]) expect(await w('koff/m1', { [`actions/${off(n)}`]: { n } }), off(n)).toBe('ok');
  });

  it("denied: 's' + n without the offset", async () => {
    expect(await w('koff/m1', { 'actions/s5': { n: 5 } })).toBe('denied');
  });

  it('read shape: integer keys come back as arrays (SDK val() and REST), s-keys as objects', async () => {
    for (const n of [0, 1, 2]) expect(await w('kn/m2', { [`actions/${n}`]: { n } })).toBe('ok');
    for (const n of [1, 2, 3]) expect(await w('kn/m3', { [`actions/${n}`]: { n } })).toBe('ok');
    for (const n of [5, 6, 7]) expect(await w('kn/m4', { [`actions/${n}`]: { n } })).toBe('ok');
    for (const n of [1, 2, 3]) expect(await w('kpad/m2', { [`actions/${pad(n)}`]: { n } })).toBe('ok');
    for (const n of [1, 2, 3]) expect(await w('koff/m2', { [`actions/${off(n)}`]: { n } })).toBe('ok');

    const sdk = async (p: string) => (await get(ref(u.db, p))).val();
    // Keys 0..2: a dense array.
    expect(await sdk('kn/m2/actions')).toEqual([{ n: 0 }, { n: 1 }, { n: 2 }]);
    expect(await adminGet(NS, 'kn/m2/actions')).toEqual([{ n: 0 }, { n: 1 }, { n: 2 }]);
    // Keys 1..3 (D2 starts at seq 1): an array with a hole at index 0.
    const m3 = await sdk('kn/m3/actions');
    expect(Array.isArray(m3)).toBe(true);
    expect(m3.length).toBe(4);
    expect(m3[0]).toBeUndefined();
    expect(await adminGet(NS, 'kn/m3/actions')).toEqual([null, { n: 1 }, { n: 2 }, { n: 3 }]);
    // Keys 5..7: 3 keys, max 7 < 2 * 3 is false, so an object (the coercion depends on density).
    expect(Array.isArray(await sdk('kn/m4/actions'))).toBe(false);
    // A catch-up range read (keys >= '1' of 0..2) is coerced too, with a hole at 0.
    const range = (await get(query(ref(u.db, 'kn/m2/actions'), orderByKey(), startAt('1')))).val();
    expect(Array.isArray(range)).toBe(true);
    expect(range[0]).toBeUndefined();
    expect(range.length).toBe(3);
    // s-keys never are.
    expect(await sdk('kpad/m2/actions')).toEqual({ s000001: { n: 1 }, s000002: { n: 2 }, s000003: { n: 3 } });
    expect(await sdk('koff/m2/actions')).toEqual({ s1000001: { n: 1 }, s1000002: { n: 2 }, s1000003: { n: 3 } });
  });

  it('order: integer keys sort numerically, both s-key schemes sort lexicographically = numerically', async () => {
    for (const n of [10, 2, 1]) expect(await w('kn/m5', { [`actions/${n}`]: { n } })).toBe('ok');
    for (const n of [10, 2, 1]) expect(await w('kpad/m5', { [`actions/${pad(n)}`]: { n } })).toBe('ok');
    for (const n of [10, 2, 1]) expect(await w('koff/m5', { [`actions/${off(n)}`]: { n } })).toBe('ok');
    const keys = async (p: string) => {
      const out: string[] = [];
      (await get(query(ref(u.db, p), orderByKey()))).forEach((c) => {
        out.push(c.key as string);
      });
      return out;
    };
    expect(await keys('kn/m5/actions')).toEqual(['1', '2', '10']);
    expect(await keys('kpad/m5/actions')).toEqual([pad(1), pad(2), pad(10)]);
    expect(await keys('koff/m5/actions')).toEqual([off(1), off(2), off(10)]);
  });
});
