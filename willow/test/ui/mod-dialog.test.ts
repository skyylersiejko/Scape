// @vitest-environment happy-dom
// ReportDialog.ts on the fake database of chat-fakes.ts, with the rules of mod-fakes.ts: the
// dialogs (over everything, keys kept to themselves, other players' words as text), "Report" at
// messages and after a match for whoever may report, "Delete" and "Mute" for staff as their role
// goes, and what each act writes or says instead.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { accountOf } from '../../src/net/account';
import { utcDay } from '../../src/net/contract';
import { MOD_TEXT, endText, muteEnd, type ModContext, type ModResult, type ReportTarget } from '../../src/net/mod';
import { LOBBY_HEAD_SEED, MUTE_MS, NOTE_MAX_LEN } from '../../src/net/social-contract';
import { LobbyPanels } from '../../src/screens/lobby/panels';
import * as chromeItems from '../../src/screens/match/chrome-items';
import { lobbyChatPanel, mountLobbyChat } from '../../src/ui/ChatPanel';
import { DM_ACTIONS } from '../../src/ui/DmThread';
import {
  DIALOG_LAYER,
  DIALOG_TEXT,
  dmReportAction,
  openDeleteDialog,
  openLiftDialog,
  openMuteDialog,
  openReportDialog,
  reportAction,
  reportOpponent,
  staffActions,
} from '../../src/ui/ReportDialog';
import { MESSAGE_ACTIONS, type ChatHandle, type ChatMessage, type MessageAction } from '../../src/ui/message-actions';
import { FakeServer, chatConfig, guest, poster, settle, type FakePage } from '../net/chat-fakes';
import { modReads, modRules, withPush } from '../net/mod-fakes';
import { FakeMatchmaker } from '../screens/lobby-fakes';
import { MARKUP, TURNED, TURNED_SHOWN, nothingRan, pressKey } from './chat-fixtures';

const NOON = Date.UTC(2026, 11, 17, 12, 0);
const MID = '-Nmatch0000000000001';
/** The highest layer under the dialogs: the match's banners. */
const MATCH_BANNERS = 10_000;

let server: FakeServer;
const ends: Array<() => void> = [];

/** A page's context with push(), as the acts need it. Its account stops after the test. */
function ctxOf(page: FakePage): ModContext & ReturnType<typeof withPush>['ctx'] {
  const { ctx } = withPush(page);
  ends.push(() => accountOf(ctx).stop());
  return ctx;
}
function staffPage(uid: string, list: 'mods' | 'admins' = 'mods'): FakePage {
  server.put({ [`${list}/${uid}`]: true });
  return poster(server, uid, uid.replace(/\d+$/, '').replace(/^./, (c) => c.toUpperCase()) + uid.slice(-1));
}
/** Lets the timers run until `promise` has settled. */
async function done<T>(promise: Promise<T>, limitMs = 60_000): Promise<T> {
  let out: { value: T } | null = null;
  void promise.then((value) => { out = { value }; });
  for (let t = 0; t < limitMs && !out; t += 50) await vi.advanceTimersByTimeAsync(50);
  if (!out) throw new Error('it never settled');
  return (out as { value: T }).value;
}
const stored = (s: number, by: string, n: string, t: string, more: object = {}) => ({
  [`chat/g/m/k${s % 500}`]: { s, by, n, t, at: server.now() - 60_000, ...more },
  'chat/g/h': { s, at: server.now() - 60_000, d: utcDay(server.now()), dn: s },
});
const lobbyMessage = (s: number, by: string, name: string, text: string, more: object = {}): ChatMessage =>
  ({ chat: 'lobby', s, by, name, text, at: NOON - 60_000, ...more }) as ChatMessage;
const matchMessage = (s: number, by: string, name: string, text: string): ChatMessage =>
  ({ chat: 'match', mid: MID, s, by, name, text, at: NOON - 30_000 });
