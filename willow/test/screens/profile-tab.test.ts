// @vitest-environment happy-dom
// The player's own card as a tab of the real lobby (screens/lobby/ProfilePanel.ts), on the fake
// database of chat-fakes.ts: what opens it, and when it reads. What the card says: profile.test.ts.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { accountOf } from '../../src/net/account';
import { achievementsOfPage } from '../../src/net/achievements';
import { PROFILE_KEEP_MS } from '../../src/net/profileData';
import { NO_SKIN, keepSkin } from '../../src/net/skins';
import { LobbyScreen } from '../../src/screens/LobbyScreen';
import * as panelItems from '../../src/screens/lobby/panel-items';
import type { LobbyPanel } from '../../src/screens/lobby/panels';
import { profilePanel } from '../../src/screens/lobby/ProfilePanel';
import { productionConfig } from '../../tools/config/lib/config.mjs';
import { FakePage, FakeServer, guest, poster, settle } from '../net/chat-fakes';
import { FakeMatchmaker, fakeOnline } from './lobby-fakes';

const RATING = { r: 1216, g: 29, w: 17, l: 12, st: 3, bs: 5, best: 1241, dd: 0, dn: 0, at: 1 };
const $ = (selector: string) => document.querySelector<HTMLElement>(selector);
let server: FakeServer;
let close: () => void = () => {};

const lobby = (...more: LobbyPanel[]) => lobbyOf(poster(server, 'me1', 'Fox'), ...more);
async function lobbyOf(page: FakePage, ...more: LobbyPanel[]) {
  server.put({ 'ratings/me1': RATING });
  const screen = new LobbyScreen(page.ctx, new FakeMatchmaker(), { subscribeOnline: fakeOnline().subscribe, panels: [profilePanel, ...more], account: accountOf(page.ctx) });
  document.body.replaceChildren(screen.getElement());
  close = () => {
    screen.destroy();
    accountOf(page.ctx).stop();
  };
  await settle();
  return { page, reads: () => page.log.filter((entry) => entry.startsWith('get ratings/me1')).length };
}
const rating = () => $('#pf-rating dd')?.textContent;

