// @vitest-environment happy-dom
// The Saturday Cup in the real lobby (screens/lobby/CupPanel.ts): the tab and the box on Play, on the
// fake database of chat-fakes.ts with the real page's cup (net/cup.ts). The clock's words and the
// calendar file: test/ui/cup.test.ts; how games are handed in: test/net/cup.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { accountOf } from '../../src/net/account';
import { CUP_QUERY_MAX, cupRowsPath, type CupRow } from '../../src/net/contract';
import { cupOf } from '../../src/net/cup';
import { LobbyScreen } from '../../src/screens/LobbyScreen';
import { CUP_TEXT, cupPanel, cupTile } from '../../src/screens/lobby/CupPanel';
import * as panelItems from '../../src/screens/lobby/panel-items';
import { cupDay, cupHours, hourText } from '../../src/ui/cup';
import { productionConfig } from '../../tools/config/lib/config.mjs';
import { CLOCK_AHEAD_MS, FakeServer, guest, poster, settle, type FakePage } from '../net/chat-fakes';
import { FakeMatchmaker, HOSTILE, fakeOnline, searching } from './lobby-fakes';

const HOUR = 3_600_000;
/** Noon of two Saturdays in Los Angeles. */
const [LAST, TODAY] = [Date.UTC(2026, 11, 12, 20), Date.UTC(2026, 11, 19, 20)];
const times = (from: number) => ({ from, to: from + 3 * HOUR, end: from + 4 * HOUR });
const cup = (k: string, from: number) => ({ k, ...times(from) });
const CUPS = { '2026-12-12': times(LAST), '2026-12-19': times(TODAY) };
const [last, today] = [cup('2026-12-12', LAST), cup('2026-12-19', TODAY)];
const row = (n: string, p: number, w = 1, at = 5): CupRow => ({ n, p, w, l: 1, g: 9, at });
const [LAST_ROWS, TODAY_ROWS] = [cupRowsPath(last.k), cupRowsPath(today.k)];

const $ = (selector: string) => document.querySelector<HTMLElement>(selector);
const text = (selector: string) => ($(selector)!.closest('[hidden]') ? null : $(selector)!.textContent);
/** The table as the player sees it: place, name, won and points; `*` is the player's own row. */
const table = () => ($('#cup-table')!.hidden ? null : [...document.querySelectorAll('#cup-table tbody tr')]
  .map((tr) => `${[...tr.children].map((cell) => cell.textContent).join(' ')}${tr.matches('.is-me[aria-current="true"]') ? ' *' : ''}`));
const openTab = async (tab = 'cup') => { $(`#lobby-tab-${tab}`)!.click(); await settle(); };
const tile = () => ($('#btn-lobby-cup')!.hidden ? null : [$('.lobby-tile-title')!.textContent, $('.lobby-tile-note')!.textContent]);

let server: FakeServer;
let mm: FakeMatchmaker;
let close: () => void = () => {};
const screenOf = (page: FakePage) => new LobbyScreen(page.ctx, mm, {
  subscribeOnline: fakeOnline().subscribe, panels: [cupPanel, cupTile], account: accountOf(page.ctx), cup: cupOf(page.ctx),
});
async function lobby(page: FakePage): Promise<FakePage> {
  page.clockBehindMs = CLOCK_AHEAD_MS; // one clock for the page: it has not asked for the server's
  mm = new FakeMatchmaker();
  const screen = screenOf(page);
  document.body.replaceChildren(screen.getElement());
  close = () => {
    screen.destroy();
    cupOf(page.ctx).stop();
    accountOf(page.ctx).stop();
    close = () => {};
  };
  await settle();
  return page;
}

