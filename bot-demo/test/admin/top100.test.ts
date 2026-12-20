// @vitest-environment happy-dom
// The staff's Top 100 tab (admin/top100/Top100Tab.ts) on the fake database of chat-fakes.ts: the
// list reads nothing but the board, a row's games are read when it is opened, the two warnings,
// the ranked ban and its lifting, and that the tab closes when the admin role is taken away. The
// real rules (a ban as admin, refused for a mod) are in test/net/leaderboard.emulator.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ACT_TEXT } from '../../src/admin/acts';
import { fieldTime, timeOfField } from '../../src/admin/dateField';
import { BANS_TEXT } from '../../src/admin/top100/RankedBans';
import { DEFAULT_BAN_MS, HOW, T100_TEXT, top100Tab } from '../../src/admin/top100/Top100Tab';
import { tabsFor, type AdminTabContext } from '../../src/admin/registry';
import * as tabItems from '../../src/admin/tab-items';
import type { HistoryRow } from '../../src/net/contract';
import type { FirebaseClient } from '../../src/net/firebase';
import { leaderboardOf } from '../../src/net/leaderboard';
import { timeText } from '../../src/net/rate';
import { SANCTION_FOREVER } from '../../src/net/social-contract';
import { MOD_TEXT } from '../../src/net/mod';
import { STAFF_TEXT } from '../../src/net/staff';
import type { MountedItem } from '../../src/screens/match/chrome';
import { displayText } from '../../src/ui/sanitize';
import { productionConfig } from '../../tools/config/lib/config.mjs';
import { FakeServer, guest, settle, type FakePage } from '../net/chat-fakes';
import { FakeMatchmaker } from '../screens/lobby-fakes';

const NOON = Date.UTC(2026, 11, 17, 12, 0);
const ME = 'boss1';
const HOSTILE = '<img src=x onerror="window.hit = 1">';
const MID = (i: number) => `-Nmatch${String(i).padStart(13, '0')}`;

let server: FakeServer;
let mounted: MountedItem[] = [];
let pushes = 0;