beforeEach(() => {
  vi.useFakeTimers({ now: Date.UTC(2026, 11, 19, 12) });
  localStorage.clear();
  keepSkin(NO_SKIN);
  vi.spyOn(console, 'error');
  server = new FakeServer();
  server.put({ config: productionConfig() });
});
afterEach(() => {
  close();
  document.body.replaceChildren();
  expect(console.error).not.toHaveBeenCalled(); // an item that fails is taken down with an error
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it('is among the lobby\'s panels, and reads nothing before it is opened', async () => {
  expect(Object.values(panelItems)).toContain(profilePanel);
  const { reads } = await lobby();
  expect([$('#lobby-tab-profile')!.hidden, $('#profile-card'), reads()]).toEqual([false, null, 0]);
});

it('the name in the bar opens it, and so does its tab: no other page', async () => {
  const { page } = await lobby();
  $('#btn-lobby-me')!.click();
  await settle();
  expect([$('#lobby-tab-profile')!.getAttribute('aria-selected'), $('#profile-card')!.dataset.view, $('#pf-name')!.textContent, $('#pf-name')!.tagName, rating()])
    .toEqual(['true', 'shown', 'Fox', 'H2', '1216']);
  $('#lobby-tab-play')!.click();
  expect($('#lobby-section-profile')!.classList.contains('lobby-off')).toBe(true);
  $('#lobby-tab-profile')!.click();
  expect($('#lobby-section-profile')!.classList.contains('lobby-off')).toBe(false);
  expect(page.navigate).not.toHaveBeenCalled();
});

it('opened again it shows what it had, and reads it anew once that is older than a minute', async () => {
  const { reads } = await lobby();
  const reopen = () => {
    $('#lobby-tab-play')!.click();
    $('#lobby-tab-profile')!.click();
  };
  reopen();
  await settle();
  server.put({ 'ratings/me1': { ...RATING, r: 1230 } });
  reopen();
  await settle();
  expect([rating(), reads()]).toEqual(['1216', 1]);
  await vi.advanceTimersByTimeAsync(PROFILE_KEEP_MS);
  expect(reads()).toBe(1); // on screen it stays as it is
  reopen();
  expect(rating()).toBe('1216'); // until the answer is in
  await settle();
  expect([rating(), reads()]).toEqual(['1230', 2]);
});

it('the own best achievements follow the page\'s record; the button opens their tab', async () => {
  await lobby(filler('achievements'));
  $('#btn-lobby-me')!.click();
  await settle();
  const best = () => [$('#pf-best .pf-dim:not([hidden])')?.textContent, ...[...document.querySelectorAll('.ach-best li')].map((item) => item.textContent)];
  expect([$('#pf-best')!.hidden, best()]).toEqual([false, ['Nothing unlocked yet.']]);
  const button = $('#btn-pf-achievements')!;
  button.focus();
  for (const id of ['willow', 'ritual', 'giant', 'teacher'] as const) achievementsOfPage().unlock(id);
  expect(best()).toEqual([undefined, "Willow's teacher", 'Giant slayer', 'Ritualist']);
  expect(document.activeElement).toBe(button);
  button.click();
  expect($('#lobby-tab-achievements')!.getAttribute('aria-selected')).toBe('true');
  expect(document.activeElement).toBe($('#lobby-tab-achievements'));
});

/** A panel of another tab, so that the lobby has it. */
const filler = (place: 'achievements' | 'skins'): LobbyPanel => ({ id: 'test', place, order: 1, mount: () => ({ el: document.createElement('p'), dispose() {} }) });
const cardBack = () => [$('#btn-pf-skin .skin')!.dataset.skin, $('#btn-pf-skin .lobby-tile-title')!.textContent, $('#btn-pf-skin .lobby-tile-note')!.textContent];

it('the own card back, as it is now; a click opens the maker', async () => {
  await lobby(filler('skins'));
  $('#btn-lobby-me')!.click();
  expect($('#pf-skin')!.hidden).toBe(true); // nothing is, until the answer is in
  await settle();
  expect([$('#pf-skin')!.hidden, $('#pf-skin-title')!.textContent, cardBack()]).toEqual([false, 'My card back', ['', 'Original', 'This is what your opponents see. Click to change it.']]);
  server.put({ 'profiles/me1/s': '605f5' });
  await settle();
  expect(cardBack()).toEqual(['605f5', 'Zigzag and Wing', 'This is what your opponents see. Click to change it.']);
  $('#btn-pf-skin')!.click();
  expect([$('#lobby-tab-skins')!.getAttribute('aria-selected'), document.activeElement?.id]).toEqual(['true', 'lobby-tab-skins']);
});

it('an account without a username has one too, which nobody else sees before it has one', async () => {
  keepSkin({ of: null, skin: '3cbe6' }); // made as a guest
  await lobbyOf(new FakePage(server, 'me1', { email: 'me1@test.invalid', verified: true }), filler('skins'));
  $('#btn-lobby-me')!.click();
  await settle();
  expect([$('#profile-card')!.dataset.view, $('#pf-skin')!.hidden, cardBack()]).toEqual(['username', false, ['3cbe6', 'Dots and Star', 'Opponents see the original until you have a username. Click to change it.']]);
});

it('a guest has one too; with a part that was unlocked, only they see it', async () => {
  const { page } = await lobbyOf(guest(server, 'me1'), filler('skins'));
  $('#btn-lobby-me')!.click();
  await settle();
  await accountOf(page.ctx).setSkin('2cbe6');
  expect([$('#pf-skin')!.hidden, $('#pf-best')!.hidden, $('#pf-sp')!.hidden, cardBack()]).toEqual([false, true, true, ['2cbe6', 'Checks and Star', 'This is what your opponents see. Click to change it.']]);
  await accountOf(page.ctx).setSkin('3cbe6');
  expect(cardBack()[2]).toBe('Opponents see the original until you have an account. Click to change it.');
});

it('a picture chosen there is in the bar at once', async () => {
  await lobby();
  $('#btn-lobby-me')!.click();
  await settle();
  $('#btn-pf-picture')!.click();
  $('[data-face-id="e"]')!.click();
  await settle();
  const code = $('.pf-face .picture')!.dataset.picture!;
  expect([code[0], $('#btn-lobby-me .picture')!.dataset.picture]).toEqual(['e', code]);
});

it('the own card of an account has "Only friends can write to me"; a guest\'s has none', async () => {
  await lobby();
  $('#lobby-tab-profile')!.click();
  await settle(1_000);
  const box = $('#pf-only-friends') as HTMLInputElement;
  expect([$('#pf-only-friends-line')!.hidden, $('#pf-only-friends-line')!.textContent, box.checked]).toEqual([false, ' Only friends can write to me', false]);
  box.click();
  await settle(1_000);
  expect([server.value('prefs/me1'), box.checked, $('#friends-notice')?.textContent]).toEqual([{ frOff: false, onlyFriends: true }, true, 'Only your friends can write to you now']);
  close();
  await lobbyOf(guest(server, 'g1'));
  $('#lobby-tab-profile')!.click();
  await settle(1_000);
  expect($('#pf-only-friends-line')?.hidden ?? true).toBe(true);
});
