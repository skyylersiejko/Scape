// SP in the lobby (retention draft §3.6), for accounts: the player's SP ("340 SP"), whether today's
// first-win bonus is still to be had ("First win today: +30") or when it comes back ("Bonus
// collected, back at 01:00"), and the way to the player's own profile.
//
// SP come only with applied ranked games (CONTRACT.md §4.12 wallet): config/sp/game for each, and
// config/sp/firstWin on top for the first win of the UTC day. The day is the server's UTC day; the
// time it comes back is shown in the player's own zone. The pill is the only part of the profile
// that listens, and to one row, wallet/{me}, which changes at most once per applied ranked game.
//
// The profile screen shows the same lines with the same functions (walletOf, bonusOf, bonusText).

import '../styles/profile.css';
import { accountOf } from '../net/account';
import { configOf } from '../net/config';
import { DAY_MS, utcDay, walletPath, type ConfigSp } from '../net/contract';
import { timeText } from '../net/rate';
import type { LobbyPanel, LobbyPanelContext } from '../screens/lobby/panels';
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

/** Every sentence of the pill. */
export const SP_TEXT = {
  heading: 'SP',
  total: (sp: number) => `${sp} SP`,
  open: (amount: number) => `First win today: +${amount}`,
  back: (time: string) => `Bonus collected, back at ${time}`,
  tomorrow: (time: string) => `Bonus collected, back at ${time} tomorrow`,
  loading: '… SP',
  unreadable: "Your SP can't be read right now.",
  profile: 'Your profile',
  search: 'Going there ends your search.',
} as const;

/** "First win today: +30"; "Bonus collected, back at 16:00", or "… back at 01:00 tomorrow" when that is tomorrow here. */
export function bonusText(bonus: Bonus, now: number): string {
  if (bonus.open) return SP_TEXT.open(bonus.amount);
  const time = timeText(bonus.back, bonus.back); // the time alone
  return new Date(bonus.back).toDateString() === new Date(now).toDateString() ? SP_TEXT.back(time) : SP_TEXT.tomorrow(time);
}

/** A plain click goes through the router; with a modifier key or another button, the browser opens the link. */
export function routeClick(event: MouseEvent, go: () => void): void {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  go();
}

export const spPanel: LobbyPanel = {
  id: 'sp',
  tab: 'play',
  order: 20,
  mount(ctx: LobbyPanelContext) {
    const db = ctx.client.sdk.database;
    const account = accountOf(ctx);
    const config = configOf(ctx.client);
    /** wallet/{me}: undefined until the server answers, 'unreadable' after a refusal. */
    let wallet: Wallet | null | undefined | 'unreadable';
    let offWallet: (() => void) | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let disposed = false;

    const pill = el('span', { class: 'sp-pill', attrs: { id: 'lobby-sp-pill' } }, SP_TEXT.loading);
    const bonus = el('span', { class: 'sp-bonus', attrs: { id: 'lobby-sp-bonus' } });
    const link = el('a', {
      class: 'sp-profile-link',
      attrs: { id: 'lobby-profile-link', href: '#/profile' },
      on: { click: (event) => routeClick(event, () => ctx.navigate({ name: 'profile' })) },
    }, SP_TEXT.profile);
    const note = el('p', { class: 'sp-note', attrs: { id: 'lobby-sp-note' } }, SP_TEXT.search);
    const panel = el('section', { class: 'lobby-panel sp-panel', attrs: { id: 'lobby-sp', 'aria-labelledby': 'lobby-sp-heading', hidden: true } },
      el('h2', { class: 'lobby-panel-header', attrs: { id: 'lobby-sp-heading' } }, SP_TEXT.heading),
      el('div', { class: 'lobby-panel-content sp-content' },
        el('p', { class: 'sp-line' }, pill, bonus),
        el('div', { class: 'sp-go' }, link, note)));

    /** The one listener: wallet/{me}, from the moment the player is an account. */
    function follow(): void {
      if (offWallet !== null) return;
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

    function update(): void {
      if (disposed) return;
      const { step } = account.state;
      panel.hidden = step === 'loading' || step === 'guest';
      if (panel.hidden) return;
      follow();
      const now = ctx.serverNow();
      const known = wallet === 'unreadable' || wallet === undefined ? null : wallet;
      pill.textContent = wallet === undefined ? SP_TEXT.loading : known ? SP_TEXT.total(known.sp) : SP_TEXT.total(0);
      pill.hidden = wallet === 'unreadable';
      const today = wallet === undefined || wallet === 'unreadable' ? null : bonusOf(known, config.value.sp, now);
      bonus.textContent = wallet === 'unreadable' ? SP_TEXT.unreadable : today ? bonusText(today, now) : '';
      bonus.hidden = bonus.textContent === '';
      const { phase } = ctx.mm.state();
      note.hidden = phase !== 'joining' && phase !== 'searching';
      // Once collected, the bonus comes back at 00:00 UTC: say so at that moment.
      if (timer !== null) clearTimeout(timer);
      timer = today && !today.open ? setTimeout(() => { timer = null; update(); }, Math.max(0, today.back - now) + 1_000) : null;
    }

    const offs = [account.subscribe(update), config.subscribe(update)];
    update();
    return {
      el: panel,
      update,
      dispose() {
        disposed = true;
        if (timer !== null) clearTimeout(timer);
        for (const off of offs.splice(0)) off();
        offWallet?.();
        offWallet = null;
      },
    };
  },
};
