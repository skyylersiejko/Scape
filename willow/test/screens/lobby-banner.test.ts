// @vitest-environment happy-dom
// The lobby's banner (screens/lobby/LobbyBanner.ts): the logo, the news with their turns, dots and
// buttons, and the clock of the Saturday Cup. What counts as news at which time is in
// test/net/news.test.ts, what the clock says in test/ui/cup.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Cup } from '../../src/net/config';
import type { NewsPlace } from '../../src/net/contract';
import { cupsAt } from '../../src/net/cup';
import type { NewsItem } from '../../src/net/news';
import { LobbyBanner, NEWS_TURN_MS, type LobbyBannerOptions } from '../../src/screens/lobby/LobbyBanner';
import { cupHours } from '../../src/ui/cup';
import { HOSTILE } from './lobby-fakes';

const NOW = Date.UTC(2026, 11, 19, 12, 0);
/** The server's clock is this far ahead of the player's. */
const AHEAD = 5_000;
const HOUR = 3_600_000;
const item = (n: number, more: Partial<NewsItem> = {}): NewsItem =>
  ({ slot: `n${n}` as NewsItem['slot'], title: `Title ${n}`, text: `Text ${n}`, go: null, from: NOW - HOUR, end: NOW + HOUR, ...more });

let banner: LobbyBanner;
const go = vi.fn<(place: NewsPlace) => void>();
/** The places that the lobby can open. */
let open: NewsPlace[];
let lessMotion: boolean;
const source = {
  value: { news: [] as readonly NewsItem[] },
  listeners: new Set<() => void>(),
  subscribe(listener: () => void) {
    source.listeners.add(listener);
    return () => { source.listeners.delete(listener); };
  },
  set(...news: NewsItem[]) {
    source.value = { news };
    for (const listener of [...source.listeners]) listener();
  },
};

let cup: LobbyBannerOptions['cup'];
function mount(...news: NewsItem[]): void {
  source.value = { news };
  banner = new LobbyBanner({ news: source, cup, serverNow: () => Date.now() + AHEAD, canGo: (place) => open.includes(place), go, lessMotion: () => lessMotion });
  document.body.replaceChildren(banner.el);
}
const $ = (selector: string) => document.querySelector<HTMLElement>(selector);
const plate = () => $('#lobby-news')!;
/** The title on screen, or null without news. */
const title = () => (plate().hidden ? null : $('.lobby-news-item.is-on .lobby-news-title')?.textContent);
const dots = () => [...$('#btn-lobby-news-next')!.children].map((dot) => (dot.classList.contains('is-on') ? 'o' : '.')).join('');
const shownButton = () => [...document.querySelectorAll<HTMLElement>('.lobby-news-item.is-on button')].find((button) => !button.hidden);
const live = () => $('.lobby-news-stack')!.getAttribute('aria-live');
const on = (type: string) => plate().dispatchEvent(new Event(type));

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  open = ['profile', 'leaderboard'];
  lessMotion = false;
  cup = null;
  go.mockClear();
  source.listeners.clear();
});
afterEach(() => {
  banner.dispose();
  expect([vi.getTimerCount(), source.listeners.size]).toEqual([0, 0]); // nothing is left behind
  document.body.replaceChildren();
  vi.useRealTimers();
});

