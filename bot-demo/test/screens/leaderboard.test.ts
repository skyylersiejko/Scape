// @vitest-environment happy-dom
// The leaderboard screen (screens/LeaderboardScreen.ts) on the fake database of chat-fakes.ts: what
// a player sees of the board, the own row, names as text, the link to a profile, what stands
// below the board, and that it reads at most once a minute.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ShellContext } from '../../src/main';
import { BOARD_KEEP_MS, leaderboardOf } from '../../src/net/leaderboard';
import { timeText } from '../../src/net/rate';
import { LB_TEXT, LeaderboardScreen } from '../../src/screens/LeaderboardScreen';
import { displayText } from '../../src/ui/sanitize';
import { productionConfig } from '../../tools/config/lib/config.mjs';
import { FakeServer, guest, settle, type FakePage } from '../net/chat-fakes';
import { FakeMatchmaker } from './lobby-fakes';

const NOON = Date.UTC(2026, 11, 17, 12, 0);
const HOSTILE = '<img src=x onerror="window.hit = 1">';

let server: FakeServer;
let screens: LeaderboardScreen[] = [];

/** The board of S1: [uid, rating, name]. */
function board(...rows: Array<[string, number, string?]>): void {
  server.put({ 'lb/S1': Object.fromEntries(rows.map(([uid, r, n]) => [uid, { r, n: n ?? uid.toUpperCase() }])) });
}
/** A page of player `uid`, and its context. */
function player(uid = 'me1'): { page: FakePage; ctx: ShellContext } {
  const page = guest(server, uid);
  return { page, ctx: { ...page.ctx, mm: new FakeMatchmaker() } };
}
/** The leaderboard screen of `ctx`, on the page, after everything has arrived. */
async function open(ctx: ShellContext = player().ctx): Promise<{ root: HTMLElement; screen: LeaderboardScreen }> {
  const screen = new LeaderboardScreen(ctx);
  screens.push(screen);
  document.body.replaceChildren(screen.getElement());
  await settle();
  return { root: screen.getElement(), screen };
}
const $ = (root: ParentNode, selector: string) => root.querySelector<HTMLElement>(selector);
const text = (root: ParentNode, selector: string) => $(root, selector)?.textContent ?? null;
/** Each row as "place | name | title | rating". */
const lines = (root: ParentNode) => [...root.querySelectorAll('#lb-rows tr')].map((tr) => [...tr.querySelectorAll('td')].map((td) => td.textContent).join(' | '));
const reads = (page: FakePage) => page.log.filter((entry) => entry.startsWith('get lb/')).length;

