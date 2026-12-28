// @vitest-environment happy-dom
// A player's card (ui/ProfileCard.ts) on its page (screens/ProfileScreen.ts), on the fake database of
// chat-fakes.ts, with the real account.ts and config.ts: what a player sees of their own profile and of
// another's, the picture and its choice, every way a game can end, names as text, the links to other
// profiles, and every state in plain words. The same card in the lobby: profile-tab.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ShellContext } from '../../src/main';
import { accountOf, ACCOUNT_MARK_KEY } from '../../src/net/account';
import { achievementsOfPage } from '../../src/net/achievements';
import { GUEST_PICTURE_STORAGE_KEY, keepGuestPicture } from '../../src/net/auth';
import { HISTORY_WHYS, utcDay, type HistoryWhy } from '../../src/net/contract';
import { PROFILE_KEEP_MS } from '../../src/net/profileData';
import { ProfileScreen } from '../../src/screens/ProfileScreen';
import { PROFILE_TEXT, agoText, changeText, dateText, reasonText } from '../../src/ui/ProfileCard';
import { pictureOf } from '../../src/ui/portrait';
import { displayText } from '../../src/ui/sanitize';
import { productionConfig } from '../../tools/config/lib/config.mjs';
import { FakePage, FakeServer, guest, poster, settle } from '../net/chat-fakes';
import { FakeMatchmaker, HOSTILE } from './lobby-fakes';

const NOON = Date.UTC(2026, 11, 17, 12, 0);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const TODAY = utcDay(NOON);
const MID = (i: number) => `-Nmatch${String(i).padStart(13, '0')}`;
const RATING = { r: 1480, g: 14, w: 9, l: 5, st: 3, bs: 5, best: 1502, dd: TODAY, dn: 2, at: 1 };

let server: FakeServer;
let screens: Array<{ screen: ProfileScreen; page: FakePage }> = [];

/** A history row: a game against `o` at `at`. */
const game = (at: number, more: object = {}) => ({ o: 'bob1', n: 'Bob', w: true, d: 16, r: 1480, why: 'game', at, ...more });

/** ann1: a full profile, two games and last seen three hours ago. */
function seedAnn(more: Record<string, unknown> = {}): void {
  server.put({
    'profiles/ann1': { n: 'Ann', k: 'ann', at: NOON - 40 * DAY, i: 'c5' },
    'ratings/ann1': RATING,
    'history/ann1': {
      [MID(1)]: game(NOON - 2 * HOUR),
      [MID(2)]: game(NOON - 30_000, { o: 'cat1', n: 'Cat', w: false, d: -14, r: 1464, why: 'concede' }),
    },
    'presence/ann1': { on: false, at: NOON - 3 * HOUR, n: 'Ann', st: 'lobby' },
    ...more,
  });
}

/** The profile of `uid` as `page`'s player sees it, once everything has arrived. */
async function open(page: FakePage, uid: string): Promise<HTMLElement> {
  const ctx: ShellContext = { ...page.ctx, mm: new FakeMatchmaker() };
  const screen = new ProfileScreen(ctx, uid);
  screens.push({ screen, page });
  document.body.replaceChildren(screen.getElement());
  await settle();
  return card(screen);
}
/** The card on its page: `data-view` says what it shows. */
const card = (screen: ProfileScreen) => screen.getElement().querySelector<HTMLElement>('#profile-card')!;
const $ = (root: ParentNode, selector: string) => root.querySelector<HTMLElement>(selector);
/** The text of what is on screen; null when it is not (hidden itself, or inside something hidden). */
const shown = (root: ParentNode, selector: string): string | null => {
  const node = $(root, selector);
  return node && !node.closest('[hidden]') ? node.textContent : null;
};
/** A box of the numbers: its name, the number, and the smaller one under it. */
const stat = (root: ParentNode, id: string) => [...root.querySelectorAll(`#${id} :is(dt, dd)`)].map((node) => node.textContent);
const pictured = (root: ParentNode) => $(root, '.pf-face .picture')?.dataset.picture;
/** Each game as "result | opponent | how | change | rating | when". */
const rows = (root: ParentNode) => [...root.querySelectorAll('#pf-games tbody tr')].map((tr) =>
  ['.pf-result', '.pf-opponent', '.pf-why', '.pf-change', '.pf-after', 'time'].map((selector) => $(tr, selector)?.textContent).join(' | '));
