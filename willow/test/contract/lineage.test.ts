// Willow's lineage in the contract (CONTRACT.md §4.19): the slots, the format of a lesson's texts, and the one
// update that writes a lineage. The rules hold the same (test/rules/lineage.test.ts).
import { describe, expect, it } from 'vitest';
import {
  LINEAGE_CODE_RE, LINEAGE_MAX, LINEAGE_SLOT_RE, lineagePath, lineageSlot, lineageUpdate,
} from '../../src/net/contract';
import { SLOTS } from '../../src/game/lineage/store';

const TS = { '.sv': 'timestamp' };
const LESSON = { k: 'm|wp:4,6|ls:4-6|pay:sp|bd:e|rz:-', m: 'sp>o', n: 2, g: 3.5, u: 1 };

describe("Willow's lineage in the contract", () => {
  it(`slots e000 … e${LINEAGE_MAX - 1}: lineageSlot(i), and the format takes exactly those`, () => {
    const all = Array.from({ length: LINEAGE_MAX }, (_, i) => lineageSlot(i));
    expect([all[0], all[9], all[99], all.at(-1)]).toEqual(['e000', 'e009', 'e099', 'e249']);
    expect(all).toEqual(SLOTS);
    for (let i = 0; i < 1000; i++) {
      const slot = `e${String(i).padStart(3, '0')}`;
      expect([slot, LINEAGE_SLOT_RE.test(slot)]).toEqual([slot, i < LINEAGE_MAX]);
    }
    for (const bad of ['e00', 'e0000', 'E000', 'x000', 'e-01', ' e000', 'e000 ']) expect([bad, LINEAGE_SLOT_RE.test(bad)]).toEqual([bad, false]);
    for (const bad of [-1, LINEAGE_MAX, 1.5, Number.NaN]) expect(() => lineageSlot(bad)).toThrow(/bad lineage slot/);
  });

  it('the texts: lowercase codes, digits and the marks of the situations and moves', () => {
    for (const ok of [LESSON.k, LESSON.m, 'k:in.in', 'b:in>wa,mf>sh', 'b:-', 'sl2;ls;sp>o', 'a|top:ca.t|wp:20+,0-3|pay:ca', 'x_y=z']) {
      expect([ok, LINEAGE_CODE_RE.test(ok)]).toEqual([ok, true]);
    }
    for (const bad of ['', 'K', 'k me', 'k/me', "k'", 'k"', 'k\n', 'kü', 'k#', 'k$', 'k[0]']) expect([bad, LINEAGE_CODE_RE.test(bad)]).toEqual([bad, false]);
  });

  it('lineageUpdate: on, the next version, the time, and each changed slot with the same time or its delete', () => {
    expect(lineagePath('p1')).toBe('lineage/p1');
    expect(lineageUpdate('p1', { v: 0, on: true, slots: { e000: LESSON, e007: null } }, TS)).toEqual({
      'lineage/p1/on': true,
      'lineage/p1/v': 1,
      'lineage/p1/at': TS,
      'lineage/p1/e/e000': { ...LESSON, at: TS },
      'lineage/p1/e/e007': null,
    });
    expect(lineageUpdate('p1', { v: 41, on: false, slots: {} }, TS)).toEqual({ 'lineage/p1/on': false, 'lineage/p1/v': 42, 'lineage/p1/at': TS });
    // A lesson carries its five fields and the time, nothing it was given besides.
    const extra = { ...LESSON, at: 5, x: 'no' } as unknown as typeof LESSON;
    expect(lineageUpdate('p1', { v: 1, on: true, slots: { e001: extra } }, TS)['lineage/p1/e/e001']).toEqual({ ...LESSON, at: TS });
  });

  it('lineageUpdate refuses a bad slot, version or uid, so it never writes elsewhere', () => {
    for (const slot of ['e250', '../x', 'e000/k', '']) expect(() => lineageUpdate('p1', { v: 0, on: true, slots: { [slot]: LESSON } }, TS)).toThrow(/bad lineage slot/);
    for (const v of [-1, 1.5, Number.NaN]) expect(() => lineageUpdate('p1', { v, on: true, slots: {} }, TS)).toThrow(/bad lineage version/);
    for (const uid of ['', 'a/b', 'a.b']) expect(() => lineageUpdate(uid, { v: 0, on: true, slots: {} }, TS)).toThrow(/bad uid/);
  });
});
