// A player's card: who they are and how their ranked games went. Anybody's
// stands on the page #/profile/<uid> (screens/ProfileScreen.ts), the player's own in the lobby's
// Profile tab too (screens/lobby/ProfilePanel.ts). net/profileData.ts reads it once and keeps it for a
// minute. Only the own card listens to the database: to the player's premium/{me}, for its crown.
//
//   head     the picture, the name, the own card's premium crown, title and member since, online now or last seen; #pf-actions
//            holds what can be done: with another player the friends' button and "Report name" (while
//            the viewer may report one), with the own card Change picture and Account
//   switch   the own card of an account: "Only friends can write to me" (net/friends.ts)
//   ranked   rating, won and lost, win rate, streak. Ranked games only, and it says so
//   best     the three hardest achievements; in the lobby, the own card has the way to all of them
//   skin     the own card in the lobby only: the card back, and the way to the maker
//   SP       the own card only: the SP that are left, and today's first-win bonus or when it comes back
//   games    the last 20 ranked games, the newest first: won or lost, the opponent (a link to
//            their profile), the change and the new rating, how it ended, how long ago
//
// It also says, in plain words, when there is nothing to show: no ranked game yet, a guest (with
// the way to an account), a player that doesn't exist, no connection. Names are other players'
// text: text nodes only, inside <bdi>. Times are the player's own.

import '../styles/achievements.css';
import '../styles/profile.css';
import '../styles/skins.css';
import type { ShellContext } from '../main';
import { accountOf, watchMissing, type Account } from '../net/account';
import { achievementsOfPage } from '../net/achievements';
import { friendsOf, type PageFriends } from '../net/friends';
import { configOf } from '../net/config';
import type { HistoryWhy, PresenceStatus } from '../net/contract';
import type { Game } from '../net/history';
import { reportMissing } from '../net/mod';
import { premiumRuns, watchPremium, type Premium } from '../net/premium';
import { profilesOf, type ProfileData, type ProfileRating, type Profiles, type Seen } from '../net/profileData';
import { shopOf } from '../net/shop';
import { streakText } from '../screens/lobby/RankedPanel';
import { bestOf } from './achievements';
import { append, el, routeClick } from './dom';
import { emblem } from './emblem';
import { mountFriendButton, showNotice } from './friend-actions';
import { iconEl } from './icons';
import { picturePicker } from './PicturePicker';
import { picture, pictureOf } from './portrait';
import { openReportDialog } from './ReportDialog';
import { displayText } from './sanitize';
import { skinName, skinPicture, unseenText } from './skin';
import { SP_TEXT, bonusOf, bonusText } from './SpPill';
import { titleOf } from './titles';

