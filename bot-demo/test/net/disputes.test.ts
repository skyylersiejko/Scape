// net/disputes.ts on the fake database of chat-fakes.ts, with the rules of disputes-fakes.ts: the
// admins' list of dispute records, who waits for a ruling, what a review reads, the review of a
// dispute and the ruling on a ranked no contest, with its rating change. The real rules are in
// disputes.emulator.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyRanked } from '../../src/match/online/ranked';
import {
  DISPUTES_LIST,
  DISPUTES_TEXT,
  RULING_TRIES,
  applyRuling,
  disputersOf,
  disputesOf,
  readCase,
  readWaiting,
  reviewDispute,
  ruleMatch,
} from '../../src/net/disputes';
import { MOD_TEXT, type ModContext } from '../../src/net/mod';
import { RULING_NOTE_MAX_LEN } from '../../src/net/contract';
import { StaffList } from '../../src/net/staff';
import { FakeServer, guest, settle, type FakePage } from './chat-fakes';
import { DISPUTE_CONFIG, disputesReads, disputesRules, rankedMeta, ratingRow } from './disputes-fakes';
import { withPush } from './mod-fakes';

vi.mock('../../src/match/online/ranked', async (real) => ({
  ...(await real<typeof import('../../src/match/online/ranked')>()),
  applyRanked: vi.fn(async () => 'applied'),
}));

const NOON = Date.UTC(2026, 11, 17, 12, 0);
const MID = '-Nmatch0000000000001';
const MID2 = '-Nmatch0000000000002';
const CASUAL = '-Nmatch0000000000003';

let server: FakeServer;
const ends: Array<() => void> = [];

/** Lets the timers run until `promise` has settled. */
async function done<T>(promise: Promise<T>, limitMs = 60_000): Promise<T> {
  let out: { value: T } | null = null;
  void promise.then((value) => { out = { value }; });
  for (let t = 0; t < limitMs && !out; t += 50) await vi.advanceTimersByTimeAsync(50);
  if (!out) throw new Error('it never settled');
  return (out as { value: T }).value;
}

function adminPage(uid = 'adm1'): { page: FakePage; ctx: ModContext } {
  server.put({ [`admins/${uid}`]: true });
  const page = guest(server, uid);
  return { page, ctx: withPush(page).ctx };
}

/** A ranked match of `a` and `b` that `by` disputed, with both counts and the pair marker. */
function disputed(mid: string, a: string, b: string, by: string, at: number, dz: { a?: number; b?: number } = {}): void {
  server.put({
    [`matches/${mid}/meta`]: rankedMeta(a, b, at),
    [`matches/${mid}/head`]: { seq: 7, by: a, at: at + 5_000, toAct: b, h: '0123456789abcdef', na: 4, nb: 3, ws: at + 5_000 },
    [`matches/${mid}/result/dispute/${by}`]: { seq: 7, why: 'illegal', at: at + 6_000 },
    [`mod/disputes/${mid}_${by}`]: { m: mid, u: by, k: 'ranked', why: 'illegal', seq: 7, at: at + 6_000 },
    [`rk/dz/${a}`]: { n: dz.a ?? 1, m: mid },
    [`rk/dz/${b}`]: { n: dz.b ?? 1, m: mid },
    [`rk/pz/${a}/${b}`]: mid,
    [`rk/pz/${b}/${a}`]: mid,
  });
}

