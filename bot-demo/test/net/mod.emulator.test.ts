// net/mod.ts against the database emulator and the real rules (generated, with the small rings of
// TEST_RINGS and the limits of the test config): every staff act as a moderator, an admin, a
// player and a guest, each with its log entry in the same update, and an entry without its act
// refused; a report of each kind, its quote checked against the stored message; the staff lists,
// and the role taken away while one is open, which the server does not announce (SOCIAL.md §6.3).
//
// Skipped unless FIREBASE_DATABASE_EMULATOR_HOST is set, e.g. from bot-demo/:
//   MOD_PROJECT_ID=demo-scape-<you>-mod FIREBASE_DATABASE_EMULATOR_HOST=127.0.0.1:9100 \
//     nice -n 19 npx vitest run --maxWorkers=1 test/net/mod.emulator.test.ts
// MOD_PROJECT_ID picks the project (and namespace), demo-scape-mod by default. It clears that
// namespace before and after. It makes no Auth users: its clients carry mock tokens. One client
// writes at a time.
import { setTimeout as sleep } from 'node:timers/promises';
import { deleteApp, initializeApp, type FirebaseApp } from 'firebase/app';
import * as database from 'firebase/database';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { LIMITS, emailKey, utcDay } from '../../src/net/contract';
import type { FirebaseClient } from '../../src/net/firebase';
import { MOD_TEXT, deleteMessage, fileReport, mute, unmute, type ModContext, type ReportTarget } from '../../src/net/mod';
import type { PresenceHandle } from '../../src/net/presence';
import {
  MUTE_MS,
  REPORTS_QUERY_MAX,
  TEST_RINGS,
  deleteUpdate,
  modLogPath,
  muteUpdate,
  mutePath,
  reportUpdate,
} from '../../src/net/social-contract';
import { LOG_LIST, MUTES_LIST, REPORTS_LIST, STAFF_TEXT, StaffList, closeReport, flipSwitch } from '../../src/net/staff';
import { testConfig } from '../../tools/config/lib/config.mjs';
import { buildRulesText } from '../../tools/rules/lib/rules.mjs';

const DB_HOST = process.env.FIREBASE_DATABASE_EMULATOR_HOST ?? '';
const PROJECT_ID = process.env.MOD_PROJECT_ID || 'demo-scape-mod';
if (!/^demo-scape-[a-z0-9-]{1,40}$/.test(PROJECT_ID)) throw new Error(`MOD_PROJECT_ID must be a demo-scape- project, not ${PROJECT_ID}`);
const NS = `${PROJECT_ID}-default-rtdb`;
const MID = '-Nmatch0000000000001';
const LOG = '-Nlog000000000000001';
const rid = (i: number) => `-Nrep${String(i).padStart(15, '0')}`;

