// @vitest-environment happy-dom
// The Saturday Cup in the real lobby (screens/lobby/CupPanel.ts, CupSignUp.ts): the tab, the box on Play,
// and signing up in both, on the fake database of chat-fakes.ts with the real page's cup (net/cup.ts). The
// clock's words and the calendar file: test/ui/cup.test.ts; how games are handed in: test/net/cup.test.ts;
// what signing up reads and sends: test/net/cup-sign-up.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { accountOf } from '../../src/net/account';
import { CUP_QUERY_MAX, CUP_SIGN_UP_GAP_MS, cupCountPath, cupEntryPath, cupRowsPath, cupStampPath, type CupRow } from '../../src/net/contract';
import { cupOf } from '../../src/net/cup';
import { cupSignUpOf } from '../../src/net/cupSignUp';
import { ENDS_SEARCH } from '../../src/net/matchmaking';
import { ANSWER_MS } from '../../src/net/waiting';
import { LobbyScreen } from '../../src/screens/LobbyScreen';
import { CUP_TEXT, cupPanel, cupTile } from '../../src/screens/lobby/CupPanel';
import { SIGN_UP_TEXT } from '../../src/screens/lobby/CupSignUp';
import * as panelItems from '../../src/screens/lobby/panel-items';
import type { LobbyPanel } from '../../src/screens/lobby/panels';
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
const [COUNT, ENTRY] = [cupCountPath(today.k), cupEntryPath(today.k, 'me1')];

const $ = (selector: string) => document.querySelector<HTMLElement>(selector);
const text = (selector: string) => ($(selector)!.closest('[hidden]') ? null : $(selector)!.textContent);
/** The table as the player sees it: place, name, won and points; `*` is the player's own row. */
const table = () => ($('#cup-table')!.hidden ? null : [...document.querySelectorAll('#cup-table tbody tr')]
  .map((tr) => `${[...tr.children].map((cell) => cell.textContent).join(' ')}${tr.matches('.is-me[aria-current="true"]') ? ' *' : ''}`));
const openTab = async (tab = 'cup') => { $(`#lobby-tab-${tab}`)!.click(); await settle(); };
const tile = () => ($('#lobby-cup-box')!.hidden ? null : [$('.lobby-tile-title')!.textContent, $('.lobby-tile-note')!.textContent]);
/** Signing up as the player sees it in `at`: the number, then the buttons and the words that show. */
const signUp = (at: 'cup' | 'cup-box') => [`#${at}-count`, `#btn-${at}-sign-up`, `#${at}-is-in`, `#btn-${at}-take-back`, `#btn-${at}-gate`, `#${at}-sign-up-note`].map(text).filter((words) => words !== null);

