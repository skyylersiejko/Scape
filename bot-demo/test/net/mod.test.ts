// net/mod.ts and net/staff.ts on the fake database of chat-fakes.ts, with the rules of mod-fakes.ts:
// the staff role, staff lists that are cut without a word when the role goes, every staff act with
// its log entry in the same update, and reports with the stored message as their quote. The real
// rules are in mod.emulator.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { utcDay } from '../../src/net/contract';
import {
  MOD_TEXT, cantMute, deleteMessage, endText, fileReport, mute, muteEnd, reasonsFor, reportKind, reportMissing, unmute,
  watchRole, type ModContext, type ReportTarget,
} from '../../src/net/mod';
import { timeText } from '../../src/net/rate';
import { MUTE_MS, NOTE_MAX_LEN, SANCTION_FOREVER } from '../../src/net/social-contract';
import {
  LOG_LIST, MUTES_LIST, REPORTS_LIST, STAFF_TEXT, StaffList, closeReport, flipSwitch, logOf, mutesOf, nameOf, reportsOf,
} from '../../src/net/staff';
import { FakeServer, chatConfig, guest, poster, settle, type FakePage } from './chat-fakes';
import { modReads, modRules, withPush } from './mod-fakes';

const NOON = Date.UTC(2026, 11, 17, 12, 0);
const MID = '-Nmatch0000000000001';

let server: FakeServer;
const ends: Array<() => void> = [];