const handle = () => ({ changed: vi.fn(), removed: vi.fn() }) satisfies ChatHandle;
const labels = (actions: readonly MessageAction[]) => actions.map(({ label }) => label);
const reports = () => Object.values(server.value('mod/reports') ?? {}) as Array<Record<string, unknown>>;
const logEntries = () => Object.values(server.value('mod/log') ?? {}) as Array<Record<string, unknown>>;

const $ = <T extends HTMLElement = HTMLElement>(selector: string): T | null => document.querySelector<T>(selector);
function find<T extends HTMLElement = HTMLElement>(selector: string): T {
  const found = $<T>(selector);
  if (!found) throw new Error(`there is no ${selector}`);
  return found;
}
/** Its text, or null while the player can't see it. */
const seen = (selector: string): string | null => {
  const node = $(selector);
  return node && !node.closest('[hidden]') ? node.textContent : null;
};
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
/** The reasons offered, as the player reads them. */
const reasons = () => [...document.querySelectorAll('#mod-report-why .mod-choice')].map((choice) => choice.textContent);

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

describe('a dialog', () => {
  const target: ReportTarget = { k: 'lobby', s: 3, by: 'bob', name: 'Bob', text: 'hello' };

  it('lies over the match and its banners, keeps every key to itself, and Escape gives the focus back', async () => {
    poster(server, 'bob', 'Bob');
    server.put(stored(3, 'bob', 'Bob', 'hello'));
    const ctx = ctxOf(poster(server, 'ann', 'Ann'));
    const opener = document.body.appendChild(document.createElement('button'));
    opener.focus();
    const game = vi.fn();
    document.addEventListener('keydown', game); // the board: Space passes priority
    window.addEventListener('keyup', game);

    const ended = openReportDialog(ctx, target);
    await settle();
    const layer = find('.mod-dialog-layer');
    expect(Number(layer.style.zIndex)).toBe(DIALOG_LAYER);
    expect(DIALOG_LAYER).toBeGreaterThan(MATCH_BANNERS); // and so over the result slot's 1100
    expect(find('#mod-report-dialog').getAttribute('aria-modal')).toBe('true');
    expect(document.activeElement).toBe(find('#mod-report-note'));
    pressKey(' ');
    pressKey('Enter', find('#mod-report-dialog'));
    expect(game).not.toHaveBeenCalled();

    pressKey('Escape');
    expect(await done(ended)).toBeNull();
    expect($('.mod-dialog-layer')).toBeNull();
    expect(document.activeElement).toBe(opener);
    pressKey(' ');
    expect(game).toHaveBeenCalled(); // the keys are the game's again
    document.removeEventListener('keydown', game);
    window.removeEventListener('keyup', game);
  });

  it('Tab goes round its own controls; a press beside it closes it; one of a kind at a time', async () => {
    poster(server, 'bob', 'Bob');
    server.put(stored(3, 'bob', 'Bob', 'hello'));
    const ctx = ctxOf(poster(server, 'ann', 'Ann'));
    const first = openReportDialog(ctx, target);
    await settle();
    const second = openReportDialog(ctx, target);
    expect(await done(first)).toBeNull();
    expect(document.querySelectorAll('.mod-dialog-layer')).toHaveLength(1);
    await settle();

    const cancel = find('#btn-mod-report-dialog-cancel');
    expect(find<HTMLButtonElement>('#btn-mod-report-dialog-send').disabled).toBe(true); // no reason yet
    cancel.focus();
    pressKey('Tab');
    expect(document.activeElement).toBe(find('input[name="mod-report-why"][value="spam"]')); // a group of radios is one stop
    find('#mod-report-dialog').dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }));
    expect(document.activeElement).toBe(cancel);

    find('.mod-dialog-layer').click();
    expect(await done(second)).toBeNull();
    expect($('.mod-dialog-layer')).toBeNull();
  });
});

