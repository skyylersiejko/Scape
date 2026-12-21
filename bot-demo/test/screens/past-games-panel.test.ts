// @vitest-environment happy-dom
// The lobby's past games (screens/lobby/PastGamesPanel.ts): the online games read once, when the list
// is first on screen, with the games against Willow of this device; the four numbers; a row per game.
// On the fake database of test/net/chat-fakes.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { achievementsOfPage } from '../../src/net/achievements';
import type { PastRow } from '../../src/net/contract';
import { dayText, detailText, mountPastGames } from '../../src/screens/lobby/PastGamesPanel';
import type { LobbyPanelContext } from '../../src/screens/lobby/panels';
import { FakeServer, guest, settle, type FakePage } from '../net/chat-fakes';
import { FakeMatchmaker } from './lobby-fakes';

const NOON = Date.UTC(2026, 11, 20, 12);
let server: FakeServer;
let disposers: Array<() => void> = [];

const row = (s: number, more: Partial<PastRow> = {}): PastRow => ({
  s, m: `-Nmatch00000000000${String(s).padStart(2, '0')}`, k: 'casual', o: 'bob', n: 'TidalKing', r: 'won',
  a: 'nest_of_swarm', b: 'misty_isle', t: 18, l: 720, at: NOON - 3_600_000 + s, ...more,
});

function mounted(visible = true, before: (page: FakePage) => void = () => {}) {
  const page = guest(server, 'ann');
  before(page);
  const view = { visible };
  const ctx = { ...page.ctx, mm: new FakeMatchmaker(), online: null, readsOnline: false, openTab() {}, get visible() { return view.visible; } } as LobbyPanelContext;
  const item = mountPastGames(ctx);
  disposers.push(() => item.dispose());
  document.body.replaceChildren(item.el!);
  item.update!();
  const text = (selector: string) => {
    const node = document.querySelector<HTMLElement>(selector);
    return node && !node.hidden ? node.textContent : null;
  };
  return {
    page, view, item,
    numbers: () => [...document.querySelectorAll('.past-number')].map((n) => n.textContent),
    rows: () => [...document.querySelectorAll('.past-row')].map((r) =>
      [r.querySelector('.past-mark')!.textContent, r.querySelector('.past-who')!.textContent, r.querySelector('.past-change')!.textContent,
        r.querySelector('.past-detail')!.textContent, r.querySelector('.past-day')!.textContent].join(' | ')),
    text,
  };
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOON });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  server = new FakeServer();
  achievementsOfPage().clear();
});
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose();
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('the past games', () => {
  it('reads the ring once, when the list is first on screen, and puts Willow\'s games among the online ones', async () => {
    server.put({ 'past/ann': {
      k1: row(1, { r: 'lost', k: 'ranked', c: '2026-12-19', d: -11, n: 'Ember', a: 'misty_isle', b: 'cavern_of_the_see', t: 25, l: 1_140, at: NOON - 2 * 86_400_000 }),
      k2: row(2, { k: 'ranked', d: 14 }),
    } });
    achievementsOfPage().playedWillow({ r: 'won', a: 'field_of_imagination', t: 14, l: 540, at: NOON - 1_000 });
    const { page, view, item, numbers, rows, text } = mounted(false);
    await settle();
    expect(page.log.filter((entry) => entry.startsWith('get'))).toEqual([]);
    view.visible = true;
    item.update!();
    expect(text('#lobby-past-status')).toBe('Loading your games…');
    await settle();
    expect(rows()).toEqual([
      'WWon,  | vs Willow |  | Field of Imagination · 14 turns · 9 min | today',
      'WWon,  | vs TidalKing · Ranked | +14 | Nest of Swarm vs Misty Isle · 18 turns · 12 min | today',
      `LLost,  | vs Ember · Ranked · Cup | −11 | Misty Isle vs Cavern of the See · 25 turns · 19 min | ${dayText(NOON - 2 * 86_400_000, new Date(server.now()))}`,
    ]);
    expect(numbers()).toEqual(['3', '2', '67%', 'W2']);
    item.update!();
    await settle();
    expect(page.log.filter((entry) => entry.startsWith('get'))).toEqual(['get past/ann']);
    // Willow again, on this page or another one: the list hears it from the record.
    achievementsOfPage().playedWillow({ r: 'lost', t: 3, l: 30, at: NOON });
    expect([rows()[0], numbers()]).toEqual(['LLost,  | vs Willow |  | 3 turns · 30 s | today', ['4', '2', '50%', 'L1']]);
  });

  it('says when there are no games yet', async () => {
    const { numbers, text } = mounted();
    await settle();
    expect([text('#lobby-past-empty'), numbers()]).toEqual(['No games yet. Your last 20 games show here, online and against Willow.', ['0', '0', '–', '–']]);
    expect(document.querySelector<HTMLElement>('#lobby-past-empty')!.hidden).toBe(false);
  });

  it('a ring that cannot be read: Willow\'s games all the same, and Try again', async () => {
    achievementsOfPage().playedWillow({ r: 'won', t: 9, l: 300, at: NOON - 5_000 });
    server.put({ 'past/ann': { k1: row(1) } });
    const { rows, text } = mounted(true, (page) => page.failReads.set('past/ann', new Error('Permission denied')));
    await settle();
    expect([rows().length, text('#lobby-past-status')]).toEqual([1, "Your online games couldn't be loaded"]);
    expect(console.warn).toHaveBeenCalledOnce();
    document.querySelector<HTMLElement>('#btn-lobby-past-retry')!.click();
    await settle();
    expect([rows().length, text('#lobby-past-status'), document.querySelector<HTMLElement>('#btn-lobby-past-retry')!.hidden]).toEqual([2, null, true]);
  });
});

describe('the words of a row', () => {
  it('the Ancients, the turns and the length', () => {
    expect(detailText({ mine: 'nest_of_swarm', theirs: null, turns: 1, seconds: 59 })).toBe('Nest of Swarm · 1 turn · 59 s');
    expect(detailText({ mine: null, theirs: null, turns: 0, seconds: 90 })).toBe('0 turns · 2 min');
  });

  it('the day: today, yesterday, a weekday in the last week, else the date', () => {
    const now = new Date(2026, 11, 20, 9, 0);
    expect(dayText(new Date(2026, 11, 20, 0, 5).getTime(), now)).toBe('today');
    expect(dayText(new Date(2026, 11, 19, 23, 55).getTime(), now)).toBe('yesterday');
    expect(dayText(new Date(2026, 11, 15, 12).getTime(), now)).toBe(new Date(2026, 11, 15).toLocaleDateString(undefined, { weekday: 'short' }));
    expect(dayText(new Date(2026, 11, 1, 12).getTime(), now)).toBe(new Date(2026, 11, 1).toLocaleDateString(undefined, { day: 'numeric', month: 'short' }));
  });
});
