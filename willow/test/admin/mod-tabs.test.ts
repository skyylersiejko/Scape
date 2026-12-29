// @vitest-environment happy-dom
// The staff screen's moderation tabs (admin/tabs/) on the fake database of chat-fakes.ts, with the
// rules of mod-fakes.ts: Reports (open ones first; mute, delete, close), Mutes (the running ones;
// change, lift), Log (read only), News, Switches and Premium (admins only), each closing when the role
// that it needs is taken away, which the server does not announce. The real rules are in
// test/net/mod.emulator.test.ts and test/rules.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ACT_TEXT } from '../../src/admin/acts';
import { fieldTime, timeOfField } from '../../src/admin/dateField';
import { tabsFor, type AdminTab, type AdminTabContext } from '../../src/admin/registry';
import * as tabItems from '../../src/admin/tab-items';
import { LOG_TEXT, logTab } from '../../src/admin/tabs/LogTab';
import { MUTES_TEXT, mutesTab } from '../../src/admin/tabs/MutesTab';
import { NEWS_TAB_TEXT, newsTab } from '../../src/admin/tabs/NewsTab';
import { DEFAULT_PREMIUM_MS, PREMIUM_TAB_TEXT, premiumTab } from '../../src/admin/tabs/PremiumTab';
import { KIND_WORDS, REPORTS_TEXT, TAB_TEXT, reportsTab } from '../../src/admin/tabs/ReportsTab';
import { SWITCHES_TEXT, switchesTab } from '../../src/admin/tabs/SwitchesTab';
import { accountOf } from '../../src/net/account';
import { usernameKey, usernamePath, utcDay } from '../../src/net/contract';
import type { StaffRole } from '../../src/net/mod';
import { timeText } from '../../src/net/rate';
import { LOBBY_HEAD_SEED, MUTE_MS, NOTE_MAX_LEN, SANCTION_FOREVER } from '../../src/net/social-contract';
import { STAFF_TEXT, givePremium } from '../../src/net/staff';
import type { MountedItem } from '../../src/screens/match/chrome';
import { AdminScreen } from '../../src/screens/AdminScreen';
import { FakeServer, chatConfig, poster, settle, type FakePage } from '../net/chat-fakes';
import { modReads, modRules, withPush } from '../net/mod-fakes';
import { FakeMatchmaker } from '../screens/lobby-fakes';
import { MARKUP, TURNED, TURNED_SHOWN, nothingRan } from '../ui/chat-fixtures';

const NOON = Date.UTC(2026, 11, 17, 12, 0);
const MID = '-Nmatch0000000000001';
const rid = (i: number) => `-Nrep${String(i).padStart(15, '0')}`;
const lid = (i: number) => `-Nlog${String(i).padStart(15, '0')}`;

let server: FakeServer;
const ends: Array<() => void> = [];

function staffPage(uid: string, list: 'mods' | 'admins' = 'mods'): FakePage {
  server.put({ [`${list}/${uid}`]: true });
  return poster(server, uid, uid.replace(/\d+$/, '').replace(/^./, (c) => c.toUpperCase()) + uid.slice(-1));
}
/** The tab's context for this page, with push() as the SDK has it. */
function tabCtx(page: FakePage, role: StaffRole): AdminTabContext {
  const { ctx } = withPush(page);
  ends.push(() => accountOf(ctx).stop());
  return { ...ctx, mm: new FakeMatchmaker(), role };
}
/** The tab on the page, after everything has arrived. */
async function mount(tab: AdminTab, ctx: AdminTabContext): Promise<HTMLElement> {
  const item: MountedItem = tab.mount(ctx);
  ends.push(() => item.dispose());
  document.body.replaceChildren(item.el!);
  await settle(1_000);
  return item.el!;
}
const $ = <T extends HTMLElement = HTMLElement>(selector: string, root: ParentNode = document): T | null => root.querySelector<T>(selector);
function find<T extends HTMLElement = HTMLElement>(selector: string, root: ParentNode = document): T {
  const found = $<T>(selector, root);
  if (!found) throw new Error(`there is no ${selector}`);
  return found;
}
/** Its text, or null while the player can't see it. */
const seen = (selector: string, root: ParentNode = document): string | null => {
  const node = $(selector, root);
  return node && !node.closest('[hidden]') ? node.textContent : null;
};
const rowsOf = (list: string) => [...document.querySelectorAll<HTMLElement>(`#${list} > li`)];
const buttonsOf = (row: HTMLElement) => [...row.querySelectorAll<HTMLButtonElement>('.mod-row-buttons button')].map((button) => button.textContent);
const press = (row: HTMLElement, label: string) => [...row.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent === label)!.click();
function type(selector: string, text: string): void {
  const input = find<HTMLInputElement>(selector);
  input.value = text;
  input.dispatchEvent(new Event('input', { bubbles: true }));
}
function choose(name: string, value: string): void {
  const radio = find<HTMLInputElement>(`input[name="${name}"][value="${value}"]`);
  radio.checked = true;
  radio.dispatchEvent(new Event('change', { bubbles: true }));
}
const submit = (id: string) => find(`#${id} form`).dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
const report = (i: number, row: Record<string, unknown>) => ({ [`mod/reports/${rid(i)}`]: { at: NOON - 600_000 + i * 1_000, ...row } });

