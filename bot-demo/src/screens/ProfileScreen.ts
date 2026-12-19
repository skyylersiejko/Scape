// #/profile (the player's own) and #/profile/<uid> (anybody's): who the player is and how their
// ranked games went (retention draft §2.4). net/profileData.ts reads it once, and the page keeps it
// for a minute; nothing here listens to the database.
//
//   header   name and colour, member since, online now or last seen; #pf-actions holds what can
//            be done with the player: the friends' button, on another player's profile with a username,
//            and "Report name" there while the viewer may report one (ui/ReportDialog.ts)
//   ranked   rating, title ("Expert", "Provisional 4/10"), best rating; won, lost, win rate,
//            games; the streak now and the best one. Ranked games only, and it says so
//   SP       the own profile only: SP, and today's first-win bonus or when it comes back
//   games    the last 20 ranked games, the newest first: won or lost, the opponent (a link to
//            their profile), the change and the new rating, how it ended, how long ago
//
// It also says, in plain words, when there is nothing to show: no ranked game yet, a guest (with
// the way to an account), a player that doesn't exist, no connection. Names are other players'
// text: text nodes only, inside <bdi>. Times are the player's own.

import '../styles/profile.css';
import type { AppScreen, ShellContext } from '../main';
import { accountOf, watchMissing, type Account } from '../net/account';
import { configOf } from '../net/config';
import { reportMissing } from '../net/mod';
import type { HistoryWhy, PresenceStatus } from '../net/contract';
import type { Game } from '../net/leaderboard';
import { profilesOf, type ProfileData, type Profiles, type Seen } from '../net/profileData';
import { el } from '../ui/dom';
import { mountFriendButton } from '../ui/friend-actions';
import { openReportDialog } from '../ui/ReportDialog';
import { displayText } from '../ui/sanitize';
import { SP_TEXT, bonusOf, bonusText } from '../ui/SpPill';
import { titleOf } from '../ui/titles';
import { streakText } from './lobby/RankedPanel';

/** A plain click goes through the router; with a modifier key or another button, the browser opens the link. */
function routeClick(event: MouseEvent, go: () => void): void {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  go();
}

/** How a game ended, for the player whose profile it is (`won`: they won it). Every reason has one. */
export function reasonText(why: HistoryWhy, won: boolean): string {
  switch (why) {
    case 'game': return 'Played to the end';
    case 'concede': return won ? 'Opponent conceded' : 'Conceded';
    case 'afk': return won ? 'Opponent ran out of time' : 'Ran out of time';
    case 'abandon': return won ? 'Opponent left the match' : 'Left the match';
    case 'noreveal': return won ? "Opponent didn't finish connecting" : "Didn't finish connecting";
    case 'noancient': return won ? "Opponent didn't pick an Ancient in time" : "Didn't pick an Ancient in time";
    case 'ruled': return 'Decided by an admin';
  }
}

