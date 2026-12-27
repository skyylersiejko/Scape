// @vitest-environment happy-dom
// Achievements in the real lobby (screens/lobby/AchievementsPanel.ts): the tab and the box on Play, on
// the fake database of chat-fakes.ts with the real account, record and rows. Which achievements there
// are and how progress is counted: test/ui/achievements.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ACCOUNT_MARK_KEY, accountOf } from '../../src/net/account';
import { SETTLE_MS, accountAchievementsOf } from '../../src/net/achievementRows';
import { achievementsOfPage } from '../../src/net/achievements';
import { ACHIEVEMENT_IDS, REPORTED_ACHIEVEMENTS } from '../../src/net/contract';
import { LobbyScreen } from '../../src/screens/LobbyScreen';
import { achievementsPanel, nextAchievementTile } from '../../src/screens/lobby/AchievementsPanel';
import * as panelItems from '../../src/screens/lobby/panel-items';
import { dateText } from '../../src/ui/ProfileCard';
import { productionConfig } from '../../tools/config/lib/config.mjs';
import { FakeServer, guest, poster, settle, type FakePage } from '../net/chat-fakes';
import { FakeMatchmaker, fakeOnline } from './lobby-fakes';

const NOON = Date.UTC(2026, 11, 19, 12);
const DAY = 86_400_000;
const RATING = { r: 1250, g: 4, w: 3, l: 1, st: 2, bs: 2, best: 1260, dd: 0, dn: 0, at: 1 };
const $ = (selector: string) => document.querySelector<HTMLElement>(selector);
let server: FakeServer;
let close: () => void = () => {};

async function lobby(page: FakePage): Promise<FakePage> {
  const screen = new LobbyScreen(page.ctx, new FakeMatchmaker(), {
    subscribeOnline: fakeOnline().subscribe, panels: [achievementsPanel, nextAchievementTile], account: accountOf(page.ctx),
  });
  document.body.replaceChildren(screen.getElement());
  const closed = () => {
    screen.destroy();
    accountAchievementsOf(page.ctx).stop();
    accountOf(page.ctx).stop();
    close = () => {};
  };
  close = closed;
  await settle();
  return page;
}
const openTab = () => $('#lobby-tab-achievements')!.click();
/** What a badge says under the name and what to do for it: how far the player is, and what it opens. */
const lines = (badge: HTMLElement) => [...badge.querySelectorAll('.ach-text > p')].slice(1).map((line) => line.textContent);
/** The tab's badges that are on screen: "name | how far the player is". */
const badges = () => [...document.querySelectorAll<HTMLElement>('.ach-badge')].filter((badge) => !badge.closest('[hidden]'))
  .map((badge) => `${badge.querySelector('.ach-name')!.textContent} | ${lines(badge)[0]}`);
/** The box on Play: heading, line, and how far its bar is. */
const tile = () => [$('.lobby-tile-title')?.textContent, $('.lobby-tile-note')?.textContent, $('#btn-next-achievement .meter i')?.style.width];

