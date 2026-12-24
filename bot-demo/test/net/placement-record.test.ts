// What this device keeps of a placement game against Willow (N20.10, src/net/placementRecord.ts): the lobby notes it,
// the Willow route opens it once and notes its end once, and only a win or a loss counts.
import { describe, expect, it } from 'vitest';
import {
  DEVICE_PLACEMENT_KEY, beginPlacement, clearPlacement, endPlacement, notePlacement, placementCounts, placementEndOf, placementWaits,
  readPlacement,
} from '../../src/net/placementRecord';
import { memoryStore } from '../../src/net/store';

const AT = 1_766_000_000_000;

describe('the placement record', () => {
  it('is noted, opened once, and ended once', () => {
    const store = memoryStore();
    expect(placementWaits(store)).toBe(false);
    notePlacement(store, 'u1', AT);
    expect(readPlacement(store)).toEqual({ of: 'u1', at: AT, start: null, end: null, how: null });
    expect(placementWaits(store)).toBe(true);

    expect(beginPlacement(store, 100)).toEqual({ of: 'u1', at: AT, start: 100, end: null, how: null });
    expect(beginPlacement(store, 200)).toBeNull(); // a reload, say: no second game on one ticket
    expect(placementWaits(store)).toBe(false);

    endPlacement(store, 'won', 300);
    endPlacement(store, 'left', 400); // the way back after the result: what came first stays
    expect(readPlacement(store)).toEqual({ of: 'u1', at: AT, start: 100, end: 300, how: 'won' });

    clearPlacement(store);
    expect(store.data.has(DEVICE_PLACEMENT_KEY)).toBe(false);
  });

  it('a game that was never opened has no end', () => {
    const store = memoryStore();
    notePlacement(store, 'u1', AT);
    endPlacement(store, 'left', 300);
    expect(readPlacement(store)).toEqual({ of: 'u1', at: AT, start: null, end: null, how: null });
  });

  it('a new game takes the place of the one before', () => {
    const store = memoryStore();
    notePlacement(store, 'u1', AT);
    beginPlacement(store, 100);
    notePlacement(store, 'u1', AT + 1);
    expect(readPlacement(store)).toEqual({ of: 'u1', at: AT + 1, start: null, end: null, how: null });
  });

  it.each([
    ['won', true], ['lost', true], ['conceded', false], ['left', false],
  ] as const)('a game %s counts: %s', (how, counts) => {
    expect(placementCounts({ of: 'u1', at: AT, start: 1, end: 2, how })).toBe(counts);
  });

  it.each([
    ['won', 'me', 'life'],
    ['won', 'me', 'concede'], // Willow gave up: as good as a win
    ['lost', 'willow', 'finalBlow'],
    ['conceded', 'willow', 'concede'],
    ['left', null, 'noancient'],
  ] as const)('a game ends %s: winner %s, %s', (how, winner, why) => {
    expect(placementEndOf(winner, why, 'me')).toBe(how);
  });

  it.each([
    ['no JSON', '{'],
    ['no object', '7'],
    ['no account', JSON.stringify({ of: '', at: AT, start: null, end: null, how: null })],
    ['no ticket time', JSON.stringify({ of: 'u1', at: -1, start: null, end: null, how: null })],
    ['an end without a way', JSON.stringify({ of: 'u1', at: AT, start: 1, end: 2, how: null })],
    ['a way without an end', JSON.stringify({ of: 'u1', at: AT, start: 1, end: null, how: 'won' })],
    ['an end before a start', JSON.stringify({ of: 'u1', at: AT, start: null, end: 2, how: 'won' })],
    ['a way of its own', JSON.stringify({ of: 'u1', at: AT, start: 1, end: 2, how: 'drawn' })],
  ])('is none when it is broken: %s', (_, raw) => {
    expect(readPlacement(memoryStore({ [DEVICE_PLACEMENT_KEY]: raw }))).toBeNull();
  });

  it('without storage there is none, and nothing throws', () => {
    expect(readPlacement(null)).toBeNull();
    notePlacement(null, 'u1', AT);
    expect(beginPlacement(null)).toBeNull();
    endPlacement(null, 'won');
    clearPlacement(null);
  });
});
