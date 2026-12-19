// @vitest-environment happy-dom
// The player's own card as a tab of the real lobby (screens/lobby/ProfilePanel.ts), on the fake
// database of chat-fakes.ts: what opens it, and when it reads. What the card says: profile.test.ts.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { accountOf } from '../../src/net/account';
import { PROFILE_KEEP_MS } from '../../src/net/profileData';
import { LobbyScreen } from '../../src/screens/LobbyScreen';
import * as panelItems from '../../src/screens/lobby/panel-items';
import { profilePanel } from '../../src/screens/lobby/ProfilePanel';
import { productionConfig } from '../../tools/config/lib/config.mjs';
import { FakeServer, poster, settle } from '../net/chat-fakes';
import { FakeMatchmaker, fakeOnline } from './lobby-fakes';

const RATING = { r: 1216, g: 29, w: 17, l: 12, st: 3, bs: 5, best: 1241, dd: 0, dn: 0, at: 1 };
const $ = (selector: string) => document.querySelector<HTMLElement>(selector);
let server: FakeServer;
let close: () => void = () => {};

async function lobby() {
  const page = poster(server, 'me1', 'Fox');
  server.put({ 'ratings/me1': RATING });
  const screen = new LobbyScreen(page.ctx, new FakeMatchmaker(), { subscribeOnline: fakeOnline().subscribe, panels: [profilePanel], account: accountOf(page.ctx) });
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