describe('the clock of the Saturday Cup', () => {
  const next = { k: '2026-12-19', from: NOW + AHEAD + 2 * HOUR, to: NOW + AHEAD + 5 * HOUR, end: NOW + AHEAD + 6 * HOUR };
  const button = () => $('#btn-banner-cup')!;
  const lines = () => [...button().children].map((line) => line.textContent);

  it('counts every second, says when it is, and leads to its tab', async () => {
    cup = { now: cupsAt([next], NOW), subscribe: () => () => {} };
    mount();
    expect([button().hidden, ...lines()]).toEqual([false, 'The Saturday Cup starts in', '02:00:00', cupHours(next), '']);
    const [title, , hours] = button().children;
    await vi.advanceTimersByTimeAsync(1_000);
    expect([lines()[1], button().children[0] === title, button().children[2] === hours]).toEqual(['01:59:59', true, true]);
    expect(button().getAttribute('aria-label')).toBe(`Saturday Cup: ${cupHours(next)}`); // not a new name every second
    button().click();
    expect(go).toHaveBeenCalledWith('cup');
  });

  it('follows the cup: another one, and none', () => {
    const listeners = new Set<() => void>();
    const page = { now: cupsAt([next], next.from), subscribe: (listener: () => void) => { listeners.add(listener); return () => void listeners.delete(listener); } };
    const change = (now: typeof page.now) => {
      page.now = now;
      for (const listener of [...listeners]) listener();
    };
    cup = page;
    mount();
    expect([lines()[0], lines()[2]]).toEqual(['The Saturday Cup ends in', cupHours(next)]);
    const longer = { ...next, to: next.to + HOUR, end: next.end + HOUR };
    change(cupsAt([longer], next.from)); // the same words for other hours
    expect([lines()[0], lines()[2]]).toEqual(['The Saturday Cup ends in', cupHours(longer)]);
    vi.setSystemTime(longer.to - AHEAD);
    change(page.now); // the same cup, with other words
    expect([lines()[0], lines()[2]]).toEqual(['The last results count for', cupHours(longer)]);
    change(cupsAt([], NOW));
    expect(button().hidden).toBe(true);
  });

  it('says how many have signed up for it, as long as it is asked to', async () => {
    const signUps = {
      cup: next as Cup | null, count: null as number | null, listeners: new Set<() => void>(),
      subscribe(listener: () => void) { signUps.listeners.add(listener); return () => void signUps.listeners.delete(listener); },
      set(count: number | null, of: Cup | null = next) { Object.assign(signUps, { count, cup: of }); for (const listener of [...signUps.listeners]) listener(); },
    };
    const says = () => [lines()[3], button().getAttribute('aria-label')];
    cup = { now: cupsAt([next], NOW), subscribe: () => () => {} };
    mount();
    banner.follow(signUps);
    banner.follow(signUps);
    expect([signUps.listeners.size, ...says()]).toEqual([1, '…', `Saturday Cup: ${cupHours(next)}`]); // the line keeps its place
    signUps.set(0);
    expect(says()).toEqual(['Nobody has signed up yet', `Saturday Cup: ${cupHours(next)}. Nobody has signed up yet`]);
    signUps.set(14);
    expect(says()).toEqual(['14 players signed up', `Saturday Cup: ${cupHours(next)}. 14 players signed up`]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(says()[0]).toBe('14 players signed up');
    // The number of another cup is not said under this one's clock.
    signUps.set(3, { ...next, k: '2026-12-26' });
    expect(says()).toEqual(['', `Saturday Cup: ${cupHours(next)}`]);
    signUps.set(15);
    banner.follow(null);
    expect([signUps.listeners.size, ...says()]).toEqual([0, '', `Saturday Cup: ${cupHours(next)}`]);
    banner.follow(signUps);
    banner.dispose();
    expect(signUps.listeners.size).toBe(0);
  });

  it('is not there without a cup', () => {
    mount();
    expect(button().hidden).toBe(true);
  });
});

describe("the lobby's banner", () => {
  it('without news: the logo alone', () => {
    mount();
    expect($('.lobby-logo')!.getAttribute('alt')).toBe('Scape');
    expect(title()).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('one piece: title, text and its button; no dots, and nothing moves', () => {
    mount(item(0, { go: 'leaderboard' }));
    expect([title(), $('.lobby-news-text')!.textContent, shownButton()!.textContent]).toEqual(['Title 0', 'Text 0', 'See the leaderboard']);
    expect($('#btn-lobby-news-next')!.hidden).toBe(true);
    shownButton()!.click();
    expect(go.mock.calls).toEqual([['leaderboard']]);
    vi.advanceTimersByTime(NEWS_TURN_MS * 3);
    expect(title()).toBe('Title 0');
  });

  it("what an admin wrote is text, never markup; an empty text has no line", () => {
    mount(item(0, { title: HOSTILE, text: '' }));
    expect(title()).toBe(HOSTILE);
    expect(document.querySelectorAll('img:not(.lobby-logo)')).toHaveLength(0);
    expect($('.lobby-news-text')).toBeNull();
  });

  it('several take turns of 8 seconds, around and around', () => {
    mount(item(0), item(1), item(2));
    expect([title(), dots()]).toEqual(['Title 0', 'o..']);
    vi.advanceTimersByTime(NEWS_TURN_MS - 1);
    expect(title()).toBe('Title 0');
    vi.advanceTimersByTime(1);
    expect([title(), dots()]).toEqual(['Title 1', '.o.']);
    vi.advanceTimersByTime(NEWS_TURN_MS * 2);
    expect(title()).toBe('Title 0');
    expect(live()).toBe('off'); // a screen reader is not interrupted every 8 seconds
  });

  it('stand still while the pointer or the keyboard is in them', () => {
    mount(item(0), item(1));
    on('pointerenter');
    expect(live()).toBe('polite');
    vi.advanceTimersByTime(NEWS_TURN_MS * 5);
    expect(title()).toBe('Title 0');
    on('focusin');
    on('pointerleave');
    vi.advanceTimersByTime(NEWS_TURN_MS * 5);
    expect(title()).toBe('Title 0');
    on('focusout');
    vi.advanceTimersByTime(NEWS_TURN_MS);
    expect(title()).toBe('Title 1');
  });

  it('and for a player who asked for less motion; the dots still go to each', () => {
    lessMotion = true;
    mount(item(0), item(1), item(2));
    vi.advanceTimersByTime(NEWS_TURN_MS * 5);
    expect(title()).toBe('Title 0');
    const next = $('#btn-lobby-news-next')!;
    (next.children[2] as HTMLElement).click();
    expect([title(), dots(), next.getAttribute('aria-label')]).toEqual(['Title 2', '..o', 'Next news, 3 of 3']);
    next.click(); // beside the dots, and with the keyboard: the next one
    expect(title()).toBe('Title 0');
  });

  it('a button is there only while the lobby can open its place', () => {
    mount(item(0, { go: 'cup' }));
    expect(shownButton()).toBeUndefined();
    open.push('cup');
    banner.update();
    expect(shownButton()!.textContent).toBe('See the cup');
  });

  it("a piece comes at its start and goes at its end, by the server's clock and without a new write", () => {
    mount(item(0, { from: NOW + AHEAD + 60_000, end: NOW + AHEAD + 120_000 }));
    expect(title()).toBeNull();
    vi.advanceTimersByTime(59_999);
    expect(title()).toBeNull();
    vi.advanceTimersByTime(1);
    expect(title()).toBe('Title 0');
    vi.advanceTimersByTime(60_000);
    expect(title()).toBeNull();
  });

  it('one that starts in months is waited for without a timer that overflows', () => {
    mount(item(0, { from: NOW + AHEAD + 60 * 24 * HOUR, end: NOW + AHEAD + 61 * 24 * HOUR }));
    vi.advanceTimersByTime(59 * 24 * HOUR);
    expect(title()).toBeNull();
    vi.advanceTimersByTime(24 * HOUR);
    expect(title()).toBe('Title 0');
  });

  it('new settings leave the piece on screen where it is, unless it has gone', () => {
    mount(item(0), item(1));
    vi.advanceTimersByTime(NEWS_TURN_MS);
    expect(title()).toBe('Title 1');
    source.set(item(1, { title: 'Title 1, better' }), item(3));
    expect([title(), dots()]).toEqual(['Title 1, better', 'o.']);
    source.set(item(3));
    expect(title()).toBe('Title 3');
    source.set();
    expect(title()).toBeNull();
  });
});