beforeEach(() => {
  vi.useFakeTimers({ now: NOON });
  vi.spyOn(console, 'error');
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  server = new FakeServer();
  server.put({ config: productionConfig() });
});
afterEach(() => {
  for (const screen of screens.splice(0)) screen.destroy();
  document.body.replaceChildren();
  expect(console.error).not.toHaveBeenCalled();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('the board', () => {
  it('the best first: place, name, title, rating; equal ratings share a place', async () => {
    board(['ann', 1810], ['bob', 1650], ['cat', 1650], ['dan', 1402], ['eve', 1180]);
    const { root } = await open();
    expect(lines(root)).toEqual([
      '1 | ANN | Grand Master | 1810',
      '2 | BOB | Master | 1650',
      '2 | CAT | Master | 1650',
      '4 | DAN | Expert | 1402',
      '5 | EVE | Apprentice | 1180',
    ]);
    expect([...root.querySelectorAll('#lb-table th')].map((th) => th.textContent)).toEqual(['#', 'Player', 'Title', 'Rating']);
    expect(text(root, '#lb-title')).toBe('Leaderboard');
    expect(text(root, '#lb-season')).toBe('Season 1');
    expect(text(root, '#lb-status')).toBe('');
  });

  it('says when it was read', async () => {
    board(['ann', 1500]);
    const { ctx } = player();
    const { root } = await open(ctx);
    const { at } = leaderboardOf(ctx.client).board!;
    expect(text(root, '#lb-as-of')).toBe(LB_TEXT.asOf(timeText(at, Date.now())));
    expect(text(root, '#lb-as-of')).toMatch(/^As of \d/);
  });

  it('the player\'s own row stands out, and no other', async () => {
    board(['ann', 1810], ['me1', 1650, 'Fern'], ['bob', 1500]);
    const { root } = await open();
    const mine = [...root.querySelectorAll<HTMLElement>('#lb-rows tr')].filter((tr) => tr.classList.contains('is-me'));
    expect(mine.map((tr) => tr.dataset.uid)).toEqual(['me1']);
    expect(mine[0].getAttribute('aria-current')).toBe('true');
    expect(text(mine[0], '.lb-you')).toBe('You');
    expect(root.querySelectorAll('.lb-you, [aria-current]')).toHaveLength(2);
  });

  it('a name is the player\'s text: no markup, no direction override, inside <bdi>', async () => {
    board(['ann', 1810, HOSTILE], ['bob', 1650, '‮evil​'], ['cat', 1500, '​​']);
    const { root } = await open();
    const names = [...root.querySelectorAll('#lb-rows .lb-name')];
    expect(names.map((a) => a.textContent)).toEqual([displayText(HOSTILE), 'evil', '(empty)']);
    expect(names.every((a) => a.firstElementChild?.tagName === 'BDI' && a.children.length === 1)).toBe(true);
    expect(names.map((a) => a.querySelector('bdi')!.dataset.nameOf)).toEqual(['ann', 'bob', 'cat']);
    expect(root.querySelector('img')).toBeNull();
    expect((window as unknown as { hit?: number }).hit).toBeUndefined();
  });

  it('a name opens that player\'s profile, #/profile/<uid>; with a modifier key the browser opens it elsewhere', async () => {
    board(['ann', 1810], ['bob', 1650]);
    const { page, ctx } = player();
    const { root } = await open(ctx);
    const bob = $(root, 'tr[data-uid="bob"] .lb-name') as HTMLAnchorElement;
    expect(bob.getAttribute('href')).toBe('#/profile/bob');
    const plain = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
    bob.dispatchEvent(plain);
    expect(page.navigate).toHaveBeenCalledWith({ name: 'profile', uid: 'bob' });
    expect(plain.defaultPrevented).toBe(true);
    page.navigate.mockClear();
    for (const extra of [{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { button: 1 }]) {
      const click = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ...extra });
      bob.dispatchEvent(click);
      expect([extra, click.defaultPrevented]).toEqual([extra, false]);
    }
    expect(page.navigate).not.toHaveBeenCalled();
  });

  it('titles come from /config', async () => {
    server.put({ 'config/titles': { a: { min: 0, name: 'Seedling' }, b: { min: 1500, name: 'Oak' } } });
    board(['ann', 1810], ['bob', 1200]);
    const { root } = await open();
    expect(lines(root)).toEqual(['1 | ANN | Oak | 1810', '2 | BOB | Seedling | 1200']);
  });

  it('Back to Lobby', async () => {
    const { page, ctx } = player();
    const { root } = await open(ctx);
    $(root, '#btn-leaderboard-back')!.click();
    expect(page.navigate).toHaveBeenCalledWith({ name: 'lobby' }, { replace: true });
  });
});

describe('below the board', () => {
  it('a full board: where the top 100 starts; equal ratings there are all on it', async () => {
    board(...Array.from({ length: 103 }, (_, i): [string, number] => [`p${i}`, 2000 - i]));
    const { root } = await open();
    expect(root.querySelectorAll('#lb-rows tr')).toHaveLength(100);
    expect(text(root, '#lb-foot')).toBe('Top 100 starts at 1901.');
    expect(lines(root).at(-1)).toBe('100 | P99 | Grand Master | 1901');
  });

  it('a board with room left: what it takes to be on it', async () => {
    board(['ann', 1810], ['bob', 1650]);
    const { root } = await open();
    expect(text(root, '#lb-foot')).toBe('Players appear here once they have played 10 ranked games.');
  });

  it('one ranked game is said in the singular', () => {
    expect(LB_TEXT.joinAfter(1)).toBe('Players appear here once they have played 1 ranked game.');
    expect(LB_TEXT.joinAfter(2)).toBe('Players appear here once they have played 2 ranked games.');
  });

  it('nobody yet', async () => {
    const { root } = await open();
    expect(text(root, '#lb-status')).toBe('Nobody is on the board yet.');
    expect($(root, '#lb-table')!.hidden).toBe(true);
    expect(text(root, '#lb-foot')).toBe('Players appear here once they have played 10 ranked games.');
  });

  it('the player is never told a place below the top 100', async () => {
    board(...Array.from({ length: 120 }, (_, i): [string, number] => [`p${i}`, 2000 - i]), ['me1', 1500, 'Fern']);
    const { root } = await open();
    expect(root.querySelector('.is-me')).toBeNull();
    expect(root.textContent).not.toMatch(/\b(10[1-9]|1[1-9]\d)\b/);
    expect(root.textContent).not.toContain('Fern');
  });
});

describe('what can go wrong', () => {
  it('a missing /config: unavailable, with Try again', async () => {
    server.put({ config: null });
    board(['ann', 1810]);
    const { page, ctx } = player();
    const { root } = await open(ctx);
    await settle(9_000); // configOf waits that long for an answer that says nothing
    expect(text(root, '#lb-status')).toBe('The leaderboard is unavailable right now.');
    expect(reads(page)).toBe(0);
    const retry = $(root, '#btn-lb-refresh') as HTMLButtonElement;
    expect([retry.textContent, retry.disabled, retry.hidden]).toEqual(['Try again', false, false]);
    server.put({ config: productionConfig() });
    await settle();
    retry.click();
    await settle();
    expect(lines(root)).toEqual(['1 | ANN | Grand Master | 1810']);
  });

  it('a read that fails: the reason, and Try again, which reads again', async () => {
    board(['ann', 1810]);
    const { page, ctx } = player();
    page.failReads.set('lb/S1', new Error('Permission denied'));
    const { root } = await open(ctx);
    expect(text(root, '#lb-status')).toBe("The board couldn't be loaded. Check your connection and try again.");
    expect($(root, '#lb-table')!.hidden).toBe(true);
    const retry = $(root, '#btn-lb-refresh') as HTMLButtonElement;
    expect([retry.textContent, retry.disabled]).toEqual(['Try again', false]);
    retry.click();
    await settle();
    expect(lines(root)).toEqual(['1 | ANN | Grand Master | 1810']);
    expect(text(root, '#lb-status')).toBe('');
    expect(reads(page)).toBe(2);
  });

  it('a refresh that fails: the board stays, and says so', async () => {
    board(['ann', 1810]);
    const { page, ctx } = player();
    const { root } = await open(ctx);
    await settle(BOARD_KEEP_MS);
    page.failReads.set('lb/S1', new Error('Client is offline'));
    $(root, '#btn-lb-refresh')!.click();
    await settle();
    expect(lines(root)).toEqual(['1 | ANN | Grand Master | 1810']);
    expect(text(root, '#lb-status')).toBe("The board couldn't be refreshed. Check your connection and try again.");
    expect(text(root, '#btn-lb-refresh')).toBe('Try again');
  });
});

describe('at most one read a minute', () => {
  it('Refresh is off for a minute after the read, then reads once more', async () => {
    board(['ann', 1810]);
    const { page, ctx } = player();
    const { root } = await open(ctx);
    const refresh = $(root, '#btn-lb-refresh') as HTMLButtonElement;
    expect([refresh.disabled, refresh.title]).toEqual([true, 'The board can be refreshed once a minute.']);
    board(['ann', 1810], ['bob', 1830]);
    await settle(BOARD_KEEP_MS - 1_000);
    expect(refresh.disabled).toBe(true);
    refresh.click();
    await settle();
    expect(reads(page)).toBe(1);
    await settle(1_000);
    expect([refresh.disabled, refresh.title, refresh.textContent]).toEqual([false, '', 'Refresh']);
    refresh.click();
    expect([refresh.disabled, refresh.textContent]).toEqual([true, 'Refreshing…']);
    await settle();
    expect(lines(root)).toEqual(['1 | BOB | Grand Master | 1830', '2 | ANN | Grand Master | 1810']);
    expect([reads(page), refresh.disabled, refresh.textContent]).toEqual([2, true, 'Refresh']);
  });

  it('coming back within the minute shows the page\'s copy and reads nothing', async () => {
    board(['ann', 1810]);
    const { page, ctx } = player();
    const first = await open(ctx);
    first.screen.destroy();
    board(['ann', 1810], ['bob', 1830]);
    await settle(30_000);
    const { root } = await open(ctx);
    expect(lines(root)).toEqual(['1 | ANN | Grand Master | 1810']);
    expect(reads(page)).toBe(1);
    expect(($(root, '#btn-lb-refresh') as HTMLButtonElement).disabled).toBe(true);
    await settle(30_000);
    expect(($(root, '#btn-lb-refresh') as HTMLButtonElement).disabled).toBe(false);
  });

  it('while the first read runs: Loading, and no Refresh to press', async () => {
    board(['ann', 1810]);
    const screen = new LeaderboardScreen(player().ctx);
    screens.push(screen);
    const root = screen.getElement();
    expect(text(root, '#lb-status')).toBe('Loading the board…');
    expect(($(root, '#btn-lb-refresh') as HTMLButtonElement).hidden).toBe(true);
    await settle();
    expect(($(root, '#btn-lb-refresh') as HTMLButtonElement).hidden).toBe(false);
  });

  it('leaving stops its timer, and an answer that comes later changes nothing', async () => {
    board(['ann', 1810]);
    const screen = new LeaderboardScreen(player().ctx);
    const root = screen.getElement();
    screen.destroy();
    await settle();
    expect(text(root, '#lb-status')).toBe('Loading the board…');
    expect(root.querySelectorAll('#lb-rows tr')).toHaveLength(0);
    const { screen: other } = await open();
    other.destroy();
    expect(vi.getTimerCount()).toBe(0);
  });
});