describe('a report', () => {
  it('of a lobby message: its stored words as text, the reasons that fit, a note, then thanks', async () => {
    poster(server, 'bob', 'Bob');
    server.put(stored(3, 'bob', 'Bob', MARKUP));
    const ctx = ctxOf(poster(server, 'ann', 'Ann'));
    const ended = openReportDialog(ctx, { k: 'lobby', s: 3, by: 'bob', name: TURNED, text: MARKUP });
    await settle();
    expect(seen('#mod-report-dialog-title')).toBe(`Report ${TURNED_SHOWN}`);
    expect(find('#mod-report-dialog-title bdi').textContent).toBe(TURNED_SHOWN);
    expect(seen('.mod-quote')).toBe(MARKUP);
    nothingRan(document.body);
    // A name to report must be a username: this one is not.
    expect(reasons()).toEqual(['Spam', 'Abuse or harassment', 'Something else']);
    expect(seen('#mod-report-dialog')).toContain(DIALOG_TEXT.reportPrivate);

    choose('mod-report-why', 'abuse');
    expect(find<HTMLButtonElement>('#btn-mod-report-dialog-send').disabled).toBe(false);
    type('#mod-report-note', '  every day  ');
    submit('mod-report-dialog');
    expect(seen('#mod-report-dialog-status')).toBe(DIALOG_TEXT.wait);
    expect(await done(ended)).toEqual({ ok: true, text: MOD_TEXT.reported });
    expect($('.mod-dialog-layer')).toBeNull();
    expect(seen('#friends-notice')).toBe(MOD_TEXT.reported);
    expect(reports()).toEqual([expect.objectContaining({ by: 'ann', k: 'lobby', tgt: 'bob', why: 'abuse', note: 'every day', s: 3, q: MARKUP })]);
  });

  it('offers "Offensive name" at a username, and reports the name then', async () => {
    poster(server, 'bob', 'Bob');
    server.put(stored(3, 'bob', 'Bob', 'hello'));
    const ctx = ctxOf(poster(server, 'ann', 'Ann'));
    const ended = openReportDialog(ctx, { k: 'lobby', s: 3, by: 'bob', name: 'Bob', text: 'hello' });
    await settle();
    expect(reasons()).toEqual(['Spam', 'Abuse or harassment', 'Offensive name', 'Something else']);
    choose('mod-report-why', 'name');
    submit('mod-report-dialog');
    expect((await done(ended))?.ok).toBe(true);
    expect(reports()).toEqual([expect.objectContaining({ k: 'name', why: 'name', tgt: 'bob', q: 'Bob' })]);
  });

  it('of a name, from a profile or a list: "Offensive name" is chosen already', async () => {
    poster(server, 'bob', 'Bob');
    const ctx = ctxOf(poster(server, 'ann', 'Ann'));
    const ended = openReportDialog(ctx, { k: 'name', by: 'bob', name: 'Bob' });
    await settle();
    expect(reasons()).toEqual(['Offensive name']);
    expect(find<HTMLInputElement>('input[name="mod-report-why"][value="name"]').checked).toBe(true);
    expect(seen('#mod-report-dialog')).toContain(DIALOG_TEXT.reportName);
    expect(find<HTMLButtonElement>('#btn-mod-report-dialog-send').disabled).toBe(false);
    submit('mod-report-dialog');
    expect((await done(ended))?.ok).toBe(true);
    expect(reports()).toEqual([expect.objectContaining({ k: 'name', why: 'name', tgt: 'bob', q: 'Bob' })]);
  });

  it('says "too late" in the dialog when newer messages have taken its place, and a note that is too long', async () => {
    poster(server, 'bob', 'Bob');
    server.put(stored(503, 'cat', 'Cat', 'newer'));
    const ctx = ctxOf(poster(server, 'ann', 'Ann'));
    void openReportDialog(ctx, { k: 'lobby', s: 3, by: 'bob', name: 'Bob', text: 'old' });
    await settle();
    choose('mod-report-why', 'spam');
    type('#mod-report-note', 'x'.repeat(NOTE_MAX_LEN + 1)); // a pasted text can be longer than maxlength
    submit('mod-report-dialog');
    await settle(1_000);
    expect(seen('#mod-report-dialog-status')).toBe(MOD_TEXT.noteLong(NOTE_MAX_LEN));
    type('#mod-report-note', '');
    submit('mod-report-dialog');
    await settle(1_000);
    expect(seen('#mod-report-dialog-status')).toBe('Too late to report this message');
    expect(find<HTMLButtonElement>('#btn-mod-report-dialog-send').disabled).toBe(false); // it stays, for Cancel
    expect(server.asked.filter(({ uid }) => uid === 'ann')).toEqual([]);
  });

  it('by a guest: not of a lobby message, which needs an account, but of a message in its match', async () => {
    poster(server, 'ann', 'Ann');
    server.put({
      ...stored(3, 'ann', 'Ann', 'hi all'),
      [`matches/${MID}/meta`]: { a: 'ann', b: 'gus', mode: 'casual', at: server.now() - 60_000 },
      [`mchat/${MID}/m/k1`]: { s: 1, by: 'ann', t: 'you are bad', at: server.now() - 30_000 },
      [`mchat/${MID}/h`]: { s: 1, by: 'ann', at: server.now() - 30_000 },
    });
    const gus = guest(server, 'gus');
    const ctx = ctxOf(gus);
    const chat = handle();
    const opened = reportAction.open(ctx, chat);
    expect(opened.actionsFor(matchMessage(1, 'ann', 'Ann', 'you are bad'))).toEqual([]); // nothing known yet
    await settle();
    expect(chat.changed).toHaveBeenCalled();
    expect(opened.actionsFor(lobbyMessage(3, 'ann', 'Ann', 'hi all'))).toEqual([]);
    expect(opened.actionsFor(matchMessage(2, 'gus', 'Guest-1314', 'mine'))).toEqual([]);
    expect(opened.actionsFor(matchMessage(3, 'ann', 'Ann', ':gg:'))).toEqual([]); // an emote
    const [report] = opened.actionsFor(matchMessage(1, 'ann', 'Ann', 'you are bad'));
    expect(report.label).toBe('Report');

    report.run();
    await settle();
    expect(reasons()).toEqual(['Spam', 'Abuse or harassment', 'Something else']); // a name needs an account
    choose('mod-report-why', 'abuse');
    submit('mod-report-dialog');
    await settle(1_000);
    expect($('.mod-dialog-layer')).toBeNull();
    expect(reports()).toEqual([expect.objectContaining({ by: 'gus', k: 'mchat', tgt: 'ann', mid: MID, s: 1, q: 'you are bad' })]);
    opened.dispose();
  });

  it('of a lobby message by a guest: what is missing, with the way to the account page', async () => {
    poster(server, 'ann', 'Ann');
    server.put(stored(3, 'ann', 'Ann', 'hi all'));
    const gus = guest(server, 'gus');
    const ended = openReportDialog(ctxOf(gus), { k: 'lobby', s: 3, by: 'ann', name: 'Ann', text: 'hi all' });
    await settle();
    expect(seen('#btn-mod-report-dialog-gate')).toBe('Create an account to report players');
    expect(seen('#mod-report-dialog form')).toBeNull();
    find('#btn-mod-report-dialog-gate').click();
    expect(gus.navigate).toHaveBeenCalledWith({ name: 'account' });
    expect(await done(ended)).toBeNull();
  });

  it('of a private message, by "Report" at the other player\'s', async () => {
    poster(server, 'bob', 'Bob');
    server.put({ 'dm/ann/bob/m/k2': { s: 2, by: 'bob', t: 'pay me', at: 1 }, 'dm/ann/bob/h': { s: 2, by: 'bob', at: 1 } });
    const ctx = ctxOf(poster(server, 'ann', 'Ann'));
    expect(DM_ACTIONS).toContain(dmReportAction);
    const opened = dmReportAction.open({ ...ctx, mm: new FakeMatchmaker() });
    await settle(); // a thread has no changed(): it asks again for each message it draws
    const dm = { chat: 'dm', lo: 'ann', hi: 'bob', s: 2, name: 'Bob', text: 'pay me', at: 1 } as const;
    expect(opened.actionsFor({ ...dm, by: 'ann' })).toEqual([]);
    const [report] = opened.actionsFor({ ...dm, by: 'bob' });
    report.run();
    await settle();
    choose('mod-report-why', 'spam');
    submit('mod-report-dialog');
    await settle(1_000);
    expect(reports()).toEqual([expect.objectContaining({ by: 'ann', k: 'dm', lo: 'ann', hi: 'bob', slot: 'k2', q: 'pay me' })]);
    opened.dispose();
  });
});