const reads = (page: FakePage) => page.log.filter((entry) => /^get (profiles|ratings|history|presence)\//.test(entry));

beforeEach(() => {
  vi.useFakeTimers({ now: NOON });
  localStorage.clear();
  keepGuestPicture(null);
  vi.spyOn(console, 'error');
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  server = new FakeServer();
  server.put({ config: productionConfig() });
});
afterEach(() => {
  for (const { screen, page } of screens.splice(0)) {
    screen.destroy();
    accountOf(page.ctx).stop();
  }
  document.body.replaceChildren();
  expect(console.error).not.toHaveBeenCalled();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('another player\'s profile', () => {
  it('picture, name and title, member since, last seen; rating, won and lost, win rate, the streaks', async () => {
    seedAnn();
    const root = await open(guest(server, 'me1'), 'ann1');
    expect(root.dataset.view).toBe('shown');
    expect([shown(root, '#pf-name'), shown(root, '#pf-title'), shown(root, '#pf-since'), shown(root, '#pf-seen')])
      .toEqual(['Ann', 'Expert', `Member since ${dateText(NOON - 40 * DAY)}`, 'Last seen 3 h ago']);
    expect(shown(root, '#pf-since')).toContain('2026');
    expect([$(root, '#pf-name')!.firstElementChild?.tagName, $(root, '#pf-name')!.dataset.nameOf]).toEqual(['BDI', 'ann1']);
    expect(pictured(root)).toBe('c5');
    expect([$(root, '#btn-pf-picture'), $(root, '#pf-picker')]).toEqual([null, null]); // nobody changes another player's
    expect(shown(root, '#pf-scope')).toBe('Ranked games only: casual games and games against Willow are not counted.');
    expect(['pf-rating', 'pf-record', 'pf-rate', 'pf-streak'].map((id) => stat(root, id))).toEqual([
      ['Rating', '1480', 'Best: 1502'], ['Won and lost', '9 and 5', '14 ranked games'],
      ['Win rate', '64%'], ['Best streak', '5 wins', 'Now: 3 wins in a row'],
    ]);
    expect($(root, '#pf-sp')).toBeNull(); // another player's SP are not shown, and not read
    expect(shown(root, '#pf-history-title')).toBe('Last ranked games');
    expect(rows(root)).toEqual([
      'Lost | Cat | Conceded | −14 | 1464 | just now',
      'Won | Bob | Played to the end | +16 | 1480 | 2 h ago',
    ]);
    expect([...root.querySelectorAll('#pf-games th')].map((th) => th.textContent)).toEqual(['Result', 'Opponent', 'Rating', 'When']);
    expect(shown(root, '#pf-status')).toBeNull();
  });

  it('the three hardest achievements; none, and nothing is said about them', async () => {
    achievementsOfPage().unlock('master'); // the viewer's own, which have no place here
    seedAnn({ 'ach/ann1': { first: MID(1), win1: 5, win10: 6, run3: 7, willow: 8, misty_isle: MID(1), days: { n: 3, d: 9 } } });
    const viewer = guest(server, 'me1');
    const root = await open(viewer, 'ann1');
    expect(shown(root, '#pf-best-title')).toBe('Best achievements');
    expect([...root.querySelectorAll('.ach-best li')].map((item) => item.textContent)).toEqual(['Ten wins', 'On a roll', 'First blood']);
    expect([...root.querySelectorAll<HTMLElement>('.ach-best .emblem')].map((picture) => picture.dataset.emblem)).toEqual(['sword', 'star', 'sword']);
    expect($(root, '#btn-pf-achievements')).toBeNull();
    server.put({ 'ach/ann1': null });
    expect(shown(await open(guest(server, 'me2'), 'ann1'), '#pf-best-title')).toBeNull();
  });

  it('online now, and where', async () => {
    seedAnn({ 'presence/ann1': { on: true, at: NOON - HOUR, n: 'Ann', st: 'match' } });
    const root = await open(guest(server, 'me1'), 'ann1');
    expect(shown(root, '#pf-seen')).toBe('Online now, in a match');
    expect($(root, '#pf-seen')!.classList.contains('is-online')).toBe(true);
  });

  it('the title during placement, a streak of losses, the best streak of one win; never seen online', async () => {
    seedAnn({ 'ratings/ann1': { ...RATING, r: 1200, g: 4, w: 1, l: 3, st: -2, bs: 1, best: 1216 }, 'presence/ann1': null });
    const root = await open(guest(server, 'me1'), 'ann1');
    expect([shown(root, '#pf-title'), stat(root, 'pf-rate')[1], stat(root, 'pf-streak')]).toEqual(['Provisional 4/10', '25%', ['Best streak', '1 win', 'Now: 2 losses in a row']]);
    expect(shown(root, '#pf-seen')).toBeNull();
  });

  it('a name is the player\'s text: no markup, no direction override, inside <bdi>; in the games too', async () => {
    seedAnn({
      'profiles/ann1': { n: `${HOSTILE}‮`, k: 'x', at: 1 },
      'history/ann1': { [MID(1)]: game(NOON - HOUR, { n: '‮evil​' }), [MID(2)]: game(NOON - 2 * HOUR, { n: '​​' }) },
    });
    const root = await open(guest(server, 'me1'), 'ann1');
    expect(shown(root, '#pf-name')).toBe(displayText(`${HOSTILE}‮`));
    expect([...root.querySelectorAll('.pf-opponent')].map((a) => a.textContent)).toEqual(['evil', '(empty)']);
    expect([...root.querySelectorAll('.pf-opponent')].every((a) => a.children.length === 1 && a.firstElementChild!.tagName === 'BDI')).toBe(true);
    expect(root.querySelector('img')).toBeNull();
    expect((window as unknown as { alerted?: boolean }).alerted).toBeUndefined();
  });

  it('a picture: the profile\'s, else the row\'s of the list, else the one of the uid; never anything that is not one', async () => {
    const seen = { on: false, at: NOON, n: 'Ann', st: 'lobby', i: 'e1' };
    const read = async (more: Record<string, unknown>) => {
      seedAnn(more);
      const page = guest(server, 'me1');
      return pictured(await open(page, 'ann1'));
    };
    expect(await read({ 'presence/ann1': seen })).toBe('c5');
    expect(await read({ 'presence/ann1': seen, 'profiles/ann1': { n: 'Ann', k: 'ann', at: 1 } })).toBe('e1');
    expect(await read({ 'profiles/ann1': { n: 'Ann', k: 'ann', at: 1, i: 'c5;background:url(x)' } })).toBe(pictureOf('ann1', null));
  });

  it('an opponent opens their profile, #/profile/<uid>; with a modifier key the browser opens it elsewhere', async () => {
    seedAnn();
    const page = guest(server, 'me1');
    const root = await open(page, 'ann1');
    const cat = $(root, 'tr[data-mid="-Nmatch0000000000002"] .pf-opponent') as HTMLAnchorElement;
    expect(cat.getAttribute('href')).toBe('#/profile/cat1');
    const plain = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
    cat.dispatchEvent(plain);
    expect(page.navigate).toHaveBeenCalledExactlyOnceWith({ name: 'profile', uid: 'cat1' });
    expect(plain.defaultPrevented).toBe(true);
    page.navigate.mockClear();
    for (const extra of [{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }]) {
      const click = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ...extra });
      cat.dispatchEvent(click);
      expect([extra, click.defaultPrevented]).toEqual([extra, false]);
    }
    expect(page.navigate).not.toHaveBeenCalled();
  });

  it("the header holds the friends' button on another player's profile, hidden while the viewer can't add friends", async () => {
    seedAnn();
    const root = await open(guest(server, 'me1'), 'ann1');
    const actions = $(root, '.pf-head #pf-actions')!;
    expect(actions.children).toHaveLength(1);
    const button = actions.querySelector<HTMLButtonElement>('button.friends-player-button')!;
    expect(button.dataset.uid).toBe('ann1');
    expect(button.hidden).toBe(true); // a guest can't add friends
  });

  it("no friends' button for a player without a username", async () => {
    seedAnn({ 'profiles/ann1': null });
    const root = await open(guest(server, 'me1'), 'ann1');
    expect($(root, '.pf-head #pf-actions')!.children).toHaveLength(0);
  });

  it('Back to Lobby', async () => {
    seedAnn();
    const page = guest(server, 'me1');
    await open(page, 'ann1');
    $(document, '#btn-profile-back')!.click();
    expect(page.navigate).toHaveBeenCalledExactlyOnceWith({ name: 'lobby' }, { replace: true });
  });
});

describe('every way a game can end has its sentence', () => {
  it.each(HISTORY_WHYS.flatMap((why) => [[why, true], [why, false]] as Array<[HistoryWhy, boolean]>))('%s, won %s', async (why, won) => {
    server.put({ 'profiles/ann1': { n: 'Ann', k: 'ann', at: 1 }, 'ratings/ann1': RATING, 'history/ann1': { [MID(1)]: game(NOON - HOUR, { why, w: won }) } });
    const root = await open(guest(server, 'me1'), 'ann1');
    expect(shown(root, '.pf-why')).toBe(reasonText(why, won));
    expect(shown(root, '.pf-result')).toBe(won ? 'Won' : 'Lost');
  });

  it('in words for the player whose profile it is', () => {
    expect(HISTORY_WHYS.map((why) => [why, reasonText(why, true), reasonText(why, false)])).toEqual([
      ['game', 'Played to the end', 'Played to the end'],
      ['concede', 'Opponent conceded', 'Conceded'],
      ['afk', 'Opponent stopped playing', 'Stopped playing'],
      ['time', 'Opponent ran out of time', 'Ran out of time'],
      ['abandon', 'Opponent left the match', 'Left the match'],
      ['noreveal', "Opponent didn't finish connecting", "Didn't finish connecting"],
      ['noancient', "Opponent didn't pick an Ancient in time", "Didn't pick an Ancient in time"],
      ['ruled', 'Decided by an admin', 'Decided by an admin'],
    ]);
  });
});

describe('times and numbers', () => {
  it('how long ago', () => {
    const at = NOON;
    expect([0, 59_999, MINUTE, 59 * MINUTE, HOUR, 23 * HOUR + 59 * MINUTE, DAY, 2 * DAY - 1, 2 * DAY, 29 * DAY].map((ago) => agoText(at, at + ago)))
      .toEqual(['just now', 'just now', '1 min ago', '59 min ago', '1 h ago', '23 h ago', '1 day ago', '1 day ago', '2 days ago', '29 days ago']);
    expect(agoText(at, at + 30 * DAY)).toBe(dateText(at));
    expect(agoText(at + MINUTE, at)).toBe('just now'); // a clock a little ahead
  });

  it('the change of a game', () => {
    expect([16, 1, 0, -1, -19].map(changeText)).toEqual(['+16', '+1', '0', '−1', '−19']);
  });

  it('a minute later the times say so, without a read and without drawing the games again', async () => {
    seedAnn();
    const page = guest(server, 'me1');
    const root = await open(page, 'ann1');
    const link = $(root, '.pf-opponent')!;
    const before = reads(page).length;
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(rows(root)[0]).toBe('Lost | Cat | Conceded | −14 | 1464 | 1 min ago');
    expect(shown(root, '#pf-seen')).toBe('Last seen 3 h ago');
    expect(reads(page)).toHaveLength(before);
    expect($(root, '.pf-opponent')).toBe(link); // focus on a link stays where it is
  });
});

describe('the own profile', () => {
  it('as the others see it, and the SP: the bonus still to be had today', async () => {
    const page = poster(server, 'me1', 'Fox');
    server.put({
      'ratings/me1': RATING,
      'history/me1': { [MID(1)]: game(NOON - HOUR) },
      'presence/me1': { on: true, at: NOON - HOUR, n: 'Fox', st: 'lobby' },
      'wallet/me1': { sp: 340, fw: TODAY - 1, m: MID(1) },
    });
    const root = await open(page, 'me1');
    expect([shown(root, '#pf-name'), shown(root, '#pf-seen')]).toEqual(['Fox', 'Online now, in the lobby']);
    expect(stat(root, 'pf-rating')).toEqual(['Rating', '1480', 'Best: 1502']);
    expect($(root, '#pf-skin')).toBeNull(); // on a page of its own there is no way to the maker
    $(root, '#btn-pf-account')!.click();
    expect(page.navigate).toHaveBeenCalledExactlyOnceWith({ name: 'account' });
    expect([shown(root, '#pf-sp-title'), shown(root, '#pf-sp-total'), shown(root, '#pf-sp-bonus'), shown(root, '#pf-sp-about')]).toEqual([
      'SP', '340 SP', 'First win today: +30 SP', 'Each ranked game gives 10 SP, and the first ranked win of the day 30 more.',
    ]);
  });

  it('the SP are those that are left, also right after a purchase', async () => {
    const page = poster(server, 'me1', 'Fox');
    server.put({ 'ratings/me1': RATING, 'wallet/me1': { sp: 340, fw: TODAY, m: MID(1) }, 'shop/me1': { bone: 200 } });
    const root = await open(page, 'me1');
    expect(shown(root, '#pf-sp-total')).toBe('140 SP');
    const before = reads(page).length;
    server.put({ 'shop/me1/ink': 120 });
    await settle();
    expect(shown(root, '#pf-sp-total')).toBe('20 SP');
    server.put({ 'wallet/me1': { sp: 380, fw: TODAY, m: MID(2) } }); // a ranked game, just now
    await settle();
    expect(shown(root, '#pf-sp-total')).toBe('60 SP');
    expect(reads(page)).toHaveLength(before);
  });

  it('a wallet that can\'t be read: no number, and nothing about the bonus', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const page = poster(server, 'me1', 'Fox');
    server.put({ 'ratings/me1': RATING });
    server.mayRead = (path) => !path.startsWith('wallet/');
    const root = await open(page, 'me1');
    expect([shown(root, '#pf-sp-total'), shown(root, '#pf-sp-bonus'), warn.mock.calls.length]).toEqual(['… SP', null, 1]);
  });

  it('the bonus collected: when it comes back; at that time it is there again by itself', async () => {
    const page = poster(server, 'me1', 'Fox');
    server.put({ 'ratings/me1': RATING, 'wallet/me1': { sp: 380, fw: TODAY, m: MID(1) } });
    const root = await open(page, 'me1');
    expect(shown(root, '#pf-sp-bonus')).toMatch(/^Bonus collected, back at .+/);
    const before = reads(page).length;
    await vi.advanceTimersByTimeAsync((TODAY + 1) * DAY - page.ctx.serverNow() + MINUTE);
    expect(shown(root, '#pf-sp-bonus')).toBe('First win today: +30 SP');
    expect(reads(page)).toHaveLength(before);
  });

  it('no ranked game yet: says what will be here; 0 SP', async () => {
    const page = poster(server, 'me1', 'Fox');
    const root = await open(page, 'me1');
    expect(shown(root, '#pf-no-games')).toBe(PROFILE_TEXT.noGamesOwn);
    expect(shown(root, '#pf-history')).toBeNull();
    expect([shown(root, '#pf-sp-total'), shown(root, '#pf-sp-bonus')]).toEqual(['0 SP', 'First win today: +30 SP']);
  });

  it('a guest: the way to an account, and nothing is read', async () => {
    const page = guest(server, 'me1');
    const root = await open(page, 'me1');
    expect(root.dataset.view).toBe('guest');
    expect([shown(root, '#pf-name'), shown(root, '#pf-nudge-text'), shown(root, '#btn-profile-account'), shown(root, '#btn-pf-account')])
      .toEqual(['Guest-1314', PROFILE_TEXT.guest, 'Create account or sign in', null]);
    expect(PROFILE_TEXT.guest).toBe("You're playing as a guest. Create an account to keep a rating, a title and your match history.");
    $(root, '#btn-profile-account')!.click();
    expect(page.navigate).toHaveBeenCalledExactlyOnceWith({ name: 'account' });
    expect(reads(page)).toEqual([]);
    for (const part of ['#pf-ranked', '#pf-sp', '#pf-history', '#pf-status']) expect([part, shown(root, part)]).toEqual([part, null]);
  });

  it('a guest whose sign-in was lost: sign in again', async () => {
    localStorage.setItem(ACCOUNT_MARK_KEY, '1');
    const root = await open(guest(server, 'me1'), 'me1');
    expect([shown(root, '#pf-nudge-text'), shown(root, '#btn-profile-account')])
      .toEqual(['You were signed out. Sign in again to see your rating, title and match history.', 'Sign in']);
  });

  it('an account without a username: the way to one', async () => {
    const page = new FakePage(server, 'me1', { email: 'me1@test.invalid', verified: true });
    const root = await open(page, 'me1');
    expect(root.dataset.view).toBe('username');
    expect([shown(root, '#pf-nudge-text'), shown(root, '#btn-profile-account')])
      .toEqual(['Your account has no username yet. Choose one to have a profile.', 'Choose a username']);
    // The username is claimed (in another tab, say): the profile is there.
    server.put({ 'usernames/fox': 'me1', 'profiles/me1': { n: 'Fox', k: 'fox', at: NOON } });
    await settle();
    expect([root.dataset.view, shown(root, '#pf-name'), shown(root, '#pf-nudge')]).toEqual(['shown', 'Fox', null]);
  });

  it('the picture: Change picture opens the choice, each press is saved and shown, Done closes it', async () => {
    const page = poster(server, 'me1', 'Fox');
    const root = await open(page, 'me1');
    expect([pictured(root), shown(root, '#pf-picker')]).toEqual([pictureOf('me1', null), null]);
    const button = $(root, '#btn-pf-picture')!;
    button.click();
    expect([button.textContent, button.getAttribute('aria-expanded'), $(root, '#pf-picker')!.hidden]).toEqual(['Done', 'true', false]);
    $(root, '[data-face-id="b"]')!.click();
    await settle();
    $(root, '[data-frame-id="2"]')!.click();
    await settle();
    expect([pictured(root), server.value('profiles/me1/i')]).toEqual(['b2', 'b2']);
    button.click();
    expect([button.textContent, $(root, '#pf-picker')!.hidden]).toEqual(['Change picture', true]);
  });

  it('a guest chooses a picture too: it stays on the device until there is an account', async () => {
    const root = await open(guest(server, 'me1'), 'me1');
    $(root, '#btn-pf-picture')!.click();
    $(root, '[data-face-id="d"]')!.click();
    await settle();
    expect(pictured(root)![0]).toBe('d');
    expect(localStorage.getItem(GUEST_PICTURE_STORAGE_KEY)).toBe(pictured(root));
    expect(server.value('profiles/me1')).toBeNull();
  });
});

