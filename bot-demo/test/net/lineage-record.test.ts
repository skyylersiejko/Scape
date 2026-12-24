// Willow's lineage as the device keeps it (src/net/lineageRecord.ts; CONTRACT.md §9): only lessons the contract
// allows, only for the account that plays here, and only while learning is on.
import { describe, expect, it } from 'vitest';
import type { Lesson } from '../../src/game/lineage/store';
import type { StudyResult } from '../../src/game/lineage/study';
import { DEVICE_ACHIEVEMENTS_KEY } from '../../src/net/achievementRecord';
import {
  DEVICE_LINEAGE_KEY, EMPTY_LINEAGE, activeLineage, clearLineage, learnedHere, lessonOf, readLineage, writeLineage, type LineageRecord,
} from '../../src/net/lineageRecord';
import { keepStudy } from '../../src/match/local/learning';
import { memoryStore, type KeyValueStore } from '../../src/net/store';

const LESSON: Lesson = { k: 'k|me:in,in,mf|them:wa|wp:4|dp:0', m: 'k:in.in', n: 1, g: 4.75, u: 0, at: 1_000 };
/** A device where `of` plays (the achievements record names it), with this lineage. */
function device(of: string | null, record?: Partial<LineageRecord> | string): KeyValueStore {
  const lineage = typeof record === 'string' ? record : JSON.stringify({ ...EMPTY_LINEAGE, ...record });
  return memoryStore({
    [DEVICE_ACHIEVEMENTS_KEY]: JSON.stringify({ of, got: {}, willow: 0, combat: 0 }),
    ...(record === undefined ? {} : { [DEVICE_LINEAGE_KEY]: lineage }),
  });
}
const result = (lineage: StudyResult['lineage'], slots: string[]): StudyResult => ({ lineage, slots, learned: slots.length, compared: 3, checked: 0, cut: false });

describe("Willow's lineage on the device", () => {
  it('reads nothing, garbage and the wrong shapes as an empty lineage', () => {
    for (const saved of [undefined, 'not json', 'null', '7', '[]', '"x"']) expect(readLineage(device('p1', saved))).toEqual(EMPTY_LINEAGE);
    expect(readLineage(null)).toEqual(EMPTY_LINEAGE);
    expect(readLineage(device('p1', JSON.stringify({ of: 7, on: 'yes', v: -2, e: 'x', dirty: 'e000' })))).toEqual(EMPTY_LINEAGE);
  });

  it('keeps only the lessons and slots the contract allows', () => {
    const e = {
      e000: LESSON,
      e001: { ...LESSON, k: 'K|bad' },
      e002: { ...LESSON, m: 'x'.repeat(49) },
      e003: { ...LESSON, n: 0 },
      e004: { ...LESSON, g: 1000.5 },
      e005: { ...LESSON, u: -1 },
      e006: { ...LESSON, at: 'then' },
      e249: { ...LESSON, k: 'k|last' },
      e250: LESSON,
      x000: LESSON,
    };
    const read = readLineage(device('p1', JSON.stringify({ of: 'p1', on: true, v: 3, e, dirty: ['e000', 'e000', 'e250', 'e249', 7] })));
    expect(read).toEqual({ of: 'p1', on: true, v: 3, e: { e000: LESSON, e249: { ...LESSON, k: 'k|last' } }, dirty: ['e000', 'e249'] });
    expect(lessonOf({ ...LESSON, extra: 1 })).toEqual(LESSON);
    expect(lessonOf(null)).toBeNull();
  });

  it('Willow plays it only while it is on and it is the lineage of the account that plays here', () => {
    const mine = { of: 'p1', on: true, v: 1, e: { e000: LESSON }, dirty: [] };
    expect(activeLineage(device('p1', mine))).toEqual({ of: 'p1', lineage: { e000: LESSON } });
    expect(learnedHere(device('p1', mine))).toBe(1);
    // Off, a guest's turn in the same browser, another account, nobody's.
    for (const store of [device('p1', { ...mine, on: false }), device(null, mine), device('p2', mine), device('p1', { ...mine, of: null })]) {
      expect(activeLineage(store)).toBeNull();
      expect(learnedHere(store)).toBeNull();
    }
    expect(activeLineage(null)).toBeNull();
  });

  it("keeps a study's lessons with the slots to write, for its own account while it is on; clears", () => {
    const store = device('p1', { of: 'p1', on: true, v: 4, e: { e000: LESSON }, dirty: ['e000'] });
    const next = { e000: LESSON, e001: { ...LESSON, k: 'k|two', at: 2_000 } };
    expect(keepStudy(store, 'p1', result(next, ['e001']))).toEqual({ of: 'p1', on: true, v: 4, e: next, dirty: ['e000', 'e001'] });
    expect(readLineage(store)).toEqual({ of: 'p1', on: true, v: 4, e: next, dirty: ['e000', 'e001'] });
    // Another account's study, or one that ends after learning was turned off, changes nothing.
    expect(keepStudy(store, 'p2', result({}, ['e000']))).toBeNull();
    const off = device('p1', { of: 'p1', on: false, v: 4, e: { e000: LESSON }, dirty: [] });
    expect(keepStudy(off, 'p1', result(next, ['e001']))).toBeNull();
    expect(readLineage(off).e).toEqual({ e000: LESSON });
    clearLineage(store);
    expect(store.getItem(DEVICE_LINEAGE_KEY)).toBeNull();
  });

  it('a full or closed storage loses the write, and the game goes on', () => {
    const broken: KeyValueStore = {
      getItem: () => { throw new Error('closed'); },
      setItem: () => { throw new Error('full'); },
      removeItem: () => { throw new Error('closed'); },
      keys: () => [],
    };
    expect(() => writeLineage(broken, EMPTY_LINEAGE)).not.toThrow();
    expect(() => clearLineage(broken)).not.toThrow();
    expect(() => writeLineage(null, EMPTY_LINEAGE)).not.toThrow();
  });
});
