// The card backs of the contract (§4.16): the form of a code, and which of its parts are not free.
import { describe, expect, it } from 'vitest';
import { ACHIEVEMENT_IDS, SHOP_ITEMS, SKIN_LOCKS, SKIN_PLACES, SKIN_RE, isSkin, locksOf } from '../../src/net/contract';

const FREE = '00000';
const withAt = (place: number, code: string) => [...FREE].map((c, i) => (i === place ? code : c)).join('');
const names = (skin: string) => locksOf(skin).map(({ part, code }) => `${part} ${code}`);

describe('card backs', () => {
  it('a code is five characters, each from its own list', () => {
    for (const good of ['00000', '9hhhd', '13469', '5bdb6']) expect([good, isSkin(good)]).toEqual([good, true]);
    for (const bad of ['', '0000', '000000', 'a0000', '0i000', '00i00', '000i0', '0000e', '0000E', ' 00000', '00000\n', 0, null, undefined, ['00000']]) expect([bad, isSkin(bad)]).toEqual([bad, false]);
  });

  it('every lock is on a part that exists, once, and opens with something a player can get', () => {
    expect(new Set(SKIN_LOCKS.map(({ part, code }) => part + code)).size).toBe(SKIN_LOCKS.length);
    for (const lock of SKIN_LOCKS) {
      for (const place of SKIN_PLACES[lock.part]) expect(withAt(place, lock.code), `${lock.part} ${lock.code}`).toMatch(SKIN_RE);
      if ('item' in lock) expect(SHOP_ITEMS).toContain(lock.item);
      else {
        expect(lock.rows.length).toBeGreaterThan(0);
        for (const row of lock.rows) expect(ACHIEVEMENT_IDS).toContain(row);
      }
    }
    expect(SKIN_LOCKS.flatMap((lock) => ('item' in lock ? [lock.item] : [])).sort()).toEqual([...SHOP_ITEMS].sort());
  });

  it('locksOf: a color counts wherever it stands, once; the same character in another part is another thing', () => {
    expect(names(FREE)).toEqual([]);
    for (const place of SKIN_PLACES.color) expect(names(withAt(place, 'g'))).toEqual(['color g']);
    expect(names('0gg00')).toEqual(['color g']);
    expect(names('31df3')).toEqual(['pattern 3', 'emblem 3']);
    expect(names('03330')).toEqual([]); // deep blue is everybody's, the dots and the bug are not
    expect(names('7h2ad')).toEqual(['pattern 7', 'color 2', 'color a', 'color h', 'emblem d']);
  });
});