/** How a game ended, for the player whose profile it is (`won`: they won it). Every reason has one. */
export function reasonText(why: HistoryWhy, won: boolean): string {
  switch (why) {
    case 'game': return 'Played to the end';
    case 'concede': return won ? 'Opponent conceded' : 'Conceded';
    case 'afk': return won ? 'Opponent stopped playing' : 'Stopped playing';
    case 'time': return won ? 'Opponent ran out of time' : 'Ran out of time';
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

/** Every sentence of the card that is not made of the player's numbers. */
export const PROFILE_TEXT = {
  title: 'Profile',
  loading: 'Loading the profile…',
  offline: 'No connection. The profile loads as soon as it is back.',
  failed: "The profile couldn't be loaded. Check your connection and try again.",
  retry: 'Try again',
  missing: "There's no profile here. Guests don't have one, and the link may be wrong.",
  noName: 'No username',
  reportName: 'Report name',
  changePicture: 'Change picture',
  pictureDone: 'Done',
  account: 'Account',
  onlyFriends: ' Only friends can write to me',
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
  best: (best: number) => `Best: ${best}`,
  record: 'Won and lost',
  recordValue: (w: number, l: number) => `${w} and ${l}`,
  games: (g: number) => `${g} ranked ${g === 1 ? 'game' : 'games'}`,
  rate: 'Win rate',
  streak: 'Best streak',
  streakValue: (bs: number) => (bs === 0 ? 'No win yet' : `${bs} ${bs === 1 ? 'win' : 'wins'}`),
  streakNow: (now: string) => `Now: ${now[0].toLowerCase()}${now.slice(1)}`,
  achievements: 'Best achievements',
  noAchievements: 'Nothing unlocked yet.',
  allAchievements: 'All achievements',
  skin: 'My card back',
  skinSeen: 'This is what your opponents see.',
  skinChange: 'Click to change it.',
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
/** The face of the card's picture, px wide. */
const PICTURE_SIZE = 96;

export class ProfileCard {
  readonly el: HTMLElement;
  private readonly own: boolean;
  private readonly profiles: Profiles;
  /** Holds the picture, drawn again when it changes. */
  private readonly face = el('div', { class: 'pf-face' });
  private readonly name: HTMLElement;
  /** The parts' headings, one level below the name's. */
  private readonly part: 'h2' | 'h3';
  private readonly title = el('span', { class: 'pf-title', attrs: { id: 'pf-title' } });
  private readonly since = el('span', { class: 'pf-since', attrs: { id: 'pf-since' } });
  /** The own card's crown, while the player has premium: only the player and admins can read premium/{uid}. */
  private readonly premiumMark = el('span', { class: 'pf-premium', attrs: { id: 'pf-premium', hidden: true } }, iconEl('crown'), 'Premium');
  /** The own premium/{me} as last read; undefined before the first answer. */
  private premium: Premium | null | undefined;
  private readonly seen = el('p', { class: 'pf-seen', attrs: { id: 'pf-seen' } });
  /** What can be done: with another player the friends' button (ui/friend-actions.ts), once the name is known. */
  private readonly actions = el('div', { class: 'pf-actions', attrs: { id: 'pf-actions' } });
  private friend: ReturnType<typeof mountFriendButton> | null = null;
  /** Follows whether the viewer may report a name; null until the name is known. */
  private reportName: (() => void) | null = null;
  private readonly picker = picturePicker((code) => accountOf(this.ctx).setPicture(code));
  private readonly pickButton = el('button', {
    class: 'btn-flat',
    attrs: { id: 'btn-pf-picture', type: 'button', 'aria-expanded': 'false', 'aria-controls': 'pf-picker' },
    on: { click: () => this.openPicker(this.picker.el.hidden) },
  }, PROFILE_TEXT.changePicture);
  private readonly accountButton = el('button', {
    class: 'btn-flat',
    attrs: { id: 'btn-pf-account', type: 'button', hidden: true },
    on: { click: () => this.ctx.navigate({ name: 'account' }) },
  }, PROFILE_TEXT.account);
  /** The own card's switch; null on another player's. */
  private readonly onlyFriends: { readonly box: HTMLInputElement; readonly line: HTMLElement; readonly friends: PageFriends } | null;
  private readonly status = el('p', { class: 'pf-status', attrs: { id: 'pf-status', role: 'status' } });
  private readonly retry = el('button', {
    class: 'btn-flat',
    attrs: { id: 'btn-profile-retry', type: 'button', hidden: true },
    on: { click: () => this.load() },
  }, PROFILE_TEXT.retry);
  private readonly nudgeText = el('p', { class: 'pf-nudge-text', attrs: { id: 'pf-nudge-text' } });
  private readonly nudgeButton = el('button', {
    class: 'btn-flat btn-green',
    attrs: { id: 'btn-profile-account', type: 'button' },
    on: { click: () => this.ctx.navigate({ name: 'account' }) },
  });
  private readonly nudge = el('section', { class: 'pf-box pf-nudge', attrs: { id: 'pf-nudge', hidden: true } }, this.nudgeText, this.nudgeButton);
  private readonly ranked = el('section', { class: 'pf-part', attrs: { id: 'pf-ranked', 'aria-label': PROFILE_TEXT.ranked, hidden: true } });
  private readonly best = el('section', { class: 'pf-part', attrs: { id: 'pf-best', 'aria-labelledby': 'pf-best-title', hidden: true } });
  private readonly bestList = el('ul', { class: 'ach-best' });
  private readonly bestNone = el('p', { class: 'pf-dim' }, PROFILE_TEXT.noAchievements);
  private readonly skin = el('section', { class: 'pf-part', attrs: { id: 'pf-skin', 'aria-labelledby': 'pf-skin-title', hidden: true } });
  /** null where there is no way to the maker. */
  private readonly skinButton: HTMLButtonElement | null;
  private readonly sp = el('section', { class: 'pf-part', attrs: { id: 'pf-sp', 'aria-labelledby': 'pf-sp-title', hidden: true } });
  private readonly history = el('section', { class: 'pf-part', attrs: { id: 'pf-history', 'aria-labelledby': 'pf-history-title', hidden: true } });
  private view: View = 'loading';
  private data: ProfileData | null = null;
  private loading = false;
  private connected = false;
  private disposed = false;
  private readonly offs: Array<() => void> = [];
  private readonly ticker: ReturnType<typeof setInterval>;

  /**
   * `uid` is the player to show, the viewer's own (ctx.uid) included. `heading`: the name is the page's
   * heading, or a tab's. `openTab` opens the lobby's other tabs about the player, where there are any.
   */
  constructor(private readonly ctx: ShellContext, private readonly uid: string, heading: 'h1' | 'h2', openTab?: (tab: 'achievements' | 'skins') => void) {
    this.own = uid === ctx.uid;
    this.profiles = profilesOf(ctx);
    this.name = el(heading, { class: 'pf-name', attrs: { id: 'pf-name', 'data-name-of': uid } }, PROFILE_TEXT.title);
    this.part = heading === 'h1' ? 'h2' : 'h3';
    if (this.own) this.actions.append(this.pickButton, this.accountButton);
    append(this.best, [
      el(this.part, { class: 'pf-part-title', attrs: { id: 'pf-best-title' } }, PROFILE_TEXT.achievements),
      this.bestList,
      this.bestNone,
      openTab && el('button', { class: 'btn-flat', attrs: { id: 'btn-pf-achievements', type: 'button' }, on: { click: () => openTab('achievements') } }, PROFILE_TEXT.allAchievements),
    ]);
    this.skinButton = openTab ? el('button', { class: 'lobby-tile is-button', attrs: { id: 'btn-pf-skin', type: 'button' }, on: { click: () => openTab('skins') } }) : null;
    append(this.skin, [el(this.part, { class: 'pf-part-title', attrs: { id: 'pf-skin-title' } }, PROFILE_TEXT.skin), this.skinButton]);
    this.picker.el.hidden = true;
    if (this.own) {
      const box = el('input', { attrs: { id: 'pf-only-friends', type: 'checkbox' }, on: { change: () => void this.setOnlyFriends(box.checked) } });
      const line = el('label', { class: 'pf-switch', attrs: { id: 'pf-only-friends-line', hidden: true } }, box, PROFILE_TEXT.onlyFriends);
      this.onlyFriends = { box, line, friends: friendsOf(ctx) };
    } else {
      this.onlyFriends = null;
    }
    this.el = el('div', { class: 'pf-card', attrs: { id: 'profile-card', 'data-uid': uid, 'data-view': 'loading' } },
      el('header', { class: 'pf-head' },
        this.face,
        el('div', { class: 'pf-who' }, this.name, el('p', { class: 'pf-about' }, this.own && this.premiumMark, this.title, this.since), this.seen),
        this.actions),
      this.own && this.picker.el,
      this.onlyFriends?.line,
      el('div', { class: 'pf-state' }, this.status, this.retry),
      this.nudge,
      this.ranked,
      el('div', { class: 'pf-parts' }, el('div', { class: 'pf-side' }, this.best, this.skinButton && this.skin, this.own && this.sp), this.history),
    );
    this.show('loading');

    // Timers and subscriptions last (shell: a mount that throws can't dispose them).
    this.offs.push(configOf(ctx.client).subscribe(() => this.redraw()));
    this.offs.push(ctx.presence.onConnectionChange((connected) => {
      this.connected = connected;
      if (connected && (this.view === 'offline' || this.view === 'failed')) this.load();
      else if (!connected && this.view === 'loading' && this.loading) this.show('offline'); // the read waits for it
    }));
    if (this.onlyFriends) {
      const { friends } = this.onlyFriends;
      this.offs.push(friends.hold(), friends.subscribe(() => this.drawSwitch()));
    }
    if (this.own) {
      this.offs.push(accountOf(ctx).subscribe((account) => this.onAccount(account)), achievementsOfPage().subscribe(() => this.drawBest(this.shownData)), shopOf(ctx).subscribe(() => this.redraw()));
      this.offs.push(watchPremium(ctx, (premium) => {
        this.premium = premium;
        this.drawPremium();
      }));
    }
    else this.load();
    this.ticker = setInterval(() => this.tick(), TICK_MS);
  }

  /** Reads again what is older than a minute, with what there is on screen meanwhile: its tab is open again. */
  refresh(): void {
    if (this.view === 'shown') this.load();
  }

  dispose(): void {
    this.disposed = true;
    clearInterval(this.ticker);
    for (const off of this.offs.splice(0)) off();
    this.friend?.dispose();
    this.friend = null;
    this.reportName?.();
    this.reportName = null;
  }

  /** The switch, for an account that may write private messages; as the database has it, unless a change is on its way. */
  private drawSwitch(): void {
    if (!this.onlyFriends || this.disposed) return;
    const { box, line, friends } = this.onlyFriends;
    const { reading, missing, onlyFriends } = friends.view;
    line.hidden = reading !== 'open' || missing !== null;
    if (!box.disabled) box.checked = onlyFriends;
  }

  private async setOnlyFriends(on: boolean): Promise<void> {
    if (!this.onlyFriends) return;
    const { box, friends } = this.onlyFriends;
    box.disabled = true;
    const result = await friends.setOnlyFriends(on);
    if (this.disposed) return;
    box.disabled = false;
    showNotice(result.text);
    this.drawSwitch();
  }

  /** The own card waits until it is clear whether the player has an account with a username. */
  private onAccount(account: Account): void {
    if (this.disposed) return;
    this.drawSwitch();
    this.accountButton.hidden = account.email === null || account.username === null; // else the box below has the way there
    this.drawPicture();
    this.drawSkin();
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

  private openPicker(open: boolean): void {
    this.picker.el.hidden = !open;
    this.pickButton.setAttribute('aria-expanded', String(open));
    this.pickButton.textContent = open ? PROFILE_TEXT.pictureDone : PROFILE_TEXT.changePicture;
  }

  /** The page's copy, or one read; offline, the read waits for the connection. What is on screen stays meanwhile. */
  private load(): void {
    if (this.loading || this.disposed) return;
    const again = this.view === 'shown';
    if (!this.connected) {
      if (!again) this.show('offline');
      return;
    }
    this.loading = true;
    if (!again) this.show('loading');
    void this.profiles.load(this.uid).then((result) => {
      this.loading = false;
      if (this.disposed || (again && !result.ok)) return;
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

  /** Puts the card in `view` and draws it. */
  private show(view: View): void {
    this.view = view;
    this.el.dataset.view = view;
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
      class: 'btn-flat pf-small',
      attrs: { id: 'btn-pf-report-name', type: 'button' },
      on: { click: () => void openReportDialog(this.ctx, { k: 'name', by: this.uid, name }) },
    }, PROFILE_TEXT.reportName);
    return watchMissing(this.ctx, 'report', (missing) => {
      const may = reportMissing('name', missing) === null;
      if (may && !button.isConnected) this.actions.append(button);
      button.hidden = !may;
    });
  }

  /** The own picture is the account's of now; another player's is in what was read. */
  private drawPicture(): void {
    const { data } = this;
    const chosen = this.own ? accountOf(this.ctx).state.picture : data?.profile?.picture ?? data?.seen?.picture ?? null;
    const code = pictureOf(this.uid, chosen);
    this.face.hidden = !this.own && this.view !== 'shown';
    if (this.face.dataset.picture !== code) {
      this.face.dataset.picture = code;
      this.face.replaceChildren(picture(code, PICTURE_SIZE));
    }
    this.picker.show(code);
  }

  /** The data, while it is on screen. */
  private get shownData(): ProfileData | null {
    return this.view === 'shown' ? this.data : null;
  }

  /** Draws the head and the parts from what is known now: the data, /config, the clock. */
  private redraw(): void {
    if (this.disposed) return;
    const shown = this.shownData;
    const now = this.ctx.serverNow();
    const profile = shown?.profile ?? null;
    const rating = shown?.rating && shown.rating.g > 0 ? shown.rating : null;

    // The head: a name only once it is known; the own guest goes by the name of now.
    const nudged = this.view === 'guest' || this.view === 'username';
    if (shown) this.say(this.name, profile ? displayText(profile.name) : PROFILE_TEXT.noName, profile !== null);
    else this.say(this.name, nudged ? this.ctx.presence.name : PROFILE_TEXT.title, nudged);
    this.name.classList.toggle('is-unnamed', shown !== null && profile === null);
    this.drawPicture();
    this.title.textContent = rating ? titleOf(configOf(this.ctx.client).value, rating).text : '';
    this.since.textContent = profile ? PROFILE_TEXT.since(dateText(profile.since)) : '';
    this.seen.textContent = shown ? seenText(shown.seen, now) : '';
    this.seen.classList.toggle('is-online', shown?.seen?.online === true);
    for (const line of [this.title, this.since, this.seen]) line.hidden = line.textContent === '';
    // Another player with a username can be asked to be a friend; the button follows the relation by itself.
    if (!this.own && profile !== null && this.friend === null) {
      this.friend = mountFriendButton(this.ctx, { uid: this.uid, name: profile.name });
      this.friend.el.classList.add('btn-flat', 'pf-small');
      this.actions.append(this.friend.el);
    }
    // Its name can be reported too, by a viewer who may report one: the button joins the row only then.
    if (!this.own && profile !== null && this.reportName === null) this.reportName = this.mountReportName(profile.name);

    this.drawRanked(shown, rating);
    this.drawBest(shown);
    this.drawSkin();
    this.drawSp(shown, now);
    this.drawGames(shown, now);
  }

  /** Says the times again: how long ago, last seen, the bonus. Nothing else is drawn again, so focus stays. */
  private tick(): void {
    const shown = this.shownData;
    if (this.disposed || shown === null) return;
    const now = this.ctx.serverNow();
    this.seen.textContent = seenText(shown.seen, now);
    this.seen.hidden = this.seen.textContent === '';
    for (const time of this.history.querySelectorAll<HTMLElement>('time[data-at]')) time.textContent = agoText(Number(time.dataset.at), now);
    this.drawSp(shown, now);
    if (this.own) this.drawPremium();
  }

  /** The crown, while premium runs: it ends by itself, so the ticker asks again. */
  private drawPremium(): void {
    this.premiumMark.hidden = !premiumRuns(this.premium, this.ctx.serverNow());
  }

  /** A name in <bdi>, as text; or one of the screen's own words. */
  private say(node: HTMLElement, text: string, players: boolean): void {
    node.replaceChildren(players ? el('bdi', null, text) : text);
  }

  private drawRanked(data: ProfileData | null, rating: ProfileRating | null): void {
    this.ranked.hidden = data === null;
    if (data === null) return;
    const scope = el('p', { class: 'pf-dim', attrs: { id: 'pf-scope' } }, PROFILE_TEXT.scope);
    if (rating === null) {
      this.ranked.replaceChildren(el('p', { class: 'pf-empty', attrs: { id: 'pf-no-games' } }, this.own ? PROFILE_TEXT.noGamesOwn : PROFILE_TEXT.noGames), scope);
      return;
    }
    const { r, g, w, l, st, bs, best } = rating;
    const now = streakText(st);
    /** A number with its name, and a smaller one that belongs to it. */
    const stat = (id: string, label: string, value: string | number, more: string) =>
      el('div', { class: 'pf-box pf-stat', attrs: { id } }, el('dt', null, label), el('dd', null, value), more === '' ? null : el('dd', { class: 'pf-dim' }, more));
    this.ranked.replaceChildren(el('dl', { class: 'pf-stats' },
      stat('pf-rating', PROFILE_TEXT.rating, r, PROFILE_TEXT.best(best)),
      stat('pf-record', PROFILE_TEXT.record, PROFILE_TEXT.recordValue(w, l), PROFILE_TEXT.games(g)),
      stat('pf-rate', PROFILE_TEXT.rate, `${Math.round((100 * w) / g)}%`, ''),
      stat('pf-streak', PROFILE_TEXT.streak, PROFILE_TEXT.streakValue(bs), now === '' ? '' : PROFILE_TEXT.streakNow(now))), scope);
  }

  /** The own ones are in the page's record; another player's are in what was read. */
  private drawBest(data: ProfileData | null): void {
    const best = data === null ? [] : bestOf(this.own ? achievementsOfPage().record.got : data.achievements ?? {});
    this.best.hidden = data === null || (best.length === 0 && !this.own);
    this.bestNone.hidden = best.length > 0;
    this.bestList.replaceChildren(...best.map((achievement) => el('li', { class: 'pf-box' }, emblem(achievement.emblem, 5), achievement.name)));
  }

  /** The own card back of now: a guest has one, too. */
  private drawSkin(): void {
    const { skin, shownSkin, step } = accountOf(this.ctx).state;
    this.skin.hidden = this.view !== 'shown' && this.view !== 'guest' && this.view !== 'username';
    this.skinButton?.replaceChildren(
      skinPicture(skin, 2),
      el('span', { class: 'lobby-tile-text' },
        el('span', { class: 'lobby-tile-title' }, skinName(skin)),
        el('span', { class: 'lobby-tile-note' }, `${skin === shownSkin ? PROFILE_TEXT.skinSeen : unseenText(step)} ${PROFILE_TEXT.skinChange}`)));
  }

  private drawSp(data: ProfileData | null, now: number): void {
    this.sp.hidden = data === null || !this.own;
    if (this.sp.hidden || data === null) return;
    const { wallet, left } = shopOf(this.ctx);
    const amounts = configOf(this.ctx.client).value.sp;
    const bonus = wallet === undefined ? null : bonusOf(wallet, amounts, now);
    const about = amounts && el('p', { class: 'pf-dim', attrs: { id: 'pf-sp-about' } }, PROFILE_TEXT.spAbout(amounts.game, amounts.firstWin));
    this.sp.replaceChildren(
      el(this.part, { class: 'pf-part-title', attrs: { id: 'pf-sp-title' } }, PROFILE_TEXT.sp),
      el('p', { class: 'pf-box pf-sp-line' },
        el('span', { class: 'sp-pill', attrs: { id: 'pf-sp-total' } }, SP_TEXT.left(left)),
        bonus && el('span', { class: 'pf-sp-bonus', attrs: { id: 'pf-sp-bonus' } }, bonusText(bonus, now))),
      ...(about ? [about] : []));
  }

  private drawGames(data: ProfileData | null, now: number): void {
    const games = data?.games ?? [];
    this.history.hidden = data === null || (games.length === 0 && !(data.rating && data.rating.g > 0));
    if (this.history.hidden) return;
    const title = el(this.part, { class: 'pf-part-title', attrs: { id: 'pf-history-title' } }, PROFILE_TEXT.history);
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