/** The admin's page: its database can make push ids too, as the SDK's push() does. */
function admin(uid = ME): { page: FakePage; ctx: AdminTabContext } {
  server.put({ [`admins/${uid}`]: true });
  const page = guest(server, uid);
  const database = { ...page.client.sdk.database, push: () => ({ key: `-Nlog${String(++pushes).padStart(15, '0')}` }) };
  const client = { ...page.client, sdk: { ...page.client.sdk, database } } as unknown as FirebaseClient;
  return { page, ctx: { ...page.ctx, client, mm: new FakeMatchmaker(), role: 'admin' } };
}
/** The tab, on the page, after everything has arrived. */
async function mount(ctx: AdminTabContext): Promise<HTMLElement> {
  const item = top100Tab.mount(ctx);
  mounted.push(item);
  item.update?.();
  document.body.replaceChildren(item.el!);
  await settle();
  return item.el!;
}
function board(...rows: Array<[string, number, string?]>): void {
  server.put({ 'lb/S1': Object.fromEntries(rows.map(([uid, r, n]) => [uid, { r, n: n ?? uid.toUpperCase() }])) });
}
function history(uid: string, ...games: Array<[string, boolean, Partial<HistoryRow>?]>): void {
  server.put({
    [`history/${uid}`]: Object.fromEntries(games.map(([o, w, extra], i) => [MID(i), {
      o, n: o.toUpperCase(), w, d: w ? 16 : -16, r: 1500 + i, why: 'game', at: NOON - 3_600_000 + i * 60_000, ...extra,
    }])),
  });
}
const $ = (root: ParentNode, selector: string) => root.querySelector<HTMLElement>(selector);
const text = (root: ParentNode, selector: string) => $(root, selector)?.textContent ?? null;
const rows = (root: ParentNode, table: string) => [...root.querySelectorAll(`${table} tbody tr`)].map((tr) => [...tr.querySelectorAll('td')].map((td) => td.textContent).join(' | '));
const reads = (page: FakePage) => page.log.filter((entry) => entry.startsWith('get '));
async function review(root: HTMLElement, uid: string): Promise<void> {
  $(root, `tr[data-uid="${uid}"] .t100-open`)!.click();
  await settle();
}
function input(root: HTMLElement, selector: string, value: string): void {
  const field = $(root, selector) as HTMLInputElement;
  field.value = value;
  field.dispatchEvent(new Event('input', { bubbles: true }));
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOON });
  vi.spyOn(console, 'error');
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  server = new FakeServer();
  server.put({ config: productionConfig() });
  // Only admins write ranked bans and their log entries, as the rules say.
  server.rule = ({ uid, updates }) => !Object.keys(updates).some((path) => path.startsWith('mod/')) || server.value(`admins/${uid}`) === true;
});
afterEach(() => {
  for (const item of mounted.splice(0)) item.dispose();
  document.body.replaceChildren();
  expect(console.error).not.toHaveBeenCalled();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('the tab', () => {
  it('is listed, for admins only', () => {
    expect(Object.values(tabItems)).toContain(top100Tab);
    expect([top100Tab.id, top100Tab.label, top100Tab.minRole]).toEqual(['top-100', 'Top 100', 'admin']);
    expect([tabsFor('admin', [top100Tab]), tabsFor('mod', [top100Tab]), tabsFor(null, [top100Tab])]).toEqual([[top100Tab], [], []]);
  });

  it('lists the board, and reads nothing of the players behind it', async () => {
    board(['ann', 1810], ['bob', 1650], ['cat', 1650], ['dan', 1180]);
    const { page, ctx } = admin();
    const root = await mount(ctx);
    expect(rows(root, '.t100-table')).toEqual([
      '1 | ANN | Grand Master | 1810 | Review',
      '2 | BOB | Master | 1650 | Review',
      '2 | CAT | Master | 1650 | Review',
      '4 | DAN | Apprentice | 1180 | Review',
    ]);
    expect(reads(page)).toEqual(['get lb/S1?orderByChild=r&limitToLast=100']);
    expect(text(root, '#t100-as-of')).toBe(`As of ${timeText(leaderboardOf(ctx.client).board!.at, Date.now())}`);
    expect($(root, 'tr[data-uid="bob"] .t100-open')!.getAttribute('aria-label')).toBe('Review BOB');
  });

  it('names are text, inside <bdi>, in the list, the games and the opponents', async () => {
    board(['ann', 1810, HOSTILE], ['bob', 1700, '\u202Eevil\u200B']);
    history('ann', [`eve`, true, { n: HOSTILE }]);
    const { ctx } = admin();
    const root = await mount(ctx);
    expect([...root.querySelectorAll('.t100-player bdi')].map((bdi) => bdi.textContent)).toEqual([displayText(HOSTILE), 'evil']);
    await review(root, 'ann');
    expect([...root.querySelectorAll('bdi')].map((bdi) => bdi.textContent)).toEqual(Array(3).fill(displayText(HOSTILE)));
    expect(root.querySelector('img')).toBeNull();
  });

  it('the board can be refreshed once a minute; back to the list reads nothing', async () => {
    board(['ann', 1810]);
    history('ann');
    const { page, ctx } = admin();
    const root = await mount(ctx);
    const refresh = () => $(root, '#btn-t100-refresh') as HTMLButtonElement;
    expect(refresh().disabled).toBe(true);
    await review(root, 'ann');
    $(root, '#btn-t100-back')!.click();
    await settle();
    expect(reads(page).filter((entry) => entry.startsWith('get lb/'))).toHaveLength(1);
    await settle(60_000);
    expect(refresh().disabled).toBe(false);
    board(['ann', 1810], ['bob', 1900]);
    refresh().click();
    await settle();
    expect(rows(root, '.t100-table')).toHaveLength(2);
  });

  it('nobody on the board yet', async () => {
    const root = await mount(admin().ctx);
    expect(text(root, '#t100-status')).toBe(T100_TEXT.empty);
    expect(root.querySelectorAll('.t100-table tbody tr')).toHaveLength(0);
  });

  it('unavailable without a season; a board that can\'t be read says so', async () => {
    server.put({ 'config/season': null });
    const root = await mount(admin().ctx);
    expect(text(root, '#t100-status')).toBe(T100_TEXT.closed);
    server.put({ config: productionConfig() });
    const other = admin('boss2');
    other.page.failReads.set('lb/S1', new Error('Permission denied'));
    expect(text(await mount(other.ctx), '#t100-status')).toBe(T100_TEXT.failed);
  });
});

describe('one row, opened', () => {
  it('answers for a view that was left are dropped: back to the list before the games came', async () => {
    board(['ann', 1810], ['bob', 1700]);
    history('ann', ['fox', true]);
    const { ctx } = admin();
    const root = await mount(ctx);
    $(root, 'tr[data-uid="ann"] .t100-open')!.click();
    $(root, '#btn-t100-back')!.click();
    await settle();
    expect(root.querySelector('#t100-games, #t100-ban')).toBeNull();
    expect(rows(root, '.t100-table')).toHaveLength(2);
    $(root, 'tr[data-uid="bob"] .t100-open')!.click();
    await settle();
    expect(text(root, '#t100-title')).toBe('2. BOB');
    expect(root.querySelector('#t100-games')).toBeNull(); // bob has no games; ann's never arrive here
  });

  it('reads that player\'s last games, and the games count of each opponent of a win, and the ban', async () => {
    board(['ann', 1810], ['bob', 1650]);
    history('ann', ['fox', true], ['fox', true], ['eve', false], ['bob', true]);
    server.put({ 'ratings/fox': { r: 1200, g: 12 }, 'ratings/bob': { r: 1650, g: 80 }, 'ratings/eve': { r: 1400, g: 30 } });
    const { page, ctx } = admin();
    const root = await mount(ctx);
    page.log.length = 0;
    await review(root, 'ann');
    expect(reads(page).toSorted()).toEqual([
      'get history/ann?orderByChild=at&limitToLast=50',
      'get mod/rb/ann',
      'get ratings/bob/g',
      'get ratings/fox/g',
    ]);
    expect(text(root, '#t100-title')).toBe('1. ANN');
    expect(rows(root, '#t100-games')).toEqual([
      `${timeText(NOON - 3_600_000 + 180_000, Date.now())} | BOB (80) | Won | +16 | 1503 | played out`,
      `${timeText(NOON - 3_600_000 + 120_000, Date.now())} | EVE | Lost | −16 | 1502 | played out`,
      `${timeText(NOON - 3_600_000 + 60_000, Date.now())} | FOX (12) | Won | +16 | 1501 | played out`,
      `${timeText(NOON - 3_600_000, Date.now())} | FOX (12) | Won | +16 | 1500 | played out`,
    ]);
    expect([...root.querySelectorAll('#t100-opponents li')].map((li) => li.textContent)).toEqual(['FOX: 2 wins, 12 ranked games', 'BOB: 1 win, 80 ranked games']);
    expect(text(root, '#t100-ban-state')).toBe(T100_TEXT.notBanned);
  });

  it('the warnings, in plain words', async () => {
    board(['ann', 1810], ['bob', 1700], ['cat', 1600]);
    history('ann', ['fox', true], ['fox', true], ['fox', true], ['eve', true]);
    history('bob', ...'abcdefghij'.split('').map((o): [string, boolean] => [`${o}x`, true]));
    history('cat', ['fox', true], ['bob', true], ['eve', true], ['dan', true], ['amy', true]);
    server.put({ 'ratings/fox': { g: 3 }, 'ratings/eve': { g: 400 }, 'ratings/bob': { g: 30 }, 'ratings/dan': { g: 5 }, 'ratings/amy': { g: 2 } });
    for (const x of 'abcdefghij') server.put({ [`ratings/${x}x`]: { g: 100 } });
    const { ctx } = admin();
    const root = await mount(ctx);
    await review(root, 'ann');
    expect([...root.querySelectorAll('#t100-warnings .t100-warn')].map((p) => p.textContent)).toEqual([
      'More than half of the wins come from 2 or fewer opponents: 4 of 4.',
      'More than half of the wins come from opponents with fewer than 15 ranked games: 3 of 4.',
    ]);
    $(root, '#btn-t100-back')!.click();
    await settle();
    await review(root, 'bob');
    expect(text(root, '#t100-warnings')).toBe('WarningsNo warning in the last 10 games.');
    $(root, '#btn-t100-back')!.click();
    await settle();
    await review(root, 'cat');
    expect([...root.querySelectorAll('#t100-warnings .t100-warn')].map((p) => p.textContent)).toEqual([
      'More than half of the wins come from opponents with fewer than 15 ranked games: 3 of 5.',
    ]);
  });

  it('every way a game ends has its words', async () => {
    board(['ann', 1810]);
    const whys = Object.keys(HOW) as Array<keyof typeof HOW>;
    history('ann', ...whys.map((why): [string, boolean, Partial<HistoryRow>] => ['fox', false, { why }]));
    const root = await mount(admin().ctx);
    await review(root, 'ann');
    expect(rows(root, '#t100-games').map((line) => line.split(' | ').at(-1))).toEqual(whys.map((why) => HOW[why]).toReversed());
    expect(new Set(Object.values(HOW)).size).toBe(whys.length);
  });

  it('the games can\'t be read: the reason, and Try again', async () => {
    board(['ann', 1810]);
    history('ann', ['fox', true]);
    const { page, ctx } = admin();
    const root = await mount(ctx);
    page.failReads.set('history/ann', new Error('Client is offline'));
    await review(root, 'ann');
    expect(text(root, '#t100-status')).toBe(T100_TEXT.unreadable);
    $(root, '#btn-t100-retry')!.click();
    await settle();
    expect(rows(root, '#t100-games')).toHaveLength(1);
    expect(console.warn).toHaveBeenCalledTimes(1);
  });

  it('the name opens the profile', async () => {
    board(['ann', 1810]);
    history('ann');
    const { page, ctx } = admin();
    const root = await mount(ctx);
    await review(root, 'ann');
    expect($(root, '#t100-profile')!.getAttribute('href')).toBe('#/profile/ann');
    $(root, '#t100-profile')!.click();
    expect(page.navigate).toHaveBeenCalledWith({ name: 'profile', uid: 'ann' });
  });
});

describe('the ranked ban', () => {
  async function opened(uid = 'ann') {
    board(['ann', 1810], [ME, 1700]);
    history(uid);
    const made = admin();
    const root = await mount(made.ctx);
    await review(root, uid);
    return { ...made, root };
  }

  it('until a date, with a reason: one update with its log entry; then lifted again', async () => {
    const { root } = await opened();
    const until = $(root, '#t100-until') as HTMLInputElement;
    expect(timeOfField(until.value)).toBe(timeOfField(fieldTime(NOON + 5_000 + DEFAULT_BAN_MS)));
    input(root, '#t100-why', '  farming with alts  ');
    $(root, '#btn-t100-ban')!.click();
    expect(text(root, '#t100-ban-result')).toBe('One moment…');
    expect(($(root, '#btn-t100-ban') as HTMLButtonElement).disabled).toBe(true);
    await settle();
    const ban = server.value('mod/rb/ann');
    expect(ban).toMatchObject({ until: timeOfField(until.value), why: 'farming with alts' });
    expect(server.value(`mod/log/${ban.log}`)).toEqual({ by: ME, act: 'rban', tgt: 'ann', until: ban.until, why: 'farming with alts', at: ban.at });
    expect(text(root, '#t100-ban-state')).toBe(T100_TEXT.bannedUntil(timeText(ban.until, Date.now()), 'farming with alts'));
    expect(text(root, '#t100-ban-result')).toBe(STAFF_TEXT.banned);

    input(root, '#t100-why', 'wrong player');
    $(root, '#btn-t100-lift')!.click();
    await settle();
    const lifted = server.value('mod/rb/ann');
    expect(lifted).toMatchObject({ why: 'wrong player', until: lifted.at });
    expect(server.value(`mod/log/${lifted.log}`)).toMatchObject({ act: 'rban', until: lifted.at, why: 'wrong player' });
    expect(text(root, '#t100-ban-state')).toBe(T100_TEXT.banEnded(timeText(lifted.until, Date.now()), 'wrong player'));
    expect(text(root, '#t100-ban-result')).toBe(STAFF_TEXT.banLifted);
    expect($(root, '#btn-t100-ban')).not.toBeNull();
  });

  it('for good', async () => {
    const { root } = await opened();
    ($(root, '#t100-for-good') as HTMLInputElement).click();
    expect(($(root, '#t100-until') as HTMLInputElement).disabled).toBe(true);
    input(root, '#t100-why', 'cheating');
    $(root, '#btn-t100-ban')!.click();
    await settle();
    expect(server.value('mod/rb/ann/until')).toBe(SANCTION_FOREVER);
    expect(text(root, '#t100-ban-state')).toBe(T100_TEXT.bannedForGood('cheating'));
  });

  it.each<[string, string, string, string]>([
    ['without a reason', '   ', '', MOD_TEXT.reason],
    ['until a time that has passed', 'x', fieldTime(NOON - 3_600_000), STAFF_TEXT.banPast],
    ['without a time', 'x', 'nonsense', STAFF_TEXT.banPast],
  ])('%s: told, nothing written, and the form can be used again', async (_name, why, until, said) => {
    const { root } = await opened();
    input(root, '#t100-why', why);
    if (until !== '') input(root, '#t100-until', until);
    $(root, '#btn-t100-ban')!.click();
    await settle();
    expect(text(root, '#t100-ban-result')).toBe(said);
    expect(server.asked).toEqual([]);
    expect(($(root, '#btn-t100-ban') as HTMLButtonElement).disabled).toBe(false);
  });

  it('refused by the rules: said so, and the form can be used again', async () => {
    const { root } = await opened();
    server.rule = () => false;
    input(root, '#t100-why', 'x');
    $(root, '#btn-t100-ban')!.click();
    await settle();
    expect(text(root, '#t100-ban-result')).toBe(STAFF_TEXT.banRefused);
    expect(server.value('mod')).toBeNull();
    expect(($(root, '#btn-t100-ban') as HTMLButtonElement).disabled).toBe(false);
  });

  it('no form on one\'s own row', async () => {
    board([ME, 1700]);
    history(ME);
    const { ctx } = admin();
    const root = await mount(ctx);
    await review(root, ME);
    expect($(root, '#btn-t100-ban')).toBeNull();
    expect(text(root, '#t100-ban')).toContain(T100_TEXT.self);
  });

  it('a ban that runs is shown with its end and reason, and only Lift is offered', async () => {
    server.put({ 'mod/rb/ann': { until: NOON + 86_400_000, why: 'farming', at: NOON - 5, log: '-Nlog000000000000999' } });
    const { root } = await opened();
    expect(text(root, '#t100-ban-state')).toBe(T100_TEXT.bannedUntil(timeText(NOON + 86_400_000, Date.now()), 'farming'));
    expect([$(root, '#btn-t100-lift') !== null, $(root, '#btn-t100-ban')]).toEqual([true, null]);
  });

  it('a ban that the owner set in the console, with nothing but its end, is shown and can be lifted', async () => {
    server.put({ 'mod/rb/ann': { until: NOON + 86_400_000 } });
    const { root } = await opened();
    expect(text(root, '#t100-ban-state')).toBe(`Banned from ranked until ${timeText(NOON + 86_400_000, Date.now())}.`);
    expect($(root, '#btn-t100-ban')).toBeNull();
    $(root, '#btn-t100-lift')!.click();
    await settle();
    const lifted = server.value('mod/rb/ann');
    expect(lifted.until).toBe(lifted.at);
    expect(text(root, '#t100-ban-result')).toBe(STAFF_TEXT.banLifted);
  });

  // Review social, S3: the rules take any string as a ban's reason, so it is shown through displayText().
  it.each([
    ['for good, an override (U+202E) at its start', { until: SANCTION_FOREVER, why: '‮farming with alts' }, () => T100_TEXT.bannedForGood('farming with alts')],
    ['until a date, an isolate (U+2067 … U+2069)', { until: NOON + 86_400_000, why: '⁧farming‏ with alts⁩' },
      () => T100_TEXT.bannedUntil(timeText(NOON + 86_400_000, Date.now()), 'farming with alts')],
    ['ended, a reason with nothing to see in it', { until: NOON - 60_000, why: '‮​' }, () => `An earlier ranked ban ended ${timeText(NOON - 60_000, Date.now())}.`],
    ['for good, no reason at all', { until: SANCTION_FOREVER, why: '' }, () => 'Banned from ranked for good.'],
  ])('a stored reason is shown as stored text: %s', async (_, row, expected) => {
    server.put({ 'mod/rb/ann': { ...row, at: NOON - 120_000, log: '-Nlog000000000000999' } });
    const { root } = await opened();
    expect(text(root, '#t100-ban-state')).toBe(expected());
    expect(text(root, '#t100-ban-state')).not.toMatch(/[​-‏‪-‮⁦-⁩]/);
  });
});

describe('the list of ranked bans, above the board', () => {
  const HOUR = 3_600_000;
  const ban = (uid: string, until: number, more: object = {}) => ({ [`mod/rb/${uid}`]: { until, why: 'farming', at: NOON - HOUR, log: '-Nlog000000000000999', ...more } });
  const named = (uid: string, n: string) => ({ [`profiles/${uid}/n`]: n });
  const bans = (root: ParentNode) => [...root.querySelectorAll<HTMLElement>('#t100-bans-list > li')];
  const uids = (root: ParentNode) => bans(root).map((row) => row.dataset.uid);
  const lines = (row: HTMLElement) => [...row.querySelectorAll(':scope > p')].map((p) => p.textContent).filter((line) => line !== '');
  const field = (row: HTMLElement) => row.querySelector<HTMLInputElement>('input')!;
  const shown = (node: HTMLElement | null) => node !== null && node.closest('[hidden]') === null;
  const press = (row: HTMLElement, label: string) => [...row.querySelectorAll('button')].find((button) => button.textContent === label && shown(button))!.click();
  const submit = (row: HTMLElement) => row.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  const notice = () => document.querySelector<HTMLElement>('#friends-notice:not([hidden])')?.textContent ?? null;

  it('who is banned now, also players who are not on the board, each with the end and the reason', async () => {
    board(['ann', 1810]);
    server.put({ ...named('fox', 'Fox'), ...named('eve', 'Eve'), ...ban('fox', NOON + HOUR), ...ban('gus', NOON - HOUR), 'mod/rb/eve': { until: SANCTION_FOREVER } });
    const root = await mount(admin().ctx);
    const sure = server.now();
    expect(bans(root).map(lines)).toEqual([
      ['Fox fox', `Banned from ranked until ${timeText(NOON + HOUR, sure)}, since ${timeText(NOON - HOUR, sure)}`, 'Reason: farming'],
      ['Eve eve', 'Banned from ranked for good'],
    ]);
    expect([text(root, '#t100-bans-title'), text(root, '#t100-bans-summary'), text(root, '#t100-bans-status')]).toEqual(['Ranked bans', '2 running', '']);
    expect($(root, '#t100-bans')!.compareDocumentPosition($(root, '.t100-table')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('nobody is banned: it says so', async () => {
    board(['ann', 1810]);
    const root = await mount(admin().ctx);
    expect([text(root, '#t100-bans-status'), bans(root)]).toEqual([BANS_TEXT.empty, []]);
  });

  it('Lift asks for a reason in the row, writes it with the log entry, and the row leaves the list', async () => {
    server.put(ban('fox', NOON + HOUR));
    const root = await mount(admin().ctx);
    const [row] = bans(root);
    expect(shown(field(row))).toBe(false);
    press(row, 'Lift');
    expect([shown(field(row)), document.activeElement === field(row)]).toEqual([true, true]);
    field(row).value = ' wrong player ';
    submit(row);
    await settle();
    const lifted = server.value('mod/rb/fox');
    expect(lifted).toMatchObject({ until: lifted.at, why: 'wrong player' });
    expect(server.value(`mod/log/${lifted.log}`)).toEqual({ by: ME, act: 'rban', tgt: 'fox', until: lifted.at, why: 'wrong player', at: lifted.at });
    expect([notice(), uids(root), text(root, '#t100-bans-status')]).toEqual([STAFF_TEXT.banLifted, [], BANS_TEXT.empty]);
  });

  it('Cancel writes nothing; a refusal says so, and the ban is still in the list', async () => {
    server.put(ban('fox', NOON + HOUR));
    const root = await mount(admin().ctx);
    press(bans(root)[0], 'Lift');
    press(bans(root)[0], 'Cancel');
    expect([shown(field(bans(root)[0])), document.activeElement?.textContent]).toEqual([false, 'Lift']);
    expect(server.asked).toEqual([]);
    server.rule = () => false;
    press(bans(root)[0], 'Lift');
    submit(bans(root)[0]);
    await settle();
    expect([notice(), uids(root)]).toEqual([STAFF_TEXT.banRefused, ['fox']]);
    press(bans(root)[0], 'Lift'); // and it can be tried again
    expect(field(bans(root)[0]).disabled).toBe(false);
  });

  it('without a connection nothing is written, and what was typed stays', async () => {
    server.put(ban('fox', NOON + HOUR));
    const { page, ctx } = admin();
    const root = await mount(ctx);
    press(bans(root)[0], 'Lift');
    field(bans(root)[0]).value = 'appeal';
    page.setConnected(false);
    submit(bans(root)[0]);
    await settle();
    expect([notice(), field(bans(root)[0]).value, field(bans(root)[0]).disabled]).toEqual([MOD_TEXT.offline, 'appeal', false]);
    page.setConnected(true);
    await settle();
    expect(server.asked).toEqual([]);
  });

  it('is live: a new ban comes in without touching a reason that is being typed, and one that ends leaves', async () => {
    server.put(ban('fox', NOON + HOUR));
    const root = await mount(admin().ctx);
    press(bans(root)[0], 'Lift');
    const typing = field(bans(root)[0]);
    typing.value = 'app';
    server.put(ban('gus', NOON + 2 * HOUR, { at: NOON }));
    await settle();
    expect(uids(root)).toEqual(['gus', 'fox']);
    expect([document.activeElement === typing, typing.isConnected, typing.value]).toEqual([true, true, 'app']);
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(uids(root)).toEqual(['gus']);
  });

  it('one\'s own ban has no Lift: another admin lifts it', async () => {
    server.put(ban(ME, NOON + HOUR));
    const root = await mount(admin().ctx);
    expect([bans(root)[0].querySelector('button'), lines(bans(root)[0]).at(-1)]).toEqual([null, BANS_TEXT.yours]);
  });

  it('stands beside the board only, not in a player\'s view; back in the list it is as it was', async () => {
    board(['ann', 1810]);
    history('ann');
    server.put(ban('fox', NOON + HOUR));
    const { page, ctx } = admin();
    const root = await mount(ctx);
    await review(root, 'ann');
    expect($(root, '#t100-bans')).toBeNull();
    server.put(ban('gus', NOON + 2 * HOUR, { at: NOON }));
    $(root, '#btn-t100-back')!.click();
    await settle();
    expect(uids(root)).toEqual(['gus', 'fox']);
    expect(page.log.filter((entry) => entry.startsWith('listen mod/rb'))).toHaveLength(1);
  });

  it('a ban that a player\'s view gives is in the list, and a lifted one is not', async () => {
    board(['ann', 1810]);
    history('ann');
    const root = await mount(admin().ctx);
    await review(root, 'ann');
    input(root, '#t100-why', 'farming with alts');
    $(root, '#btn-t100-ban')!.click();
    await settle();
    $(root, '#btn-t100-back')!.click();
    await settle();
    expect(uids(root)).toEqual(['ann']);
    expect(lines(bans(root)[0]).at(-1)).toBe('Reason: farming with alts');
    await review(root, 'ann');
    $(root, '#btn-t100-lift')!.click();
    await settle();
    $(root, '#btn-t100-back')!.click();
    await settle();
    expect(uids(root)).toEqual([]);
  });

  it('goes with the role, and comes back with it; leaving the tab ends it', async () => {
    board(['ann', 1810]);
    server.put(ban('fox', NOON + HOUR));
    const { page, ctx } = admin();
    const root = await mount(ctx);
    expect(uids(root)).toEqual(['fox']);
    server.put({ [`admins/${ME}`]: null });
    await settle();
    expect([root.textContent, page.listening('mod/rb')]).toEqual([ACT_TEXT.adminGone, 0]);
    server.put({ [`admins/${ME}`]: true });
    await settle();
    expect(uids(root)).toEqual(['fox']);
    mounted.pop()!.dispose();
    expect([page.listening('mod/rb'), page.listening(`admins/${ME}`), vi.getTimerCount()]).toEqual([0, 0, 0]);
  });
});

describe('the role', () => {
  it('taken away while the tab is open: the tab closes, and an answer that comes later changes nothing', async () => {
    board(['ann', 1810]);
    history('ann', ['fox', true]);
    const { page, ctx } = admin();
    const root = await mount(ctx);
    $(root, 'tr[data-uid="ann"] .t100-open')!.click(); // the games are on their way
    server.put({ [`admins/${ME}`]: null });
    await settle();
    expect(root.textContent).toBe(ACT_TEXT.adminGone);
    expect(page.listening(`admins/${ME}`)).toBe(1);
    server.put({ [`admins/${ME}`]: true });
    await settle();
    expect(rows(root, '.t100-table')).toHaveLength(1);
  });

  it('taken away before the board came: the board, when it comes, is dropped, and no timer is left', async () => {
    board(['ann', 1810]);
    const { ctx } = admin();
    const item = top100Tab.mount(ctx);
    mounted.push(item);
    server.put({ [`admins/${ME}`]: null });
    await settle();
    expect(item.el!.textContent).toBe(ACT_TEXT.adminGone);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('anything but true in admins/{me} is no admin', async () => {
    for (const value of [false, 'true', 1]) {
      board(['ann', 1810]);
      const { ctx } = admin();
      const root = await mount(ctx);
      server.put({ [`admins/${ME}`]: value });
      await settle();
      expect([value, root.textContent]).toEqual([value, ACT_TEXT.adminGone]);
    }
  });

  it('leaving the tab stops the listener and every timer', async () => {
    board(['ann', 1810]);
    const { page, ctx } = admin();
    await mount(ctx);
    mounted.pop()!.dispose();
    expect(page.listening(`admins/${ME}`)).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('the date field', () => {
  it('round trip in the admin\'s zone, minutes only', () => {
    const at = new Date(2026, 11, 24, 14, 30).getTime();
    expect(fieldTime(at)).toBe('2026-12-24T14:30');
    expect(timeOfField('2026-12-24T14:30')).toBe(at);
    expect(timeOfField(fieldTime(at + 59_999))).toBe(at);
  });

  it('an empty one is no time', () => {
    expect(timeOfField('')).toBeNaN();
  });
});
