// The player's SP and what they buy (src/net/shop.ts), against the stand-in servers of account-fakes.ts:
// the page sees its own write at once, and the server may still refuse it. The real rules:
// test/rules/skins.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AccountError, accountOf } from '../../src/net/account';
import { SHOP_ITEMS } from '../../src/net/contract';
import { startPresence } from '../../src/net/presence';
import { leftOf, shopOf, shopRowsOf, walletOf } from '../../src/net/shop';
import { FakeWorld } from './account-fakes';

const settle = () => vi.advanceTimersByTimeAsync(0);
const problem = (asked: Promise<unknown>) => asked.then(() => 'none', (error: unknown) => (error instanceof AccountError ? error.problem : error));

async function page(player: { email?: string }, rows: Record<string, unknown> = {}) {
  const world = new FakeWorld({ uid: 'u1', ...player });
  world.put({ 'config/shop': { bone: 200, ink: 150 }, ...rows });
  startPresence(world.client, { uid: 'u1', name: 'Fox' });
  world.put({ '.info/connected': true });
  const ctx = { client: world.client, uid: 'u1' };
  const shop = shopOf(ctx);
  const heard: unknown[] = [];
  shop.subscribe(() => heard.push(shop.bought));
  accounts.push(() => accountOf(ctx).stop());
  await settle();
  return { world, ctx, shop, heard };
}
const ACCOUNT = { email: 'fox@test.invalid' };
/** The shop of an account with a wallet and a purchase, where `path` can't be read. */
async function halfRead(path: string) {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const world = new FakeWorld({ uid: 'u1', ...ACCOUNT });
  world.put({ 'shop/u1': { bone: 200 }, 'wallet/u1': { sp: 340, fw: 5, m: 'x' } });
  const database = world.client.sdk.database as unknown as { onValue: (...args: unknown[]) => () => void };
  const { onValue } = database;
  database.onValue = (at, cb, fail) => {
    if (!JSON.stringify(at).includes(path)) return onValue(at, cb, fail);
    (fail as (error: Error) => void)(new Error('no'));
    return () => {};
  };
  const ctx = { client: world.client, uid: 'u1' };
  accounts.push(() => accountOf(ctx).stop());
  const shop = shopOf(ctx);
  await settle();
  expect(warn).toHaveBeenCalledWith(`[scape] SP: ${path} could not be read:`, expect.anything());
  return shop;
}
const accounts: Array<() => void> = [];

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  for (const stop of accounts.splice(0)) stop();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('what there is', () => {
  it('a wallet: SP and the day of the last bonus, whole numbers from 0; anything else is none', () => {
    expect(walletOf({ sp: 340, fw: 20_439, m: 'x' })).toEqual({ sp: 340, fw: 20_439 });
    expect(walletOf({ sp: 0, fw: 0 })).toEqual({ sp: 0, fw: 0 });
    for (const raw of [null, undefined, 340, 'x', { sp: 340 }, { fw: 1 }, { sp: -10, fw: 0 }, { sp: 1.5, fw: 0 }, { sp: '340', fw: 0 }, { sp: 340, fw: -1 }]) {
      expect([raw, walletOf(raw)]).toEqual([raw, null]);
    }
  });

  it('what was bought: the rows of things that are sold, and nothing else', () => {
    expect(shopRowsOf({ bone: 200, ink: 'much', gold: 5 })).toEqual({ bone: 200 });
    for (const none of [null, undefined, 'x', 7, [], {}]) expect(shopRowsOf(none)).toEqual({});
  });

  it('what was paid goes off what was earned, and never below nothing', () => {
    expect([leftOf({ sp: 340 }, {}), leftOf({ sp: 340 }, { bone: 200 }), leftOf({ sp: 340 }, { bone: 200, ink: 150 }), leftOf(null, {})]).toEqual([340, 140, 0, 0]);
  });

  it('is followed for an account, once, and for a guest not at all', async () => {
    const guest = await page({});
    expect([guest.shop.wallet, guest.shop.bought, guest.shop.left, guest.world.listenerCount('shop/u1'), guest.world.listenerCount('wallet/u1')]).toEqual([undefined, null, null, 0, 0]);
    const { world, ctx, shop, heard } = await page(ACCOUNT, { 'shop/u1': { bone: 200 }, 'wallet/u1': { sp: 340, fw: 5, m: 'x' } });
    expect([shop.wallet, shop.bought, shop.left, shopOf(ctx) === shop]).toEqual([{ sp: 340, fw: 5 }, { bone: 200 }, 140, true]);
    world.put({ 'profiles/u1': { n: 'Fox', k: 'fox', at: 1 } });
    await settle();
    expect([world.listenerCount('shop/u1'), world.listenerCount('wallet/u1')]).toEqual([1, 1]);
    world.put({ 'shop/u1/ink': 100 }); // on another device
    expect([heard.at(-1), shop.left]).toEqual([{ bone: 200, ink: 100 }, 40]);
    world.put({ 'wallet/u1': { sp: 380, fw: 6, m: 'y' } }); // a ranked win
    expect([heard.length, shop.left]).toEqual([4, 80]);
  });

  it('how much is left is not known before both are', async () => {
    const { world, shop } = await page(ACCOUNT);
    expect([shop.wallet, shop.bought, shop.left]).toEqual([null, {}, 0]); // a new account
    const [wallet, rows] = [await halfRead('wallet/u1'), await halfRead('shop/u1')];
    expect([wallet.wallet, wallet.bought, wallet.left]).toEqual([undefined, { bone: 200 }, null]);
    expect([rows.wallet, rows.bought, rows.left]).toEqual([{ sp: 340, fw: 5 }, null, null]);
    world.put({ 'wallet/u1': { sp: 10, fw: 1, m: 'x' } });
    expect(shop.left).toBe(10);
  });
});

describe('buying', () => {
  it('writes the price of today, and shows it at once', async () => {
    const { world, shop, heard } = await page(ACCOUNT);
    expect(shop.bought).toEqual({});
    await shop.buy('ink');
    expect([world.value('shop/u1'), shop.bought, heard.at(-1)]).toEqual([{ ink: 150 }, { ink: 150 }, { ink: 150 }]);
  });

  it('refused: the player is told, and it is not theirs', async () => {
    const { world, shop } = await page(ACCOUNT);
    world.rule = () => false;
    expect(await problem(shop.buy('bone'))).toBe('unknown');
    expect([world.value('shop/u1/bone'), shop.bought]).toEqual([null, {}]);
  });

  it('without a price, or without a connection, nothing is asked', async () => {
    const { world, shop } = await page(ACCOUNT, { 'config/shop': null });
    for (const item of SHOP_ITEMS) expect(await problem(shop.buy(item))).toBe('unknown');
    world.put({ 'config/shop': { bone: 200, ink: 150 }, '.info/connected': false });
    expect(await problem(shop.buy('bone'))).toBe('offline');
    expect(world.log.filter((line) => line.includes('shop/'))).toEqual([]);
  });

});
