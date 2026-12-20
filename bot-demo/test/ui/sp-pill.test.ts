// @vitest-environment happy-dom
// SP in the lobby (ui/SpPill.ts), with the real account.ts, shop.ts and config.ts on the fake database
// of chat-fakes.ts: accounts only, "340 SP" in the bar, and on the Play tab the first-win bonus and
// when it comes back, both from the page's one listener on the wallet.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { accountOf } from '../../src/net/account';
import { DAY_MS, utcDay } from '../../src/net/contract';
import { timeText } from '../../src/net/rate';
import type { MountedItem } from '../../src/screens/match/chrome';
import * as panelItems from '../../src/screens/lobby/panel-items';
import { accountPanel } from '../../src/screens/lobby/AccountPanel';
import { bonusOf, bonusText, firstWinTile, spPill } from '../../src/ui/SpPill';
import { productionConfig } from '../../tools/config/lib/config.mjs';
import { FakeServer, guest, poster, settle, type FakePage } from '../net/chat-fakes';
import { FakeMatchmaker } from '../screens/lobby-fakes';

const NOON = Date.UTC(2026, 11, 17, 12, 0);
const TODAY = utcDay(NOON);
const MID = '-Nmatch0000000000001';

let server: FakeServer;
let mounted: Array<() => void> = [];
const zone = process.env.TZ;