describe('when there is nothing to show', () => {
  it('another player with no ranked game yet', async () => {
    server.put({ 'profiles/ann1': { n: 'Ann', k: 'ann', at: 1 }, 'ratings/ann1': { ...RATING, g: 0, w: 0, l: 0, st: 0, bs: 0 } });
    const root = await open(guest(server, 'me1'), 'ann1');
    expect([shown(root, '#pf-name'), shown(root, '#pf-no-games'), shown(root, '#pf-history'), shown(root, '#pf-rating')]).toEqual(['Ann', 'No ranked games yet.', null, null]);
    expect(shown(root, '#pf-scope')).not.toBeNull();
  });

  it('a player that doesn\'t exist (or plays as a guest)', async () => {
    const root = await open(guest(server, 'me1'), 'zed9');
    expect(root.dataset.view).toBe('missing');
    expect([shown(root, '#pf-status'), shown(root, '#pf-name')]).toEqual(["There's no profile here. Guests don't have one, and the link may be wrong.", 'Profile']);
    for (const part of ['.pf-face', '#pf-ranked', '#pf-sp', '#pf-history', '#pf-nudge', '#btn-profile-retry']) expect([part, shown(root, part)]).toEqual([part, null]);
  });

  it('a username an admin removed: a neutral name, and the games are still there', async () => {
    seedAnn({ 'profiles/ann1': null });
    const root = await open(guest(server, 'me1'), 'ann1');
    expect([shown(root, '#pf-name'), shown(root, '#pf-since')]).toEqual(['No username', null]);
    expect($(root, '#pf-name')!.classList.contains('is-unnamed')).toBe(true);
    expect(rows(root)).toHaveLength(2);
  });

  it('ranked games on the row, but no game on record', async () => {
    seedAnn({ 'history/ann1': null });
    const root = await open(guest(server, 'me1'), 'ann1');
    expect([shown(root, '#pf-history-title'), shown(root, '#pf-history .pf-empty'), $(root, '#pf-games')]).toEqual(['Last ranked games', 'No games on record.', null]);
  });

  it('offline: says so, reads nothing, and loads once the connection is back', async () => {
    seedAnn();
    const page = guest(server, 'me1');
    page.setConnected(false);
    const root = await open(page, 'ann1');
    expect([root.dataset.view, shown(root, '#pf-status')]).toEqual(['offline', 'No connection. The profile loads as soon as it is back.']);
    expect(reads(page)).toEqual([]);
    page.setConnected(true);
    await settle();
    expect([root.dataset.view, shown(root, '#pf-name')]).toEqual(['shown', 'Ann']);
  });

  it('the connection goes while it loads: says so, and shows the profile once the answers are in', async () => {
    seedAnn();
    const page = guest(server, 'me1');
    const screen = new ProfileScreen({ ...page.ctx, mm: new FakeMatchmaker() }, 'ann1');
    screens.push({ screen, page });
    const root = card(screen);
    expect(root.dataset.view).toBe('loading');
    page.setConnected(false);
    expect([root.dataset.view, shown(root, '#pf-status')]).toEqual(['offline', PROFILE_TEXT.offline]);
    page.setConnected(true);
    await settle();
    expect([root.dataset.view, shown(root, '#pf-name'), reads(page).length]).toEqual(['shown', 'Ann', 4]);
  });

  it('a read that fails: says so, with Try again', async () => {
    seedAnn();
    const page = guest(server, 'me1');
    page.failReads.set('presence/ann1', new Error('Permission denied'));
    const root = await open(page, 'ann1');
    expect([root.dataset.view, shown(root, '#pf-status'), shown(root, '#btn-profile-retry')])
      .toEqual(['failed', "The profile couldn't be loaded. Check your connection and try again.", 'Try again']);
    $(root, '#btn-profile-retry')!.click();
    await settle();
    expect([root.dataset.view, shown(root, '#pf-name'), shown(root, '#btn-profile-retry')]).toEqual(['shown', 'Ann', null]);
  });

  it('while it loads', async () => {
    seedAnn();
    const page = guest(server, 'me1');
    const screen = new ProfileScreen({ ...page.ctx, mm: new FakeMatchmaker() }, 'ann1');
    screens.push({ screen, page });
    const root = card(screen);
    expect([root.dataset.view, shown(root, '#pf-status'), shown(root, '#pf-name')]).toEqual(['loading', 'Loading the profile…', 'Profile']);
    await settle();
    expect(root.dataset.view).toBe('shown');
  });
});

