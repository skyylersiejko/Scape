// SP in the lobby (retention draft §3.6), for accounts: the SP that the player has left ("340 SP") in
// the bar at the top, and on the Play tab whether today's first-win bonus is still to be had ("First
// win today: +30 SP") or when it comes back ("Bonus collected, back at 01:00").
//
// SP come only with applied ranked games (CONTRACT.md §4.12 wallet): config/sp/game for each, and
// config/sp/firstWin on top for the first win of the UTC day. The day is the server's UTC day; the
// time it comes back is shown in the player's own zone. Both show what net/shop.ts follows.
//
// The profile's card shows the same lines with the same functions (bonusOf, bonusText).

import '../styles/profile.css';
import { accountOf } from '../net/account';
import { configOf } from '../net/config';
import { DAY_MS, utcDay, type ConfigSp } from '../net/contract';
import { timeText } from '../net/rate';
import { shopOf, type Wallet } from '../net/shop';
import { tile } from '../screens/lobby/boxes';
import type { LobbyPanel, LobbyPanelContext } from '../screens/lobby/panels';
import type { MountedItem } from '../screens/match/chrome';
import { el } from './dom';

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
  /** null: not known yet. */
  left: (sp: number | null) => (sp === null ? '… SP' : `${sp} SP`),
  about: 'Your first ranked win of a day pays extra.',
  open: (amount: number) => `First win today: +${amount} SP`,
  back: (time: string) => `Bonus collected, back at ${time}`,
  tomorrow: (time: string) => `Bonus collected, back at ${time} tomorrow`,
} as const;

/** "First win today: +30 SP"; "Bonus collected, back at 16:00", or "… back at 01:00 tomorrow" when that is tomorrow here. */
export function bonusText(bonus: Bonus, now: number): string {
  if (bonus.open) return SP_TEXT.open(bonus.amount);
  const time = timeText(bonus.back, bonus.back); // the time alone
  return new Date(bonus.back).toDateString() === new Date(now).toDateString() ? SP_TEXT.back(time) : SP_TEXT.tomorrow(time);
}

/** A part of the lobby about the player's SP, for accounts only. `show` draws it, and returns whether there is anything to show. */
function aboutSp(ctx: LobbyPanelContext, el: HTMLElement, show: () => boolean): MountedItem {
  const account = accountOf(ctx);
  const update = () => {
    el.hidden = account.state.step === 'guest' || !show();
  };
  // A guest's new account is heard of through its SP.
  const offs = [configOf(ctx.client).subscribe(update), shopOf(ctx).subscribe(update)];
  update();
  return { el, update, dispose: () => { for (const off of offs) off(); } };
}

/** "340 SP" in the bar. */
export const spPill: LobbyPanel = {
  id: 'sp',
  place: 'bar',
  order: 10,
  mount(ctx: LobbyPanelContext) {
    const pill = el('span', { class: 'sp-pill', attrs: { id: 'lobby-sp-pill' } });
    const shop = shopOf(ctx);
    return aboutSp(ctx, pill, () => {
      pill.textContent = SP_TEXT.left(shop.left);
      return true;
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
    const shop = shopOf(ctx);
    let timer: ReturnType<typeof setTimeout> | null = null;
    const stop = () => {
      if (timer !== null) clearTimeout(timer);
      timer = null;
    };
    const item = aboutSp(ctx, tile({ id: 'lobby-first-win', emblem: 'sun', heading: bonus, text: el('p', null, SP_TEXT.about) }), () => {
      stop();
      if (shop.wallet === undefined) return false;
      const now = ctx.serverNow();
      const today = bonusOf(shop.wallet, config.value.sp, now);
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