function players(): void {
  server.put({
    'ratings/ann': ratingRow(1250, 14, NOON - 86_400_000),
    'ratings/bob': ratingRow(1180, 30, NOON - 86_400_000),
    'profiles/ann': { n: 'Ann', k: 'ann', at: 1 },
    'profiles/bob': { n: 'Bob', k: 'bob', at: 1 },
  });
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOON });
  vi.spyOn(console, 'error');
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.mocked(applyRanked).mockClear();
  server = new FakeServer();
  server.put({ ...DISPUTE_CONFIG });
  server.rule = disputesRules();
  server.mayRead = disputesReads(server);
});
afterEach(() => {
  for (const end of ends.splice(0)) end();
  expect(console.error).not.toHaveBeenCalled();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('the list of dispute records', () => {
  const record = (mid: string, u: string, at: number, more: object = {}) => ({ m: mid, u, k: 'ranked', why: 'digest', seq: 4, at, ...more });

  it('puts open disputes first, the longest waiting first, then reviewed ones, the newest review first', () => {
    const raw = {
      [`${MID}_bob`]: record(MID, 'bob', 300),
      [`${MID2}_cat`]: record(MID2, 'cat', 100),
      [`${CASUAL}_dan`]: record(CASUAL, 'dan', 200, { k: 'casual', rv: { by: 'adm1', r: 'rejected', at: 500, log: '-Nlog' } }),
      [`${MID}_ann`]: record(MID, 'ann', 50, { rv: { by: 'adm1', r: 'upheld', at: 900, log: '-Nlog2' } }),
      // Malformed: a key that is not {m}_{u}, an unknown reason or mode, no seq.
      [`${MID2}_bob`]: record(MID2, 'cat', 1),
      [`${MID2}_eve`]: record(MID2, 'eve', 1, { why: 'feelings' }),
      [`${CASUAL}_eve`]: record(CASUAL, 'eve', 1, { k: 'league' }),
      [`${CASUAL}_fay`]: { m: CASUAL, u: 'fay', k: 'casual', why: 'digest', at: 1 },
    };
    const rows = disputesOf(raw);
    expect(rows.map((r) => r.key)).toEqual([`${MID2}_cat`, `${MID}_bob`, `${MID}_ann`, `${CASUAL}_dan`]);
    expect(rows[0]).toMatchObject({ mid: MID2, uid: 'cat', mode: 'ranked', why: 'digest', seq: 4, at: 100, x: null, rv: null });
    expect(rows[2].rv).toMatchObject({ by: 'adm1', r: 'upheld' });
    expect(disputesOf(null)).toEqual([]);
  });

  it('counts who disputes often', () => {
    const rows = disputesOf({
      [`${MID}_bob`]: record(MID, 'bob', 300),
      [`${MID2}_bob`]: record(MID2, 'bob', 400, { rv: { by: 'adm1', r: 'rejected', at: 500, log: '-Nlog' } }),
      [`${CASUAL}_bob`]: record(CASUAL, 'bob', 450, { k: 'casual' }),
      [`${MID}_ann`]: record(MID, 'ann', 350),
    });
    expect(disputersOf(rows)).toEqual([
      { uid: 'bob', total: 3, open: 2, rejected: 1, ranked: 2, last: 450 },
      { uid: 'ann', total: 1, open: 1, rejected: 0, ranked: 1, last: 350 },
    ]);
  });

  it('is the newest 100 by time, for admins only: a moderator\'s list is gone', async () => {
    disputed(MID, 'ann', 'bob', 'bob', NOON - 3_600_000);
    const { page, ctx } = adminPage();
    const list = new StaffList(ctx, DISPUTES_LIST);
    ends.push(() => list.dispose());
    await settle();
    expect(list.view.reading).toBe('open');
    expect(list.view.rows.map((r) => r.key)).toEqual([`${MID}_bob`]);
    expect(page.log).toContain('listen mod/disputes?orderByChild=at&limitToLast=100');
    server.put({ 'mods/mod1': true });
    const mod = new StaffList(withPush(guest(server, 'mod1')).ctx, DISPUTES_LIST);
    ends.push(() => mod.dispose());
    await settle();
    expect(mod.view.reading).toBe('gone');
  });
});

describe('who waits for a ruling', () => {
  it('both players of each open ranked dispute, the ones it keeps out of ranked first', async () => {
    disputed(MID, 'ann', 'bob', 'bob', NOON - 7_200_000, { a: 3, b: 1 });
    disputed(MID2, 'cat', 'bob', 'cat', NOON - 3_600_000, { a: 1, b: 1 });
    server.put({
      [`mod/disputes/${CASUAL}_dan`]: { m: CASUAL, u: 'dan', k: 'casual', why: 'digest', seq: 2, at: NOON - 9_000_000 },
      'rk/dz/bob': { n: 2, m: MID2 },
    });
    const { ctx } = adminPage();
    const rows = disputesOf(server.value('mod/disputes'));
    const read = await done(readWaiting(ctx, rows));
    expect(read.max).toBe(3);
    expect(read.players.map((p) => [p.uid, p.open, p.paused, p.mids, p.since])).toEqual([
      ['ann', 3, true, [MID], NOON - 7_200_000 + 6_000],
      ['bob', 2, false, [MID, MID2], NOON - 7_200_000 + 6_000],
      ['cat', 1, false, [MID2], NOON - 3_600_000 + 6_000],
    ]);
  });

  it('names the disputer of a match that is gone, and nobody as paused without the limit', async () => {
    server.put({
      [`mod/disputes/${MID}_bob`]: { m: MID, u: 'bob', k: 'ranked', why: 'digest', seq: 2, at: NOON - 60_000 },
      'rk/dz/bob': { n: 5, m: MID },
      'config/limits/maxOpenDisputes': null,
    });
    const { ctx } = adminPage();
    const read = await done(readWaiting(ctx, disputesOf(server.value('mod/disputes'))));
    expect(read).toEqual({ max: null, players: [{ uid: 'bob', open: 5, paused: false, mids: [MID], since: NOON - 60_000 }] });
  });
});

describe('what a review reads', () => {
  it('the whole match, its records, and both counts and markers', async () => {
    disputed(MID, 'ann', 'bob', 'bob', NOON - 60_000);
    server.put({ [`matches/${MID}/actions/s000001`]: { n: 1, by: 'ann', t: 'endTurn', a: '{"t":"endTurn"}', at: NOON - 59_000, h: '0123456789abcdef' } });
    const { ctx } = adminPage();
    const read = await done(readCase(ctx, MID));
    expect(read.meta).toMatchObject({ a: 'ann', b: 'bob', mode: 'ranked' });
    expect((read.match as { actions: object }).actions).toHaveProperty('s000001');
    expect(read.records.map((r) => r.key)).toEqual([`${MID}_bob`]);
    expect(read.dz).toEqual({ ann: { n: 1, m: MID }, bob: { n: 1, m: MID } });
    expect(read.pz).toEqual({ ann: MID, bob: MID });
  });

  it('a gone match: only the records of the disputers it was asked about', async () => {
    server.put({ [`mod/disputes/${MID}_bob`]: { m: MID, u: 'bob', k: 'ranked', why: 'digest', seq: 2, at: NOON - 60_000 } });
    const { ctx } = adminPage();
    const read = await done(readCase(ctx, MID, ['bob']));
    expect(read).toMatchObject({ match: null, meta: null, dz: {}, pz: {} });
    expect(read.records.map((r) => r.uid)).toEqual(['bob']);
  });

  it('is refused to a player who is not an admin', async () => {
    disputed(MID, 'ann', 'bob', 'bob', NOON - 60_000);
    const ctx = withPush(guest(server, 'eve')).ctx;
    await expect(done(readCase(ctx, MID).catch((e: Error) => e.message))).resolves.toMatch(/Permission denied/);
  });
});

describe('the review of a dispute', () => {
  beforeEach(() => {
    server.put({
      [`matches/${CASUAL}/meta`]: { a: 'ann', b: 'bob', mode: 'casual', v: 2, at: NOON - 60_000 },
      [`mod/disputes/${CASUAL}_bob`]: { m: CASUAL, u: 'bob', k: 'casual', why: 'digest', seq: 3, at: NOON - 30_000 },
    });
  });

  it('is the verdict, the note and the log entry, in one update, once', async () => {
    const { ctx } = adminPage();
    const answer = await done(reviewDispute(ctx, { mid: CASUAL, uid: 'bob' }, 'rejected', '  the replay is clean  '));
    expect(answer).toEqual({ ok: true, text: DISPUTES_TEXT.reviewed });
    const rv = server.value(`mod/disputes/${CASUAL}_bob/rv`);
    expect(rv).toEqual({ by: 'adm1', r: 'rejected', at: server.asked.at(-1)!.now, note: 'the replay is clean', log: expect.stringMatching(/^-Nmod/) });
    expect(server.value(`mod/log/${rv.log}`)).toEqual({ by: 'adm1', act: 'review', tgt: `${CASUAL}_bob`, at: rv.at });
    expect(server.asked.filter((a) => a.ok)).toHaveLength(1);
    const again = await done(reviewDispute(ctx, { mid: CASUAL, uid: 'bob' }, 'upheld'));
    expect(again).toEqual({ ok: false, text: DISPUTES_TEXT.reviewedAlready });
  });

  it('is refused to a player who is not an admin; it is not sent offline or with a long note', async () => {
    const eve = withPush(guest(server, 'eve')).ctx;
    expect(await done(reviewDispute(eve, { mid: CASUAL, uid: 'bob' }, 'upheld'))).toEqual({ ok: false, text: DISPUTES_TEXT.reviewRefused });
    const { page, ctx } = adminPage();
    const sent = server.asked.length;
    expect(await done(reviewDispute(ctx, { mid: CASUAL, uid: 'bob' }, 'upheld', 'x'.repeat(RULING_NOTE_MAX_LEN + 1))))
      .toEqual({ ok: false, text: MOD_TEXT.noteLong(RULING_NOTE_MAX_LEN) });
    page.setConnected(false);
    expect(await done(reviewDispute(ctx, { mid: CASUAL, uid: 'bob' }, 'upheld'))).toEqual({ ok: false, text: MOD_TEXT.offline });
    expect(server.asked.length).toBe(sent);
  });
});

describe('a ruling', () => {
  beforeEach(() => {
    players();
    disputed(MID, 'ann', 'bob', 'bob', NOON - 3_600_000);
  });

  it('upholding the no contest: the ruling, both counts one lower, the marker gone, the review, each logged, in one update', async () => {
    const { ctx } = adminPage();
    const answer = await done(ruleMatch(ctx, { mid: MID, w: '', note: 'cheat confirmed', reviews: { bob: 'upheld' } }));
    expect(answer).toEqual({ ok: true, text: DISPUTES_TEXT.upheld, applied: false });
    const sent = server.asked.filter((a) => a.ok);
    expect(sent).toHaveLength(1);
    const now = sent[0].now;
    const ruling = server.value(`matches/${MID}/result/ruling`);
    expect(ruling).toEqual({ w: '', by: 'adm1', at: now, note: 'cheat confirmed', log: expect.any(String) });
    expect(server.value(`mod/log/${ruling.log}`)).toEqual({ by: 'adm1', act: 'ruling', tgt: MID, w: '', at: now });
    for (const uid of ['ann', 'bob']) {
      const dz = server.value(`rk/dz/${uid}`);
      expect(dz).toEqual({ n: 0, m: MID, log: expect.any(String) });
      expect(server.value(`mod/log/${dz.log}`)).toEqual({ by: 'adm1', act: 'dz', tgt: uid, n: 0, at: now });
    }
    expect(server.value('rk/pz')).toBeNull();
    expect(server.value(`mod/disputes/${MID}_bob/rv`)).toMatchObject({ by: 'adm1', r: 'upheld', at: now });
    expect(server.value(`matches/${MID}/result/applied`)).toBeNull();
    expect(applyRanked).not.toHaveBeenCalled();
  });

  it('naming a winner: the rating change goes in the same update', async () => {
    const { ctx } = adminPage();
    const answer = await done(ruleMatch(ctx, { mid: MID, w: 'bob', reviews: { bob: 'upheld' }, names: { bob: 'Bob' } }));
    expect(answer).toEqual({ ok: true, text: DISPUTES_TEXT.ruled('Bob'), applied: true });
    expect(server.asked.filter((a) => a.ok)).toHaveLength(1);
    expect(server.value(`matches/${MID}/result/ruling/w`)).toBe('bob');
    expect(server.value(`matches/${MID}/result/applied`)).toMatchObject({ w: 'bob', da: -19, db: 19, by: 'adm1' });
    expect(server.value('ratings/bob/r')).toBe(1199);
    expect(server.value('ratings/ann/r')).toBe(1231);
    expect(server.value(`history/bob/${MID}`)).toMatchObject({ o: 'ann', n: 'Ann', w: true, d: 19, why: 'ruled' });
    expect(server.value(`history/ann/${MID}`)).toMatchObject({ o: 'bob', n: 'Bob', w: false, d: -19, why: 'ruled' });
    expect(server.value('rk/dz/ann/n')).toBe(0);
    expect(server.value('rk/pz')).toBeNull();
  });

  it('leaves a pair marker that names another match, which would refuse the whole ruling', async () => {
    server.put({ 'rk/pz/bob/ann': MID2 });
    const { ctx } = adminPage();
    const answer = await done(ruleMatch(ctx, { mid: MID, w: '' }));
    expect(answer.ok).toBe(true);
    expect(server.value('rk/pz')).toEqual({ bob: { ann: MID2 } });
    // The record nobody chose a verdict for is reviewed as unclear.
    expect(server.value(`mod/disputes/${MID}_bob/rv/r`)).toBe('unclear');
  });

  it('when the update with the rating change is refused each time: the ruling alone, then the apply after it', async () => {
    const rules = server.rule;
    server.rule = (asked) => !Object.keys(asked.updates).some((p) => p.endsWith('/result/applied')) && rules(asked);
    const { ctx } = adminPage();
    const answer = await done(ruleMatch(ctx, { mid: MID, w: 'bob', names: { bob: 'Bob' } }));
    expect(answer).toEqual({ ok: true, text: DISPUTES_TEXT.ruledLater('Bob'), applied: true });
    expect(server.asked.filter((a) => !a.ok)).toHaveLength(RULING_TRIES);
    expect(server.value(`matches/${MID}/result/ruling/w`)).toBe('bob');
    expect(applyRanked).toHaveBeenCalledWith(ctx.client, MID, expect.objectContaining({ uid: 'adm1' }));
    vi.mocked(applyRanked).mockResolvedValueOnce('retry-later');
    disputed(MID2, 'ann', 'bob', 'ann', NOON - 60_000);
    server.put({ 'rk/pz/ann/bob': MID2, 'rk/pz/bob/ann': MID2 });
    const later = await done(ruleMatch(ctx, { mid: MID2, w: 'ann', names: { ann: 'Ann' } }));
    expect(later).toEqual({ ok: true, text: DISPUTES_TEXT.ruledNoApply('Ann', 'the update was refused'), applied: false });
  });

  it('naming a winner whose rating change can\'t be made yet: the ruling goes alone, and says why', async () => {
    server.put({ 'ratings/ann': null });
    const { ctx } = adminPage();
    const answer = await done(ruleMatch(ctx, { mid: MID, w: 'bob', names: { bob: 'Bob' } }));
    expect(answer).toEqual({ ok: true, text: DISPUTES_TEXT.ruledNoApply('Bob', 'a ratings row is missing'), applied: false });
    expect(server.value(`matches/${MID}/result/ruling/w`)).toBe('bob');
    expect(server.value(`matches/${MID}/result/applied`)).toBeNull();
  });

  it('a ranked void after the start, without a dispute: no counts and no marker', async () => {
    server.put({
      [`matches/${MID2}/meta`]: rankedMeta('ann', 'bob', NOON - 60_000),
      [`matches/${MID2}/head`]: { seq: 900, by: 'ann', at: NOON - 1_000, toAct: 'bob', h: '0123456789abcdef', na: 450, nb: 450, ws: 0 },
      [`matches/${MID2}/result/void`]: { why: 'maxseq', by: 'ann', at: NOON - 1_000 },
    });
    const { ctx } = adminPage();
    const answer = await done(ruleMatch(ctx, { mid: MID2, w: '' }));
    expect(answer.ok).toBe(true);
    const paths = Object.keys(server.asked.filter((a) => a.ok)[0].updates);
    expect(paths.some((p) => p.startsWith('rk/'))).toBe(false);
    expect(server.value('rk/dz/ann/n')).toBe(1);
  });

  it('says why nothing can be ruled', async () => {
    server.put({
      [`matches/${CASUAL}/meta`]: { a: 'ann', b: 'bob', mode: 'casual', v: 2, at: NOON - 60_000 },
      [`matches/${CASUAL}/result/dispute/bob`]: { seq: 2, why: 'digest', at: NOON - 1_000 },
      [`matches/${MID2}/meta`]: rankedMeta('ann', 'bob', NOON - 60_000),
    });
    const { ctx } = adminPage();
    expect((await done(ruleMatch(ctx, { mid: CASUAL, w: '' }))).text).toBe(DISPUTES_TEXT.notRanked);
    expect((await done(ruleMatch(ctx, { mid: MID2, w: '' }))).text).toBe(DISPUTES_TEXT.notRulable);
    expect((await done(ruleMatch(ctx, { mid: '-Nmatch0000000000009', w: '' }))).text).toBe(DISPUTES_TEXT.gone);
    expect((await done(ruleMatch(ctx, { mid: MID, w: '' }))).ok).toBe(true);
    expect((await done(ruleMatch(ctx, { mid: MID, w: 'bob' }))).text).toBe(DISPUTES_TEXT.ruledAlready);
    expect((await done(ruleMatch(ctx, { mid: MID2, w: 'cat' }))).text).toBe(DISPUTES_TEXT.notRulable);
    expect((await done(ruleMatch(ctx, { mid: MID, w: '', note: 'x'.repeat(RULING_NOTE_MAX_LEN + 1) }))).text).toBe(MOD_TEXT.noteLong(RULING_NOTE_MAX_LEN));
  });

  it('on an admin\'s own match: only the no contest, and nothing once it disputed the match itself; said before anything is sent', async () => {
    // ann is an admin too, and played the match that bob disputed.
    const ann = adminPage('ann').ctx;
    expect(await done(ruleMatch(ann, { mid: MID, w: 'ann' }))).toEqual({ ok: false, text: DISPUTES_TEXT.own, applied: false });
    expect(await done(ruleMatch(ann, { mid: MID, w: 'bob' }))).toEqual({ ok: false, text: DISPUTES_TEXT.own, applied: false });
    // bob, an admin as well, disputed it: no ruling of bob's goes.
    const bob = adminPage('bob').ctx;
    expect(await done(ruleMatch(bob, { mid: MID, w: '' }))).toEqual({ ok: false, text: DISPUTES_TEXT.ownDisputed, applied: false });
    expect(server.asked).toHaveLength(0);
    // The no contest from ann goes, as from any admin.
    expect(await done(ruleMatch(ann, { mid: MID, w: '', reviews: { bob: 'rejected' } }))).toEqual({ ok: true, text: DISPUTES_TEXT.upheld, applied: false });
    expect(server.value(`matches/${MID}/result/ruling`)).toMatchObject({ w: '', by: 'ann' });
  });

  it('by a player who is not an admin: refused, nothing written', async () => {
    const eve = withPush(guest(server, 'eve')).ctx;
    server.mayRead = () => true; // even with every read allowed, the rules refuse the write
    const answer = await done(ruleMatch(eve, { mid: MID, w: 'bob' }));
    expect(answer).toEqual({ ok: false, text: DISPUTES_TEXT.ruleRefused, applied: false });
    expect(server.asked.filter((a) => a.ok)).toHaveLength(0);
    expect(server.value(`matches/${MID}/result/ruling`)).toBeNull();
  });
});

describe('the rating change of a ruling, on its own', () => {
  it('answers in words what applyRanked came to', async () => {
    const { page, ctx } = adminPage();
    const answers = [
      ['applied', { ok: true, text: DISPUTES_TEXT.applied, applied: true }],
      ['already', { ok: true, text: DISPUTES_TEXT.appliedAlready, applied: true }],
      ['nocontest', { ok: false, text: DISPUTES_TEXT.applyNothing, applied: false }],
      ['retry-later', { ok: false, text: DISPUTES_TEXT.applyFailed, applied: false }],
    ] as const;
    for (const [given, expected] of answers) {
      vi.mocked(applyRanked).mockResolvedValueOnce(given);
      expect(await done(applyRuling(ctx, MID))).toEqual(expected);
    }
    page.setConnected(false);
    expect(await done(applyRuling(ctx, MID))).toEqual({ ok: false, text: MOD_TEXT.offline, applied: false });
  });
});
