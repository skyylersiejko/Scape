// @vitest-environment happy-dom
// The Top 100 tab (admin/top100/Top100Tab.ts) names the year of a time in another year: a ban until
// next December, an earlier ban that ended last year, a game of last year. Its times are timeText()'s
// (net/rate.ts), as everywhere.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AdminTabContext } from '../../src/admin/registry';
import { T100_TEXT, top100Tab } from '../../src/admin/top100/Top100Tab';
import { timeText } from '../../src/net/rate';
import type { MountedItem } from '../../src/screens/match/chrome';
import { productionConfig } from '../../tools/config/lib/config.mjs';
import { FakeServer, guest, settle } from '../net/chat-fakes';
import { FakeMatchmaker } from '../screens/lobby-fakes';

const NOON = Date.UTC(2026, 11, 17, 12, 0);
const NEXT_YEAR = Date.UTC(2027, 11, 20, 12, 0);
const LAST_YEAR = Date.UTC(2025, 11, 20, 12, 0);
const MID = '-Nmatch0000000000001';

let server: FakeServer;
const mounted: MountedItem[] = [];

/** The tab as an admin sees it, with `uid`'s view open. */
async function review(uid: string): Promise<HTMLElement> {
  server.put({ 'admins/boss1': true, 'lb/S1': { [uid]: { r: 1810, n: 'Ann' } } });
  const page = guest(server, 'boss1');
  const ctx = { ...page.ctx, mm: new FakeMatchmaker(), role: 'admin' } as AdminTabContext;
  const item = top100Tab.mount(ctx);
  mounted.push(item);
  item.update?.();
  document.body.replaceChildren(item.el!);
  await settle();
  item.el!.querySelector<HTMLElement>(`tr[data-uid="${uid}"] .t100-open`)!.click();
  await settle();
  return item.el!;
}
const text = (root: ParentNode, selector: string) => root.querySelector(selector)?.textContent ?? null;

beforeEach(() => {
  vi.useFakeTimers({ now: NOON });
  vi.spyOn(console, 'error');
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  server = new FakeServer();
  server.put({ config: productionConfig() });
});
afterEach(() => {
  for (const item of mounted.splice(0)) item.dispose();
  document.body.replaceChildren();
  expect(console.error).not.toHaveBeenCalled();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("the Top 100 tab's times", () => {
  it('a ban until next year says the year', async () => {
    server.put({ 'mod/rb/ann': { until: NEXT_YEAR, why: 'alts', at: NOON - 60_000, log: '-Nlog000000000000001' } });
    const root = await review('ann');
    expect(text(root, '#t100-ban-state')).toBe(T100_TEXT.bannedUntil(timeText(NEXT_YEAR, Date.now()), 'alts'));
    expect(text(root, '#t100-ban-state')).toContain('2027');
  });

  it('an earlier ban that ended last year, and a game of last year, say the year', async () => {
    server.put({
      'mod/rb/ann': { until: LAST_YEAR, why: 'alts', at: LAST_YEAR - 86_400_000, log: '-Nlog000000000000001' },
      'history/ann': { [MID]: { o: 'bob', n: 'Bob', w: true, d: 16, r: 1500, why: 'game', at: LAST_YEAR - 3_600_000 } },
    });
    const root = await review('ann');
    expect(text(root, '#t100-ban-state')).toBe(T100_TEXT.banEnded(timeText(LAST_YEAR, Date.now()), 'alts'));
    expect(text(root, '#t100-games tbody .t100-when')).toBe(timeText(LAST_YEAR - 3_600_000, Date.now()));
    expect(text(root, '#t100-games tbody .t100-when')).toContain('2025');
  });
});