describe('after a match', () => {
  /** The match screen's context, as far as the item reads it. */
  function matchCtx(page: FakePage) {
    const session = { mid: MID, phase: 'playing', opponent: { uid: 'ann', name: 'Ann' as string | null } };
    return { ctx: { ...ctxOf(page), session, viewerUid: page.uid } as never as Parameters<typeof reportOpponent.mount>[0], session };
  }

  it('"Report <opponent>" over the result, for a guest too, files a report of the player', async () => {
    expect(Object.values(chromeItems)).toContain(reportOpponent);
    expect(reportOpponent.slot).toBe('result');
    poster(server, 'ann', 'Ann');
    server.put({ [`matches/${MID}/meta`]: { a: 'ann', b: 'gus', mode: 'casual', at: server.now() - 60_000 } });
    const { ctx, session } = matchCtx(guest(server, 'gus'));
    const item = reportOpponent.mount(ctx);
    document.body.append(item.el!);
    await settle();
    item.update?.();
    expect(seen('#btn-report-opponent')).toBeNull(); // while the match goes on

    session.phase = 'ended';
    session.opponent = { uid: 'ann', name: TURNED };
    item.update?.();
    expect(seen('#btn-report-opponent')).toBe(`Report ${TURNED_SHOWN}`);
    expect(find('#btn-report-opponent bdi').textContent).toBe(TURNED_SHOWN);

    find('#btn-report-opponent').click();
    await settle();
    expect(seen('#mod-report-dialog')).toContain(DIALOG_TEXT.reportPlayer);
    expect(reasons()).toEqual(['Cheating', 'Abuse or harassment', 'Spam', 'Something else']);
    choose('mod-report-why', 'cheat');
    type('#mod-report-note', 'moved twice');
    submit('mod-report-dialog');
    await settle(1_000);
    expect(reports()).toEqual([expect.objectContaining({ by: 'gus', k: 'player', tgt: 'ann', mid: MID, why: 'cheat', note: 'moved twice' })]);

    session.opponent = { uid: '', name: null }; // not known
    item.update?.();
    expect(seen('#btn-report-opponent')).toBeNull();
    item.dispose();
  });
});