/** Both parts of `page`'s player, mounted and on the page, as the lobby does it. */
async function pill(page: FakePage): Promise<{ root: HTMLElement; update(): void; dispose(): void }> {
  const items: MountedItem[] = [spPill, firstWinTile].map((panel) => panel.mount({ ...page.ctx, mm: new FakeMatchmaker(), online: null, readsOnline: false, visible: true, openTab: () => {} }));
  document.body.replaceChildren(...items.map((item) => item.el!));
  const update = () => { for (const item of items) item.update?.(); };
  const dispose = () => { for (const item of items) item.dispose(); };
  update();
  mounted.push(() => {
    dispose();
    accountOf(page.ctx).stop();
  });
  await settle();
  return { root: document.body, update, dispose };
}
const shown = (root: HTMLElement, selector: string): string | null => {
  const node = root.querySelector<HTMLElement>(selector);
  return node && !node.hidden && !node.closest('[hidden]') ? node.textContent : null;
};
/** What they say: the pill and the bonus, null for what is hidden. */
const says = (root: HTMLElement) => [shown(root, '#lobby-sp-pill'), shown(root, '#lobby-sp-bonus')];
const listens = (page: FakePage) => page.log.filter((entry) => / wallet\//.test(entry));

beforeEach(() => {
  vi.useFakeTimers({ now: NOON });
  localStorage.clear();
  vi.spyOn(console, 'error');
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  server = new FakeServer();
  server.put({ config: productionConfig() });
});
afterEach(() => {
  for (const close of mounted.splice(0)) close();
  document.body.replaceChildren();
  process.env.TZ = zone;
  expect(console.error).not.toHaveBeenCalled();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('who sees it', () => {
  it('an account whose wallet another part of the page follows already: the answer comes at once, and one listener is enough', async () => {
    const page = poster(server, 'me1', 'Fox');
    server.put({ 'wallet/me1': { sp: 340, fw: TODAY - 1, m: MID } });
    const { onValue, ref } = page.client.sdk.database;
    onValue(ref(page.client.db, 'wallet/me1'), () => {});
    await settle();
    const { root } = await pill(page);
    expect(says(root)).toEqual(['340 SP', 'First win today: +30 SP']);
    expect(listens(page)).toHaveLength(2);
  });

  it('a guest: nothing, and nothing is read', async () => {
    const page = guest(server, 'me1');
    const { root } = await pill(page);
    expect(says(root)).toEqual([null, null]);
    expect(listens(page)).toEqual([]);
  });

  it('an account: its SP, from its own wallet, and nothing is read again', async () => {
    const page = poster(server, 'me1', 'Fox');
    server.put({ 'wallet/me1': { sp: 340, fw: TODAY - 1, m: MID } });
    const { root, update, dispose } = await pill(page);
    expect(says(root)).toEqual(['340 SP', 'First win today: +30 SP']);
    expect(listens(page)).toEqual(['listen wallet/me1']);
    update(); // the lobby calls it on every change of the matchmaker, the connection, the list
    update();
    expect(listens(page)).toEqual(['listen wallet/me1']);
    dispose(); // the page goes on following its wallet, but what is gone is not drawn any more
    server.put({ 'wallet/me1': { sp: 380, fw: TODAY, m: MID } });
    await settle();
    expect(says(root)).toEqual(['340 SP', 'First win today: +30 SP']);
  });

  it('what was spent is not there any more; until it is known how much, no number is shown', async () => {
    const page = poster(server, 'me1', 'Fox');
    server.put({ 'wallet/me1': { sp: 340, fw: TODAY, m: MID }, 'shop/me1': { bone: 200 } });
    const shown: Array<string | null> = [];
    const watch = new MutationObserver(() => shown.push(document.querySelector('#lobby-sp-pill')!.textContent));
    watch.observe(document.body, { childList: true, subtree: true, characterData: true });
    const { root } = await pill(page);
    expect(says(root)[0]).toBe('140 SP');
    server.put({ 'shop/me1/ink': 100 });
    await settle();
    expect(says(root)[0]).toBe('40 SP');
    watch.disconnect();
    expect(shown).not.toContain('340 SP');
  });

  it('a guest who makes an account', async () => {
    const page = guest(server, 'me1');
    const { root } = await pill(page);
    const { auth } = page.client.sdk;
    await auth.linkWithCredential(page.client.auth.currentUser!, auth.EmailAuthProvider.credential('me1@test.invalid', 'a good one'));
    await settle();
    expect(says(root)).toEqual(['0 SP', 'First win today: +30 SP']);
  });

  it('an account without a wallet yet has 0 SP and the bonus ahead', async () => {
    const { root } = await pill(poster(server, 'me1', 'Fox'));
    expect(says(root)).toEqual(['0 SP', 'First win today: +30 SP']);
  });

  it('both are in the lobby\'s list: the pill in the bar, the bonus on the Play tab before the account', () => {
    expect(Object.values(panelItems)).toEqual(expect.arrayContaining([spPill, firstWinTile]));
    expect([spPill.place, firstWinTile.place, firstWinTile.order < accountPanel.order]).toEqual(['bar', 'play', true]);
  });
});

describe('the bonus', () => {
  it('collected today: when it comes back, in the player\'s time; then it is there again by itself', async () => {
    process.env.TZ = 'America/Los_Angeles'; // 00:00 UTC is 16:00 the same day here
    const page = poster(server, 'me1', 'Fox');
    server.put({ 'wallet/me1': { sp: 380, fw: TODAY, m: MID } });
    const { root } = await pill(page);
    const back = (TODAY + 1) * DAY_MS;
    expect(says(root)).toEqual(['380 SP', `Bonus collected, back at ${timeText(back, back)}`]);
    expect(timeText(back, back)).toMatch(/^0?4:00\sPM$|^16:00$/);

    const reads = page.log.length;
    await vi.advanceTimersByTimeAsync(back - page.ctx.serverNow() + 1_000);
    expect(says(root)).toEqual(['380 SP', 'First win today: +30 SP']);
    expect(page.log).toHaveLength(reads); // the clock did it, not a read
  });

  it('where 00:00 UTC falls on the next day, it says tomorrow', async () => {
    process.env.TZ = 'Europe/Berlin'; // 00:00 UTC is 01:00 the next day here
    const back = (TODAY + 1) * DAY_MS;
    expect(bonusText({ open: false, back }, NOON)).toBe(`Bonus collected, back at ${timeText(back, back)} tomorrow`);
    expect(timeText(back, back)).toMatch(/^0?1:00\sAM$|^01:00$/);
    process.env.TZ = 'America/Los_Angeles';
    expect(bonusText({ open: false, back }, NOON)).toBe(`Bonus collected, back at ${timeText(back, back)}`);
  });

  it('follows the wallet: a ranked win changes the pill at once', async () => {
    const page = poster(server, 'me1', 'Fox');
    server.put({ 'wallet/me1': { sp: 340, fw: TODAY - 3, m: MID } });
    const { root } = await pill(page);
    server.put({ 'wallet/me1': { sp: 380, fw: TODAY, m: '-Nmatch0000000000002' } });
    await settle();
    expect(says(root)[0]).toBe('380 SP');
    expect(says(root)[1]).toMatch(/^Bonus collected, back at /);
    server.put({ 'wallet/me1': { sp: 390, fw: TODAY, m: '-Nmatch0000000000003' } }); // a loss: +10, no bonus
    await settle();
    expect(says(root)[0]).toBe('390 SP');
  });

  it('by the server\'s day, not the computer\'s: a minute before midnight UTC on the server it is still today', () => {
    const sp = { game: 10, firstWin: 30 };
    const lastMinute = (TODAY + 1) * DAY_MS - 60_000;
    expect(bonusOf({ sp: 40, fw: TODAY }, sp, lastMinute)).toEqual({ open: false, back: (TODAY + 1) * DAY_MS });
    expect(bonusOf({ sp: 40, fw: TODAY }, sp, lastMinute + 60_000)).toEqual({ open: true, amount: 30 });
    expect(bonusOf({ sp: 40, fw: TODAY - 1 }, sp, lastMinute)).toEqual({ open: true, amount: 30 });
    expect(bonusOf(null, sp, lastMinute)).toEqual({ open: true, amount: 30 });
    expect(bonusOf({ sp: 40, fw: TODAY }, null, lastMinute)).toBeNull();
  });

  it('without SP amounts in /config: the SP alone', async () => {
    server.put({ 'config/sp': null });
    const page = poster(server, 'me1', 'Fox');
    server.put({ 'wallet/me1': { sp: 340, fw: TODAY, m: MID } });
    const { root } = await pill(page);
    expect(says(root)).toEqual(['340 SP', null]);
    server.put({ 'config/sp': { game: 10, firstWin: 30 } });
    await settle();
    expect(says(root)[1]).toMatch(/^Bonus collected, back at /);
  });

  it('a wallet that can\'t be read shows no number, rather than one that may be wrong', async () => {
    const page = poster(server, 'me1', 'Fox');
    server.mayRead = (path) => !path.startsWith('wallet/');
    const { root } = await pill(page);
    expect(says(root)).toEqual(['… SP', null]);
    expect(console.warn).toHaveBeenCalledWith('[scape] SP: wallet/me1 could not be read:', expect.anything());
  });

  it('a row that is not a wallet counts as none', async () => {
    const page = poster(server, 'me1', 'Fox');
    server.put({ 'wallet/me1': { sp: -5, fw: 'today' } });
    const { root } = await pill(page);
    expect(says(root)).toEqual(['0 SP', 'First win today: +30 SP']);
  });
});