/** A page's context with push(), as the acts need it. */
const ctxOf = (page: FakePage): ModContext => withPush(page).ctx;
/** Lets the timers run until `promise` has settled. */
async function done<T>(promise: Promise<T>, limitMs = 60_000): Promise<T> {
  let out: { value: T } | null = null;
  void promise.then((value) => { out = { value }; });
  for (let t = 0; t < limitMs && !out; t += 50) await vi.advanceTimersByTimeAsync(50);
  if (!out) throw new Error('it never settled');
  return (out as { value: T }).value;
}
const updatesOf = (uid: string) => server.asked.filter((asked) => asked.uid === uid);
const lobby = (s: number, by: string, n: string, t: string, more: object = {}) => ({
  [`chat/g/m/k${s % 500}`]: { s, by, n, t, at: server.now() - 60_000, ...more },
  'chat/g/h': { s, at: server.now() - 60_000, d: utcDay(server.now()), dn: s },
});
function staffPage(uid: string, list: 'mods' | 'admins' = 'mods'): FakePage {
  server.put({ [`${list}/${uid}`]: true });
  return poster(server, uid, uid.replace(/\d+$/, '').replace(/^./, (c) => c.toUpperCase()) + uid.slice(-1));
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOON });
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
  vi.spyOn(console, 'error');
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  server = new FakeServer();
  server.put({ ...chatConfig(), 'chat/g/h': { s: 0, at: 0, d: 0, dn: 0 } });
  server.rule = modRules(server);
  server.mayRead = modReads(server);
});
afterEach(() => {
  for (const end of ends.splice(0)) end();
  expect(console.error).not.toHaveBeenCalled();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('the role', () => {
  it('is heard from admins/{me} and mods/{me}, at every change', async () => {
    const page = guest(server, 'mod1');
    const heard: unknown[] = [];
    const watch = watchRole(page.ctx, (role) => heard.push(role));
    ends.push(() => watch.stop());
    expect(watch.role).toBeUndefined();
    await settle();
    server.put({ 'mods/mod1': true });
    await settle();
    server.put({ 'admins/mod1': true });
    await settle();
    server.put({ 'admins/mod1': null });
    await settle();
    server.put({ 'mods/mod1': null });
    await settle();
    expect(heard).toEqual([null, 'mod', 'admin', 'mod', null]);
    watch.stop();
    server.put({ 'mods/mod1': true });
    await settle();
    expect(heard).toHaveLength(5);
  });
});

describe('a staff list', () => {
  const report = (id: string, extra: object = {}) => ({
    [`mod/reports/${id}`]: { by: 'ann', k: 'player', tgt: 'bob', why: 'cheat', mid: MID, at: server.now() - 1_000, ...extra },
  });

  it('opens for staff, goes silent with the role and says so, and starts again when the role is back', async () => {
    server.put({ 'mods/mod1': true, ...report('-Nrep000000000000001') });
    const page = guest(server, 'mod1');
    const list = new StaffList(page.ctx, REPORTS_LIST);
    ends.push(() => list.dispose());
    const seen: string[] = [];
    list.subscribe(() => seen.push(`${list.view.reading} ${list.view.rows.length}`));
    expect(list.view.reading).toBe('loading');
    await settle();
    expect([list.view.reading, list.view.rows.map(({ id }) => id)]).toEqual(['open', ['-Nrep000000000000001']]);

    // The role goes: the server ends the query and tells nobody; the role's own listener does.
    server.put({ 'mods/mod1': null });
    await settle();
    expect(list.view).toEqual({ reading: 'gone', rows: [] });
    server.put(report('-Nrep000000000000002'));
    await settle();
    expect(list.view.reading).toBe('gone');

    server.put({ 'mods/mod1': true });
    await settle();
    expect(list.view.rows.map(({ id }) => id)).toEqual(['-Nrep000000000000002', '-Nrep000000000000001']);
    expect(seen.at(-1)).toBe('open 2');
    expect(page.log.filter((entry) => entry.startsWith('listen mod/reports'))).toHaveLength(2);
    expect(page.listening('mod/reports')).toBe(1);
  });

  it('is gone for a player, and starts again at a change of the role (an admin who stays a mod)', async () => {
    const player = guest(server, 'ann');
    const none = new StaffList(player.ctx, LOG_LIST);
    ends.push(() => none.dispose());
    await settle();
    expect(none.view.reading).toBe('gone');
    expect(player.listening('mod/log')).toBe(0);

    server.put({ 'admins/boss1': true, 'mods/boss1': true });
    const boss = guest(server, 'boss1');
    const list = new StaffList(boss.ctx, LOG_LIST);
    ends.push(() => list.dispose());
    await settle();
    server.put({ 'admins/boss1': null });
    await settle();
    expect(list.view.reading).toBe('open');
    expect(boss.log.filter((entry) => entry.startsWith('listen mod/log'))).toHaveLength(2);
  });

  it('says failed when the server refuses to start it, and retry() starts it again', async () => {
    server.put({ 'mods/mod1': true });
    const page = guest(server, 'mod1');
    const mayRead = server.mayRead;
    server.mayRead = (path, uid) => path !== 'mod/s' && mayRead(path, uid);
    const list = new StaffList(page.ctx, MUTES_LIST);
    ends.push(() => list.dispose());
    await settle();
    expect(list.view.reading).toBe('failed');
    server.mayRead = mayRead;
    list.retry();
    await settle();
    expect(list.view.reading).toBe('open');
  });

  it('of mutes holds only the running ones, by their end, from now on', async () => {
    const now = server.now();
    server.put({
      'mods/mod1': true,
      'mod/s/ann': { mu: now + 60_000, why: 'spam', at: now - 5_000, log: '-Nlog' },
      'mod/s/bob': { mu: now - 1, why: 'over', at: now - 9_000, log: '-Nlog' },
      'mod/s/cat': { mu: SANCTION_FOREVER, why: 'slurs', at: now - 1_000, log: '-Nlog' },
    });
    const page = guest(server, 'mod1');
    const list = new StaffList(page.ctx, MUTES_LIST);
    ends.push(() => list.dispose());
    await settle();
    expect(list.view.rows.map(({ uid }) => uid)).toEqual(['cat', 'ann']);
    expect(page.log.filter((entry) => entry.startsWith('listen mod/s'))).toEqual([expect.stringMatching(/^listen mod\/s\?orderByChild=mu&startAt=\d+$/)]);
  });
});

describe('a staff list that pages back (review social, S1 and S4)', () => {
  const rid = (i: number) => `-Nrep${String(i).padStart(15, '0')}`;
  /** Reports 0 … n-1, a second apart, report n-1 the newest; `at` is fixed when it is put. */
  const reports = (n: number, from = 0, at = (i: number) => NOON - (n - i) * 1_000) => Object.fromEntries(Array.from({ length: n - from }, (_, j) => {
    const i = from + j;
    return [`mod/reports/${rid(i)}`, { by: 'ann', k: 'player', tgt: 'bob', why: 'cheat', mid: MID, at: at(i) }];
  }));
  const listens = (page: FakePage) => page.log.filter((entry) => entry.startsWith('listen mod/reports'));

  it('reads the newest page, then one page more at each loadOlder(), each ending at the oldest row read, until a page comes back short', async () => {
    server.put({ 'mods/mod1': true, ...reports(230) });
    const page = guest(server, 'mod1');
    const list = new StaffList(page.ctx, REPORTS_LIST);
    ends.push(() => list.dispose());
    expect(list.older).toBe('none'); // nothing is open yet
    await settle();
    expect([list.view.rows.length, list.older]).toEqual([100, 'some']);
    list.loadOlder();
    expect(list.older).toBe('loading');
    list.loadOlder(); // one page at a time
    await settle();
    // The oldest row read comes again with its page: 99 more.
    expect([list.view.rows.length, list.older]).toEqual([199, 'some']);
    list.loadOlder();
    await settle();
    expect([list.view.rows.length, list.older]).toEqual([230, 'none']);
    expect(list.view.rows.map(({ id }) => id)).toEqual(Array.from({ length: 230 }, (_, i) => rid(229 - i)));
    list.loadOlder(); // read to the end: nothing is asked
    await settle();
    expect(listens(page)).toEqual([
      'listen mod/reports?orderByChild=at&limitToLast=100',
      `listen mod/reports?orderByChild=at&endAt=${NOON - 100_000}&limitToLast=100`,
      `listen mod/reports?orderByChild=at&endAt=${NOON - 199_000}&limitToLast=100`,
    ]);
  });

  it('follows every page read: a report closed there changes, and one that newer reports push out of the newest page stays, followed alone', async () => {
    server.put({ 'mods/mod1': true, ...reports(150) });
    const page = guest(server, 'mod1');
    const list = new StaffList(page.ctx, REPORTS_LIST);
    ends.push(() => list.dispose());
    await settle();
    list.loadOlder();
    await settle();
    expect([list.view.rows.length, list.older]).toEqual([150, 'none']);

    server.put({ [`mod/reports/${rid(3)}/done`]: { by: 'mod2', r: 'acted', at: server.now() } });
    await settle();
    expect(list.view.rows.at(-1)).toMatchObject({ id: rid(3), done: { by: 'mod2', r: 'acted' } });

    // Three new reports push 50, 51 and 52 out of the newest page. The older page holds 50, the
    // report it ends at; 51 and 52 are followed one by one.
    server.put(reports(153, 150, (i) => NOON + i));
    await settle();
    expect(list.view.rows).toHaveLength(153);
    expect(listens(page).filter((entry) => entry.endsWith('&limitToLast=1'))).toEqual([
      `listen mod/reports?orderByChild=at&endAt=${NOON - 99_000}&limitToLast=1`,
      `listen mod/reports?orderByChild=at&endAt=${NOON - 98_000}&limitToLast=1`,
    ]);
    server.put({ [`mod/reports/${rid(51)}/done`]: { by: 'mod2', r: 'dismissed', at: server.now() } });
    await settle();
    expect(list.view.rows.find(({ id }) => id === rid(51))?.done).toMatchObject({ r: 'dismissed' });
    expect(list.view.rows.filter(({ done }) => done === null)).toHaveLength(151);

    list.dispose();
    expect(page.listening('mod/reports')).toBe(0);
  });

  it('says failed when an older page is refused and keeps the newest page; loadOlder() tries again; a change of the role starts again from the newest page', async () => {
    server.put({ 'mods/mod1': true, ...reports(150) });
    const page = guest(server, 'mod1');
    const list = new StaffList(page.ctx, REPORTS_LIST);
    ends.push(() => list.dispose());
    await settle();
    const mayRead = server.mayRead;
    server.mayRead = (path, uid) => path !== 'mod/reports' && mayRead(path, uid);
    list.loadOlder();
    await settle();
    expect([list.view.reading, list.view.rows.length, list.older]).toEqual(['open', 100, 'failed']);
    expect(console.warn).toHaveBeenCalledWith('[scape] older rows of a staff list could not be read:', expect.any(Error));
    server.mayRead = mayRead;
    list.loadOlder();
    await settle();
    expect([list.view.rows.length, list.older]).toEqual([150, 'none']);

    server.put({ 'admins/mod1': true });
    await settle();
    expect([list.view.reading, list.view.rows.length, list.older]).toEqual(['open', 100, 'some']);
    expect(page.listening('mod/reports')).toBe(1);
  });

  it('of the log pages back in the same way, 200 entries at a time, to the first entry', async () => {
    const lid = (i: number) => `-Nlog${String(i).padStart(15, '0')}`;
    server.put({
      'mods/mod1': true,
      ...Object.fromEntries(Array.from({ length: 430 }, (_, i) => {
        const at = NOON - (430 - i) * 1_000;
        return [`mod/log/${lid(i)}`, { by: 'mod2', act: 'unmute', tgt: 'bob', mu: at, why: '', at }];
      })),
    });
    const page = guest(server, 'mod1');
    const list = new StaffList(page.ctx, LOG_LIST);
    ends.push(() => list.dispose());
    const read: Array<[entries: number, older: string]> = [];
    for (let i = 0; i < 3; i++) {
      await settle();
      read.push([list.view.rows.length, list.older]);
      list.loadOlder();
    }
    expect(read).toEqual([[200, 'some'], [399, 'some'], [430, 'none']]);
    expect(list.view.rows.map(({ id }) => id)).toEqual(Array.from({ length: 430 }, (_, i) => lid(429 - i)));
    expect(page.log.filter((entry) => entry.startsWith('listen mod/log'))).toEqual([
      'listen mod/log?orderByChild=at&limitToLast=200',
      `listen mod/log?orderByChild=at&endAt=${NOON - 200_000}&limitToLast=200`,
      `listen mod/log?orderByChild=at&endAt=${NOON - 399_000}&limitToLast=200`,
    ]);
  });

  it('of mutes does not page: those that run are read whole', async () => {
    server.put({ 'mods/mod1': true });
    const list = new StaffList(guest(server, 'mod1').ctx, MUTES_LIST);
    ends.push(() => list.dispose());
    await settle();
    expect([list.view.reading, list.older]).toEqual(['open', 'none']);
  });
});

describe('what the lists hold', () => {
  it('reports: open ones first, then closed ones, each newest first; malformed rows left out', () => {
    const base = { by: 'ann', tgt: 'bob', k: 'lobby', why: 'spam', slot: 'k3', s: 3, q: 'hi' };
    const rows = reportsOf({
      a: { ...base, at: 1 },
      b: { ...base, at: 3, done: { by: 'mod1', r: 'acted', at: 4 } },
      c: { ...base, at: 2 },
      d: { ...base, at: 5, done: { by: 'mod1', r: 'dismissed', at: 6 } },
      e: { ...base, at: 9, k: 'nonsense' },
      f: 'a string',
      g: { ...base, at: 'later' },
    });
    expect(rows.map(({ id, done }) => `${id}${done ? ` ${done.r}` : ''}`)).toEqual(['c', 'a', 'd dismissed', 'b acted']);
    expect(rows[0]).toEqual({ id: 'c', by: 'ann', k: 'lobby', tgt: 'bob', why: 'spam', note: null, at: 2, q: 'hi', s: 3, mid: null, done: null });
    expect([reportsOf(null), reportsOf('x'), reportsOf([1])]).toEqual([[], [], []]);
  });

  it('mutes: only those that run at now; log entries: the newest first, with the fields of their act', () => {
    expect(mutesOf({ a: { mu: 10, why: 'x', at: 1 }, b: { mu: 5, why: 'y', at: 2 }, c: { mu: 'never' } }, 5).map(({ uid }) => uid)).toEqual(['a']);
    const log = logOf({
      x: { by: 'mod1', act: 'mute', tgt: 'ann', mu: 9, why: 'spam', at: 2 },
      g7: { by: 'mod1', act: 'del', tgt: 'bob', s: 7, slot: 'k7', q: 'hi', at: 3 },
      y: { by: 'mod1', act: 'dance', tgt: 'ann', at: 4 },
    });
    expect(log.map(({ id, act, fields }) => [id, act, fields])).toEqual([['g7', 'del', { s: 7, slot: 'k7', q: 'hi' }], ['x', 'mute', { mu: 9, why: 'spam' }]]);
  });
});

describe('a mute', () => {
  it('that the owner wrote in the console with nothing but its end runs like any other, and comes after those whose beginning is known', () => {
    expect(mutesOf({ ann: { mu: 10 }, bob: { mu: 10, why: 'x', at: 1 }, cat: { mu: 10, why: 7, at: 'then' }, dan: { mu: 5 } }, 5)).toEqual([
      { uid: 'bob', mu: 10, why: 'x', at: 1 }, { uid: 'ann', mu: 10, why: null, at: null }, { uid: 'cat', mu: 10, why: null, at: null },
    ]);
  });

  it('is one update with its log entry: the same end and reason, each naming the other', async () => {
    const mod = staffPage('mod1');
    poster(server, 'bob', 'Bob');
    const result = await done(mute(ctxOf(mod), { uid: 'bob', name: 'Bob' }, 'h1', '  spam in the lobby '));
    const row = server.value('mod/s/bob');
    expect(result).toEqual({ ok: true, text: `Bob is muted until ${timeText(row.mu, server.now())}.` });
    expect(row).toEqual({ mu: expect.any(Number), why: 'spam in the lobby', at: expect.any(Number), log: expect.stringMatching(/^-/) });
    expect(Math.abs(row.mu - (row.at + MUTE_MS.h1))).toBeLessThan(1_000);
    expect(server.value(`mod/log/${row.log}`)).toEqual({ by: 'mod1', act: 'mute', tgt: 'bob', mu: row.mu, why: 'spam in the lobby', at: row.at });
    expect(updatesOf('mod1').map(({ updates }) => Object.keys(updates).sort())).toEqual([[`mod/log/${row.log}`, 'mod/s/bob']]);
  });

  it('for good ends at SANCTION_FOREVER; a change replaces it with a new entry; lifting ends it now', async () => {
    const mod = ctxOf(staffPage('mod1'));
    poster(server, 'bob', 'Bob');
    expect(await done(mute(mod, { uid: 'bob', name: 'Bob' }, 'ever', 'slurs'))).toEqual({ ok: true, text: 'Bob is muted permanently.' });
    const first = server.value('mod/s/bob');
    expect(first.mu).toBe(SANCTION_FOREVER);
    expect((await done(mute(mod, { uid: 'bob', name: 'Bob' }, 'd7', 'a week will do'))).ok).toBe(true);
    const changed = server.value('mod/s/bob');
    expect([changed.log !== first.log, changed.why, server.value(`mod/log/${first.log}`).mu]).toEqual([true, 'a week will do', SANCTION_FOREVER]);
    expect(await done(unmute(mod, { uid: 'bob', name: 'Bob' }))).toEqual({ ok: true, text: 'Bob is no longer muted.' });
    const lifted = server.value('mod/s/bob');
    expect([lifted.mu === lifted.at, lifted.why]).toEqual([true, '']);
    expect(server.value(`mod/log/${lifted.log}`)).toEqual({ by: 'mod1', act: 'unmute', tgt: 'bob', mu: lifted.at, why: '', at: lifted.at });
  });

  it('is not sent for oneself, without a reason, with a long reason, or without a connection', async () => {
    const page = staffPage('mod1');
    const mod = ctxOf(page);
    const bob = { uid: 'bob', name: 'Bob' };
    expect(await done(mute(mod, { uid: 'mod1', name: 'Mod1' }, 'h1', 'x'))).toEqual({ ok: false, text: MOD_TEXT.self });
    expect(await done(mute(mod, bob, 'h1', '   '))).toEqual({ ok: false, text: MOD_TEXT.reason });
    expect(await done(mute(mod, bob, 'h1', 'x'.repeat(NOTE_MAX_LEN + 1)))).toEqual({ ok: false, text: MOD_TEXT.reasonLong });
    page.setConnected(false);
    expect(await done(mute(mod, bob, 'h1', 'spam'))).toEqual({ ok: false, text: MOD_TEXT.offline });
    expect(updatesOf('mod1')).toEqual([]);
  });

  it('of staff is refused by the rules and explained: a mod mutes no mod and no admin; an admin mutes a mod, never an admin', async () => {
    const mod = ctxOf(staffPage('mod1'));
    const boss = ctxOf(staffPage('boss1', 'admins'));
    server.put({ 'mods/mod2': true, 'admins/boss2': true });
    for (const uid of ['mod2', 'boss2']) expect(await done(mute(mod, { uid, name: uid }, 'h1', 'x'))).toEqual({ ok: false, text: MOD_TEXT.muteRefused });
    expect(await done(mute(boss, { uid: 'boss2', name: 'boss2' }, 'h1', 'x'))).toEqual({ ok: false, text: MOD_TEXT.muteRefused });
    expect((await done(mute(boss, { uid: 'mod2', name: 'Mod2' }, 'h1', 'x'))).ok).toBe(true);
    const player = ctxOf(poster(server, 'ann', 'Ann'));
    expect(await done(mute(player, { uid: 'bob', name: 'Bob' }, 'h1', 'x'))).toEqual({ ok: false, text: MOD_TEXT.muteRefused });
    expect(await done(unmute(player, { uid: 'mod2', name: 'Mod2' }))).toEqual({ ok: false, text: MOD_TEXT.muteRefused });
    expect(server.value('mod/s/mod2').log).toBeDefined();
    expect(server.value('mod/s/boss2')).toBeNull();
  });

  it('is not offered against oneself or a player with a staff badge, as far as the badge tells', async () => {
    const mod = ctxOf(staffPage('mod1'));
    const boss = ctxOf(staffPage('boss1', 'admins'));
    server.put({ 'mods/mod2': true });
    expect(await done(cantMute(mod, 'mod', 'mod1', false))).toBe(MOD_TEXT.self);
    expect(await done(cantMute(mod, 'mod', 'ann', false))).toBeNull();
    expect(await done(cantMute(mod, 'mod', 'boss2', true))).toBe(MOD_TEXT.staffMute);
    expect(await done(cantMute(boss, 'admin', 'mod2', true))).toBeNull();
    expect(await done(cantMute(boss, 'admin', 'boss2', true))).toBe(MOD_TEXT.adminMute);
  });

  it('reads its end as the player would: a time, or permanently', () => {
    const now = server.now();
    expect(endText(now + MUTE_MS.h24, now)).toBe(`until ${timeText(now + MUTE_MS.h24, now)}`);
    expect(endText(SANCTION_FOREVER, now)).toBe('permanently');
    expect([muteEnd('h1', 1_000), muteEnd('h24', 1_000), muteEnd('d7', 1_000), muteEnd('ever', 1_000)])
      .toEqual([1_000 + 3_600_000, 1_000 + 86_400_000, 1_000 + 604_800_000, SANCTION_FOREVER]);
  });
});

describe('a deletion', () => {
  it('empties the slot and logs the author and the text, as g{s}', async () => {
    const mod = ctxOf(staffPage('mod1'));
    server.put(lobby(3, 'bob', 'Bob', 'buy gold at example dot com'));
    expect(await done(deleteMessage(mod, { s: 3, by: 'bob', t: 'buy gold at example dot com' }))).toEqual({ ok: true, text: MOD_TEXT.deleted });
    expect(server.value('chat/g/m/k3')).toBeNull();
    const entry = server.value('mod/log/g3');
    expect(entry).toEqual({ by: 'mod1', act: 'del', tgt: 'bob', s: 3, slot: 'k3', q: 'buy gold at example dot com', at: entry.at });
  });

  it('is not tried once newer messages have taken the slot, and says so when somebody was faster', async () => {
    const mod = ctxOf(staffPage('mod1'));
    server.put(lobby(503, 'cat', 'Cat', 'the newest'));
    expect(await done(deleteMessage(mod, { s: 3, by: 'bob', t: 'old' }))).toEqual({ ok: false, text: MOD_TEXT.deleteGone });
    expect(updatesOf('mod1')).toEqual([]);
    server.put({ ...lobby(4, 'bob', 'Bob', 'gone soon'), 'chat/g/m/k4': null, 'chat/g/h': { s: 4, at: 1, d: 1, dn: 1 } });
    expect(await done(deleteMessage(mod, { s: 4, by: 'bob', t: 'gone soon' }))).toEqual({ ok: false, text: MOD_TEXT.deleteGone });
  });

  it('is refused for a player, and the message stays', async () => {
    server.put(lobby(3, 'bob', 'Bob', 'hi'));
    const ann = ctxOf(poster(server, 'ann', 'Ann'));
    expect(await done(deleteMessage(ann, { s: 3, by: 'bob', t: 'hi' }))).toEqual({ ok: false, text: MOD_TEXT.deleteRefused });
    expect(server.value('chat/g/m/k3').t).toBe('hi');
  });
});

describe('closing a report', () => {
  it('once, by staff; a second close says somebody was first; a player is refused', async () => {
    server.put({ 'mod/reports/-Nrep000000000000001': { by: 'ann', k: 'player', tgt: 'bob', why: 'cheat', mid: MID, at: 1 } });
    const mod = ctxOf(staffPage('mod1'));
    const other = ctxOf(staffPage('mod2'));
    expect(await done(closeReport(mod, { id: '-Nrep000000000000001', at: 1 }, 'dismissed'))).toEqual({ ok: true, text: STAFF_TEXT.closed('dismissed') });
    expect(server.value('mod/reports/-Nrep000000000000001/done')).toMatchObject({ by: 'mod1', r: 'dismissed' });
    expect(await done(closeReport(other, { id: '-Nrep000000000000001', at: 1 }, 'acted'))).toEqual({ ok: false, text: STAFF_TEXT.closedAlready });
    server.put({ 'mod/reports/-Nrep000000000000002': { by: 'ann', k: 'player', tgt: 'bob', why: 'cheat', mid: MID, at: 1 } });
    const ann = ctxOf(poster(server, 'ann', 'Ann'));
    expect(await done(closeReport(ann, { id: '-Nrep000000000000002', at: 1 }, 'acted'))).toEqual({ ok: false, text: STAFF_TEXT.closeRefused });
  });
});

describe('a switch', () => {
  it('is set by an admin with its log entry, and refused for a mod', async () => {
    const boss = ctxOf(staffPage('boss1', 'admins'));
    expect(await done(flipSwitch(boss, 'chatRead', 'accounts'))).toEqual({ ok: true, text: STAFF_TEXT.flipped });
    expect(server.value('config/flags/chatRead')).toBe('accounts');
    const [entry] = Object.values(server.value('mod/log')) as Array<Record<string, unknown>>;
    expect(entry).toEqual({ by: 'boss1', act: 'flag', tgt: 'chatRead', v: 'accounts', at: entry.at });
    const mod = ctxOf(staffPage('mod1'));
    expect(await done(flipSwitch(mod, 'dm', false))).toEqual({ ok: false, text: STAFF_TEXT.flipRefused });
    expect(server.value('config/flags/dm')).toBe(true);
  });
});

describe('a report', () => {
  const message = (k: 'lobby' | 'dm', s: number, by: string, name: string, text: string): ReportTarget => ({ k, s, by, name, text });
  const reports = () => Object.values(server.value('mod/reports') ?? {}) as Array<Record<string, unknown>>;

  it('of a lobby message quotes the stored text, not what the screen had, with the reporter\'s own words', async () => {
    poster(server, 'bob', 'Bob');
    server.put(lobby(3, 'bob', 'Bob', 'stored‮text'));
    const ann = ctxOf(poster(server, 'ann', 'Ann'));
    const result = await done(fileReport(ann, message('lobby', 3, 'bob', 'Bob', 'storedtext'), 'abuse', '  he does this every day  '));
    expect(result).toEqual({ ok: true, text: MOD_TEXT.reported });
    const [report] = reports();
    expect(report).toEqual({ by: 'ann', k: 'lobby', tgt: 'bob', why: 'abuse', note: 'he does this every day', slot: 'k3', s: 3, q: 'stored‮text', at: report.at });
    expect(server.value('rate/ann/rep')).toMatchObject({ n: 1, x: Object.keys(server.value('mod/reports'))[0] });
  });

  it('is "too late" for a message that newer ones have overwritten: before it goes out, and when it happens on the way', async () => {
    poster(server, 'bob', 'Bob');
    server.put(lobby(503, 'cat', 'Cat', 'newer'));
    const ann = ctxOf(poster(server, 'ann', 'Ann'));
    expect(await done(fileReport(ann, message('lobby', 3, 'bob', 'Bob', 'old'), 'spam', ''))).toEqual({ ok: false, text: MOD_TEXT.tooLate });
    expect(updatesOf('ann')).toEqual([]);

    server.put(lobby(504, 'bob', 'Bob', 'mine'));
    const rule = server.rule;
    server.rule = (asked) => {
      if (Object.keys(asked.updates).some((path) => path.startsWith('mod/reports/'))) server.put(lobby(1004, 'cat', 'Cat', 'faster'));
      return rule({ ...asked, root: (path) => server.value(path) });
    };
    expect(await done(fileReport(ann, message('lobby', 504, 'bob', 'Bob', 'mine'), 'spam', ''))).toEqual({ ok: false, text: MOD_TEXT.tooLate });
    expect(reports()).toEqual([]);
  });

  it('waits for the rest of the gap when the first try is refused, and is filed once', async () => {
    poster(server, 'bob', 'Bob');
    server.put(lobby(3, 'bob', 'Bob', 'spam spam'));
    const ann = ctxOf(poster(server, 'ann', 'Ann'));
    const rule = server.rule;
    let first = true;
    server.rule = (asked) => {
      if (first && asked.uid === 'ann') {
        first = false; // another tab of Ann's reported something else a moment ago
        server.put({ 'rate/ann/rep': { at: asked.now, d: utcDay(asked.now), n: 1, x: '-Nother0000000000000' } });
        return false;
      }
      return rule(asked);
    };
    expect(await done(fileReport(ann, message('lobby', 3, 'bob', 'Bob', 'spam spam'), 'spam', ''))).toEqual({ ok: true, text: MOD_TEXT.reported });
    expect(reports()).toHaveLength(1);
    expect(server.value('rate/ann/rep').n).toBe(2);
    expect(updatesOf('ann').map(({ ok }) => ok)).toEqual([false, true]);
  });

  it('says when the day\'s reports are used up, and what the gate says, without sending', async () => {
    poster(server, 'bob', 'Bob');
    server.put(lobby(3, 'bob', 'Bob', 'spam'));
    const now = server.now();
    server.put({ 'rate/ann/rep': { at: now - 60_000, d: utcDay(now), n: 3, x: '-Nother0000000000000' } });
    const ann = ctxOf(poster(server, 'ann', 'Ann'));
    const used = await done(fileReport(ann, message('lobby', 3, 'bob', 'Bob', 'spam'), 'spam', ''));
    expect(used.text).toMatch(/^You've used up today's reports \(3\)\. More from /);
    expect(await done(fileReport(ann, message('lobby', 3, 'bob', 'Bob', 'spam'), 'spam', '', { gate: () => 'Verify your email to report players' })))
      .toEqual({ ok: false, text: 'Verify your email to report players' });
    expect(await done(fileReport(ann, message('lobby', 3, 'bob', 'Bob', 'spam'), 'spam', 'x'.repeat(NOTE_MAX_LEN + 1)))).toEqual({ ok: false, text: MOD_TEXT.noteLong(NOTE_MAX_LEN) });
    expect(updatesOf('ann')).toEqual([]);
  });

  it('of a message in a match and of the player, by a guest of that match', async () => {
    poster(server, 'ann', 'Ann');
    server.put({
      [`matches/${MID}/meta`]: { a: 'ann', b: 'gus', mode: 'casual', at: server.now() - 60_000 },
      [`mchat/${MID}/m/k1`]: { s: 1, by: 'ann', t: 'you are bad', at: server.now() - 30_000 },
      [`mchat/${MID}/h`]: { s: 1, by: 'ann', at: server.now() - 30_000 },
    });
    const gus = ctxOf(guest(server, 'gus'));
    const said: ReportTarget = { k: 'mchat', mid: MID, s: 1, by: 'ann', name: 'Ann', text: 'you are bad' };
    expect(await done(fileReport(gus, said, 'abuse', ''))).toEqual({ ok: true, text: MOD_TEXT.reported });
    await vi.advanceTimersByTimeAsync(10_000); // the gap between two reports
    expect(await done(fileReport(gus, { k: 'player', mid: MID, by: 'ann', name: 'Ann' }, 'cheat', 'moved twice'))).toEqual({ ok: true, text: MOD_TEXT.reported });
    expect(reports().map(({ k, tgt, mid, slot, s, q, note }) => ({ k, tgt, mid, slot, s, q, note }))).toEqual(expect.arrayContaining([
      { k: 'mchat', tgt: 'ann', mid: MID, slot: 'k1', s: 1, q: 'you are bad', note: undefined },
      { k: 'player', tgt: 'ann', mid: MID, slot: undefined, s: undefined, q: undefined, note: 'moved twice' },
    ]));
  });

  it('of a name quotes the stored username', async () => {
    poster(server, 'bob', 'Bob');
    server.put(lobby(3, 'bob', 'Bob', 'hello'));
    const ann = ctxOf(poster(server, 'ann', 'Ann'));
    expect(await done(fileReport(ann, message('lobby', 3, 'bob', 'Bob', 'hello'), 'name', ''))).toEqual({ ok: true, text: MOD_TEXT.reported });
    expect(reports().map(({ k, why, q, slot }) => ({ k, why, q, slot }))).toEqual([{ k: 'name', why: 'name', q: 'Bob', slot: undefined }]);
    expect(await done(fileReport(ann, message('lobby', 4, 'gus', 'Guest-1234', 'hi'), 'name', ''))).toEqual({ ok: false, text: MOD_TEXT.noName });
  });

  it('of a name where it is shown, without a message: the stored username; only "Offensive name" is offered', async () => {
    poster(server, 'bob', 'Bob');
    const ann = ctxOf(poster(server, 'ann', 'Ann'));
    const name: ReportTarget = { k: 'name', by: 'bob', name: 'Bob' };
    expect([reasonsFor(name, true), reasonsFor(name, false), reportKind(name, 'name')]).toEqual([['name'], [], 'name']);
    expect(await done(fileReport(ann, name, 'name', 'see the profile'))).toEqual({ ok: true, text: MOD_TEXT.reported });
    expect(reports().map(({ k, why, tgt, q, note }) => ({ k, why, tgt, q, note }))).toEqual([{ k: 'name', why: 'name', tgt: 'bob', q: 'Bob', note: 'see the profile' }]);
  });

  it('of a private message', async () => {
    poster(server, 'bob', 'Bob');
    server.put({ 'dm/ann/bob/m/k2': { s: 2, by: 'bob', t: 'pay me', at: 1 }, 'dm/ann/bob/h': { s: 2, by: 'bob', at: 1 } });
    const ann = ctxOf(poster(server, 'ann', 'Ann'));
    expect(await done(fileReport(ann, message('dm', 2, 'bob', 'Bob', 'pay me'), 'abuse', ''))).toEqual({ ok: true, text: MOD_TEXT.reported });
    expect(reports().map(({ k, lo, hi, slot, q }) => ({ k, lo, hi, slot, q }))).toEqual([{ k: 'dm', lo: 'ann', hi: 'bob', slot: 'k2', q: 'pay me' }]);
  });

  it('kinds, reasons and what the gate means for each kind', () => {
    const msg: ReportTarget = { k: 'lobby', s: 1, by: 'bob', name: 'Bob', text: 'x' };
    const player: ReportTarget = { k: 'player', mid: MID, by: 'gus', name: 'Guest-1234' };
    expect([reportKind(msg, 'spam'), reportKind(msg, 'name'), reportKind(player, 'cheat')]).toEqual(['lobby', 'name', 'player']);
    expect(reasonsFor(msg, true)).toEqual(['spam', 'abuse', 'name', 'other']);
    expect(reasonsFor(msg, false)).toEqual(['spam', 'abuse', 'other']);
    expect(reasonsFor(player, true)).toEqual(['cheat', 'abuse', 'spam', 'other']); // a guest name is not a username
    const account = { what: 'account', text: 'Create an account to report players', route: { name: 'account' } } as const;
    const closed = { what: 'closed', text: 'Reports are unavailable right now', route: null } as const;
    expect([reportMissing('lobby', account), reportMissing('dm', account), reportMissing('name', account)]).toEqual([account, account, account]);
    expect([reportMissing('mchat', account), reportMissing('player', account)]).toEqual([null, null]);
    expect([reportMissing('mchat', closed), reportMissing('lobby', null)]).toEqual([closed, null]);
  });
});

describe('names', () => {
  it('the username, or the name in presence for a guest; read once per page', async () => {
    poster(server, 'bob', 'Bob');
    server.put({ 'presence/gus/n': 'Guest-4821', 'presence/odd/n': '<b>me</b>' });
    const page = guest(server, 'mod1');
    expect(await done(nameOf(page.client, 'bob'))).toBe('Bob');
    expect(await done(nameOf(page.client, 'gus'))).toBe('Guest-4821');
    expect(await done(nameOf(page.client, 'odd'))).toBeNull();
    expect(await done(nameOf(page.client, 'bob'))).toBe('Bob');
    expect(page.log.filter((entry) => entry.startsWith('get profiles/bob'))).toHaveLength(1);
  });

  it('one that could not be read is asked for again the next time; "no name" from the server stays', async () => {
    poster(server, 'bob', 'Bob');
    const page = guest(server, 'mod1');
    const reads = (uid: string) => page.log.filter((entry) => entry === `get profiles/${uid}/n`).length;
    page.failReads.set('profiles/bob/n', new Error('Client is offline'));
    expect(await done(Promise.all([nameOf(page.client, 'bob'), nameOf(page.client, 'bob')]))).toEqual([null, null]);
    expect(reads('bob')).toBe(1); // who asks while a read is on its way shares it
    expect(await done(nameOf(page.client, 'bob'))).toBe('Bob');
    expect(await done(nameOf(page.client, 'bob'))).toBe('Bob');
    expect(reads('bob')).toBe(2);
    for (let i = 0; i < 2; i++) expect(await done(nameOf(page.client, 'odd'))).toBeNull();
    expect(reads('odd')).toBe(1);
  });
});