beforeEach(() => {
  vi.useFakeTimers({ now: TODAY - HOUR });
  localStorage.clear();
  vi.spyOn(console, 'error');
  vi.spyOn(console, 'warn');
  server = new FakeServer();
  server.put({ config: { ...productionConfig(), cups: CUPS } });
});
afterEach(() => {
  close();
  document.body.replaceChildren();
  expect(console.error).not.toHaveBeenCalled(); // a panel that fails is taken down with an error
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('both are among the lobby\'s panels', () => {
  expect(Object.values(panelItems)).toEqual(expect.arrayContaining([cupPanel, cupTile]));
});

describe('the tab', () => {
  it('before a cup: when it begins, the last winner, and the last table', async () => {
    server.put({
      [LAST_ROWS]: { me1: row('Fox', 14, 4), sample1: row('Thistle', 31, 9), sample2: row('Moss', 14, 4, 4), broken: 5 },
      [`cup/${last.k}/top`]: { u: 'sample1', n: 'Thistle', p: 31 },
    });
    await lobby(poster(server, 'me1', 'Fox'));
    await openTab();
    expect([text('#cup-heading'), text('#cup-left'), text('#cup-hours')]).toEqual(['The Saturday Cup starts in', '01:00:00', `${cupHours(today)}, your time`]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(text('#cup-left')).toBe('00:59:50');
    expect([text('#cup-winner'), text('#cup-mine'), text('#btn-cup-play')]).toEqual(['Last winner: Thistle, 31 points', 'You had 14 points last time.', null]);
    expect([text('#cup-table-heading'), text('#cup-table-state'), table()])
      .toEqual([`Last cup: ${cupDay(last)}`, null, ['1 Thistle 9 31', '2 Moss 4 14', '3 Fox 4 14 *']]); // Moss had them first
    expect([...document.querySelectorAll<HTMLElement>('#lobby-cup [data-name-of]')].map((name) => name.dataset.nameOf)).toEqual(['sample1', 'sample1', 'sample2', 'me1']);
  });

  it('while it is on: the points and what comes next, the way to a ranked game, and the table of today', async () => {
    vi.setSystemTime(TODAY + HOUR);
    server.put({ [TODAY_ROWS]: { me1: row('Fox', 9, 3) } });
    await lobby(poster(server, 'me1', 'Fox'));
    await openTab();
    expect([text('#cup-heading'), text('#cup-left')?.slice(0, 5), text('#cup-winner')]).toEqual(['The Saturday Cup ends in', '02:00', null]);
    expect([text('#cup-mine'), text('#cup-table-heading'), table()])
      .toEqual(['You have 9 points: 3 won, 1 lost. The silver badge comes at 12.', 'The table', ['1 Fox 3 9 *']]);
    server.put({ [`${TODAY_ROWS}/sample1`]: row('Thistle', 10, 3), [`${TODAY_ROWS}/me1/p`]: 20 });
    await settle();
    expect([text('#cup-mine'), table()]).toEqual(['You have 20 points: 3 won, 1 lost.', ['1 Fox 3 20 *', '2 Thistle 3 10']]);
    expect(text('#btn-cup-play')).toBe('Play ranked');
    $('#btn-cup-play')!.click();
    expect($('#lobby-tab-play')!.getAttribute('aria-selected')).toBe('true');
  });

  it('after its hours: until when the last games count, and then it is the last cup', async () => {
    vi.setSystemTime(TODAY + 3.5 * HOUR);
    server.put({ [TODAY_ROWS]: { me1: row('Fox', 9, 3) }, [`cup/${today.k}/top`]: { u: 'me1', n: 'Fox', p: 9 } });
    await lobby(poster(server, 'me1', 'Fox'));
    await openTab();
    expect([text('#cup-heading'), text('#cup-hours'), text('#cup-mine'), text('#cup-table-heading'), text('#btn-cup-play')])
      .toEqual(['The last results count for', `Games that began before ${hourText(today.to)} still count.`, 'You have 9 points: 3 won, 1 lost.', 'The table', null]);
    await vi.advanceTimersByTimeAsync(HOUR);
    expect([text('#cup-heading'), text('#cup-left'), text('#cup-hours'), text('#cup-winner'), text('#cup-mine')])
      .toEqual([CUP_TEXT.none, null, null, 'Last winner: Fox, 9 points', 'You had 9 points last time.']);
    expect([text('#cup-table-heading'), table()]).toEqual([`Last cup: ${cupDay(today)}`, ['1 Fox 3 9 *']]);
  });

  it('a new cup begins with an empty table, and nobody has points', async () => {
    server.put({ [LAST_ROWS]: { me1: row('Fox', 14) } });
    const page = await lobby(poster(server, 'me1', 'Fox'));
    await openTab();
    expect(table()).toHaveLength(1);
    const seen: unknown[] = [];
    cupOf(page.ctx).subscribe(() => seen.push([cupOf(page.ctx).now.begun?.k, table(), text('#cup-table-state')]));
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(seen[0]).toEqual([today.k, null, CUP_TEXT.tableLoading]); // at no moment the last cup's table
    expect([text('#cup-mine'), table(), text('#cup-table-state')]).toEqual([CUP_TEXT.noPoints, null, CUP_TEXT.nobodyYet]);
    expect([page.listening(LAST_ROWS), page.listening(TODAY_ROWS)]).toEqual([0, 1]);
    server.put({ [TODAY_ROWS]: { me1: row('Fox', 1, 0) } });
    await settle();
    expect([text('#cup-mine'), table()]).toEqual(['You have 1 point: 0 won, 1 lost. The bronze badge comes at 6.', ['1 Fox 0 1 *']]);
  });

  it('who was not in the last cup reads nothing about points', async () => {
    server.put({ [LAST_ROWS]: { sample1: row('Thistle', 31, 9) } });
    await lobby(poster(server, 'me1', 'Fox'));
    await openTab();
    expect([text('#cup-heading'), text('#cup-mine'), table()]).toEqual(['The Saturday Cup starts in', null, ['1 Thistle 9 31']]);
  });

  it('the rules, with the points that count now', async () => {
    await lobby(poster(server, 'me1', 'Fox'));
    await openTab();
    const rules = () => [...document.querySelectorAll('.cup-rules p')].map((rule) => rule.textContent);
    expect(rules()).toEqual([
      'Every ranked game that begins in those hours counts. Come and go as you like.',
      'A win is 3 points, from the third in a row 4. A loss you played to the end is 1.',
      '6 points give the bronze badge, 12 silver, 20 gold. First place, with 12 or more, wears the crown until the next cup is over.',
    ]);
    server.put({ 'config/cup/win': 5 });
    await settle();
    expect(rules()[1]).toContain('A win is 5 points');
  });

  it('waits for the settings before it says that there is no cup', async () => {
    const opening = lobby(poster(server, 'me1', 'Fox'));
    $('#lobby-tab-cup')!.click();
    expect(text('#cup-heading')).toBe(CUP_TEXT.loading);
    await opening;
    expect(text('#cup-heading')).toBe('The Saturday Cup starts in');
  });

  it('what an account still lacks to play shows as soon as it is known', async () => {
    await lobby(poster(server, 'me1', 'Fox'));
    await openTab();
    expect(text('#btn-cup-play')).toBeNull(); // nothing, and no cup is on
    server.put({ 'profiles/me1': null });
    await settle();
    expect(text('#btn-cup-play')).toBe('Choose a username to play ranked');
  });

  it('a guest: how everybody stands, and what is missing to play', async () => {
    server.put({ [LAST_ROWS]: { sample1: row('Thistle', 31, 9) } });
    const page = await lobby(guest(server, 'me1'));
    await openTab();
    expect([text('#cup-mine'), text('#btn-cup-play'), table()]).toEqual([null, 'Create an account to play ranked', ['1 Thistle 9 31']]);
    mm.set(searching(Date.now()));
    expect(text('#btn-cup-play')).toBeNull(); // the way there would end the search
    mm.set({ phase: 'idle' });
    $('#btn-cup-play')!.click();
    expect(page.navigate).toHaveBeenCalledWith({ name: 'account' });
  });

  it('is followed while it is on screen only; what was read stays for when it is opened again', async () => {
    server.put({ [LAST_ROWS]: { me1: row('Fox', 14, 4) } });
    const page = await lobby(poster(server, 'me1', 'Fox'));
    expect(page.listening(LAST_ROWS)).toBe(0);
    await openTab();
    server.put({ 'config/cups/2026-12-26': times(TODAY + 7 * 24 * HOUR) }); // the cup says that something has changed
    await settle();
    expect(page.log.filter((entry) => entry.startsWith(`listen ${LAST_ROWS}?`))).toEqual([`listen ${LAST_ROWS}?orderByChild=p&limitToLast=${CUP_QUERY_MAX}`]);
    await openTab('play');
    expect(page.listening(LAST_ROWS)).toBe(0);
    server.put({ [`${LAST_ROWS}/me1/p`]: 15 });
    $('#lobby-tab-cup')!.click();
    expect(table()).toEqual(['1 Fox 4 14 *']);
    await settle();
    expect(table()).toEqual(['1 Fox 4 15 *']);
    close();
    expect(page.listening(LAST_ROWS)).toBe(0);
  });

  it('the lobby opened again, with everything there already, reads no table; closed, it follows nothing', async () => {
    server.put({ [LAST_ROWS]: { me1: row('Fox', 14, 4) } });
    const page = await lobby(poster(server, 'me1', 'Fox'));
    const cup = cupOf(page.ctx);
    const { subscribe } = cup;
    let live = 0;
    vi.spyOn(cup, 'subscribe').mockImplementation((listener) => {
      const off = subscribe(listener);
      live += 1;
      return () => { live -= 1; off(); };
    });
    const timers = vi.getTimerCount();
    const again = screenOf(page);
    await settle();
    expect([page.log.filter((entry) => entry.startsWith(`listen ${LAST_ROWS}?`)), live > 0]).toEqual([[], true]);
    again.destroy();
    expect([live, vi.getTimerCount()]).toEqual([0, timers]);
  });

  it('a table that can\'t be read says so; the rest stays', async () => {
    vi.mocked(console.warn).mockImplementation(() => {});
    server.mayRead = (path) => path !== LAST_ROWS;
    await lobby(poster(server, 'me1', 'Fox'));
    await openTab();
    expect([text('#cup-table-state'), table(), text('#cup-heading')]).toEqual([CUP_TEXT.tableFailed, null, 'The Saturday Cup starts in']);
  });

  it('without a cup in the calendar it says so; nobody played in one that is over', async () => {
    server.put({ 'config/cups': null });
    await lobby(poster(server, 'me1', 'Fox'));
    await openTab();
    expect([text('#cup-heading'), text('#cup-left'), text('#btn-cup-calendar'), text('#cup-table-heading'), text('#cup-table-state'), tile()]).toEqual([CUP_TEXT.none, null, null, null, null, null]);
    server.put({ 'config/cups': { [last.k]: times(LAST) } });
    await settle();
    expect([text('#cup-heading'), text('#btn-cup-calendar'), text('#cup-table-heading'), text('#cup-table-state')]).toEqual([CUP_TEXT.none, null, `Last cup: ${cupDay(last)}`, CUP_TEXT.nobody]);
  });

  it('names are text, whatever they are', async () => {
    server.put({ [LAST_ROWS]: { sample1: row(HOSTILE, 31, 9) }, [`cup/${last.k}/top`]: { u: 'sample1', n: HOSTILE, p: 31 } });
    await lobby(poster(server, 'me1', 'Fox'));
    await openTab();
    expect([document.querySelector('#lobby-cup img'), text('#cup-winner'), table()]).toEqual([null, `Last winner: ${HOSTILE}, 31 points`, [`1 ${HOSTILE} 9 31`]]);
  });

  it('the calendar file has every cup that is still to come', async () => {
    const files: Blob[] = [];
    const revoked: string[] = [];
    vi.stubGlobal('URL', Object.assign(class extends URL {}, {
      createObjectURL: (file: Blob) => { files.push(file); return 'blob:cup'; }, revokeObjectURL: (url: string) => void revoked.push(url),
    }));
    await lobby(poster(server, 'me1', 'Fox'));
    await openTab();
    $('#btn-cup-calendar')!.click();
    expect(text('#cup-saved')).toBe('Saved as saturday-cup.ics. Open it, and your calendar has the next cup.');
    expect([files[0].type, (await files[0].text()).match(/DTSTART:\S+/g)]).toEqual(['text/calendar', ['DTSTART:20261219T200000Z']]);
    await settle();
    expect(revoked).toEqual(['blob:cup']);
    vi.stubGlobal('URL', undefined);
    $('#btn-cup-calendar')!.click();
    expect(text('#cup-saved')).toBe(CUP_TEXT.failed);
  });
});

describe('the box on Play', () => {
  it('when the next one is, until when it is on, and then until when results count; it leads to the tab', async () => {
    await lobby(poster(server, 'me1', 'Fox'));
    expect(tile()).toEqual(['Saturday Cup', cupHours(today)]);
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(tile()).toEqual(['The Saturday Cup is on', `Every ranked game until ${hourText(today.to)} counts.`]);
    await vi.advanceTimersByTimeAsync(3 * HOUR);
    expect(tile()).toEqual(['Saturday Cup', `Games that began before ${hourText(today.to)} still count.`]);
    $('#btn-lobby-cup')!.click();
    expect($('#lobby-tab-cup')!.getAttribute('aria-selected')).toBe('true');
    $('#lobby-tab-play')!.click();
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(tile()).toBeNull();
  }, 30_000); // five hours of the lobby's clock, second by second

  it('the banner\'s clock leads there too', async () => {
    await lobby(poster(server, 'me1', 'Fox'));
    expect(text('#btn-banner-cup')).toContain(cupHours(today));
    $('#btn-banner-cup')!.click();
    expect($('#lobby-tab-cup')!.getAttribute('aria-selected')).toBe('true');
  });
});
