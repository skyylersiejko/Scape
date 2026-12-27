// Card backs and what SP buy (CONTRACT.md §4.16): the code in the profile (profiles/{uid}/s) and in
// the commit of a match (setup/c/{uid}/k), where each part that is not free needs its rows of
// ach/{uid} or shop/{uid}, and the purchases themselves, shop/{uid}/{item}.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  SHOP_ITEMS,
  SKIN_LOCKS,
  SKIN_PLACES,
  achievementPath,
  commitPath,
  profilePath,
  shopItemPath,
  shopPath,
  walletPath,
  type ShopItem,
  type SkinLock,
} from '../../src/net/contract';
import { DB_EMU, TS, cast, hex64, newMid, openSuite, seedMatch, uid, upd, type Db, type Player, type Suite } from './helpers';
import { CONFIG, attempt, byOtherSignIn, withConfig } from './ranked-world';

/** Free in every part. */
const FREE = '00010';
/** The free card back with the locked part in one of its places. */
const withPart = ({ part, code }: SkinLock, place: number = SKIN_PLACES[part][0]) => [...FREE].map((c, i) => (i === place ? code : c)).join('');
const nameOf = (lock: SkinLock) => `${lock.part} ${lock.code}`;

describe.skipIf(!DB_EMU)('card backs and the shop', () => {
  let s: Suite;
  beforeAll(async () => {
    s = await openSuite('skins');
    await s.seedConfig();
  });
  afterAll(() => s?.close());

  const skinPath = (p: Pick<Player, 'uid'>) => `${profilePath(p.uid)}/s`;
  const wear = (p: Pick<Player, 'uid' | 'db'>, code: unknown) => attempt(p.db.ref(skinPath(p)).set(code));
  /** What opens a lock, row by row: path and value. */
  const keysOf = (p: Pick<Player, 'uid'>, lock: SkinLock): Array<[string, unknown]> =>
    'item' in lock ? [[shopItemPath(p.uid, lock.item), 200]] : lock.rows.map((row) => [achievementPath(p.uid, row), 1]);

  describe('the code in the profile', () => {
    it('free parts for every account, in every place; changed and taken off at will; only by its owner', async () => {
      const [p, q] = [await s.seedPlayer(uid('ann')), await s.seedPlayer(uid('ben'))];
      for (const code of ['00000', '1fef2', '80c44', '5bdb6', '29908', '25679']) expect([code, await wear(p, code)]).toEqual([code, 'accepted']);
      expect(await s.get(skinPath(p))).toBe('25679');
      expect(await wear({ uid: p.uid, db: q.db }, FREE)).toBe('denied');
      expect(await wear({ uid: p.uid, db: byOtherSignIn(s, p) }, FREE)).toBe('denied');
      expect(await wear(p, null)).toBe('accepted');
      expect(await s.get(profilePath(p.uid))).toMatchObject({ n: expect.any(String) });
      const guest = uid('guy');
      expect(await wear({ uid: guest, db: s.asGuest(guest) }, FREE)).toBe('denied'); // has no profile
    });

    it('denied: anything that is no code', async () => {
      const p = await s.seedPlayer(uid('form'));
      for (const code of ['', '0001', '000100', 'a0010', '0i010', '00i10', '000i0', '0001e', '0001E', ' 0010', 10, true, { p: '0' }, ['0']]) {
        expect([code, await wear(p, code)]).toEqual([code, 'denied']);
      }
    });

    it('each locked part: refused until all of its rows are there, in every place it can stand', async () => {
      for (const lock of SKIN_LOCKS) {
        const p = await s.seedPlayer(uid('lock'));
        // Everything else is there: no other row opens this part.
        for (const other of SKIN_LOCKS) if (other !== lock) await s.patch(Object.fromEntries(keysOf(p, other)));
        const keys = keysOf(p, lock);
        for (const [path] of keys) await s.put(path, null);
        for (const place of SKIN_PLACES[lock.part]) expect([nameOf(lock), place, await wear(p, withPart(lock, place))]).toEqual([nameOf(lock), place, 'denied']);
        for (const [path, value] of keys) {
          expect([nameOf(lock), 'before', path, await wear(p, withPart(lock))]).toEqual([nameOf(lock), 'before', path, 'denied']);
          await s.put(path, value);
        }
        for (const place of SKIN_PLACES[lock.part]) expect([nameOf(lock), place, await wear(p, withPart(lock, place))]).toEqual([nameOf(lock), place, 'accepted']);
      }
    });

    it('a row of another player opens nothing, and one that comes in the same update is too late', async () => {
      const [p, q] = [await s.seedPlayer(uid('ann')), await s.seedPlayer(uid('ben'))];
      const lock = SKIN_LOCKS.find(({ part, code }) => part === 'emblem' && code === '3')!; // Willow bows
      await s.put(achievementPath(q.uid, 'willow'), 1);
      expect(await wear(p, withPart(lock))).toBe('denied');
      expect(await attempt(upd(p.db, { [achievementPath(p.uid, 'willow')]: TS, [skinPath(p)]: withPart(lock) }))).toBe('denied');
      expect(await attempt(p.db.ref(achievementPath(p.uid, 'willow')).set(TS))).toBe('accepted');
      expect(await wear(p, withPart(lock))).toBe('accepted');
    });
  });

  describe('the code in the commit of a match', () => {
    const commit = (db: Db, mid: string, by: string, k?: unknown) =>
      attempt(db.ref(commitPath(mid, by)).set({ h: hex64(by), at: TS, ...(k === undefined ? {} : { k }) }));
    const match = async () => {
      const { a, b } = cast();
      const mid = newMid();
      await seedMatch(s, mid, { a, b, stage: 'meta' });
      return { a, b, mid };
    };

    it('none, or free parts, also from a guest; locked ones from who has their rows', async () => {
      const { a, b, mid } = await match();
      const lock = SKIN_LOCKS.find((one) => 'item' in one && one.item === 'bone')!;
      expect(await commit(s.asGuest(a), mid, a, withPart(lock))).toBe('denied');
      expect(await commit(s.asGuest(a), mid, a, FREE)).toBe('accepted');
      expect(await s.get(commitPath(mid, a))).toEqual({ h: hex64(a), at: expect.any(Number), k: FREE });
      const bob = await s.seedPlayer(b);
      for (const k of [withPart(lock), '0001', 7, { x: 1 }]) expect([k, await commit(bob.db, mid, b, k)]).toEqual([k, 'denied']);
      await s.put(shopItemPath(b, 'bone'), 200);
      expect(await commit(bob.db, mid, b, withPart(lock))).toBe('accepted');
    });

    it('it can\'t come later, change or go, and no other step of the setup takes one', async () => {
      const { a, b, mid } = await match();
      expect(await commit(s.asGuest(a), mid, a)).toBe('accepted');
      for (const k of [FREE, null]) expect(await attempt(s.asGuest(a).ref(`${commitPath(mid, a)}/k`).set(k))).toBe('denied');
      expect(await commit(s.asGuest(b), mid, b, FREE)).toBe('accepted');
      for (const k of ['00000', null]) expect(await attempt(s.asGuest(b).ref(`${commitPath(mid, b)}/k`).set(k))).toBe('denied');
      expect(await attempt(s.asGuest(a).ref(`matches/${mid}/setup/r/${a}`).set({ s: hex64('s'), at: TS, k: FREE }))).toBe('denied');
    });
  });

  describe('shop/{uid}/{item}: bought once, at the price, with SP that were earned', () => {
    const price = CONFIG.shop.bone;
    const earned = (p: Pick<Player, 'uid'>, sp: number) => s.put(walletPath(p.uid), { sp, fw: 0, m: newMid() });
    const buy = (p: Pick<Player, 'uid' | 'db'>, item: ShopItem, paid: unknown = price) => attempt(p.db.ref(shopItemPath(p.uid, item)).set(paid));

    it('from the price on, and no second time; the wallet stays as it is', async () => {
      const p = await s.seedPlayer(uid('buyer'));
      expect(await buy(p, 'bone')).toBe('denied'); // no wallet
      await earned(p, price - 1);
      expect(await buy(p, 'bone')).toBe('denied');
      await earned(p, price);
      for (const paid of [price - 1, price + 1, 0, -price, String(price), true, { p: price }, TS, null]) expect([paid, await buy(p, 'bone', paid)]).toEqual([paid, 'denied']);
      expect(await buy(p, 'bone')).toBe('accepted');
      for (const paid of [price, null]) expect([paid, await buy(p, 'bone', paid)]).toEqual([paid, 'denied']);
      expect(await s.get(walletPath(p.uid))).toMatchObject({ sp: price });
    });

    it('all purchases together cost no more than was ever earned, also in one update', async () => {
      const all = () => Object.fromEntries(SHOP_ITEMS.map((item) => [item, CONFIG.shop[item]]));
      const sum = SHOP_ITEMS.reduce((total, item) => total + CONFIG.shop[item], 0);
      const [p, q] = [await s.seedPlayer(uid('one')), await s.seedPlayer(uid('two'))];
      for (const one of [p, q]) await earned(one, sum - 1);
      expect(await buy(p, 'bone')).toBe('accepted');
      expect(await buy(p, 'ink')).toBe('denied');
      const atOnce = () => attempt(upd(q.db, Object.fromEntries(SHOP_ITEMS.map((item) => [shopItemPath(q.uid, item), CONFIG.shop[item]]))));
      expect(await atOnce()).toBe('denied');
      for (const one of [p, q]) await earned(one, sum);
      expect(await buy(p, 'ink')).toBe('accepted');
      expect(await atOnce()).toBe('accepted');
      for (const one of [p, q]) expect(await s.get(shopPath(one.uid))).toEqual(all());
    });

    it('denied: a guest, somebody else, what is not sold, and without a price nothing is for sale', async () => {
      const [p, q] = [await s.seedPlayer(uid('ann')), await s.seedPlayer(uid('ben'))];
      for (const one of [p, q]) await earned(one, 10_000);
      expect(await buy({ uid: p.uid, db: q.db }, 'bone')).toBe('denied');
      expect(await buy({ uid: p.uid, db: byOtherSignIn(s, p) }, 'bone')).toBe('denied');
      for (const item of ['gold', 'bone2', 'x']) expect([item, await attempt(p.db.ref(`${shopPath(p.uid)}/${item}`).set(price))]).toEqual([item, 'denied']);
      expect(await attempt(p.db.ref(shopPath(p.uid)).set({ bone: price }))).toBe('denied'); // item by item only
      // A price alone puts nothing on sale: the sum would not count an item that the rules don't know.
      await s.put('config/shop/gold', 1);
      try {
        expect(await attempt(p.db.ref(`${shopPath(p.uid)}/gold`).set(1))).toBe('denied');
      } finally {
        await s.put('config/shop/gold', null);
      }
      for (const broken of [null, '200', true]) await withConfig(s, 'shop/bone', broken, async () => {
        for (const paid of [price, broken]) expect([broken, paid, await buy(p, 'bone', paid)]).toEqual([broken, paid, 'denied']);
      });
      expect(await buy(p, 'bone')).toBe('accepted');
    });

    it('only its owner reads what was bought', async () => {
      const [p, q] = [await s.seedPlayer(uid('ann')), await s.seedPlayer(uid('ben'))];
      expect(await attempt(p.db.ref(shopPath(p.uid)).once('value'))).toBe('accepted');
      for (const db of [q.db, s.anon()]) expect(await attempt(db.ref(shopPath(p.uid)).once('value'))).toBe('denied');
    });
  });
});