describe('staff at the lobby chat', () => {
  it('Delete and Mute follow the role while the chat is open; never Mute at one\'s own; a mod not at a staff badge', async () => {
    const page = staffPage('mod1');
    const ctx = ctxOf(page);
    const chat = handle();
    const opened = staffActions.open(ctx, chat);
    await settle();
    const bob = lobbyMessage(3, 'bob', 'Bob', 'hi');
    expect(labels(opened.actionsFor(bob))).toEqual(['Delete', 'Mute']);
    expect(labels(opened.actionsFor(lobbyMessage(4, 'mod1', 'Mod1', 'mine')))).toEqual(['Delete']);
    expect(labels(opened.actionsFor(lobbyMessage(5, 'mod2', 'Mod2', 'staff', { staff: true })))).toEqual(['Delete']);
    expect(opened.actionsFor(matchMessage(1, 'bob', 'Bob', 'hi'))).toEqual([]); // a match's chat has no deleting

    chat.changed.mockClear();
    server.put({ 'mods/mod1': null });
    await settle();
    expect(chat.changed).toHaveBeenCalled();
    expect(opened.actionsFor(bob)).toEqual([]);
    server.put({ 'admins/mod1': true });
    await settle();
    expect(labels(opened.actionsFor(lobbyMessage(5, 'mod2', 'Mod2', 'staff', { staff: true })))).toEqual(['Delete', 'Mute']);

    opened.dispose();
    expect(page.listening('admins/mod1') + page.listening('mods/mod1')).toBe(0);
    expect(MESSAGE_ACTIONS).toEqual(expect.arrayContaining([reportAction, staffActions]));
  });

  it('in the real chat: the More button has Report, Delete and Mute; Delete asks, then the message is gone with its log entry', async () => {
    poster(server, 'bob', 'Bob');
    const page = staffPage('mod1');
    const ctx = ctxOf(page);
    const panels = new LobbyPanels([{ ...lobbyChatPanel, mount: (c) => mountLobbyChat(c) }], { ...ctx, mm: new FakeMatchmaker() });
    ends.push(() => panels.dispose());
    const place = document.body.appendChild(document.createElement('div'));
    place.append(...panels.mount('chat'));
    await settle();
    server.put(stored(1, 'bob', 'Bob', MARKUP));
    await settle(1_000);

    const row = find('.chatlog-row[data-s="1"]');
    row.querySelector<HTMLButtonElement>('.chatlog-more')!.click();
    const mine = [...row.querySelectorAll<HTMLElement>('[data-action^="mod-"]')].map((button) => button.dataset.action);
    expect(mine).toEqual(['mod-report', 'mod-delete', 'mod-mute']);
    row.querySelector<HTMLButtonElement>('[data-action="mod-delete"]')!.click();
    expect(seen('#mod-delete-dialog .mod-quote')).toBe(MARKUP);
    nothingRan(document.body);
    find('#btn-mod-delete-dialog-go').click();
    await settle(1_000);
    expect($('.mod-dialog-layer')).toBeNull();
    expect(seen('#friends-notice')).toBe(MOD_TEXT.deleted);
    expect($('.chatlog-row[data-s="1"]')).toBeNull();
    expect(server.value('chat/g/m/k1')).toBeNull();
    expect(server.value('mod/log/g1')).toMatchObject({ by: 'mod1', act: 'del', tgt: 'bob', s: 1, q: MARKUP });
  });

  it('Delete says so when the message is gone already, and writes nothing', async () => {
    const ctx = ctxOf(staffPage('mod1'));
    server.put(stored(503, 'cat', 'Cat', 'newer'));
    void openDeleteDialog(ctx, { s: 3, by: 'bob', name: 'Bob', text: 'old' });
    expect(document.activeElement).toBe(find('#btn-mod-delete-dialog-cancel')); // the safe one
    find('#btn-mod-delete-dialog-go').click();
    await settle(1_000);
    expect(seen('#mod-delete-dialog-status')).toBe(MOD_TEXT.deleteGone);
    expect(server.asked.filter(({ uid }) => uid === 'mod1')).toEqual([]);
  });
});