let server: FakeServer;
let mm: FakeMatchmaker;
let close: () => void = () => {};
/** Another tab, with nothing of the cup in it. */
const elsewhere: LobbyPanel = { id: 'elsewhere', place: 'profile', order: 1, mount: () => ({ el: document.createElement('div'), dispose() {} }) };
const screenOf = (page: FakePage) => new LobbyScreen(page.ctx, mm, {
  subscribeOnline: fakeOnline().subscribe, panels: [cupPanel, cupTile, elsewhere], account: accountOf(page.ctx), cup: cupOf(page.ctx),
});
async function lobby(page: FakePage): Promise<FakePage> {
  page.clockBehindMs = CLOCK_AHEAD_MS; // one clock for the page: it has not asked for the server's
  mm = new FakeMatchmaker();
  const screen = screenOf(page);
  document.body.replaceChildren(screen.getElement());
  close = () => {
    screen.destroy();
    cupSignUpOf(page.ctx).stop();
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

  it('what an account still lacks shows as soon as it is known, in one button: to sign up, or to play without a cup to sign up for', async () => {
    await lobby(poster(server, 'me1', 'Fox'));
    await openTab();
    expect([text('#btn-cup-play'), text('#btn-cup-gate')]).toEqual([null, null]); // nothing, and no cup is on
    server.put({ 'profiles/me1': null });
    await settle();
    expect([text('#btn-cup-play'), text('#btn-cup-gate')]).toEqual([null, 'Choose a username to sign up for the cup']);
    server.put({ 'config/cups': { [last.k]: times(LAST) } });
    await settle();
    expect([text('#btn-cup-play'), text('#btn-cup-gate')]).toEqual(['Choose a username to play ranked', null]);
  });

  it('a guest: how everybody stands, and what is missing to be one of them', async () => {
    server.put({ [LAST_ROWS]: { sample1: row('Thistle', 31, 9) }, [COUNT]: 14 });
    const page = await lobby(guest(server, 'me1'));
    await openTab();
    expect([text('#cup-mine'), text('#btn-cup-play'), table()]).toEqual([null, null, ['1 Thistle 9 31']]);
    for (const at of ['cup', 'cup-box'] as const) {
      await openTab(at === 'cup' ? 'cup' : 'play');
      expect(signUp(at)).toEqual(['14 players signed up', 'Create an account to sign up for the cup']);
      mm.set(searching(Date.now()));
      expect(text(`#${at}-gate`)).toBe(ENDS_SEARCH);
      mm.set({ phase: 'idle' });
      page.navigate.mockClear();
      $(`#btn-${at}-gate`)!.click();
      expect(page.navigate).toHaveBeenCalledExactlyOnceWith({ name: 'account' });
    }
    // Without a cup to sign up for, the way to ranked games is the one button.
    server.put({ 'config/cups': { [last.k]: times(LAST) } });
    await openTab();
    expect(text('#btn-cup-play')).toBe('Create an account to play ranked');
    mm.set(searching(Date.now()));
    expect(text('#btn-cup-play')).toBeNull(); // the way there would end the search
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

describe('signing up', () => {
  it('how many have, for everybody, in the box and in the tab', async () => {
    await lobby(guest(server, 'me1'));
    for (const at of ['cup-box', 'cup'] as const) {
      await openTab(at === 'cup' ? 'cup' : 'play');
      for (const [n, words] of [[null, 'Nobody has signed up yet'], [1, '1 player signed up'], [14, '14 players signed up'], [12_345, '12345 players signed up']] as const) {
        server.put({ [COUNT]: n });
        await settle();
        expect(text(`#${at}-count`)).toBe(words);
      }
    }
  });

  it('a number that isn\'t known keeps its place, and the button waits until it is known whether the player is in', async () => {
    vi.mocked(console.warn).mockImplementation(() => {});
    server.mayRead = (path) => path !== COUNT && path !== ENTRY;
    await lobby(poster(server, 'me1', 'Fox'));
    expect([signUp('cup-box'), $('#btn-cup-box-sign-up')]).toEqual([['…', 'Sign up', SIGN_UP_TEXT.why], expect.objectContaining({ disabled: true })]);
  });

  it('an account: in the box, and back in the tab', async () => {
    server.put({ [COUNT]: 13 });
    await lobby(poster(server, 'me1', 'Fox'));
    expect(signUp('cup-box')).toEqual(['13 players signed up', 'Sign up', "You don't have to: every ranked game in the cup's hours counts."]);
    $('#btn-cup-box-sign-up')!.click();
    expect($('#btn-cup-box-sign-up')).toMatchObject({ disabled: true });
    await settle(1_000);
    expect(signUp('cup-box')).toEqual(['14 players signed up', "You're in", 'Take it back']);
    await openTab();
    expect(signUp('cup')).toEqual(['14 players signed up', "You're in", 'Take it back']);
    $('#btn-cup-take-back')!.click();
    await settle(1_000);
    expect(signUp('cup')).toEqual(['13 players signed up', 'Sign up', SIGN_UP_TEXT.why]);
    expect([server.value(COUNT), server.value(ENTRY)]).toEqual([13, null]);
  });

  it('what went wrong is said in the place of the note, until the player comes back to it', async () => {
    const page = await lobby(poster(server, 'me1', 'Fox'));
    await openTab();
    const press = async () => { $('#btn-cup-sign-up')!.click(); await settle(1_000); return signUp('cup'); };
    server.put({ [cupStampPath('me1')]: { at: server.now() } });
    expect(await press()).toEqual(['Nobody has signed up yet', 'Sign up', 'You can sign up again in a minute']);
    server.put({ [cupStampPath('me1')]: null });
    server.rule = () => false;
    expect(await press()).toEqual(['Nobody has signed up yet', 'Sign up', "That didn't work. Try again"]);
    page.setConnected(false);
    expect(await press()).toEqual(['Nobody has signed up yet', 'Sign up', 'No connection. Try again when it is back']);
    page.setConnected(true);
    await openTab('play');
    await openTab();
    expect(signUp('cup')).toEqual(['Nobody has signed up yet', 'Sign up', SIGN_UP_TEXT.why]);
    server.rule = () => true;
    expect(await press()).toEqual(['1 player signed up', "You're in", 'Take it back']);
  });

  it('what is no longer true goes by itself: the connection is back, the minute is over, or the number and the row have changed', async () => {
    const page = await lobby(poster(server, 'me1', 'Fox'));
    const press = async () => { $('#btn-cup-box-sign-up')!.click(); await settle(1_000); return signUp('cup-box').at(-1); };
    page.setConnected(false);
    expect(await press()).toBe(SIGN_UP_TEXT.problem.offline);
    page.setConnected(true);
    await settle();
    expect(signUp('cup-box').at(-1)).toBe(SIGN_UP_TEXT.why);
    server.put({ [cupStampPath('me1')]: { at: server.now() } });
    expect(await press()).toBe(SIGN_UP_TEXT.problem.early);
    await vi.advanceTimersByTimeAsync(CUP_SIGN_UP_GAP_MS - 2_000);
    expect(signUp('cup-box').at(-1)).toBe(SIGN_UP_TEXT.problem.early);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(signUp('cup-box').at(-1)).toBe(SIGN_UP_TEXT.why);
    server.put({ [cupStampPath('me1')]: null });
    server.rule = () => false;
    expect(await press()).toBe(SIGN_UP_TEXT.problem.refused);
    server.put({ [ENTRY]: server.now(), [COUNT]: 1 }); // they did it in another tab
    await settle();
    server.put({ [ENTRY]: null, [COUNT]: 0 }); // and took it back there
    await settle();
    expect(signUp('cup-box')).toEqual(['Nobody has signed up yet', 'Sign up', SIGN_UP_TEXT.why]);
  });

  it('no answer: it says so until there is one, and nothing can be pressed', async () => {
    vi.mocked(console.warn).mockImplementation(() => {});
    const page = await lobby(poster(server, 'me1', 'Fox'));
    server.rule = ({ root }) => root(ENTRY) === null; // sent twice, it counts once
    page.loseAnswers = 1;
    $('#btn-cup-box-sign-up')!.click();
    await settle(ANSWER_MS + 1_000);
    expect(signUp('cup-box').slice(1)).toEqual(["You're in", 'Take it back', 'No answer yet. Keep the game open until the connection is back']);
    await openTab();
    expect([signUp('cup').at(-1), $('#btn-cup-take-back')]).toEqual([SIGN_UP_TEXT.unanswered, expect.objectContaining({ disabled: true })]);
    expect($('#cup-sign-up')!.hasAttribute('data-unfinished')).toBe(true); // no update restarts the app now (ui/UpdateBar.ts): the answer would be lost
    page.setConnected(true);
    await settle();
    expect($('#cup-sign-up')!.hasAttribute('data-unfinished')).toBe(false);
    expect([signUp('cup'), $('#btn-cup-take-back')]).toEqual([['1 player signed up', "You're in", 'Take it back'], expect.objectContaining({ disabled: false })]);
  });

  it('while the cup is on: who has points is in, and there is no way back', async () => {
    vi.setSystemTime(TODAY + HOUR);
    server.put({ [COUNT]: 2, [ENTRY]: 5 });
    await lobby(poster(server, 'me1', 'Fox'));
    expect(signUp('cup-box')).toEqual(['2 players signed up', "You're in", 'Take it back']);
    server.put({ [TODAY_ROWS]: { me1: row('Fox', 9, 3) } });
    await settle();
    expect(signUp('cup-box')).toEqual(['2 players signed up', "You're in"]);
    await openTab();
    expect([signUp('cup'), text('#btn-cup-play')]).toEqual([['2 players signed up', "You're in"], 'Play ranked']);
  });

  it('after its hours it is about the next one, and says when that is; without one there is nothing to sign up for', async () => {
    vi.setSystemTime(TODAY + 3 * HOUR - 1_000);
    const next = cup('2026-12-26', TODAY + 7 * 24 * HOUR);
    server.put({ [`config/cups/${next.k}`]: times(next.from), [COUNT]: 9, [ENTRY]: 5, [TODAY_ROWS]: { me1: row('Fox', 9, 3) }, [cupCountPath(next.k)]: 2 });
    await lobby(poster(server, 'me1', 'Fox'));
    expect([text('#cup-box-day'), signUp('cup-box')]).toEqual([null, ['9 players signed up', "You're in"]]);
    await vi.advanceTimersByTimeAsync(2_000);
    for (const at of ['cup-box', 'cup'] as const) {
      await openTab(at === 'cup' ? 'cup' : 'play');
      expect([text(`#${at}-day`), signUp(at)]).toEqual([`Next cup: ${cupDay(next)}`, ['2 players signed up', 'Sign up', SIGN_UP_TEXT.why]]);
    }
    server.put({ [`config/cups/${next.k}`]: null });
    await settle();
    expect(signUp('cup')).toEqual([]);
    await openTab('play');
    expect([signUp('cup-box'), tile()]).toEqual([[], ['Saturday Cup', `Games that began before ${hourText(today.to)} still count.`]]);
  });

  it('whoever uses the keyboard goes on with the button that takes the other\'s place', async () => {
    await lobby(poster(server, 'me1', 'Fox'));
    for (const [button, next] of [['sign-up', 'take-back'], ['take-back', 'sign-up']]) {
      const pressed = $(`#btn-cup-box-${button}`)!;
      pressed.focus();
      pressed.dispatchEvent(new MouseEvent('click', { detail: 0 }));
      await settle(1_000);
      expect(document.activeElement?.id).toBe(`btn-cup-box-${next}`);
    }
  });

  it('and with the same one when nothing came of it: a browser takes the focus from a button that can not be pressed', async () => {
    await lobby(poster(server, 'me1', 'Fox'));
    server.rule = () => false;
    const pressed = $('#btn-cup-box-sign-up')!;
    pressed.focus();
    pressed.dispatchEvent(new MouseEvent('click', { detail: 0 }));
    expect(pressed).toMatchObject({ disabled: true });
    pressed.blur();
    await settle(1_000);
    expect([document.activeElement?.id, signUp('cup-box').at(-1)]).toEqual(['btn-cup-box-sign-up', SIGN_UP_TEXT.problem.refused]);
  });

  it('is read only where it shows: one number, and for an account its own row', async () => {
    const page = await lobby(poster(server, 'me1', 'Fox'));
    const listening = () => [page.listening(COUNT), page.listening(ENTRY)];
    expect(listening()).toEqual([1, 1]);
    await openTab();
    expect(listening()).toEqual([1, 1]);
    await openTab('profile');
    expect(listening()).toEqual([0, 0]);
    await openTab('play');
    expect(listening()).toEqual([1, 1]);
    close();
    expect(listening()).toEqual([0, 0]);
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