beforeEach(() => {
  vi.useFakeTimers({ now: NOON });
  localStorage.clear();
  vi.spyOn(console, 'error');
  vi.spyOn(console, 'warn');
  server = new FakeServer();
  server.put({ config: productionConfig() });
});
afterEach(() => {
  close();
  document.body.replaceChildren();
  expect(console.error).not.toHaveBeenCalled(); // a panel that fails is taken down with an error
  expect(console.warn).not.toHaveBeenCalled();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it('both are among the lobby\'s panels', () => {
  expect(Object.values(panelItems)).toEqual(expect.arrayContaining([achievementsPanel, nextAchievementTile]));
});

describe('the tab', () => {
  it('an account: what is unlocked and since when, and how far the others are', async () => {
    server.put({
      'ratings/me1': RATING,
      'ach/me1': { first: NOON - 9 * DAY, win1: NOON - 8 * DAY, willow: NOON - 10 * DAY, misty_isle: NOON - DAY, days: { n: 2, d: 5 } },
    });
    await lobby(poster(server, 'me1', 'Fox'));
    achievementsOfPage().dealt(12);
    openTab();
    expect($('#ach-sum')!.textContent).toBe('3 of 24 unlocked');
    expect($('.ach-bar i')!.style.width).toBe('12.5%');
    expect(badges()).toEqual([
      `First steps | Unlocked ${dateText(NOON - 9 * DAY)}`, `First blood | Unlocked ${dateText(NOON - 8 * DAY)}`, 'Ten wins | 3 of 10', 'On a roll | 2 of 3',
      'Settled | 4 of 10', 'Unstoppable | 2 of 5', 'Cup player | 0 of 6', 'Cup silver | 0 of 12', 'Five roads | 1 of 5', 'Night shift | 2 of 7', 'Giant slayer | Locked', 'Imagination | Locked',
      'Expert | 1250 of 1400', 'Master | 1250 of 1600', 'Fifty wins | 3 of 50', 'Cup gold | 0 of 20', 'Champion | Locked',
      `Willow bows | Unlocked ${dateText(NOON - 10 * DAY)}`, 'Ritualist | Locked', 'From above | Locked', 'Multiplied | 12 of 20',
      "Willow's teacher | 0 of 25", 'By a thread | Locked', 'Untouched | Locked',
    ]);
    const steps = $('[data-achievement="first"]')!;
    expect([steps.classList.contains('is-locked'), $('[data-achievement="giant"]')!.classList.contains('is-locked'), steps.querySelector<HTMLElement>('.emblem')!.dataset.emblem]).toEqual([false, true, 'leaf']);
    expect($('.ach-guest')!.hidden).toBe(true);
    expect($('#ach-any + p')!.textContent).toBe("Reported by your own game: the server can't check these.");
  });

  it('each says which part of a card back it opens, locked or not; some open none', async () => {
    server.put({ 'ach/me1': { first: NOON - DAY } });
    await lobby(poster(server, 'me1', 'Fox'));
    openTab();
    const said = (id: string) => lines($(`[data-achievement="${id}"]`)!);
    expect([said('first'), said('run5'), said('giant'), said('roads'), said('win1')])
      .toEqual([[`Unlocked ${dateText(NOON - DAY)}`, 'Emblem: Leaf'], ['0 of 5', 'Pattern: Zigzag'], ['Locked', 'Emblem: Flame'], ['0 of 5', 'Emblem: Eye'], ['Locked']]);
  });

  it('what is locked is grey, what is unlocked has its colors and no bar', async () => {
    server.put({ 'ratings/me1': RATING, 'ach/me1': { first: 5, win1: 6, win10: 7 } });
    await lobby(poster(server, 'me1', 'Fox'));
    openTab();
    const painted = new Set<string>();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ fillRect() {}, set fillStyle(color: string) { painted.add(color); } } as never);
    achievementsOfPage().unlock('ritual');
    const has = (...colors: string[]) => colors.map((color) => painted.has(color));
    expect(has('#68e246', '#ff7a4d', '#75619c')).toEqual([true, true, true]); // the leaf, the mushroom, the grey
    expect(has('#6b4a27', '#1f8f86', '#2f77b5')).toEqual([false, false, false]); // the tree's trunk, the wing, the drop
    expect([$('[data-achievement="win10"] .meter'), $('[data-achievement="win50"] .meter')?.tagName]).toEqual([null, 'SPAN']);
    await settle(SETTLE_MS * 2);
  });

  it('follows the settings and the account', async () => {
    const page = await lobby(guest(server, 'me1'));
    openTab();
    expect([badges()[4], $('.ach-guest')!.hidden]).toEqual(['Settled | 0 of 10', false]);
    server.put({ 'config/elo/place': 8 });
    await settle();
    expect(badges()[4]).toBe('Settled | 0 of 8');
    const made = accountOf(page.ctx).create({ email: 'me1@test.invalid', password: 'a good one', username: 'Fox' });
    await settle(2_000);
    await made;
    expect($('.ach-guest')!.hidden).toBe(true);
  });

  it('once the lobby is closed it hears of nothing any more', async () => {
    await lobby(poster(server, 'me1', 'Fox'));
    openTab();
    const sum = $('#ach-sum')!;
    close();
    achievementsOfPage().unlock('ritual');
    expect(sum.textContent).toBe('0 of 24 unlocked');
  });

  it('all of them, the unlocked or the locked ones; a group without any is not shown', async () => {
    server.put({ 'ach/me1': { first: 5, win1: 6 } });
    await lobby(poster(server, 'me1', 'Fox'));
    openTab();
    const pressed = () => [...document.querySelectorAll('.lobby-chip')].map((chip) => chip.getAttribute('aria-pressed')).join(' ');
    const groups = () => [...document.querySelectorAll<HTMLElement>('.ach-part')].map((part) => !part.hidden);
    expect([pressed(), badges().length, groups()]).toEqual(['true false false', 24, [true, true]]);
    $('#btn-ach-unlocked')!.click();
    expect([pressed(), badges().length, groups(), $('#ach-none')!.textContent]).toEqual(['false true false', 2, [true, false], '']);
    achievementsOfPage().unlock('ritual'); // it stays with what was chosen
    expect([badges().length, groups()]).toEqual([3, [true, true]]);
    $('#btn-ach-locked')!.click();
    expect([pressed(), badges().length]).toEqual(['false false true', 21]);
    for (const id of ACHIEVEMENT_IDS) achievementsOfPage().unlock(id);
    expect([badges().length, groups(), $('#ach-none')!.textContent]).toEqual([0, [false, false], 'Nothing left to unlock.']);
    $('#btn-ach-all')!.click();
    expect([badges().length, $('#ach-none')!.textContent]).toEqual([24, '']);
    await settle(SETTLE_MS * 2);
  });

  it('a guest: what the device has, and the way to an account', async () => {
    const page = await lobby(guest(server, 'me1'));
    openTab();
    $('#btn-ach-unlocked')!.click();
    expect([$('#ach-sum')!.textContent, badges(), $('#ach-none')!.textContent]).toEqual(['0 of 24 unlocked', [], 'Nothing unlocked yet.']);
    achievementsOfPage().beatWillow();
    expect([$('#ach-sum')!.textContent, badges()]).toEqual(['1 of 24 unlocked', [`Willow bows | Unlocked ${dateText(NOON)}`]]);
    $('#btn-ach-all')!.click();
    expect([$('.ach-guest')!.hidden, $('#btn-ach-account')!.textContent]).toEqual([false, 'Create account or sign in']);
    $('#btn-ach-account')!.click();
    expect(page.navigate).toHaveBeenCalledWith({ name: 'account' });
  });

  it('a guest whose account was signed out is asked to sign in', async () => {
    localStorage.setItem(ACCOUNT_MARK_KEY, '1');
    await lobby(guest(server, 'me1'));
    openTab();
    expect($('#btn-ach-account')!.textContent).toBe('Sign in');
  });

  it('is drawn while it is on screen, and again once it is after a change', async () => {
    await lobby(poster(server, 'me1', 'Fox'));
    expect(badges()).toEqual([]);
    openTab();
    const first = $('.ach-badge');
    server.put({ 'ratings/me1': RATING });
    await settle();
    expect($('.ach-badge')).not.toBe(first);
    $('#lobby-tab-play')!.click();
    const left = $('.ach-badge');
    achievementsOfPage().unlock('ritual');
    expect([$('.ach-badge') === left, $('#ach-sum')!.textContent]).toEqual([true, '0 of 24 unlocked']);
    openTab();
    expect([$('.ach-badge') === left, $('#ach-sum')!.textContent]).toEqual([false, '1 of 24 unlocked']);
    const now = $('.ach-badge');
    $('#lobby-tab-play')!.click();
    openTab();
    expect($('.ach-badge')).toBe(now);
    await settle(SETTLE_MS * 2);
  });
});