describe('a mute', () => {
  it('for how long and why: the row and its log entry, and what the staff member is told', async () => {
    poster(server, 'bob', 'Bob');
    const ctx = ctxOf(staffPage('mod1'));
    const ended = openMuteDialog(ctx, { uid: 'bob', name: 'Bob' }, { role: 'mod' });
    await settle();
    expect(seen('#mod-mute-dialog-title')).toBe('Mute Bob');
    expect([...document.querySelectorAll('#mod-mute-length .mod-choice')].map((choice) => choice.textContent)).toEqual(['1 hour', '24 hours', '7 days', 'For good']);
    expect(find<HTMLInputElement>('input[name="mod-mute-length"][value="h1"]').checked).toBe(true);
    expect(seen('#mod-mute-dialog')).toContain(DIALOG_TEXT.muteNote);

    submit('mod-mute-dialog');
    await settle();
    expect(seen('#mod-mute-dialog-status')).toBe(MOD_TEXT.reason);
    expect(server.asked).toEqual([]);

    choose('mod-mute-length', 'h24');
    type('#mod-mute-why', 'insults');
    submit('mod-mute-dialog');
    const result = await done(ended);
    const row = server.value('mod/s/bob');
    expect(row).toMatchObject({ why: 'insults' });
    expect(Math.abs(row.mu - (row.at + MUTE_MS.h24))).toBeLessThan(1_000);
    expect(logEntries()).toEqual([expect.objectContaining({ by: 'mod1', act: 'mute', tgt: 'bob', mu: row.mu, why: 'insults' })]);
    expect(result).toEqual({ ok: true, text: MOD_TEXT.muted('Bob', endText(row.mu, server.now())) });
    expect(seen('#friends-notice')).toBe(result!.text);
  });

  it('is explained instead where it would be refused: a mod at a staff badge, anybody at an admin', async () => {
    poster(server, 'bob', 'Bob');
    staffPage('mod2');
    staffPage('boss2', 'admins');
    server.put(stored(5, 'mod2', 'Mod2', 'staff here', { st: true }));
    const mod = ctxOf(staffPage('mod1'));
    const chat = handle();
    const opened = staffActions.open(mod, chat);
    await settle();
    const [, muteIt] = opened.actionsFor(lobbyMessage(5, 'mod2', 'Mod2', 'staff here')); // the chat did not pass the badge on
    muteIt.run();
    await settle(1_000);
    expect(seen('#mod-mute-dialog-bar')).toBe(MOD_TEXT.staffMute);
    expect(seen('#mod-mute-dialog form')).toBeNull();
    opened.dispose();

    const boss = ctxOf(staffPage('boss1', 'admins'));
    void openMuteDialog(boss, { uid: 'boss2', name: 'Boss2' }, { role: 'admin', badge: true });
    await settle(1_000);
    expect(seen('#mod-mute-dialog-bar')).toBe(MOD_TEXT.adminMute);
    void openMuteDialog(boss, { uid: 'mod2', name: 'Mod2' }, { role: 'admin', badge: true });
    await settle(1_000);
    expect(seen('#mod-mute-dialog-bar')).toBeNull();
    expect(seen('#mod-mute-dialog form')).not.toBeNull(); // an admin may mute a mod
    expect(server.asked).toEqual([]);
  });

  it('is changed, and lifted with a reason, by an admin', async () => {
    poster(server, 'bob', 'Bob');
    const boss = ctxOf(staffPage('boss1', 'admins'));
    const now = server.now();
    server.put({ 'mod/s/bob': { mu: muteEnd('h1', now), why: 'spam', at: now, log: '-Nold00000000000000a' } });

    const changed = openMuteDialog(boss, { uid: 'bob', name: 'Bob' }, { role: 'admin', change: true });
    await settle();
    expect(seen('#mod-mute-dialog-title')).toBe('Change the mute of Bob');
    expect(seen('#btn-mod-mute-dialog-go')).toBe('Save');
    choose('mod-mute-length', 'ever');
    type('#mod-mute-why', 'again');
    submit('mod-mute-dialog');
    expect((await done(changed))?.text).toBe('Bob is muted permanently.');

    const lifted = openLiftDialog(boss, { uid: 'bob', name: 'Bob' });
    expect(seen('#mod-lift-dialog-title')).toBe('Lift the mute of Bob?');
    type('#mod-lift-why', 'appeal');
    submit('mod-lift-dialog');
    const result: ModResult | null = await done(lifted);
    expect(result).toEqual({ ok: true, text: MOD_TEXT.lifted('Bob') });
    const row = server.value('mod/s/bob');
    expect(row.mu).toBe(row.at);
    expect(logEntries().map(({ act }) => act).sort()).toEqual(['mute', 'unmute']);
  });
});
