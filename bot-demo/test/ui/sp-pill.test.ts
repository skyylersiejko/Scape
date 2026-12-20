// @vitest-environment happy-dom
// SP in the lobby (ui/SpPill.ts), with the real account.ts and config.ts on the fake database of
// chat-fakes.ts: accounts only, "340 SP", the first-win bonus and when it comes back, one listener
// on one row, the way to the own profile.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { accountOf } from '../../src/net/account';
import { DAY_MS, utcDay } from '../../src/net/contract';
import { timeText } from '../../src/net/rate';
import type { MatchmakingState } from '../../src/net/matchmaking';
import type { MountedItem } from '../../src/screens/match/chrome';
import * as panelItems from '../../src/screens/lobby/panel-items';
import { accountPanel } from '../../src/screens/lobby/AccountPanel';
import { rankedPanel } from '../../src/screens/lobby/RankedPanel';
import { SP_TEXT, bonusOf, bonusText, spPanel } from '../../src/ui/SpPill';
import { productionConfig } from '../../tools/config/lib/config.mjs';
import { FakeServer, guest, poster, settle, type FakePage } from '../net/chat-fakes';
import { FakeMatchmaker } from '../screens/lobby-fakes';

const NOON = Date.UTC(2026, 11, 17, 12, 0);
const TODAY = utcDay(NOON);
const MID = '-Nmatch0000000000001';

let server: FakeServer;
let mounted: Array<() => void> = [];
const zone = process.env.TZ;

/** The panel of `page`'s player, mounted and on the page, as the lobby does it. */
async function pill(page: FakePage, mm = new FakeMatchmaker()): Promise<{ item: MountedItem; root: HTMLElement; mm: FakeMatchmaker }> {
  const item = spPanel.mount({ ...page.ctx, mm, online: null, visible: true });
  document.body.replaceChildren(item.el!);
  item.update?.();
  mounted.push(() => {
    item.dispose();
    accountOf(page.ctx).stop();
  });
  await settle();
  return { item, root: item.el!, mm };
}
const shown = (root: HTMLElement, selector: string): string | null => {
  const node = root.querySelector<HTMLElement>(selector);
  return node && !node.hidden && !node.closest('[hidden]') ? node.textContent : null;
};
/** What the panel says: the pill and the bonus line, null for what is hidden. */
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
  it('a guest: nothing, and nothing is read', async () => {
    const page = guest(server, 'me1');
    const { root } = await pill(page);
    expect(root.hidden).toBe(true);
    expect(listens(page)).toEqual([]);
  });

  it('an account: its SP, from one listener on its own wallet', async () => {
    const page = poster(server, 'me1', 'Fox');
    server.put({ 'wallet/me1': { sp: 340, fw: TODAY - 1, m: MID } });
    const { root, item } = await pill(page);
    expect(root.hidden).toBe(false);
    expect(says(root)).toEqual(['340 SP', 'First win today: +30']);
    expect(shown(root, '#lobby-sp-heading')).toBe('SP');
    expect(listens(page)).toEqual(['listen wallet/me1']);
    item.update?.(); // the lobby calls it on every change of the matchmaker, the connection, the list
    item.update?.();
    expect(listens(page)).toEqual(['listen wallet/me1']);
    expect(page.log.filter((entry) => entry.startsWith('get wallet'))).toEqual([]); // and no single read either
    item.dispose();
    expect(listens(page)).toEqual(['listen wallet/me1', 'off wallet/me1']);
  });

  it('an account without a wallet yet has 0 SP and the bonus ahead', async () => {
    const { root } = await pill(poster(server, 'me1', 'Fox'));
    expect(says(root)).toEqual(['0 SP', 'First win today: +30']);
  });

  it('it is in the lobby\'s list, in the play tab between ranked and the account', () => {
    expect(Object.values(panelItems)).toContain(spPanel);
    expect([spPanel.tab, rankedPanel.order < spPanel.order, spPanel.order < accountPanel.order]).toEqual(['play', true, true]);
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
    expect(says(root)).toEqual(['380 SP', 'First win today: +30']);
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
  });

  it('a wallet that can\'t be read says so, and shows no number', async () => {
    const page = poster(server, 'me1', 'Fox');
    server.mayRead = (path) => !path.startsWith('wallet/');
    const { root } = await pill(page);
    expect(says(root)).toEqual([null, SP_TEXT.unreadable]);
    expect(console.warn).toHaveBeenCalledWith('[scape] SP: your wallet could not be read:', expect.anything());
  });

  it('a row that is not a wallet counts as none', async () => {
    const page = poster(server, 'me1', 'Fox');
    server.put({ 'wallet/me1': { sp: -5, fw: 'today' } });
    const { root } = await pill(page);
    expect(says(root)).toEqual(['0 SP', 'First win today: +30']);
  });
});

describe('the way to the profile', () => {
  it('a plain click opens the own profile; with a modifier key or another button the browser does', async () => {
    const page = poster(server, 'me1', 'Fox');
    const { root } = await pill(page);
    const link = root.querySelector<HTMLAnchorElement>('#lobby-profile-link')!;
    expect([link.textContent, link.getAttribute('href')]).toEqual(['Your profile', '#/profile']);
    const plain = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
    link.dispatchEvent(plain);
    expect(page.navigate).toHaveBeenCalledExactlyOnceWith({ name: 'profile' });
    expect(plain.defaultPrevented).toBe(true);
    page.navigate.mockClear();
    for (const extra of [{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }]) {
      const click = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ...extra });
      link.dispatchEvent(click);
      expect([extra, click.defaultPrevented]).toEqual([extra, false]);
    }
    expect(page.navigate).not.toHaveBeenCalled();
  });

  it('during a search it says that going there ends it', async () => {
    const page = poster(server, 'me1', 'Fox');
    const { root, item, mm } = await pill(page);
    expect(shown(root, '#lobby-sp-note')).toBeNull();
    for (const [state, note] of [
      [{ phase: 'joining' }, SP_TEXT.search],
      [{ phase: 'searching', since: NOON, willow: false }, SP_TEXT.search],
      [{ phase: 'paired', mid: MID, opponent: { uid: 'bob1', name: 'Bob' } }, null],
      [{ phase: 'idle' }, null],
    ] as Array<[MatchmakingState, string | null]>) {
      mm.set(state);
      item.update?.(); // the lobby does this on every change of the matchmaker
      expect([state.phase, shown(root, '#lobby-sp-note')]).toEqual([state.phase, note]);
    }
  });
});