describe.skipIf(!DB_HOST)(`moderation on the emulator (${PROJECT_ID})`, { timeout: 60_000 }, () => {
  const apps: FirebaseApp[] = [];
  const lists: Array<StaffList<unknown>> = [];
  let made = 0;

  async function rest(path: string, method = 'GET', body?: unknown): Promise<any> {
    const res = await fetch(`http://${DB_HOST}/${path}.json?ns=${NS}`, {
      method, headers: { Authorization: 'Bearer owner' }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`owner ${method} ${path}: HTTP ${res.status} ${await res.text()}`);
    return res.json();
  }
  async function until<T>(what: string, read: () => T, accept: (value: T) => boolean, timeoutMs = 10_000): Promise<T> {
    const stopAt = Date.now() + timeoutMs;
    for (;;) {
      const value = read();
      if (accept(value)) return value;
      if (Date.now() > stopAt) throw new Error(`timed out waiting for ${what}; last value ${JSON.stringify(value)}`);
      await sleep(40);
    }
  }

  /** A client signed in as `uid`: an account with a verified address and its inbox, or a guest. */
  function client(uid: string, kind: 'account' | 'guest' = 'account'): FirebaseClient {
    const app = initializeApp({ projectId: PROJECT_ID, databaseURL: `http://${DB_HOST}?ns=${NS}` }, `mod-${uid}-${++made}`);
    apps.push(app);
    const db = database.getDatabase(app);
    const [host, port] = DB_HOST.split(':');
    const token = kind === 'account'
      ? { sub: uid, email: `${uid}@test.invalid`, email_verified: true, firebase: { sign_in_provider: 'password' } }
      : { sub: uid, firebase: { sign_in_provider: 'anonymous' } };
    database.connectDatabaseEmulator(db, host, Number(port), { mockUserToken: token as never });
    return { db, app, sdk: { database } } as unknown as FirebaseClient;
  }
  /** What the acts need of a page: connected, and the server's time is this machine's. */
  function page(uid: string, kind: 'account' | 'guest' = 'account'): ModContext {
    const presence = { isConnected: () => true } as PresenceHandle;
    return { client: client(uid, kind), uid, presence, serverNow: () => Date.now() };
  }
  function listOf<T>(ctx: ModContext, source: typeof REPORTS_LIST | typeof MUTES_LIST | typeof LOG_LIST): StaffList<T> {
    const list = new StaffList(ctx, source as never) as StaffList<T>;
    lists.push(list as StaffList<unknown>);
    return list;
  }
  const refused = (act: Promise<unknown>) => act.then(() => 'allowed', (error: Error) => (/permission/i.test(error.message) ? 'refused' : error.message));
  const write = (ctx: ModContext, updates: Record<string, unknown>) => refused(database.update(database.ref(ctx.client.db), updates));
  const accounts = ['ann1', 'bob1', 'cat1', 'mod1', 'mod2', 'boss1', 'boss2'];
  const cap = (uid: string) => uid.replace(/^./, (c) => c.toUpperCase());

  /** A lobby message s of `by`, with the head at `head`. */
  const lobby = (s: number, by: string, t: string, head = s) => ({
    [`chat/g/m/k${s % TEST_RINGS.lobby}`]: { s, by, n: cap(by), t, at: Date.now() - 60_000 },
    'chat/g/h': { s: head, at: Date.now() - 60_000, d: utcDay(Date.now()), dn: head },
  });

  beforeAll(async () => {
    const rules: unknown = JSON.parse(buildRulesText({ limits: LIMITS, rings: TEST_RINGS }));
    await rest('.settings/rules', 'PUT', rules);
    expect(await rest('.settings/rules')).toEqual(rules);
  });
  beforeEach(async () => {
    for (const list of lists.splice(0)) list.dispose();
    // Every account holds its inbox (em/) and has a username (profiles/): a poster, as the rules say.
    await rest('', 'PUT', {
      config: testConfig(),
      admins: { boss1: true, boss2: true },
      mods: { mod1: true, mod2: true },
      chat: { g: { h: { s: 0, at: 0, d: 0, dn: 0 } } },
      em: Object.fromEntries(accounts.map((uid) => [emailKey(`${uid}@test.invalid`), uid])),
      profiles: Object.fromEntries(accounts.map((uid) => [uid, { n: cap(uid), k: uid, at: 1 }])),
    });
  });
  afterAll(async () => {
    for (const list of lists.splice(0)) list.dispose();
    for (const app of apps) await deleteApp(app).catch(() => {});
    await sleep(100);
    await rest('', 'DELETE');
  });

  describe('a mute', () => {
    it('by a moderator: the row and its log entry in one update; the player reads its own, never who did it; lifted', async () => {
      const mod = page('mod1');
      expect(await mute(mod, { uid: 'ann1', name: 'Ann1' }, 'h24', 'insults')).toMatchObject({ ok: true });
      const row = await rest(mutePath('ann1'));
      expect(Math.abs(row.mu - (row.at + MUTE_MS.h24))).toBeLessThan(2_000);
      expect(await rest(modLogPath(row.log))).toEqual({ by: 'mod1', act: 'mute', tgt: 'ann1', mu: row.mu, why: 'insults', at: row.at });

      const ann = client('ann1');
      const own = (await database.get(database.ref(ann.db, mutePath('ann1')))).val();
      expect(own).toMatchObject({ mu: row.mu, why: 'insults' });
      expect(own).not.toHaveProperty('by');
      expect(await refused(database.get(database.ref(ann.db, modLogPath(row.log))))).toBe('refused');
      expect(await refused(database.get(database.ref(client('bob1').db, mutePath('ann1'))))).toBe('refused');

      expect(await unmute(mod, { uid: 'ann1', name: 'Ann1' }, 'by mistake')).toEqual({ ok: true, text: MOD_TEXT.lifted('Ann1') });
      const lifted = await rest(mutePath('ann1'));
      expect(lifted.mu).toBe(lifted.at);
      expect(await rest(modLogPath(lifted.log))).toEqual({ by: 'mod1', act: 'unmute', tgt: 'ann1', mu: lifted.at, why: 'by mistake', at: lifted.at });
    });

    it('nobody mutes an admin, only an admin mutes a moderator, nobody mutes itself, players and guests not at all', async () => {
      const ann = { uid: 'ann1', name: 'Ann1' };
      const tries: Array<[string, ModContext, string]> = [
        ['mod on mod', page('mod1'), 'mod2'],
        ['mod on admin', page('mod1'), 'boss1'],
        ['admin on admin', page('boss1'), 'boss2'],
        ['player', page('bob1'), 'ann1'],
        ['guest', page('gus1', 'guest'), 'ann1'],
      ];
      for (const [who, ctx, uid] of tries) {
        expect([who, await mute(ctx, { uid, name: 'X' }, 'h1', 'x')]).toEqual([who, { ok: false, text: MOD_TEXT.muteRefused }]);
      }
      expect(await mute(page('mod1'), { uid: 'mod1', name: 'Mod1' }, 'h1', 'x')).toEqual({ ok: false, text: MOD_TEXT.self });
      // The builder refuses oneself before anything is sent; the rules refuse the same update anyway.
      const mod = page('mod1');
      const forAnn = muteUpdate({ by: 'mod1', uid: 'ann1', mu: Date.now() + MUTE_MS.h1, why: 'x', log: LOG }, database.serverTimestamp());
      const self = { [mutePath('mod1')]: forAnn[mutePath('ann1')], [modLogPath(LOG)]: { ...(forAnn[modLogPath(LOG)] as object), tgt: 'mod1' } };
      expect(await write(mod, self)).toBe('refused');
      expect(await rest('mod')).toBeNull();

      expect(await mute(page('boss1'), { uid: 'mod2', name: 'Mod2' }, 'ever', 'stepping down')).toMatchObject({ ok: true });
      expect(await mute(page('mod1'), ann, 'h1', 'spam')).toMatchObject({ ok: true });
      expect(await unmute(page('bob1'), ann)).toEqual({ ok: false, text: MOD_TEXT.liftRefused });
      expect(await unmute(page('mod2'), ann)).toMatchObject({ ok: true }); // a muted mod can still moderate
    });

    it('a log entry without its act is refused, and so is an act without its entry', async () => {
      const mod = page('mod1');
      const update = muteUpdate({ by: 'mod1', uid: 'ann1', mu: Date.now() + MUTE_MS.h1, why: 'spam', log: LOG }, database.serverTimestamp());
      expect(await write(mod, { [modLogPath(LOG)]: update[modLogPath(LOG)] })).toBe('refused');
      expect(await write(mod, { [mutePath('ann1')]: update[mutePath('ann1')] })).toBe('refused');
      await rest('', 'PATCH', lobby(5, 'bob1', 'hello'));
      const del = deleteUpdate({ by: 'mod1', msg: { s: 5, by: 'bob1', t: 'hello' } }, database.serverTimestamp(), TEST_RINGS);
      expect(await write(mod, { [modLogPath('g5')]: del[modLogPath('g5')] })).toBe('refused');
      expect(await write(mod, { 'chat/g/m/k5': null })).toBe('refused');
      expect(await write(page('boss1'), { [modLogPath(LOG)]: { by: 'boss1', act: 'flag', tgt: 'dm', v: false, at: database.serverTimestamp() } })).toBe('refused');
      expect(await rest('mod')).toBeNull();
      expect(await rest('chat/g/m/k5/t')).toBe('hello');
      expect(await write(mod, update)).toBe('allowed');
    });
  });

  describe('a lobby message', () => {
    it('is deleted by staff with its entry; refused for a player and a guest; a message the ring has left is said gone, without a write', async () => {
      await rest('', 'PATCH', { ...lobby(4, 'ann1', 'four'), ...lobby(5, 'bob1', '<b>five</b>') });
      expect(await deleteMessage(page('bob1'), { s: 4, by: 'ann1', t: 'four' }, TEST_RINGS)).toEqual({ ok: false, text: MOD_TEXT.deleteRefused });
      expect(await deleteMessage(page('gus1', 'guest'), { s: 4, by: 'ann1', t: 'four' }, TEST_RINGS)).toEqual({ ok: false, text: MOD_TEXT.deleteRefused });
      expect(await deleteMessage(page('mod1'), { s: 5, by: 'bob1', t: '<b>five</b>' }, TEST_RINGS)).toEqual({ ok: true, text: MOD_TEXT.deleted });
      expect(await rest('chat/g/m/k5')).toBeNull();
      expect(await rest(modLogPath('g5'))).toMatchObject({ by: 'mod1', act: 'del', tgt: 'bob1', s: 5, slot: 'k5', q: '<b>five</b>' });
      expect(await deleteMessage(page('boss1'), { s: 4, by: 'ann1', t: 'four' }, TEST_RINGS)).toMatchObject({ ok: true });

      await rest('', 'PATCH', lobby(13, 'cat1', 'thirteen')); // k5 again: 5 has left the ring
      const before = await rest('mod/log');
      expect(await deleteMessage(page('mod1'), { s: 5, by: 'bob1', t: '<b>five</b>' }, TEST_RINGS)).toEqual({ ok: false, text: MOD_TEXT.deleteGone });
      expect(await rest('mod/log')).toEqual(before);
      expect(await rest('chat/g/m/k5/t')).toBe('thirteen');
    });
  });

  describe('a report', () => {
    const said = (k: 'lobby' | 'dm', s: number, by: string, text: string): ReportTarget => ({ k, s, by, name: by, text });
    const reports = async () => Object.values((await rest('mod/reports')) ?? {}) as Array<Record<string, unknown>>;

    it('of a lobby message and of a name by an account, with the stored words; refused for a guest; "too late" once overwritten', async () => {
      await rest('', 'PATCH', lobby(3, 'bob1', 'stored‮words'));
      const ann = page('ann1');
      expect(await fileReport(ann, said('lobby', 3, 'bob1', 'storedwords'), 'abuse', ' every day ', { rings: TEST_RINGS })).toEqual({ ok: true, text: MOD_TEXT.reported });
      expect(await fileReport(page('gus1', 'guest'), said('lobby', 3, 'bob1', 'x'), 'spam', '', { rings: TEST_RINGS })).toMatchObject({ ok: false });
      await sleep(400); // the gap between two reports of one player
      expect(await fileReport(ann, said('lobby', 3, 'bob1', 'x'), 'name', '', { rings: TEST_RINGS })).toMatchObject({ ok: true });
      expect((await reports()).map(({ by, k, tgt, why, note, slot, s, q }) => ({ by, k, tgt, why, note, slot, s, q }))).toEqual(expect.arrayContaining([
        { by: 'ann1', k: 'lobby', tgt: 'bob1', why: 'abuse', note: 'every day', slot: 'k3', s: 3, q: 'stored‮words' },
        { by: 'ann1', k: 'name', tgt: 'bob1', why: 'name', note: undefined, slot: undefined, s: undefined, q: 'Bob1' },
      ]));

      await rest('', 'PATCH', lobby(11, 'cat1', 'newer')); // k3 holds 11 now
      const cat = page('cat1');
      expect(await fileReport(cat, said('lobby', 3, 'bob1', 'stored‮words'), 'spam', '', { rings: TEST_RINGS })).toEqual({ ok: false, text: MOD_TEXT.tooLate });
      expect(await rest('rate/cat1')).toBeNull();
      // The rules compare the quote with the stored text themselves: only the true one goes through.
      const bob = page('bob1');
      const of11 = (q: string) => reportUpdate({ by: 'bob1', rates: null, day: utcDay(Date.now()), id: rid(1), k: 'lobby', tgt: 'cat1', why: 'spam', s: 11, q }, database.serverTimestamp(), TEST_RINGS);
      expect(await write(bob, of11('not this'))).toBe('refused');
      expect(await write(bob, of11('newer'))).toBe('allowed');
      // A name where it is shown, without a message: a profile, a list of players.
      expect(await fileReport(cat, { k: 'name', by: 'boss1', name: 'Boss1' }, 'name', '', { rings: TEST_RINGS })).toEqual({ ok: true, text: MOD_TEXT.reported });
      expect((await reports()).filter(({ by }) => by === 'cat1').map(({ k, tgt, q }) => ({ k, tgt, q }))).toEqual([{ k: 'name', tgt: 'boss1', q: 'Boss1' }]);
    });

    it('of a private message, by the other player of the thread', async () => {
      await rest('', 'PATCH', { 'dm/ann1/bob1/m/k2': { s: 2, by: 'bob1', t: 'pay me', at: Date.now() - 1_000 }, 'dm/ann1/bob1/h': { s: 2, by: 'bob1', at: Date.now() - 1_000 } });
      expect(await fileReport(page('ann1'), said('dm', 2, 'bob1', 'pay me'), 'abuse', '', { rings: TEST_RINGS })).toMatchObject({ ok: true });
      expect((await reports()).map(({ k, lo, hi, slot, q }) => ({ k, lo, hi, slot, q }))).toEqual([{ k: 'dm', lo: 'ann1', hi: 'bob1', slot: 'k2', q: 'pay me' }]);
      expect(await fileReport(page('cat1'), said('dm', 2, 'bob1', 'pay me'), 'abuse', '', { rings: TEST_RINGS })).toMatchObject({ ok: false });
    });

    it('of a message in a match and of the player after it, by a guest of that match; refused for anybody else', async () => {
      await rest('', 'PATCH', {
        [`matches/${MID}/meta`]: { a: 'bob1', b: 'gus1', mode: 'casual', at: Date.now() - 600_000, v: 2 },
        [`mchat/${MID}/m/k1`]: { s: 1, by: 'bob1', t: 'you are bad', at: Date.now() - 30_000 },
        [`mchat/${MID}/h`]: { s: 1, by: 'bob1', at: Date.now() - 30_000 },
      });
      const gus = page('gus1', 'guest');
      expect(await fileReport(gus, { k: 'mchat', mid: MID, s: 1, by: 'bob1', name: 'Bob1', text: 'you are bad' }, 'abuse', '', { rings: TEST_RINGS })).toMatchObject({ ok: true });
      await sleep(400);
      expect(await fileReport(gus, { k: 'player', mid: MID, by: 'bob1', name: 'Bob1' }, 'cheat', 'moved twice', { rings: TEST_RINGS })).toMatchObject({ ok: true });
      expect(await fileReport(page('cat1'), { k: 'player', mid: MID, by: 'bob1', name: 'Bob1' }, 'cheat', '', { rings: TEST_RINGS })).toMatchObject({ ok: false });
      expect((await reports()).map(({ by, k, mid, q, note }) => ({ by, k, mid, q, note }))).toEqual(expect.arrayContaining([
        { by: 'gus1', k: 'mchat', mid: MID, q: 'you are bad', note: undefined },
        { by: 'gus1', k: 'player', mid: MID, q: undefined, note: 'moved twice' },
      ]));
    });

    it('is closed once, by staff; a player is refused', async () => {
      const filed = { id: rid(1), at: Date.now() - 60_000 };
      await rest(`mod/reports/${filed.id}`, 'PUT', { by: 'ann1', k: 'player', tgt: 'bob1', why: 'cheat', mid: MID, at: filed.at });
      expect(await closeReport(page('bob1'), filed, 'dismissed')).toEqual({ ok: false, text: STAFF_TEXT.closeRefused });
      expect(await closeReport(page('gus1', 'guest'), filed, 'dismissed')).toEqual({ ok: false, text: STAFF_TEXT.closeRefused });
      expect(await closeReport(page('mod1'), filed, 'acted')).toEqual({ ok: true, text: STAFF_TEXT.closed('acted') });
      expect(await rest(`mod/reports/${filed.id}/done`)).toMatchObject({ by: 'mod1', r: 'acted' });
      expect(await closeReport(page('boss1'), filed, 'dismissed')).toEqual({ ok: false, text: STAFF_TEXT.closedAlready });
    });
  });

  describe('a switch', () => {
    it('is set by an admin with its log entry; refused for a moderator, a player and a guest', async () => {
      for (const ctx of [page('mod1'), page('ann1'), page('gus1', 'guest')]) {
        expect([ctx.uid, await flipSwitch(ctx, 'chatRead', 'none')]).toEqual([ctx.uid, { ok: false, text: STAFF_TEXT.flipRefused }]);
      }
      expect(await rest('config/flags/chatRead')).toBe('all');
      expect(await flipSwitch(page('boss1'), 'chatRead', 'accounts')).toEqual({ ok: true, text: STAFF_TEXT.flipped });
      expect(await rest('config/flags/chatRead')).toBe('accounts');
      const [entry] = Object.values(await rest('mod/log')) as Array<Record<string, unknown>>;
      expect(entry).toEqual({ by: 'boss1', act: 'flag', tgt: 'chatRead', v: 'accounts', at: entry.at });
      expect(await flipSwitch(page('boss1'), 'ranked', false)).toMatchObject({ ok: true });
      expect(await rest('config/flags/ranked')).toBe(false);
    });
  });

  describe('the staff lists', () => {
    async function seed(): Promise<void> {
      const now = Date.now();
      await rest('', 'PATCH', {
        [`mod/reports/${rid(1)}`]: { by: 'ann1', k: 'player', tgt: 'bob1', why: 'cheat', mid: MID, at: now - 120_000 },
        [`mod/reports/${rid(2)}`]: { by: 'cat1', k: 'player', tgt: 'bob1', why: 'abuse', mid: MID, at: now - 60_000, done: { by: 'mod2', r: 'acted', at: now - 30_000 } },
        [mutePath('ann1')]: { mu: now + 3_600_000, why: 'spam', at: now - 60_000, log: '-Nlog000000000000010' },
        [mutePath('cat1')]: { mu: now - 60_000, why: 'old', at: now - 7_200_000, log: '-Nlog000000000000011' },
        [modLogPath('-Nlog000000000000010')]: { by: 'mod1', act: 'mute', tgt: 'ann1', mu: now + 3_600_000, why: 'spam', at: now - 60_000 },
      });
    }

    it('are read by staff as their queries; refused for players and guests, and refused without their bounds', async () => {
      await seed();
      for (const uid of ['mod1', 'boss1']) {
        const ctx = page(uid);
        const reports = listOf<{ id: string }>(ctx, REPORTS_LIST);
        const mutes = listOf<{ uid: string }>(ctx, MUTES_LIST);
        const log = listOf<{ act: string }>(ctx, LOG_LIST);
        await until(`${uid}'s lists`, () => [reports.view.reading, mutes.view.reading, log.view.reading], (views) => views.every((v) => v === 'open'));
        expect(reports.view.rows.map(({ id }) => id)).toEqual([rid(1), rid(2)]); // the open one first
        expect(mutes.view.rows.map((row) => row.uid)).toEqual(['ann1']); // the one that runs
        expect(log.view.rows.map((row) => row.act)).toEqual(['mute']);
      }
      for (const ctx of [page('ann1'), page('gus1', 'guest')]) {
        const reports = listOf(ctx, REPORTS_LIST);
        await until(`${ctx.uid}'s list`, () => reports.view.reading, (v) => v !== 'loading');
        expect(reports.view.reading).toBe('gone'); // not staff: no query is even made
        const { get, limitToLast, orderByChild, query, ref } = database;
        expect(await refused(get(query(ref(ctx.client.db, 'mod/reports'), orderByChild('at'), limitToLast(10))))).toBe('refused');
        expect(await refused(get(ref(ctx.client.db, 'mod/s')))).toBe('refused');
      }
      const { db } = client('mod1');
      const { get, limitToLast, orderByChild, query, ref } = database;
      expect(await Promise.all([
        get(ref(db, 'mod/reports')),
        get(query(ref(db, 'mod/reports'), orderByChild('at'), limitToLast(REPORTS_QUERY_MAX + 1))),
        get(ref(db, `mod/reports/${rid(1)}`)),
        get(ref(db, 'mod/log')),
      ].map(refused))).toEqual(['refused', 'refused', 'refused', 'refused']);
    });

    it('the role taken away while a list is open: the server ends the query without a word; the list says so, and opens again with the role', async () => {
      await seed();
      const ctx = page('mod1');
      const reports = listOf<{ id: string }>(ctx, REPORTS_LIST);
      await until('the open list', () => reports.view, (view) => view.reading === 'open' && view.rows.length === 2);

      // A query of the same list that nobody restarts: it hears nothing more, not even an error.
      const heard: string[] = [];
      const { limitToLast, onValue, orderByChild, query, ref } = database;
      const off = onValue(query(ref(ctx.client.db, 'mod/reports'), orderByChild('at'), limitToLast(50)),
        (snap) => void heard.push(`rows ${Object.keys(snap.val() ?? {}).length}`), (error) => void heard.push(`error ${error.message}`));
      await until('the plain query', () => heard.length, (n) => n === 1);

      await rest('mods/mod1', 'DELETE');
      await until('the list to close', () => reports.view.reading, (reading) => reading === 'gone');
      await rest(`mod/reports/${rid(3)}`, 'PUT', { by: 'cat1', k: 'player', tgt: 'ann1', why: 'spam', mid: MID, at: Date.now() });
      await sleep(1_500);
      expect(heard).toEqual(['rows 2']); // B4: cut, and silent
      expect(await mute(ctx, { uid: 'ann1', name: 'Ann1' }, 'h1', 'x')).toEqual({ ok: false, text: MOD_TEXT.muteRefused });

      await rest('mods/mod1', 'PUT', true);
      await until('the list to open again', () => reports.view, (view) => view.reading === 'open' && view.rows.length === 3);
      off();
    });
  });
});