/** A day in the player's own calendar: "Dec 3, 2026" (as the browser writes dates). */
export function dateText(ms: number): string {
  return new Date(ms).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

/** How long ago: "just now", "5 min ago", "3 h ago", "1 day ago", "12 days ago", then the date. */
export function agoText(at: number, now: number): string {
  const minutes = Math.floor((now - at) / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return days === 1 ? '1 day ago' : `${days} days ago`;
  return dateText(at);
}

/** "+16", "−14", "0". */
export function changeText(change: number): string {
  return change > 0 ? `+${change}` : change < 0 ? `−${-change}` : '0';
}

const WHERE: Readonly<Record<PresenceStatus, string>> = {
  lobby: 'in the lobby',
  queue: 'looking for a match',
  match: 'in a match',
  willow: 'playing Willow',
};

/** Every sentence of the screen that is not made of the player's numbers. */
export const PROFILE_TEXT = {
  title: 'Profile',
  own: 'Your profile',
  other: 'Player',
  loading: 'Loading the profile…',
  offline: 'No connection. The profile loads as soon as it is back.',
  failed: "The profile couldn't be loaded. Check your connection and try again.",
  retry: 'Try again',
  missing: "There's no profile here. Guests don't have one, and the link may be wrong.",
  noName: 'No username',
  reportName: 'Report name',
  guest: "You're playing as a guest. Create an account to keep a rating, a title and your match history.",
  guestButton: 'Create account or sign in',
  signedOut: 'You were signed out. Sign in again to see your rating, title and match history.',
  signedOutButton: 'Sign in',
  noUsername: 'Your account has no username yet. Choose one to have a profile.',
  noUsernameButton: 'Choose a username',
  since: (date: string) => `Member since ${date}`,
  online: 'Online now',
  onlineWhere: (where: string) => `Online now, ${where}`,
  lastSeen: (ago: string) => `Last seen ${ago}`,
  ranked: 'Ranked',
  scope: 'Ranked games only: casual games and games against Willow are not counted.',
  noGames: 'No ranked games yet.',
  noGamesOwn: 'No ranked games yet. Your rating, title and games show here after your first ranked game.',
  rating: 'Rating',
  rank: 'Title',
  best: 'Best rating',
  record: 'Won and lost',
  recordValue: (w: number, l: number) => `${w} won, ${l} lost`,
  rate: 'Win rate',
  games: 'Ranked games',
  streak: 'Streak',
  bestStreak: 'Best streak',
  bestStreakValue: (bs: number) => (bs >= 2 ? `${bs} wins in a row` : bs === 1 ? '1 win' : 'No win yet'),
  sp: 'SP',
  spAbout: (game: number, firstWin: number) => `Each ranked game gives ${game} SP, and the first ranked win of the day ${firstWin} more.`,
  history: 'Last ranked games',
  noHistory: 'No games on record.',
  result: 'Result',
  opponent: 'Opponent',
  change: 'Rating',
  when: 'When',
  won: 'Won',
  lost: 'Lost',
  back: 'Back to Lobby',
} as const;

/** "Online now, in a match", "Last seen 3 h ago"; '' when nothing is known. */
export function seenText(seen: Seen | null, now: number): string {
  if (seen === null) return '';
  if (seen.online) return seen.status ? PROFILE_TEXT.onlineWhere(WHERE[seen.status]) : PROFILE_TEXT.online;
  return seen.at === null ? '' : PROFILE_TEXT.lastSeen(agoText(seen.at, now));
}

type View = 'loading' | 'offline' | 'failed' | 'guest' | 'username' | 'missing' | 'shown';

/** Times on screen are said again this often, so "just now" doesn't stay for an hour. */
const TICK_MS = 60_000;

export class ProfileScreen implements AppScreen {
  private readonly root: HTMLElement;
  private readonly own: boolean;
  private readonly profiles: Profiles;
  private readonly label = el('p', { class: 'pf-label', attrs: { id: 'pf-label' } });
  private readonly swatch = el('span', { class: 'pf-swatch', attrs: { id: 'pf-swatch', 'aria-hidden': 'true' } });
  private readonly name = el('h1', { class: 'pf-name', attrs: { id: 'pf-name' } }, PROFILE_TEXT.title);
  private readonly since = el('p', { class: 'pf-since', attrs: { id: 'pf-since' } });
  private readonly seen = el('p', { class: 'pf-seen', attrs: { id: 'pf-seen' } });
  /** What can be done with this player: the friends' button (ui/friend-actions.ts), once the name is known. */
  private readonly actions = el('div', { class: 'pf-actions', attrs: { id: 'pf-actions' } });
  private friend: ReturnType<typeof mountFriendButton> | null = null;
  /** Follows whether the viewer may report a name; null until the name is known. */
  private reportName: (() => void) | null = null;
  private readonly status = el('p', { class: 'pf-status', attrs: { id: 'pf-status', role: 'status' } });
  private readonly retry = el('button', {
    class: 'pf-retry',
    attrs: { id: 'btn-profile-retry', type: 'button', hidden: true },
    on: { click: () => this.load() },
  }, PROFILE_TEXT.retry);
  private readonly nudgeText = el('p', { class: 'pf-nudge-text', attrs: { id: 'pf-nudge-text' } });
  private readonly nudgeButton = el('button', {
    class: 'btn-green pf-nudge-button',
    attrs: { id: 'btn-profile-account', type: 'button' },
    on: { click: () => this.ctx.navigate({ name: 'account' }) },
  });
  private readonly nudge = el('section', { class: 'pf-nudge', attrs: { id: 'pf-nudge', hidden: true } }, this.nudgeText, this.nudgeButton);
  private readonly ranked = el('section', { class: 'pf-part', attrs: { id: 'pf-ranked', 'aria-labelledby': 'pf-ranked-title', hidden: true } });
  private readonly sp = el('section', { class: 'pf-part', attrs: { id: 'pf-sp', 'aria-labelledby': 'pf-sp-title', hidden: true } });
  private readonly history = el('section', { class: 'pf-part', attrs: { id: 'pf-history', 'aria-labelledby': 'pf-history-title', hidden: true } });
  private view: View = 'loading';
  private data: ProfileData | null = null;
  private loading = false;
  private connected = false;
  private destroyed = false;
  private readonly offs: Array<() => void> = [];
  private readonly ticker: ReturnType<typeof setInterval>;

  /** `uid` is the player to show; the viewer's own (ctx.uid) on #/profile. */
  constructor(private readonly ctx: ShellContext, private readonly uid: string) {
    this.own = uid === ctx.uid;
    this.profiles = profilesOf(ctx);
    this.root = el('div', { class: 'pf-screen', attrs: { id: 'profile-screen', 'data-uid': uid, 'data-view': 'loading' } },
      el('main', { class: 'pf-card', attrs: { 'aria-labelledby': 'pf-name' } },
        el('header', { class: 'pf-head' },
          this.swatch,
          el('div', { class: 'pf-who' }, this.label, this.name, this.since, this.seen),
          this.actions),
        el('div', { class: 'pf-state' }, this.status, this.retry),
        this.nudge,
        this.ranked,
        this.sp,
        this.history,
        el('button', {
          class: 'pf-back',
          attrs: { id: 'btn-profile-back', type: 'button' },
          on: { click: () => ctx.navigate({ name: 'lobby' }, { replace: true }) },
        }, PROFILE_TEXT.back),
      ),
    );
    this.label.textContent = this.own ? PROFILE_TEXT.own : PROFILE_TEXT.other;
    this.show('loading');

    // Timers and subscriptions last (shell: a mount that throws can't dispose them).
    this.offs.push(configOf(ctx.client).subscribe(() => this.redraw()));
    this.offs.push(ctx.presence.onConnectionChange((connected) => {
      this.connected = connected;
      if (connected && (this.view === 'offline' || this.view === 'failed')) this.load();
      else if (!connected && this.view === 'loading' && this.loading) this.show('offline'); // the read waits for it
    }));
    if (this.own) this.offs.push(accountOf(ctx).subscribe((account) => this.onAccount(account)));
    else this.load();
    this.ticker = setInterval(() => this.tick(), TICK_MS);
  }

  getElement(): HTMLElement {
    return this.root;
  }

  destroy(): void {
    this.destroyed = true;
    clearInterval(this.ticker);
    for (const off of this.offs.splice(0)) off();
    this.friend?.dispose();
    this.friend = null;
    this.reportName?.();
    this.reportName = null;
  }

  /** The own profile waits until it is clear whether the player has an account with a username. */
  private onAccount(account: Account): void {
    if (this.destroyed) return;
    if (account.step === 'loading') return;
    if (account.step === 'guest') {
      this.showNudge('guest', account.signedOut ? PROFILE_TEXT.signedOut : PROFILE_TEXT.guest,
        account.signedOut ? PROFILE_TEXT.signedOutButton : PROFILE_TEXT.guestButton);
    } else if (account.step === 'username') {
      this.showNudge('username', PROFILE_TEXT.noUsername, PROFILE_TEXT.noUsernameButton);
    } else if (this.view === 'loading' || this.view === 'guest' || this.view === 'username') {
      this.load();
    }
  }

  /** The page's copy, or one read; offline, the read waits for the connection. */
  private load(): void {
    if (this.loading || this.destroyed) return;
    if (!this.connected) {
      this.show('offline');
      return;
    }
    this.loading = true;
    this.show('loading');
    void this.profiles.load(this.uid).then((result) => {
      this.loading = false;
      if (this.destroyed) return;
      if (!result.ok) {
        this.show(this.connected ? 'failed' : 'offline');
        return;
      }
      const { data } = result;
      this.data = data;
      this.show(!this.own && data.profile === null && data.rating === null && data.games.length === 0 ? 'missing' : 'shown');
    });
  }

  private showNudge(view: 'guest' | 'username', text: string, button: string): void {
    this.nudgeText.textContent = text;
    this.nudgeButton.textContent = button;
    this.data = null;
    this.show(view);
  }

  /** Puts the screen in `view` and draws it. */
  private show(view: View): void {
    this.view = view;
    this.root.dataset.view = view;
    const text: Partial<Record<View, string>> = {
      loading: PROFILE_TEXT.loading,
      offline: PROFILE_TEXT.offline,
      failed: PROFILE_TEXT.failed,
      missing: PROFILE_TEXT.missing,
    };
    this.status.textContent = text[view] ?? '';
    this.status.hidden = this.status.textContent === '';
    this.retry.hidden = view !== 'failed';
    this.nudge.hidden = view !== 'guest' && view !== 'username';
    this.redraw();
  }

  /** "Report name" (ui/ReportDialog.ts) for `name`: in the row once the viewer may report a name, hidden while it may not. */
  private mountReportName(name: string): () => void {
    const button = el('button', {
      class: 'pf-report-name',
      attrs: { id: 'btn-pf-report-name', type: 'button' },
      on: { click: () => void openReportDialog(this.ctx, { k: 'name', by: this.uid, name }) },
    }, PROFILE_TEXT.reportName);
    return watchMissing(this.ctx, 'report', (missing) => {
      const may = reportMissing('name', missing) === null;
      if (may && !button.isConnected) this.actions.append(button);
      button.hidden = !may;
    });
  }

  /** Draws the header and the parts from what is known now: the data, /config, the clock. */
  private redraw(): void {
    if (this.destroyed) return;
    const shown = this.view === 'shown' ? this.data : null;
    const now = this.ctx.serverNow();
    const profile = shown?.profile ?? null;

    // The header: a name only once it is known; the own guest goes by the name of now.
    const nudged = this.view === 'guest' || this.view === 'username';
    if (shown) this.say(this.name, profile ? displayText(profile.name) : PROFILE_TEXT.noName, profile !== null);
    else this.say(this.name, nudged ? this.ctx.presence.name : PROFILE_TEXT.title, nudged);
    this.name.classList.toggle('is-unnamed', shown !== null && profile === null);
    // The colour is #rrggbb or nothing (profileOf): it can't carry anything else into the style.
    if (profile?.color) this.swatch.style.setProperty('--pf-color', profile.color);
    else this.swatch.style.removeProperty('--pf-color');
    this.swatch.classList.toggle('has-color', Boolean(profile?.color));
    this.since.textContent = profile ? PROFILE_TEXT.since(dateText(profile.since)) : '';
    this.seen.textContent = shown ? seenText(shown.seen, now) : '';
    this.seen.classList.toggle('is-online', shown?.seen?.online === true);
    for (const line of [this.since, this.seen]) line.hidden = line.textContent === '';
    // Another player with a username can be asked to be a friend; the button follows the relation by itself.
    if (!this.own && profile !== null && this.friend === null) {
      this.friend = mountFriendButton(this.ctx, { uid: this.uid, name: profile.name });
      this.actions.append(this.friend.el);
    }
    // Its name can be reported too, by a viewer who may report one: the button joins the row only then.
    if (!this.own && profile !== null && this.reportName === null) this.reportName = this.mountReportName(profile.name);

    this.drawRanked(shown);
    this.drawSp(shown, now);
    this.drawGames(shown, now);
  }

  /** Says the times again: how long ago, last seen, the bonus. Nothing else is drawn again, so focus stays. */
  private tick(): void {
    const shown = this.view === 'shown' ? this.data : null;
    if (this.destroyed || shown === null) return;
    const now = this.ctx.serverNow();
    this.seen.textContent = seenText(shown.seen, now);
    this.seen.hidden = this.seen.textContent === '';
    for (const time of this.history.querySelectorAll<HTMLElement>('time[data-at]')) time.textContent = agoText(Number(time.dataset.at), now);
    this.drawSp(shown, now);
  }

  /** A name in <bdi>, as text; or one of the screen's own words. */
  private say(node: HTMLElement, text: string, players: boolean): void {
    node.replaceChildren(players ? el('bdi', null, text) : text);
  }

  private drawRanked(data: ProfileData | null): void {
    this.ranked.hidden = data === null;
    if (data === null) return;
    const config = configOf(this.ctx.client).value;
    const rating = data.rating && data.rating.g > 0 ? data.rating : null;
    const parts: HTMLElement[] = [
      el('h2', { class: 'pf-part-title', attrs: { id: 'pf-ranked-title' } }, PROFILE_TEXT.ranked),
      el('p', { class: 'pf-scope', attrs: { id: 'pf-scope' } }, PROFILE_TEXT.scope),
    ];
    if (rating === null) {
      parts.push(el('p', { class: 'pf-empty', attrs: { id: 'pf-no-games' } }, this.own ? PROFILE_TEXT.noGamesOwn : PROFILE_TEXT.noGames));
    } else {
      const { r, g, w, l, st, bs, best } = rating;
      const stat = (id: string, label: string, value: string | number, extra = '') =>
        el('div', { class: ['pf-stat', extra], attrs: { id } }, el('dt', null, label), el('dd', null, value));
      parts.push(el('dl', { class: 'pf-stats' },
        stat('pf-rating', PROFILE_TEXT.rating, r, 'is-rating'),
        stat('pf-title', PROFILE_TEXT.rank, titleOf(config, { r, g }).text, 'is-title'),
        stat('pf-best', PROFILE_TEXT.best, best),
        stat('pf-record', PROFILE_TEXT.record, PROFILE_TEXT.recordValue(w, l)),
        stat('pf-rate', PROFILE_TEXT.rate, `${Math.round((100 * w) / g)}%`),
        stat('pf-played', PROFILE_TEXT.games, g),
        stat('pf-streak', PROFILE_TEXT.streak, streakText(st) || '—'),
        stat('pf-best-streak', PROFILE_TEXT.bestStreak, PROFILE_TEXT.bestStreakValue(bs))));
    }
    this.ranked.replaceChildren(...parts);
  }

  private drawSp(data: ProfileData | null, now: number): void {
    this.sp.hidden = data === null || !this.own;
    if (this.sp.hidden || data === null) return;
    const wallet = data.wallet ?? null;
    const amounts = configOf(this.ctx.client).value.sp;
    const bonus = bonusOf(wallet, amounts, now);
    const about = amounts && el('p', { class: 'pf-dim', attrs: { id: 'pf-sp-about' } }, PROFILE_TEXT.spAbout(amounts.game, amounts.firstWin));
    this.sp.replaceChildren(
      el('h2', { class: 'pf-part-title', attrs: { id: 'pf-sp-title' } }, PROFILE_TEXT.sp),
      el('p', { class: 'pf-sp-line' },
        el('span', { class: 'sp-pill', attrs: { id: 'pf-sp-total' } }, SP_TEXT.total(wallet?.sp ?? 0)),
        bonus && el('span', { class: 'pf-sp-bonus', attrs: { id: 'pf-sp-bonus' } }, bonusText(bonus, now))),
      ...(about ? [about] : []));
  }

  private drawGames(data: ProfileData | null, now: number): void {
    const games = data?.games ?? [];
    this.history.hidden = data === null || (games.length === 0 && !(data.rating && data.rating.g > 0));
    if (this.history.hidden) return;
    const title = el('h2', { class: 'pf-part-title', attrs: { id: 'pf-history-title' } }, PROFILE_TEXT.history);
    if (games.length === 0) {
      this.history.replaceChildren(title, el('p', { class: 'pf-empty' }, PROFILE_TEXT.noHistory));
      return;
    }
    this.history.replaceChildren(title, el('table', { class: 'pf-games', attrs: { id: 'pf-games' } },
      el('thead', null, el('tr', null,
        el('th', { attrs: { scope: 'col' } }, PROFILE_TEXT.result),
        el('th', { attrs: { scope: 'col' } }, PROFILE_TEXT.opponent),
        el('th', { class: 'pf-num', attrs: { scope: 'col' } }, PROFILE_TEXT.change),
        el('th', { class: 'pf-num', attrs: { scope: 'col' } }, PROFILE_TEXT.when))),
      el('tbody', null, games.map((game) => this.gameRow(game, now)))));
  }

  private gameRow(game: Game, now: number): HTMLElement {
    const opponent = el('a', {
      class: 'pf-opponent',
      attrs: { href: `#/profile/${game.opponent}` },
      on: { click: (event) => routeClick(event, () => this.ctx.navigate({ name: 'profile', uid: game.opponent })) },
    }, el('bdi', null, displayText(game.name)));
    const at = new Date(game.at);
    return el('tr', { class: ['pf-game', game.won ? 'is-won' : 'is-lost'], attrs: { 'data-mid': game.mid } },
      el('td', { class: 'pf-result' }, game.won ? PROFILE_TEXT.won : PROFILE_TEXT.lost),
      el('td', { class: 'pf-game-cell' }, opponent, el('span', { class: 'pf-why' }, reasonText(game.why, game.won))),
      el('td', { class: 'pf-num' },
        el('span', { class: ['pf-change', game.change > 0 && 'is-up', game.change < 0 && 'is-down'] }, changeText(game.change)),
        el('span', { class: 'pf-after' }, game.rating)),
      el('td', { class: 'pf-num pf-when' },
        el('time', { attrs: { datetime: at.toISOString(), title: at.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }), 'data-at': game.at } },
          agoText(game.at, now))));
  }
}
