// The player's SP, and what they have bought with them (docs/multiplayer/CONTRACT.md §4.12, §4.16). The
// wallet keeps everything that was ever earned, shop/{me} what was paid for each thing that SP buy. So
// wherever the game shows a player their SP, what they have spent goes off it: leftOf().

import type { OnlineContext } from '../main';
import { accountOf, ask, needConnection, AccountError } from './account';
import { configOf } from './config';
import { SHOP_ITEMS, shopItemPath, shopPath, walletPath, type ShopItem, type ShopRows } from './contract';

/** wallet/{uid}, as the page shows it. */
export interface Wallet {
  /** SP so far, with those that are spent. */
  readonly sp: number;
  /** The UTC day of the last ranked win, which took the day's bonus; 0: none yet. */
  readonly fw: number;
}

const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const field = (row: unknown, key: string): unknown =>
  row !== null && typeof row === 'object' && Object.hasOwn(row, key) ? (row as Record<string, unknown>)[key] : undefined;

/** wallet/{uid} as it is read; null for none, and for anything that is not a wallet row. */
export function walletOf(raw: unknown): Wallet | null {
  const [sp, fw] = [field(raw, 'sp'), field(raw, 'fw')];
  return isCount(sp) && isCount(fw) ? { sp, fw } : null;
}

/** shop/{uid} as it is read; what is no row of it is left out. */
export function shopRowsOf(raw: unknown): ShopRows {
  const rows: ShopRows = {};
  for (const item of SHOP_ITEMS) {
    const paid = field(raw, item);
    if (isCount(paid)) rows[item] = paid;
  }
  return rows;
}

/** The SP that are left to spend. */
export function leftOf(wallet: Pick<Wallet, 'sp'> | null, bought: ShopRows): number {
  return Math.max(0, (wallet?.sp ?? 0) - Object.values(bought).reduce((sum, paid) => sum + paid, 0));
}

/** What the page's player has, followed live from the moment they have an account. A guest's stays unknown. */
export interface Shop {
  /** null for an account without one yet; undefined until the server has answered. */
  readonly wallet: Wallet | null | undefined;
  /** null until the server has answered. */
  readonly bought: ShopRows | null;
  /** The SP that are left; null until both are known. */
  readonly left: number | null;
  /** Calls `listener` on every change. Returns the function that stops it. */
  subscribe(listener: () => void): () => void;
  /** Buys `item` at today's price. Rejects with an AccountError. */
  buy(item: ShopItem): Promise<void>;
}

const pages = new WeakMap<OnlineContext['client'], Shop>();

/** This page's one, for all its screens. Made on the first call; it lives as long as the page. */
export function shopOf(ctx: Pick<OnlineContext, 'client' | 'uid'>): Shop {
  let shop = pages.get(ctx.client);
  if (!shop) pages.set(ctx.client, (shop = openShop(ctx)));
  return shop;
}

function openShop(ctx: Pick<OnlineContext, 'client' | 'uid'>): Shop {
  const { client, uid } = ctx;
  const { onValue, ref, set } = client.sdk.database;
  const config = configOf(client);
  const listeners = new Set<() => void>();
  let wallet: Wallet | null | undefined;
  let bought: ShopRows | null = null;
  let following = false;

  const follow = (path: string, take: (raw: unknown) => void) => {
    onValue(ref(client.db, path), (snap) => {
      take(snap.val());
      for (const listener of [...listeners]) listener();
    }, (error) => console.warn(`[scape] SP: ${path} could not be read:`, error));
  };
  accountOf(ctx).subscribe(({ step }) => {
    if (following || step === 'guest') return;
    following = true;
    follow(walletPath(uid), (raw) => { wallet = walletOf(raw); });
    follow(shopPath(uid), (raw) => { bought = shopRowsOf(raw); });
  });

  return {
    get wallet() { return wallet; },
    get bought() { return bought; },
    get left() { return wallet === undefined || bought === null ? null : leftOf(wallet, bought); },
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    async buy(item) {
      const price = config.value.shop?.[item];
      if (price === undefined) throw new AccountError('unknown');
      needConnection(client);
      await ask(() => set(ref(client.db, shopItemPath(uid, item)), price)); // the listener hears it at once
    },
  };
}
