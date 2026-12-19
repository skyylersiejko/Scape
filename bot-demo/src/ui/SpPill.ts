// SP in the lobby (retention draft §3.6), for accounts: the player's SP ("340 SP") in the bar at the
// top, and on the Play tab whether today's first-win bonus is still to be had ("First win today: +30
// SP") or when it comes back ("Bonus collected, back at 01:00").
//
// SP come only with applied ranked games (CONTRACT.md §4.12 wallet): config/sp/game for each, and
// config/sp/firstWin on top for the first win of the UTC day. The day is the server's UTC day; the
// time it comes back is shown in the player's own zone. Both follow one row, wallet/{me}, which
// changes at most once per applied ranked game (the database sends it once for the two of them).
//
// The profile screen shows the same lines with the same functions (walletOf, bonusOf, bonusText).

import '../styles/profile.css';
import { accountOf } from '../net/account';
import { configOf } from '../net/config';
import { DAY_MS, utcDay, walletPath, type ConfigSp } from '../net/contract';
import { timeText } from '../net/rate';
import { tile } from '../screens/lobby/boxes';
import type { LobbyPanel, LobbyPanelContext } from '../screens/lobby/panels';
import type { MountedItem } from '../screens/match/chrome';
import { el } from './dom';

/** wallet/{uid}, as the pill and the profile show it. */
export interface Wallet {
  /** SP so far. */
  readonly sp: number;
  /** The UTC day of the last ranked win, which took the day's bonus; 0: none yet. */
  readonly fw: number;
}

const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const field = (row: object, key: string): unknown => (Object.hasOwn(row, key) ? (row as Record<string, unknown>)[key] : undefined);

/** wallet/{uid}; null for none, and for anything that is not a wallet row. */
export function walletOf(raw: unknown): Wallet | null {
  if (raw === null || typeof raw !== 'object') return null;
  const [sp, fw] = [field(raw, 'sp'), field(raw, 'fw')];
  return isCount(sp) && isCount(fw) ? { sp, fw } : null;
}

/** Today's first-win bonus: still to be had, and how much; or collected, and when it comes back. */
export type Bonus = { readonly open: true; readonly amount: number } | { readonly open: false; readonly back: number };

/**
 * The bonus at server time `now`: collected once a win was applied on this UTC day (the wallet's
 * fw is today), back at the next 00:00 UTC. Null while /config has no SP amounts: then the
 * rules pay nothing either.
 */
export function bonusOf(wallet: Wallet | null, sp: ConfigSp | null, now: number): Bonus | null {
  if (sp === null) return null;
  const day = utcDay(now);
  return wallet !== null && wallet.fw === day ? { open: false, back: (day + 1) * DAY_MS } : { open: true, amount: sp.firstWin };
}

/** Every sentence about SP, in the lobby and on the profile. */
export const SP_TEXT = {
  total: (sp: number) => `${sp} SP`,
  about: 'Your first ranked win of a day pays extra.',
  open: (amount: number) => `First win today: +${amount} SP`,
  back: (time: string) => `Bonus collected, back at ${time}`,
  tomorrow: (time: string) => `Bonus collected, back at ${time} tomorrow`,
  loading: '… SP',
} as const;

/** "First win today: +30 SP"; "Bonus collected, back at 16:00", or "… back at 01:00 tomorrow" when that is tomorrow here. */
export function bonusText(bonus: Bonus, now: number): string {
  if (bonus.open) return SP_TEXT.open(bonus.amount);
  const time = timeText(bonus.back, bonus.back); // the time alone
  return new Date(bonus.back).toDateString() === new Date(now).toDateString() ? SP_TEXT.back(time) : SP_TEXT.tomorrow(time);
}

/** wallet/{me}: undefined until the server answers; 'unreadable' after a refusal. */
type Read = Wallet | null | undefined | 'unreadable';

/**
 * A part of the lobby about the player's SP, for accounts only. `show` draws it from the wallet as it
 * is now, and returns whether there is anything to show.
 */
function aboutSp(ctx: LobbyPanelContext, el: HTMLElement, show: (wallet: Read) => boolean): MountedItem {
  const db = ctx.client.sdk.database;
  const account = accountOf(ctx);
  let wallet: Read;
  let offWallet: (() => void) | null = null;

  const update = () => {
    const { step } = account.state;
    const isAccount = step !== 'loading' && step !== 'guest';
    if (isAccount && offWallet === null) {
      offWallet = () => {}; // what the page knows already comes before onValue() returns
      offWallet = db.onValue(
        db.ref(ctx.client.db, walletPath(ctx.uid)),
        (snap) => {
          wallet = walletOf(snap.val());
          update();
        },
        (error) => {
          console.warn('[scape] SP: your wallet could not be read:', error);
          wallet = 'unreadable';
          update();
        },
      );
    }
    el.hidden = !isAccount || !show(wallet);
  };
  const offs = [account.subscribe(update), configOf(ctx.client).subscribe(update)];
  update();
  return {
    el,
    update,
    dispose() {
      for (const off of offs) off();
      offWallet?.();
    },
  };
}

/** "340 SP" in the bar. */
export const spPill: LobbyPanel = {
  id: 'sp',
  place: 'bar',
  order: 10,
  mount(ctx: LobbyPanelContext) {
    const pill = el('span', { class: 'sp-pill', attrs: { id: 'lobby-sp-pill' } });
    return aboutSp(ctx, pill, (wallet) => {
      pill.textContent = wallet === undefined || wallet === 'unreadable' ? SP_TEXT.loading : SP_TEXT.total(wallet?.sp ?? 0);
      return wallet !== 'unreadable';
    });
  },
};

/** The day's first win, on the Play tab. */
export const firstWinTile: LobbyPanel = {
  id: 'first-win',
  place: 'play',
  order: 20,
  mount(ctx: LobbyPanelContext) {
    const bonus = el('span', { attrs: { id: 'lobby-sp-bonus' } });
    const config = configOf(ctx.client);
    let timer: ReturnType<typeof setTimeout> | null = null;
    const stop = () => {
      if (timer !== null) clearTimeout(timer);
      timer = null;
    };
    const item = aboutSp(ctx, tile({ id: 'lobby-first-win', emblem: 'sun', heading: bonus, text: el('p', null, SP_TEXT.about) }), (wallet) => {
      stop();
      if (wallet === undefined || wallet === 'unreadable') return false;
      const now = ctx.serverNow();
      const today = bonusOf(wallet, config.value.sp, now);
      if (today === null) return false;
      bonus.textContent = bonusText(today, now);
      // Once collected, the bonus comes back at 00:00 UTC: say so at that moment.
      if (!today.open) timer = setTimeout(() => item.update?.(), Math.max(0, today.back - now) + 1_000);
      return true;
    });
    return {
      ...item,
      dispose() {
        stop();
        item.dispose();
      },
    };
  },
};