describe('the box on Play', () => {
  it('says what comes next, and opens the tab with the keyboard on it', async () => {
    server.put({ 'ratings/me1': RATING, 'ach/me1': { first: 5, win1: 6 } });
    await lobby(poster(server, 'me1', 'Fox'));
    expect(tile()).toEqual(['On a roll: 2 of 3', 'Your next achievement', '66.7%']);
    $('#btn-next-achievement')!.click();
    expect([$('#lobby-tab-achievements')!.getAttribute('aria-selected'), document.activeElement?.id]).toEqual(['true', 'lobby-tab-achievements']);
  });

  it('for what can\'t be counted it says how', async () => {
    await lobby(guest(server, 'me1'));
    expect(tile()).toEqual(['First steps', 'Your next achievement: Finish your first online game.', undefined]);
    achievementsOfPage().unlock('first');
    expect(tile()[0]).toBe('Willow bows');
  });

  it('is gone once there is nothing left that the player can unlock', async () => {
    await lobby(guest(server, 'me1'));
    for (const id of REPORTED_ACHIEVEMENTS) achievementsOfPage().unlock(id);
    expect($('#btn-next-achievement')!.hidden).toBe(false);
    achievementsOfPage().unlock('first');
    expect($('#btn-next-achievement')!.hidden).toBe(true);
  });
});