describe('reads', () => {
  it('a profile opened again within the minute is not read again; after it, it is', async () => {
    seedAnn();
    const page = guest(server, 'me1');
    await open(page, 'ann1');
    expect(reads(page)).toHaveLength(4);
    screens.shift()!.screen.destroy();
    const again = await open(page, 'ann1');
    expect([again.dataset.view, reads(page).length]).toEqual(['shown', 4]);
    await vi.advanceTimersByTimeAsync(PROFILE_KEEP_MS);
    await open(page, 'ann1');
    expect(reads(page)).toHaveLength(8);
  });

  it('nothing listens, and after destroy() nothing happens any more', async () => {
    seedAnn();
    const page = guest(server, 'me1');
    const root = await open(page, 'ann1');
    // The profile never follows the player it shows. The one listener is the page's own account
    // (profiles/me1), held here by the friends' button; in the app account.ts follows it anyway.
    expect(page.log.filter((entry) => /^listen (profiles|ratings|history|presence|wallet)\//.test(entry))).toEqual(['listen profiles/me1']);
    screens[0].screen.destroy();
    page.setConnected(false);
    page.setConnected(true);
    server.put({ 'config/titles': { a: { min: 0, name: 'Seedling' } } });
    await vi.advanceTimersByTimeAsync(PROFILE_KEEP_MS + MINUTE);
    expect([reads(page).length, shown(root, '#pf-title'), rows(root)[0]]).toEqual([4, 'Expert', 'Lost | Cat | Conceded | −14 | 1464 | just now']);
  });
});