beforeEach(() => {
  localStorage.clear();
  vi.useFakeTimers({ now: NOON });
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
  vi.spyOn(console, 'error');
  vi.spyOn(console, 'warn');
  server = new FakeServer();
  server.put({ ...chatConfig(), 'chat/g/h': LOBBY_HEAD_SEED });
  server.rule = modRules(server);
  server.mayRead = modReads(server);
});
afterEach(() => {
  for (const end of ends.splice(0)) end();
  for (const page of server.pages) accountOf(page.ctx).stop();
  document.body.replaceChildren();
  expect(console.error).not.toHaveBeenCalled();
  expect(console.warn).not.toHaveBeenCalled();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('the tabs', () => {
  it('are listed: Reports, Mutes and Log for staff, News and Switches for admins only', () => {
    const all = Object.values(tabItems) as AdminTab[];
    expect(all).toEqual(expect.arrayContaining([reportsTab, mutesTab, logTab, newsTab, switchesTab]));
    const ids = (role: StaffRole | null) => tabsFor(role, all).map(({ id }) => id).filter((id) => id.startsWith('mod-'));
    expect(ids('mod').sort()).toEqual(['mod-log', 'mod-mutes', 'mod-reports']);
    expect(ids('admin').sort()).toEqual(['mod-log', 'mod-mutes', 'mod-news', 'mod-reports', 'mod-switches']);
    expect(ids(null)).toEqual([]);
  });

  it('on the staff screen, in their order, as the role reads', async () => {
    const page = staffPage('mod1');
    const screen = new AdminScreen({ ...withPush(page).ctx, mm: new FakeMatchmaker() });
    ends.push(() => screen.destroy());
    document.body.replaceChildren(screen.getElement());
    await settle(1_000);
    expect([...document.querySelectorAll('[data-tab]')].map((tab) => tab.textContent)).toEqual(['Reports', 'Mutes', 'Log']);
    expect(seen('#mod-reports-title')).toBe('Reports');
  });
});

describe('Reports', () => {
  function seed(): void {
    for (const [uid, name] of [['ann', 'Ann'], ['bob', 'Bob'], ['gus', 'Gus']]) poster(server, uid, name);
    staffPage('mod2');
    server.put({
      ...report(1, { by: 'ann', k: 'player', tgt: 'gus', why: 'cheat', mid: MID }),
      ...report(2, { by: 'gus', k: 'lobby', tgt: 'bob', why: 'abuse', slot: 'k7', s: 7, q: MARKUP, note: TURNED }),
      ...report(3, { by: 'ann', k: 'name', tgt: 'bob', why: 'name', q: 'Bob', done: { by: 'mod2', r: 'dismissed', at: NOON - 1_000 } }),
      ...report(4, { by: 'bob', k: 'mchat', tgt: 'mod1', why: 'spam', mid: MID, slot: 'k1', s: 1, q: 'gg' }),
      [`chat/g/m/k7`]: { s: 7, by: 'bob', n: 'Bob', t: MARKUP, at: NOON - 700_000 },
      'chat/g/h': { s: 7, at: NOON - 700_000, d: utcDay(NOON), dn: 7 },
    });
  }

  it('open ones first, newest first, with what the reporter saw and wrote, as text', async () => {
    seed();
    const ctx = tabCtx(staffPage('mod1'), 'mod');
    await mount(reportsTab, ctx);
    expect(seen('#mod-reports-summary')).toBe(REPORTS_TEXT.summary(3, 4));
    const rows = rowsOf('mod-reports-list');
    expect(rows.map((row) => row.dataset.id)).toEqual([rid(4), rid(2), rid(1), rid(3)]);
    const [aboutMe, lobby, player, closed] = rows;

    expect(seen('.mod-row-head', lobby)).toBe(`${KIND_WORDS.lobby} · Abuse or harassment · ${timeText(NOON - 598_000, server.now())}`);
    expect([...lobby.querySelectorAll('.mod-who')].map((who) => who.textContent)).toEqual(['Reported: Bob bob', 'By: Gus gus']);
    expect(seen('.mod-quote', lobby)).toBe(MARKUP);
    expect(seen('.mod-note', lobby)).toBe(`Note: ${TURNED_SHOWN}`);
    nothingRan(document.body);
    expect(buttonsOf(lobby)).toEqual(['Mute', 'Delete the message', 'Close: acted on', 'Close: dismissed']);
    expect(buttonsOf(player)).toEqual(['Mute', 'Close: acted on', 'Close: dismissed']);
    expect(seen('.mod-dim', player)).toBe(`Match: ${MID}`);
    // About oneself: no mute, which the rules would refuse.
    expect(buttonsOf(aboutMe)).toEqual(['Close: acted on', 'Close: dismissed']);
    expect(aboutMe.textContent).toContain(REPORTS_TEXT.aboutYou);
    expect(buttonsOf(closed)).toEqual([]);
    expect(seen('.mod-closed', closed)).toBe(`Closed: dismissed, by Mod2 mod2, ${timeText(NOON - 1_000, server.now())}`);
    expect(seen('p', closed)).toContain(KIND_WORDS.name);
  });

  it('an open report under 100 newer ones: the summary speaks only of the newest 100, and Load older beside it brings the rest, to be handled there (review social, S1)', async () => {
    for (const [uid, name] of [['ann', 'Ann'], ['bob', 'Bob']]) poster(server, uid, name);
    // Three open reports, then 127 newer ones, closed already.
    const closed = { done: { by: 'mod2', r: 'dismissed', at: NOON - 1_000 } };
    server.put(Object.assign({}, ...Array.from({ length: 130 }, (_, i) => report(i, { by: 'ann', k: 'player', tgt: 'bob', why: 'cheat', mid: MID, ...(i < 3 ? {} : closed) }))));
    await mount(reportsTab, tabCtx(staffPage('mod1'), 'mod'));
    expect(rowsOf('mod-reports-list')).toHaveLength(100);
    expect(seen('#mod-reports-summary')).toBe(REPORTS_TEXT.summaryAmong(0, 100));
    expect(seen('#mod-reports .mod-tab-head')).toBe(`${REPORTS_TEXT.title}${REPORTS_TEXT.summaryAmong(0, 100)}${TAB_TEXT.older}`);
    find('#btn-mod-reports-older').click();
    expect(seen('#btn-mod-reports-older')).toBe(TAB_TEXT.loading);
    expect(find<HTMLButtonElement>('#btn-mod-reports-older').disabled).toBe(true);
    await settle(1_000);
    // The oldest report shown comes again with its page: 30 more, and that is all there are.
    expect(seen('#mod-reports-summary')).toBe(REPORTS_TEXT.summary(3, 130));
    expect(seen('#btn-mod-reports-older')).toBeNull();
    const open = rowsOf('mod-reports-list').filter((row) => row.classList.contains('is-open'));
    expect(open.map((row) => row.dataset.id)).toEqual([rid(2), rid(1), rid(0)]);
    expect(buttonsOf(open[0])).toEqual(['Mute', 'Close: acted on', 'Close: dismissed']);
    press(open[0], 'Close: acted on');
    await settle(1_000);
    expect(server.value(`mod/reports/${rid(2)}/done`)).toMatchObject({ by: 'mod1', r: 'acted' });
    expect(seen('#mod-reports-summary')).toBe(REPORTS_TEXT.summary(2, 130));
    expect(rowsOf('mod-reports-list').find((row) => row.dataset.id === rid(2))!.classList.contains('is-closed')).toBe(true);
  });

  it('closes a report once: it moves down, with who closed it', async () => {
    seed();
    const ctx = tabCtx(staffPage('mod1'), 'mod');
    await mount(reportsTab, ctx);
    press(rowsOf('mod-reports-list')[2], 'Close: acted on');
    await settle(1_000);
    expect(server.value(`mod/reports/${rid(1)}/done`)).toMatchObject({ by: 'mod1', r: 'acted' });
    expect(seen('#friends-notice')).toBe(STAFF_TEXT.closed('acted'));
    expect(rowsOf('mod-reports-list').map((row) => row.dataset.id)).toEqual([rid(4), rid(2), rid(3), rid(1)]);
    expect(seen('.mod-closed', rowsOf('mod-reports-list')[3])).toMatch(/^Closed: acted on, by Mod1 mod1, /);
    expect(seen('#mod-reports-summary')).toBe(REPORTS_TEXT.summary(2, 4));
  });

  it('a close that the database refuses says why, also when another mod closed the report first and its row is new', async () => {
    seed();
    await mount(reportsTab, tabCtx(staffPage('mod1'), 'mod'));
    press(rowsOf('mod-reports-list')[2], 'Close: acted on');
    server.put({ [`mod/reports/${rid(1)}/done`]: { by: 'mod2', r: 'dismissed', at: NOON } });
    await settle(1_000);
    expect(server.value(`mod/reports/${rid(1)}/done`)).toMatchObject({ by: 'mod2', r: 'dismissed' });
    expect(seen('#friends-notice')).toBe(STAFF_TEXT.closedAlready);
  });

  it('deletes the reported lobby message, and mutes the reported player, from the report', async () => {
    seed();
    const ctx = tabCtx(staffPage('mod1'), 'mod');
    await mount(reportsTab, ctx);
    const lobby = rowsOf('mod-reports-list')[1];
    press(lobby, 'Delete the message');
    await settle();
    expect(seen('#mod-delete-dialog-title')).toBe('Delete the message of Bob?');
    expect(seen('#mod-delete-dialog .mod-quote')).toBe(MARKUP);
    expect(buttonsOf(lobby).length).toBeGreaterThan(0);
    expect([...lobby.querySelectorAll('button')].every((button) => button.disabled)).toBe(true); // while its dialog is open
    find('#btn-mod-delete-dialog-go').click();
    await settle(1_000);
    expect(server.value('chat/g/m/k7')).toBeNull();
    expect(server.value('mod/log/g7')).toMatchObject({ by: 'mod1', act: 'del', tgt: 'bob', s: 7, q: MARKUP });

    press(lobby, 'Mute');
    await settle(1_000);
    expect(seen('#mod-mute-dialog-title')).toBe('Mute Bob');
    choose('mod-mute-length', 'd7');
    type('#mod-mute-why', 'abuse in the lobby');
    submit('mod-mute-dialog');
    await settle(1_000);
    const row = server.value('mod/s/bob');
    expect(Math.abs(row.mu - (row.at + MUTE_MS.d7))).toBeLessThan(1_000);
    expect(row.why).toBe('abuse in the lobby');
  });

  it('says so when the list can\'t be read, and reads it again on "Try again"', async () => {
    seed();
    const ctx = tabCtx(staffPage('mod1'), 'mod');
    const reads = server.mayRead;
    server.mayRead = (path, uid) => path !== 'mod/reports' && reads(path, uid);
    vi.mocked(console.warn).mockImplementation(() => {});
    await mount(reportsTab, ctx);
    expect(seen('#mod-reports-status')).toBe(TAB_TEXT.failed);
    expect(rowsOf('mod-reports-list')).toEqual([]);
    server.mayRead = reads;
    find('#btn-mod-reports-retry').click();
    await settle(1_000);
    expect(seen('#mod-reports-status')).toBe('');
    expect(rowsOf('mod-reports-list')).toHaveLength(4);
    vi.mocked(console.warn).mockClear();
  });
});

describe('when the role is taken away while a tab is open', () => {
  it('the list closes with a sentence, its dialogs too, and opens again when the role comes back', async () => {
    poster(server, 'bob', 'Bob');
    server.put(report(1, { by: 'bob', k: 'player', tgt: 'gus', why: 'cheat', mid: MID }));
    const page = staffPage('mod1');
    await mount(reportsTab, tabCtx(page, 'mod'));
    expect(rowsOf('mod-reports-list')).toHaveLength(1);
    press(rowsOf('mod-reports-list')[0], 'Mute');
    await settle(1_000);
    expect($('#mod-mute-dialog')).not.toBeNull();

    server.put({ 'mods/mod1': null }); // the server ends the query and says nothing
    await settle(1_000);
    expect(seen('#mod-reports-status')).toBe(TAB_TEXT.gone);
    expect(rowsOf('mod-reports-list')).toEqual([]);
    expect($('#mod-mute-dialog')).toBeNull();
    expect(page.listening('mod/reports')).toBe(0);

    server.put({ 'mods/mod1': true });
    await settle(1_000);
    expect(seen('#mod-reports-status')).toBe('');
    expect(rowsOf('mod-reports-list')).toHaveLength(1);
  });

  it('as for Switches, when an admin is no longer one', async () => {
    const page = staffPage('boss1', 'admins');
    await mount(switchesTab, tabCtx(page, 'admin'));
    expect($('#mod-switch-chatRead')).not.toBeNull();
    server.put({ 'admins/boss1': null, 'mods/boss1': true });
    await settle(1_000);
    expect(seen('#admin-gone')).toBe(ACT_TEXT.adminGone);
    expect($('#mod-switch-chatRead')).toBeNull();
  });
});

describe('Mutes', () => {
  it('the running ones, newest first; one that ends leaves the list then; change and lift', async () => {
    for (const [uid, name] of [['ann', 'Ann'], ['bob', 'Bob'], ['cat', 'Cat']]) poster(server, uid, name);
    const now = server.now();
    server.put({
      'mod/s/ann': { mu: now + 30 * 60_000, why: TURNED, at: now - 30 * 60_000, log: lid(1) },
      'mod/s/bob': { mu: SANCTION_FOREVER, why: 'spam bot', at: now - 10 * 60_000, log: lid(2) },
      'mod/s/cat': { mu: now - 60_000, why: 'over', at: now - 3_600_000, log: lid(3) },
    });
    const boss = tabCtx(staffPage('boss1', 'admins'), 'admin');
    await mount(mutesTab, boss);
    let rows = rowsOf('mod-mutes-list');
    expect(rows.map((row) => row.dataset.uid)).toEqual(['bob', 'ann']);
    expect(seen('.mod-row-head', rows[0])).toBe(`Muted for good, since ${timeText(now - 10 * 60_000, server.now())}`);
    expect(seen('.mod-row-head', rows[1])).toBe(`${MUTES_TEXT.until(now + 30 * 60_000, server.now())}, since ${timeText(now - 30 * 60_000, server.now())}`);
    expect(seen('.mod-note', rows[1])).toBe(`Reason: ${TURNED_SHOWN}`);
    expect(buttonsOf(rows[0])).toEqual(['Change', 'Lift']);
    expect(seen('#mod-mutes-summary')).toBe('2 running');

    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(rowsOf('mod-mutes-list').map((row) => row.dataset.uid)).toEqual(['bob']);

    press(rowsOf('mod-mutes-list')[0], 'Change');
    await settle(1_000);
    expect(seen('#mod-mute-dialog-title')).toBe('Change the mute of Bob');
    find('#btn-mod-mute-dialog-cancel').click();
    press(rowsOf('mod-mutes-list')[0], 'Lift');
    await settle();
    type('#mod-lift-why', 'appeal');
    submit('mod-lift-dialog');
    await settle(1_000);
    expect(server.value('mod/s/bob/mu')).toBe(server.value('mod/s/bob/at'));
    expect(seen('#mod-mutes-status')).toBe(MUTES_TEXT.empty);
    rows = rowsOf('mod-mutes-list');
    expect(rows).toEqual([]);
  });

  it('one that the owner wrote in the console, with nothing but its end: it says no reason and no beginning, and can be lifted', async () => {
    poster(server, 'ann', 'Ann');
    const end = server.now() + 3_600_000;
    server.put({ 'mod/s/ann': { mu: end } });
    await mount(mutesTab, tabCtx(staffPage('mod1'), 'mod'));
    const [row] = rowsOf('mod-mutes-list');
    expect(seen('.mod-row-head', row)).toBe(MUTES_TEXT.until(end, server.now()));
    expect(row.textContent).not.toContain(TAB_TEXT.reason);
    press(row, 'Lift');
    await settle();
    submit('mod-lift-dialog');
    await settle(1_000);
    expect(rowsOf('mod-mutes-list')).toEqual([]);
    expect(server.value('mod/s/ann/mu')).toBe(server.value('mod/s/ann/at'));
  });

  it('a name that could not be read when the row was drawn is there when a dialog asks for it', async () => {
    poster(server, 'bob', 'Bob');
    const page = staffPage('mod1');
    server.put({ 'mod/s/bob': { mu: server.now() + 3_600_000, why: 'spam', at: server.now(), log: lid(1) } });
    page.failReads.set('profiles/bob/n', new Error('Client is offline'));
    await mount(mutesTab, tabCtx(page, 'mod'));
    const [row] = rowsOf('mod-mutes-list');
    expect(seen('.mod-name', row)).toBe(TAB_TEXT.noName);
    expect(console.warn).toHaveBeenCalledOnce();
    vi.mocked(console.warn).mockClear();
    press(row, 'Lift');
    await settle(1_000);
    expect(seen('#mod-lift-dialog-title')).toBe('Lift the mute of Bob?');
  });

  it('a staff member\'s own mute is shown without Change and Lift', async () => {
    const page = staffPage('mod1');
    const now = server.now();
    server.put({ 'mod/s/mod1': { mu: now + 60_000, why: 'calm down', at: now, log: lid(1) } });
    await mount(mutesTab, tabCtx(page, 'mod'));
    const [row] = rowsOf('mod-mutes-list');
    expect(buttonsOf(row)).toEqual([]);
    expect(row.textContent).toContain(MUTES_TEXT.yours);
  });
});

describe('Log', () => {
  it('every act in words, newest first, read only; its quotes and reasons as text', async () => {
    poster(server, 'bob', 'Bob');
    const boss = staffPage('boss1', 'admins');
    const at = (i: number) => NOON - 600_000 + i * 1_000;
    server.put({
      [`mod/log/${lid(1)}`]: { by: 'boss1', act: 'mute', tgt: 'bob', mu: at(1) + MUTE_MS.h1, why: MARKUP, at: at(1) },
      [`mod/log/${lid(2)}`]: { by: 'boss1', act: 'unmute', tgt: 'bob', mu: at(2), why: '', at: at(2) },
      'mod/log/g7': { by: 'boss1', act: 'del', tgt: 'bob', s: 7, slot: 'k7', q: TURNED, at: at(3) },
      [`mod/log/${lid(4)}`]: { by: 'boss1', act: 'flag', tgt: 'chatRead', v: 'accounts', at: at(4) },
      [`mod/log/${lid(5)}`]: { by: 'boss1', act: 'rban', tgt: 'bob', until: SANCTION_FOREVER, why: 'farming', at: at(5) },
      [`mod/log/${lid(6)}`]: { by: 'boss1', act: 'rban', tgt: 'bob', until: at(6), why: '', at: at(6) },
      [`mod/log/${lid(7)}`]: { by: 'boss1', act: 'ruling', tgt: MID, w: 'bob', at: at(7) },
      [`mod/log/${lid(8)}`]: { by: 'boss1', act: 'ruling', tgt: MID, w: '', at: at(8) },
      [`mod/log/${lid(9)}`]: { by: 'boss1', act: 'review', tgt: `${MID}_bob`, at: at(9) },
      [`mod/log/${lid(10)}`]: { by: 'boss1', act: 'dz', tgt: 'bob', n: 0, at: at(10) },
    });
    await mount(logTab, tabCtx(boss, 'admin'));
    const rows = rowsOf('mod-log-list');
    const said = rows.map((row) => [...row.querySelectorAll(':scope > p:not(.mod-row-head), :scope > blockquote')].map((p) => p.textContent).join(' / '));
    expect(said).toEqual([
      'Set the open disputes of Bob bob to 0.',
      `Reviewed the dispute ${MID}_bob.`,
      `Upheld the no contest of match ${MID}.`,
      `Ruled match ${MID} for Bob bob.`,
      'Lifted the ranked ban of Bob bob.',
      'Banned Bob bob from ranked for good. / Reason: farming',
      'Set the switch Lobby chat: who may read it to Accounts only.',
      `Deleted lobby message #7 of Bob bob: / ${TURNED_SHOWN}`,
      'Lifted the mute of Bob bob.',
      `Muted Bob bob until ${timeText(at(1) + MUTE_MS.h1, server.now())}. / Reason: ${MARKUP}`,
    ]);
    expect(seen('.mod-row-head', rows[0])).toBe(`${timeText(at(10), server.now())} · Boss1 boss1`);
    expect(document.querySelectorAll('#mod-log-list button')).toHaveLength(0); // read only
    expect(seen('#mod-log-summary')).toBe('10 entries');
    expect(seen('#btn-mod-log-older')).toBeNull();
    expect(seen('#mod-log .mod-intro')).toBe(LOG_TEXT.intro);
    nothingRan(document.body);
  });

  it('an act under 200 newer ones is there after Load older, and only then does the summary speak of the whole log', async () => {
    poster(server, 'bob', 'Bob');
    const flip = (i: number) => ({ [`mod/log/${lid(i)}`]: { by: 'boss1', act: 'flag', tgt: 'dm', v: i % 2 === 0, at: NOON - 600_000 + i * 1_000 } });
    server.put({
      [`mod/log/${lid(0)}`]: { by: 'boss1', act: 'rban', tgt: 'bob', until: SANCTION_FOREVER, why: 'farming', at: NOON - 600_000 },
      ...Object.assign({}, ...Array.from({ length: 210 }, (_, i) => flip(i + 1))),
    });
    await mount(logTab, tabCtx(staffPage('boss1', 'admins'), 'admin'));
    expect([rowsOf('mod-log-list').length, seen('#mod-log-summary'), seen('#btn-mod-log-older')]).toEqual([200, 'the newest 200 entries', TAB_TEXT.older]);
    expect(find('#mod-log-list').textContent).not.toContain('Banned');
    find('#btn-mod-log-older').click();
    await settle(1_000);
    expect([rowsOf('mod-log-list').length, seen('#mod-log-summary'), seen('#btn-mod-log-older')]).toEqual([211, '211 entries', null]);
    expect(rowsOf('mod-log-list').at(-1)!.textContent).toContain('Banned Bob bob from ranked for good.');
  });
});

describe('News', () => {
  const HOUR = 3_600_000;
  const row = (more: Record<string, unknown> = {}) => ({ t: 'The cup begins', b: 'Three hours, every ranked game counts.', go: 'cup', from: NOON - HOUR, end: NOON + HOUR, log: lid(1), ...more });
  const place = (n: number) => ['title', 'text', 'go', 'from', 'end'].map((name) => find<HTMLInputElement>(`#mod-news-n${n}-${name}`).value);
  const state = (n: number) => seen(`#mod-news-n${n} .mod-switch-now`);
  const note = (n: number) => seen(`#mod-news-n${n}-note`);
  const save = async (n: number) => {
    find(`#mod-news-n${n}`).dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await settle(1_000);
  };
  const open = () => mount(newsTab, tabCtx(staffPage('boss1', 'admins'), 'admin'));

  it('five places, each with what it holds and when the lobby shows it', async () => {
    server.put({ 'config/news': { n0: row(), n1: row({ t: 'Later', go: undefined, from: NOON + HOUR, end: NOON + 2 * HOUR }), n2: row({ t: 'Gone', end: NOON - 1 }) } });
    await open();
    expect([...document.querySelectorAll('#mod-news h3')].map((h) => h.textContent)).toEqual(['News 1', 'News 2', 'News 3', 'News 4', 'News 5']);
    expect(place(0)).toEqual(['The cup begins', 'Three hours, every ranked game counts.', 'cup', fieldTime(NOON - HOUR), fieldTime(NOON + HOUR)]);
    expect(place(1).slice(0, 3)).toEqual(['Later', 'Three hours, every ranked game counts.', '']);
    expect(place(4)).toEqual(['', '', '', fieldTime(server.now()), fieldTime(server.now() + 7 * 24 * HOUR)]);
    expect([0, 1, 2, 3].map(state)).toEqual([
      NEWS_TAB_TEXT.shown(timeText(NOON + HOUR, server.now())), NEWS_TAB_TEXT.comes(timeText(NOON + HOUR, server.now())),
      NEWS_TAB_TEXT.over(timeText(NOON - 1, server.now())), NEWS_TAB_TEXT.empty,
    ]);
    expect([0, 1, 2, 3].map((n) => seen(`#btn-mod-news-n${n}-take`))).toEqual([NEWS_TAB_TEXT.take, NEWS_TAB_TEXT.take, null, null]);
  });

  it('a piece that is saved: the place and its log entry in one write, and the form says where it is', async () => {
    await open();
    type('#mod-news-n3-title', '  Double SP\tthis weekend ');
    type('#mod-news-n3-text', 'Every ranked game gives twice as much.');
    find<HTMLSelectElement>('#mod-news-n3-go').value = 'leaderboard';
    await save(3);
    const [from, end] = [fieldTime(server.now()), fieldTime(server.now() + 7 * 24 * HOUR)].map((time) => new Date(time).getTime());
    const [[log, entry]] = Object.entries(server.value('mod/log')) as Array<[string, Record<string, unknown>]>;
    expect(server.value('config/news')).toEqual({ n3: { t: 'Double SP this weekend', b: 'Every ranked game gives twice as much.', go: 'leaderboard', from, end, log } });
    expect(entry).toMatchObject({ by: 'boss1', act: 'news', tgt: 'n3', t: 'Double SP this weekend', end });
    expect(server.asked).toHaveLength(1);
    expect([note(3), state(3), place(3)[0]]).toEqual([STAFF_TEXT.newsSaved, NEWS_TAB_TEXT.shown(timeText(end, server.now())), 'Double SP this weekend']);

    find<HTMLSelectElement>('#mod-news-n3-go').value = '';
    await save(3);
    expect(server.value('config/news/n3')).not.toHaveProperty('go');
  });

  it('what is missing or wrong is said, and nothing is written', async () => {
    await open();
    const [from, end] = ['#mod-news-n0-from', '#mod-news-n0-end'];
    await save(0);
    expect(note(0)).toBe(NEWS_TAB_TEXT.noTitle);
    type('#mod-news-n0-title', 'News');
    for (const [start, stop, words] of [
      ['', fieldTime(NOON + HOUR), NEWS_TAB_TEXT.noTimes],
      [fieldTime(NOON + HOUR), fieldTime(NOON + HOUR), NEWS_TAB_TEXT.wrongOrder],
      [fieldTime(NOON - 2 * HOUR), fieldTime(NOON - HOUR), NEWS_TAB_TEXT.endPassed],
    ]) {
      type(from, start);
      type(end, stop);
      await save(0);
      expect(note(0)).toBe(words);
    }
    expect(server.asked).toEqual([]);
  });

  it('Take down ends it now; the words stay in the form for the next time', async () => {
    server.put({ 'config/news/n1': row({ from: NOON + HOUR, end: NOON + 2 * HOUR }) });
    await open();
    find('#btn-mod-news-n1-take').click();
    await settle(1_000);
    const { from, end } = server.value('config/news/n1') as Record<string, number>;
    expect([from, end <= server.now()]).toEqual([end, true]);
    expect([note(1), state(1), seen('#btn-mod-news-n1-take')]).toEqual([STAFF_TEXT.newsTaken, NEWS_TAB_TEXT.over(timeText(end, server.now())), null]);
    expect(place(1).slice(0, 3)).toEqual(['The cup begins', 'Three hours, every ranked game counts.', 'cup']);
  });

  it('what is typed stays while other settings arrive; another admin\'s write to the same place replaces it', async () => {
    await open();
    type('#mod-news-n0-title', 'Half a title');
    server.put({ 'config/flags/dm': false, 'config/news/n1': row() });
    await settle();
    expect([place(0)[0], place(1)[0]]).toEqual(['Half a title', 'The cup begins']);
    server.put({ 'config/news/n0': row({ t: 'From the other admin' }) });
    await settle();
    expect(place(0)[0]).toBe('From the other admin');
  });

  it('an admin who is no longer one sees the forms no more', async () => {
    server.put({ 'config/news/n0': row() });
    await open();
    expect(seen('#mod-news-n0-title')).not.toBeNull();
    server.put({ 'admins/boss1': null });
    await settle();
    expect([seen('#admin-gone'), seen('#mod-news-n0-title')]).toEqual([ACT_TEXT.adminGone, null]);
  });
});

describe('Switches', () => {
  it('shows each switch as it is, says beside chatRead what it is for, and sets one after asking', async () => {
    const boss = tabCtx(staffPage('boss1', 'admins'), 'admin');
    await mount(switchesTab, boss);
    expect([...document.querySelectorAll('.mod-switch h3')].map((h) => h.textContent)).toEqual(['Ranked matches', 'Lobby chat: posting', 'Lobby chat: who may read it', 'Private messages', 'Challenges to friends']);
    expect(seen('#mod-switch-chatRead .mod-switch-now')).toBe('Now: Everybody');
    expect(seen('#mod-switch-chatRead .mod-switch-note')).toBe(SWITCHES_TEXT.quota);
    expect(find('#btn-mod-switch-chatRead-all').getAttribute('aria-pressed')).toBe('true');

    find('#btn-mod-switch-chatRead-none').click();
    await settle();
    expect(seen('#mod-switch-question-title')).toBe('Lobby chat: who may read it: Nobody?');
    find('#btn-mod-switch-question-cancel').click();
    await settle();
    expect(server.asked).toEqual([]);

    find('#btn-mod-switch-chatRead-none').click();
    await settle();
    find('#btn-mod-switch-question-confirm').click();
    await settle(1_000);
    expect(server.value('config/flags/chatRead')).toBe('none');
    const entries = Object.values(server.value('mod/log')) as Array<Record<string, unknown>>;
    expect(entries).toEqual([expect.objectContaining({ by: 'boss1', act: 'flag', tgt: 'chatRead', v: 'none' })]);
    expect(seen('#mod-switches-status')).toBe(STAFF_TEXT.flipped);
    expect(seen('#mod-switch-chatRead .mod-switch-now')).toBe('Now: Nobody');
    expect(find('#btn-mod-switch-chatRead-none').getAttribute('aria-pressed')).toBe('true');

    find('#btn-mod-switch-dm-false').click();
    await settle();
    find('#btn-mod-switch-question-confirm').click();
    await settle(1_000);
    expect(server.value('config/flags/dm')).toBe(false);
  });
});

describe('Premium', () => {
  /** Admin1's Premium tab; Ann has an account. */
  async function opened(): Promise<FakePage> {
    const page = staffPage('admin1', 'admins');
    poster(server, 'ann', 'Ann');
    await mount(premiumTab, tabCtx(page, 'admin'));
    return page;
  }
  async function give(name: string, why: string, forGood = false): Promise<void> {
    type('#premium-name', name);
    type('#premium-why', why);
    const box = find<HTMLInputElement>('#premium-for-good');
    box.checked = forGood;
    box.dispatchEvent(new Event('change', { bubbles: true }));
    submit('premium-give-part');
    await settle(1_000);
  }
  const members = () => rowsOf('premium-members-list').map((row) => row.dataset.uid);

  it('is for admins only', () => {
    const all = Object.values(tabItems) as AdminTab[];
    expect(all).toContain(premiumTab);
    expect([tabsFor('mod', all), tabsFor('admin', all)].map((tabs) => tabs.some(({ id }) => id === 'premium'))).toEqual([false, true]);
  });

  it('gives it by username for 30 days, or until another end, or for good, with its log entry; the members are listed, an admin itself too', async () => {
    await opened();
    const end = find<HTMLInputElement>('#premium-until').value;
    expect(end).toBe(fieldTime(NOON + DEFAULT_PREMIUM_MS));
    await give(' ann ', 'tester'); // a username in any case, with spaces around it
    expect(seen('#premium-result')).toBe(STAFF_TEXT.premiumGiven('Ann'));
    const row = server.value('premium/ann') as { until: number; at: number; log: string };
    expect(row).toEqual({ until: timeOfField(end), by: 'admin1', why: 'tester', at: expect.any(Number), log: expect.any(String) });
    expect(server.value(`mod/log/${row.log}`)).toEqual({ by: 'admin1', act: 'prem', tgt: 'ann', until: row.until, why: 'tester', at: row.at });
    expect([find<HTMLInputElement>('#premium-name').value, find<HTMLInputElement>('#premium-why').value]).toEqual(['', '']);
    expect(members()).toEqual(['ann']);
    // poster() of the fakes claims a name in lower case; the real key also folds look-alikes (a 1 is an l).
    server.put({ [usernamePath(usernameKey('Admin1'))]: 'admin1' });
    await give('Admin1', 'to see the lock go', true);
    expect(server.value('premium/admin1')).toMatchObject({ until: SANCTION_FOREVER, by: 'admin1' });
    expect(members()).toEqual(['admin1', 'ann']);
    expect(rowsOf('premium-members-list')[0].textContent).toContain('Premium for good');
  });

  it('what is missing or wrong is said, and nothing is written', async () => {
    await opened();
    const cases: Array<[string, string, string]> = [
      ['', 'tester', 'A username has 3 to 16 letters, digits or _.'],
      ['Nobody', 'tester', 'Nobody is called Nobody.'],
      ['Ann', '   ', STAFF_TEXT.premiumReason],
      ['Ann', 'x'.repeat(NOTE_MAX_LEN + 1), STAFF_TEXT.premiumReasonLong],
    ];
    for (const [name, why, text] of cases) {
      await give(name, why);
      expect(seen('#premium-result'), name).toBe(text);
    }
    type('#premium-until', fieldTime(NOON - 60_000));
    await give('Ann', 'tester');
    expect(seen('#premium-result')).toBe(STAFF_TEXT.premiumPast);
    expect([server.value('premium'), server.value('mod/log')]).toEqual([null, null]);
  });

  it('End premium asks for the reason in the row and ends it now, with its log entry; the member leaves the list', async () => {
    await opened();
    await give('Ann', 'tester');
    const [row] = rowsOf('premium-members-list');
    press(row, PREMIUM_TAB_TEXT.end);
    const form = find<HTMLFormElement>('form', row);
    expect([form.hidden, document.activeElement?.id]).toEqual([false, 'premium-end-why-ann']);
    const send = () => form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    send();
    await settle(1_000);
    expect(seen('#friends-notice')).toBe(STAFF_TEXT.premiumReason);
    type('#premium-end-why-ann', 'moved on');
    send();
    await settle(1_000);
    expect(seen('#friends-notice')).toBe(STAFF_TEXT.premiumEnded('Ann'));
    const ended = server.value('premium/ann') as { until: number; at: number; why: string; log: string };
    expect([ended.until === ended.at, ended.why]).toEqual([true, 'moved on']);
    expect(server.value(`mod/log/${ended.log}`)).toMatchObject({ act: 'prem', tgt: 'ann', until: ended.until, why: 'moved on' });
    expect(members()).toEqual([]);
    expect(seen('#premium-members')).toContain(PREMIUM_TAB_TEXT.empty);
  });

  it('a mod is refused by the database as well: the act says so', async () => {
    const page = staffPage('mod1');
    poster(server, 'ann', 'Ann');
    const asked = givePremium(tabCtx(page, 'mod'), { uid: 'ann', name: 'Ann' }, NOON + 3_600_000, 'tester');
    await settle(1_000);
    expect(await asked).toEqual({ ok: false, text: STAFF_TEXT.premiumRefused });
    expect(server.value('premium/ann')).toBeNull();
  });
});
