// @vitest-environment happy-dom
// Premium on the player's side, in the real lobby on the fake database of chat-fakes.ts: the Premium tab
// (screens/lobby/PremiumPanel.ts) with what premium gives, how to get it and the player's own state, and the
// crown on the player's own profile card (ui/ProfileCard.ts). Who may give it: test/rules/social-modlog.test.ts.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { accountOf } from '../../src/net/account';
import { SANCTION_FOREVER, premiumPath } from '../../src/net/social-contract';
import { LobbyScreen } from '../../src/screens/LobbyScreen';
import * as panelItems from '../../src/screens/lobby/panel-items';
import type { LobbyPanel } from '../../src/screens/lobby/panels';
import { premiumPanel } from '../../src/screens/lobby/PremiumPanel';
import { profilePanel } from '../../src/screens/lobby/ProfilePanel';
import { PREMIUM_TEXT } from '../../src/ui/premium';
import { productionConfig } from '../../tools/config/lib/config.mjs';
import { FakeServer, poster, premium, settle, type FakePage } from '../net/chat-fakes';
import { FakeMatchmaker, fakeOnline } from './lobby-fakes';

const HOUR = 3_600_000;
const $ = (selector: string) => document.querySelector<HTMLElement>(selector);
let server: FakeServer;
let close: () => void = () => {};

/** Ann's lobby with these panels. */
async function lobby(...panels: LobbyPanel[]): Promise<FakePage> {
  const page = poster(server, 'ann', 'Ann');
  const screen = new LobbyScreen(page.ctx, new FakeMatchmaker(), { subscribeOnline: fakeOnline().subscribe, panels, account: accountOf(page.ctx) });
  document.body.replaceChildren(screen.getElement());
  close = () => {
    screen.destroy();
    accountOf(page.ctx).stop();
  };
  await settle();
  return page;
}
const state = () => $('#lobby-premium-info-state')?.textContent ?? null;
const crown = () => ($('#pf-premium') && !$('#pf-premium')!.hidden ? $('#pf-premium')!.textContent : null);

beforeEach(() => {
  vi.useFakeTimers({ now: Date.UTC(2026, 11, 20, 12) });
  localStorage.clear();
  vi.spyOn(console, 'error');
  server = new FakeServer();
  server.put({ config: productionConfig() });
});
afterEach(() => {
  close();
  document.body.replaceChildren();
  expect(console.error).not.toHaveBeenCalled();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it('is among the lobby\'s panels, in a tab of its own, and reads nothing before it is opened', async () => {
  expect(Object.values(panelItems)).toContain(premiumPanel);
  const page = await lobby(premiumPanel);
  expect([$('#lobby-tab-premium')!.textContent, page.listening(premiumPath('ann'))]).toEqual(['Premium', 0]);
  $('#lobby-tab-premium')!.click();
  await settle();
  expect(page.listening(premiumPath('ann'))).toBe(1);
  expect([$('#lobby-premium-heading')!.textContent, state(), $('#lobby-premium .premium-gives')!.textContent, $('#lobby-premium .premium-how')!.textContent])
    .toEqual([` ${PREMIUM_TEXT.title}`, PREMIUM_TEXT.none, ` ${PREMIUM_TEXT.gives}`, ` ${PREMIUM_TEXT.how}`]);
  expect(page.navigate).not.toHaveBeenCalled();
});

it('a gift shows at once with its end, or for good; one that ends says so then, with nothing written', async () => {
  await lobby(premiumPanel);
  $('#lobby-tab-premium')!.click();
  await settle();
  premium(server, 'ann', SANCTION_FOREVER);
  await settle();
  expect(state()).toBe(' You have premium for good.'); // after the crown, whose word is its picture's
  const end = server.now() + 2 * HOUR;
  premium(server, 'ann', end);
  await settle();
  expect(state()).toMatch(/^ You have premium until .+\.$/);
  await vi.advanceTimersByTimeAsync(2 * HOUR + 5_000);
  expect(state()).toBe(PREMIUM_TEXT.none);
});

it('the own profile card wears the crown while premium runs; another player\'s card has none to show', async () => {
  await lobby(profilePanel);
  $('#lobby-tab-profile')!.click();
  await settle();
  expect(crown()).toBeNull();
  premium(server, 'ann', server.now() + HOUR);
  await settle();
  expect(crown()).toBe('Premium');
  await vi.advanceTimersByTimeAsync(HOUR + 60_000); // the card's ticker asks again
  expect(crown()).toBeNull();
});
