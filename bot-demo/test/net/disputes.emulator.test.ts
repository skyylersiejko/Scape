// The admins' side of disputes against the Firebase emulators and the REAL rules (CONTRACT.md
// §4.9, §4.13, §6.12; PLAN §3.6): a ranked cheat from its first wrong move to the applied ruling
// (PLAN §7.4 E3, here without a browser), a casual dispute reviewed once, a ranked no contest
// upheld with both players' disputes, a void ruled, a pair marker of another match left alone,
// and what a player who is not an admin is refused.
//
// Skipped unless FIREBASE_DATABASE_EMULATOR_HOST is set. Run by path, from bot-demo/:
//   DISPUTES_PROJECT_ID=demo-scape-<id> FIREBASE_DATABASE_EMULATOR_HOST=127.0.0.1:9100 \
//     FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9199 nice -n 19 npx vitest run --maxWorkers=1 test/net/disputes.emulator.test.ts
// Its own namespace: DISPUTES_PROJECT_ID's, demo-scape-disputes unless set. It clears that
// namespace, and deletes the Auth users it made, by uid.
//
// Players are guests on Node clients; the owner writes what a ranked pairing leaves (the meta
// with its stakes, both locks, the ratings rows), since only the pairing asks for accounts. At
// most two clients write at once.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { buildRulesText } from '../../tools/rules/lib/rules.mjs';
import { encodeAction } from '../../src/game/actions/parse';
import { prepareMove, toActOf } from '../../src/match/online/moves';
import { disputeMatch } from '../../src/match/online/ranked';
import type { OnlineMatchSession, OnlineMatchSessionOptions } from '../../src/match/online/session';
import { buildReplayModel } from '../../src/match/replay/ReplayModel';
import {
  DISPUTES_LIST, DISPUTES_TEXT, disputesOf, readCase, readWaiting, reviewDispute, ruleMatch,
} from '../../src/net/disputes';
import { rankedStakes } from '../../src/net/elo';
import { resolveOnlineConfig, type OnlineConfig } from '../../src/net/firebase';
import { MOD_TEXT, type ModContext } from '../../src/net/mod';
import {
  DEBUG_STORAGE_PREFIX, PROTOCOL_VERSION, TEST_LIMITS, actionKey, moveUpdate,
  type MatchNode, type RankedMeta, type RatingRow,
} from '../../src/net/contract';
import { StaffList } from '../../src/net/staff';
import { chooseAction, seededRandom } from '../match/online/driver';
import { createPlayer, sessionFor, type Player } from '../match/online/emulator';
import { AUTH_HOST, deleteUsers } from './account-emulator';

const DB_HOST = process.env.FIREBASE_DATABASE_EMULATOR_HOST ?? '';
const PROJECT = process.env.DISPUTES_PROJECT_ID || 'demo-scape-disputes';
if (!PROJECT.startsWith('demo-scape-')) throw new Error(`DISPUTES_PROJECT_ID must start with demo-scape-, not ${PROJECT}`);
const NS = `${PROJECT}-default-rtdb`;
const L = TEST_LIMITS;
const SEED = JSON.parse(readFileSync(join(process.cwd(), 'tools/config/seed.json'), 'utf8'));
const CONFIG = JSON.parse(readFileSync(join(process.cwd(), 'tools/config/config.test.json'), 'utf8'));
const TS = { '.sv': 'timestamp' };

/** Owner access to this namespace (rules bypassed): `body` goes as JSON, `raw` as it is. */
async function rest(path: string, method = 'GET', body?: unknown, raw?: string): Promise<any> {
  const p = path.replace(/^\/+|\/+$/g, '');
  const res = await fetch(`http://${DB_HOST}/${p}${p ? '/' : ''}.json?ns=${NS}`, {
    method,
    headers: { Authorization: 'Bearer owner' },
    body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
  });
  if (!res.ok) throw new Error(`owner ${method} ${path}: ${res.status} ${await res.text()}`);
  return res.json();
}

/** Waits for `read()` (sync or not) to pass `accept`. */
async function until<T>(what: string, read: () => T | Promise<T>, accept: (v: T) => boolean = Boolean, timeoutMs = 15_000): Promise<T> {
  const stopAt = Date.now() + timeoutMs;
  for (;;) {
    const v = await read();
    if (accept(v)) return v;
    if (Date.now() > stopAt) throw new Error(`timed out waiting for ${what}; last value ${JSON.stringify(v)?.slice(0, 300)}`);
    await sleep(25);
  }
}

const readMatch = (mid: string) => rest(`matches/${mid}`) as Promise<MatchNode>;

describe.skipIf(!DB_HOST)(`disputes, reviews and rulings on the emulators (${PROJECT})`, { timeout: 120_000 }, () => {
  let config: OnlineConfig;
  let alice: Player;
  let bob: Player;
  let carol: Player;
  let dave: Player;
  const uids = new Set<string>();
  const open: OnlineMatchSession[] = [];
  const lists: Array<StaffList<unknown>> = [];

  const ctxOf = (p: Player): ModContext => ({ client: p.client, uid: p.uid, presence: p.presence, serverNow: p.now });
  const optionsOf = (p: Player) => ({ uid: p.uid, serverNow: p.now, limits: L, logger: { warn: () => {}, info: () => {} } });
  const session = (p: Player, mid: string, over: Partial<OnlineMatchSessionOptions> = {}) => {
    const s = sessionFor(p, mid, L, { presence: null, ...over });
    open.push(s);
    return s;
  };
  const rating = (r: number, g: number): RatingRow => ({ r, g, w: Math.ceil(g / 2), l: Math.floor(g / 2), st: 1, bs: 3, best: Math.max(r, 1210), dd: 0, dn: 0, at: 1 });
  const player = (uid: string) => (uid === alice.uid ? alice : bob);
  const other = (uid: string) => (uid === alice.uid ? bob : alice);
  const names = () => ({ [alice.uid]: 'Alice', [bob.uid]: 'Bob' });

  /** What a ranked pairing of alice (a) and bob (b) leaves, as the owner writes it, plus `extra`. */
  async function rankedMatch(extra: Record<string, unknown> = {}): Promise<{ mid: string; meta: RankedMeta }> {
    const db = alice.client.sdk.database;
    const mid = db.push(db.ref(alice.client.db, 'matches')).key!;
    const [ra, rb] = [rating(1250, 14), rating(1180, 30)];
    const stakes = rankedStakes(CONFIG.elo.rows, ra.r, rb.r)!;
    await rest('', 'PATCH', {
      [`matches/${mid}/meta`]: { a: alice.uid, b: bob.uid, mode: 'ranked', v: PROTOCOL_VERSION, at: TS, ra: ra.r, rb: rb.r, ga: ra.g, gb: rb.g, ...stakes, pl: false },
      [`active/${alice.uid}`]: mid, [`active/${bob.uid}`]: mid,
      [`rk/pend/${alice.uid}`]: mid, [`rk/pend/${bob.uid}`]: mid,
      [`ratings/${alice.uid}`]: ra, [`ratings/${bob.uid}`]: rb,
      ...extra,
    });
    return { mid, meta: (await rest(`matches/${mid}/meta`)) as RankedMeta };
  }

  async function casualMatch(): Promise<string> {
    const db = alice.client.sdk.database;
    const mid = db.push(db.ref(alice.client.db, 'matches')).key!;
    await rest('', 'PATCH', {
      [`matches/${mid}/meta`]: { a: alice.uid, b: bob.uid, mode: 'casual', v: PROTOCOL_VERSION, at: TS },
      [`active/${alice.uid}`]: mid, [`active/${bob.uid}`]: mid,
    });
    return mid;
  }

  async function inSync(...ss: OnlineMatchSession[]): Promise<void> {
    await until('the sessions at the head', () => ss.map((s) => [s.seq(), s.head()?.seq ?? -1]).flat(), (v) => v.every((x) => x === v[0] && x >= 0));
  }

  /** Both sessions through the handshake and the picks, then `moves` honest moves. */
  async function playing(mid: string, moves: number) {
    const sA = session(alice, mid);
    const sB = session(bob, mid);
    await Promise.all([sA.start(), sB.start()]);
    await until('both picking', () => [sA.phase, sB.phase], (ps) => ps.every((p) => p === 'picking'));
    expect(await sA.pick('misty_isle')).toEqual({ ok: true });
    expect(await sB.pick('nest_of_swarm')).toEqual({ ok: true });
    await until('both playing', () => [sA.phase, sB.phase], (ps) => ps.every((p) => p === 'playing'));
    const rand = seededRandom(17);
    for (let i = 0; i < moves; i++) {
      await inSync(sA, sB);
      const s = toActOf(sA.state()!) === alice.uid ? sA : sB;
      const action = chooseAction(s.state()!, s.viewerUid, s.serverNow(), rand, 'rush');
      if (!action || action.t === 'concede') break;
      const r = await s.submit(action);
      if (!r.ok) throw new Error(`move ${i + 1}: ${r.code}: ${r.reason}`);
    }
    await inSync(sA, sB);
    const pendingIsA = toActOf(sA.state()!) === alice.uid;
    return { sA, sB, P: pendingIsA ? sA : sB, W: pendingIsA ? sB : sA };
  }

  /**
   * The pending player's game goes quiet and its client writes the next move itself: legal or not
   * (`illegal`), with the digest it chooses. Returns the move's seq.
   */
  async function cheat(P: OnlineMatchSession, kind: 'illegal' | 'digest'): Promise<number> {
    const cheater = player(P.viewerUid);
    const state = P.state()!;
    const seq = P.seq() + 1;
    await P.dispose();
    const m0 = await readMatch(P.mid);
    const db = cheater.client.sdk.database;
    const legal = chooseAction(state, cheater.uid, cheater.now(), seededRandom(5), 'rush')!;
    const prepared = prepareMove(state, cheater.uid, legal, { mid: P.mid, seq, now: cheater.now() });
    if (!prepared.ok) throw new Error(prepared.reason);
    const write = kind === 'illegal'
      ? { mid: P.mid, seq, by: cheater.uid, a: encodeAction({ t: 'playCard', cardId: 'c999' }), h: '0123456789abcdef', toAct: other(cheater.uid).uid }
      : { ...prepared.write, h: prepared.write.h === 'deadbeefdeadbeef' ? 'feedfacefeedface' : 'deadbeefdeadbeef' };
    await db.update(db.ref(cheater.client.db), moveUpdate(write, db.serverTimestamp(), { meta: m0.meta, head: m0.head! }));
    return seq;
  }

  beforeAll(async () => {
    const [host, dbPort] = DB_HOST.split(':');
    const resolved = resolveOnlineConfig({
      VITE_FB_MODE: 'emulator', VITE_FB_PROJECT_ID: PROJECT, VITE_FB_EMULATOR_HOST: host,
      VITE_FB_DATABASE_PORT: dbPort, VITE_FB_AUTH_PORT: AUTH_HOST.split(':')[1],
    });
    if (!resolved.ok) throw new Error(resolved.reason);
    config = resolved.config;
    await rest('.settings/rules', 'PUT', undefined, buildRulesText({ limits: L }));
    await rest('', 'DELETE');
    await rest('', 'PATCH', { ...SEED, config: CONFIG });
    alice = await createPlayer(config, 'dz-alice');
    bob = await createPlayer(config, 'dz-bob', null);
    carol = await createPlayer(config, 'dz-carol');
    dave = await createPlayer(config, 'dz-dave');
    for (const p of [alice, bob, carol, dave]) uids.add(p.uid);
    await rest('', 'PATCH', {
      [`profiles/${alice.uid}`]: { n: 'Alice', k: 'alice', at: 1 },
      [`profiles/${bob.uid}`]: { n: 'Bob', k: 'bob', at: 1 },
      [`admins/${carol.uid}`]: true,
    });
  }, 60_000);

  afterEach(async () => {
    for (const list of lists.splice(0)) list.dispose();
    for (const s of open.splice(0)) await s.dispose();
    await rest('', 'PATCH', { matches: null, active: null, rk: null, ratings: null, history: null, lb: null, wallet: null, mod: null, rate: null });
  });

  afterAll(async () => {
    for (const list of lists.splice(0)) list.dispose();
    for (const s of open.splice(0)) await s.dispose().catch(() => {});
    for (const p of [alice, bob, carol, dave]) await p?.close();
    await sleep(200);
    if (config) await rest('', 'DELETE');
    await deleteUsers(uids);
  }, 60_000);

  it('a ranked cheat, from its first wrong move to the applied ruling', async () => {
    const { mid, meta } = await rankedMatch();
    const { P, W } = await playing(mid, 4);
    const cheater = player(P.viewerUid);
    const honest = other(cheater.uid);
    // The cheater plays a card it does not hold; the honest game finds it and disputes on its own.
    const seq = await cheat(P, 'illegal');
    await until('the dispute', () => rest(`matches/${mid}/result/dispute/${honest.uid}`));
    await until('the review state', () => W.rankedResult.kind === 'review');
    expect(await rest(`matches/${mid}/result/dispute/${honest.uid}`)).toMatchObject({ seq, why: 'illegal' });
    expect(await rest(`mod/disputes/${mid}_${honest.uid}`)).toMatchObject({ m: mid, u: honest.uid, k: 'ranked', why: 'illegal', seq });
    for (const p of [alice, bob]) expect(await rest(`rk/dz/${p.uid}`)).toEqual({ n: 1, m: mid });
    expect(await rest(`rk/pz/${alice.uid}/${bob.uid}`)).toBe(mid);
    expect(await rest(`rk/pz/${bob.uid}/${alice.uid}`)).toBe(mid);
    expect(await rest('rk/pend')).toBeNull();
    // The honest player's own record of the match, for Export debug log.
    expect(JSON.parse(honest.store.getItem(DEBUG_STORAGE_PREFIX + mid) ?? 'null')).toMatchObject({ mid, me: honest.uid, why: 'illegal', seq });

    // The admin's list: the open dispute, and both players waiting for a ruling.
    const list = new StaffList(ctxOf(carol), DISPUTES_LIST);
    lists.push(list as StaffList<unknown>);
    await until('the list', () => list.view.rows.length === 1);
    expect(list.view.rows[0]).toMatchObject({ key: `${mid}_${honest.uid}`, mode: 'ranked', why: 'illegal', seq, rv: null });
    const waiting = await readWaiting(ctxOf(carol), list.view.rows);
    expect(waiting.max).toBe(3);
    expect(waiting.players.map((p) => [p.uid, p.open, p.paused]).sort()).toEqual([[alice.uid, 1, false], [bob.uid, 1, false]].sort());

    // The replay of the whole match, as the admin reads it: the cheater's move fails, and only it.
    const read = await readCase(ctxOf(carol), mid);
    expect(read.records.map((r) => r.uid)).toEqual([honest.uid]);
    expect(read.dz).toEqual({ [alice.uid]: { n: 1, m: mid }, [bob.uid]: { n: 1, m: mid } });
    const model = await buildReplayModel({ mid, match: read.match, limits: L });
    expect(model.handshake).toMatchObject({ a: 'ok', b: 'ok' });
    expect(model.verdict).toMatchObject({ kind: 'fault', fault: { seq, why: 'illegal', what: 'entry', by: cheater.uid } });
    expect(model.lastGood).toBe(seq - 1);
    expect(model.supports(honest.uid)).toBe('disputer');
    expect(model.disputes).toEqual([expect.objectContaining({ uid: honest.uid, supports: 'disputer', agrees: true })]);
    for (let n = 1; n < seq; n++) expect(model.digestAt(n)).toBe((read.match as MatchNode).actions![actionKey(n)].h);

    // The ruling: the honest player wins, with the rating change in the same update.
    const answer = await ruleMatch(ctxOf(carol), { mid, w: honest.uid, note: 'played a card it did not hold', reviews: { [honest.uid]: 'upheld' }, names: names() });
    expect(answer).toEqual({ ok: true, text: DISPUTES_TEXT.ruled(names()[honest.uid]), applied: true });
    const m = await readMatch(mid);
    expect(m.result!.ruling).toMatchObject({ w: honest.uid, by: carol.uid, note: 'played a card it did not hold' });
    const [da, db] = honest.uid === alice.uid ? [meta.sa, -meta.sa] : [-meta.sb, meta.sb];
    expect(m.result!.applied).toMatchObject({ w: honest.uid, da, db, by: carol.uid, at: m.result!.ruling!.at });
    expect(await rest(`history/${honest.uid}/${mid}`)).toMatchObject({ o: cheater.uid, w: true, why: 'ruled' });
    expect(await rest(`history/${cheater.uid}/${mid}`)).toMatchObject({ o: honest.uid, w: false, why: 'ruled' });
    expect(await rest(`ratings/${alice.uid}/r`)).toBe(1250 + da);
    expect(await rest(`ratings/${bob.uid}/r`)).toBe(1180 + db);
    for (const p of [alice, bob]) expect(await rest(`rk/dz/${p.uid}`)).toMatchObject({ n: 0, m: mid });
    expect(await rest('rk/pz')).toBeNull();
    const rv = await rest(`mod/disputes/${mid}_${honest.uid}/rv`);
    expect(rv).toMatchObject({ by: carol.uid, r: 'upheld' });
    const log = Object.values((await rest('mod/log')) as Record<string, { act: string; tgt: string }>);
    expect(log.map((e) => `${e.act} ${e.tgt}`).sort()).toEqual([`dz ${alice.uid}`, `dz ${bob.uid}`, `review ${mid}_${honest.uid}`, `ruling ${mid}`].sort());
    // The honest player's game hears the ruling and the change.
    await until('the game counts it', () => W.rankedResult.kind === 'applied');
    expect(W.rankedResult).toMatchObject({ kind: 'applied', w: honest.uid, why: 'ruled' });
    // And the list shows the dispute reviewed.
    await until('the list', () => list.view.rows[0]?.rv !== null);
  });

  it('a casual dispute: reviewed once, with its log entry; never ruled', async () => {
    const mid = await casualMatch();
    const { P } = await playing(mid, 3);
    const cheater = player(P.viewerUid);
    const honest = other(cheater.uid);
    const seq = await cheat(P, 'digest');
    // A guest's record is allowed because the opponent has a username.
    await until('the record', () => rest(`mod/disputes/${mid}_${honest.uid}`));
    expect(await rest(`mod/disputes/${mid}_${honest.uid}`)).toMatchObject({ k: 'casual', why: 'digest', seq });
    const read = await readCase(ctxOf(carol), mid);
    const model = await buildReplayModel({ mid, match: read.match, limits: L });
    expect(model.verdict).toMatchObject({ kind: 'fault', fault: { seq, why: 'digest', by: cheater.uid } });
    expect(model.computed?.digest).toBe(model.moves.find((r) => r.seq === seq)?.ours);
    expect(await reviewDispute(ctxOf(carol), { mid, uid: honest.uid }, 'upheld', 'signed a state the game never reached'))
      .toEqual({ ok: true, text: DISPUTES_TEXT.reviewed });
    const rv = await rest(`mod/disputes/${mid}_${honest.uid}/rv`);
    expect(rv).toMatchObject({ by: carol.uid, r: 'upheld', note: 'signed a state the game never reached' });
    expect(await rest(`mod/log/${rv.log}`)).toMatchObject({ by: carol.uid, act: 'review', tgt: `${mid}_${honest.uid}` });
    expect(await reviewDispute(ctxOf(carol), { mid, uid: honest.uid }, 'rejected')).toEqual({ ok: false, text: DISPUTES_TEXT.reviewedAlready });
    expect(await ruleMatch(ctxOf(carol), { mid, w: '' })).toMatchObject({ ok: false, text: DISPUTES_TEXT.notRanked });
  });

  it('a ranked no contest upheld: both disputes reviewed, both counts one lower, the marker gone, no rating moves', async () => {
    const { mid, meta } = await rankedMatch();
    const input = { mid, meta, seq: 0, why: 'reveal' as const, detail: 'test' };
    expect(await Promise.all([disputeMatch(alice.client, input, optionsOf(alice)), disputeMatch(bob.client, input, optionsOf(bob))])).toEqual(['disputed', 'disputed']);
    for (const p of [alice, bob]) expect(await rest(`rk/dz/${p.uid}`)).toEqual({ n: 1, m: mid });
    const answer = await ruleMatch(ctxOf(carol), { mid, w: '', reviews: { [alice.uid]: 'unclear', [bob.uid]: 'rejected' } });
    expect(answer).toEqual({ ok: true, text: DISPUTES_TEXT.upheld, applied: false });
    const m = await readMatch(mid);
    expect(m.result!.ruling).toMatchObject({ w: '', by: carol.uid });
    expect(m.result!.applied).toBeUndefined();
    expect((await rest(`mod/disputes/${mid}_${alice.uid}/rv`)).r).toBe('unclear');
    expect((await rest(`mod/disputes/${mid}_${bob.uid}/rv`)).r).toBe('rejected');
    for (const p of [alice, bob]) expect(await rest(`rk/dz/${p.uid}`)).toMatchObject({ n: 0 });
    expect(await rest('rk/pz')).toBeNull();
    expect(await rest(`ratings/${alice.uid}/r`)).toBe(1250);
    expect(await ruleMatch(ctxOf(carol), { mid, w: alice.uid })).toMatchObject({ ok: false, text: DISPUTES_TEXT.ruledAlready });
  });

  it("an admin's own ranked match: the no contest on the other player's dispute goes through; a winner, or a dispute of its own, waits for another admin (review ranked R3)", async () => {
    await rest(`admins/${bob.uid}`, 'PUT', true);
    try {
      const first = await rankedMatch();
      expect(await disputeMatch(alice.client, { mid: first.mid, meta: first.meta, seq: 0, why: 'reveal' }, optionsOf(alice))).toBe('disputed');
      expect(await ruleMatch(ctxOf(bob), { mid: first.mid, w: bob.uid, names: names() })).toMatchObject({ ok: false, text: DISPUTES_TEXT.own });
      expect(await ruleMatch(ctxOf(bob), { mid: first.mid, w: '' })).toEqual({ ok: true, text: DISPUTES_TEXT.upheld, applied: false });
      expect((await readMatch(first.mid)).result!.ruling).toMatchObject({ w: '', by: bob.uid });
      // Its own count names the match it ruled on, as the rules ask of an admin's own row.
      expect(await rest(`rk/dz/${bob.uid}`)).toMatchObject({ n: 0, m: first.mid });
      expect(await rest(`rk/dz/${alice.uid}`)).toMatchObject({ n: 0 });

      const second = await rankedMatch();
      expect(await disputeMatch(bob.client, { mid: second.mid, meta: second.meta, seq: 0, why: 'reveal' }, optionsOf(bob))).toBe('disputed');
      expect(await ruleMatch(ctxOf(bob), { mid: second.mid, w: '' })).toMatchObject({ ok: false, text: DISPUTES_TEXT.ownDisputed });
      expect((await readMatch(second.mid)).result!.ruling).toBeUndefined();
      expect(await ruleMatch(ctxOf(carol), { mid: second.mid, w: '' })).toEqual({ ok: true, text: DISPUTES_TEXT.upheld, applied: false });
    } finally {
      await rest(`admins/${bob.uid}`, 'DELETE');
    }
  });

  it('a pair marker that names another match stays: the ruling of this one goes through', async () => {
    const { mid, meta } = await rankedMatch();
    expect(await disputeMatch(alice.client, { mid, meta, seq: 0, why: 'reveal' }, optionsOf(alice))).toBe('disputed');
    const later = alice.client.sdk.database.push(alice.client.sdk.database.ref(alice.client.db, 'matches')).key!;
    await rest(`rk/pz/${bob.uid}/${alice.uid}`, 'PUT', later);
    const answer = await ruleMatch(ctxOf(carol), { mid, w: '' });
    expect(answer.ok).toBe(true);
    expect(await rest(`rk/pz/${alice.uid}/${bob.uid}`)).toBeNull();
    expect(await rest(`rk/pz/${bob.uid}/${alice.uid}`)).toBe(later);
  });

  it('a ranked void after the start: a ruling names a winner, with the rating change and no counts', async () => {
    const { mid, meta } = await rankedMatch();
    await rest(`matches/${mid}`, 'PATCH', {
      head: { seq: 3, by: alice.uid, at: TS, toAct: bob.uid, h: '0123456789abcdef', na: 2, nb: 1, ws: TS },
      'result/void': { why: 'stale', by: alice.uid, at: TS },
    });
    const answer = await ruleMatch(ctxOf(carol), { mid, w: alice.uid, names: names() });
    expect(answer).toEqual({ ok: true, text: DISPUTES_TEXT.ruled('Alice'), applied: true });
    const m = await readMatch(mid);
    expect(m.result!.applied).toMatchObject({ w: alice.uid, da: meta.sa, db: -meta.sa, by: carol.uid });
    expect(await rest('rk/dz')).toBeNull();
    expect(await rest(`history/${alice.uid}/${mid}/why`)).toBe('ruled');
  });

  it('a player who is not an admin reads no list, no other match, and rules on nothing', async () => {
    const { mid, meta } = await rankedMatch();
    expect(await disputeMatch(alice.client, { mid, meta, seq: 0, why: 'reveal' }, optionsOf(alice))).toBe('disputed');
    const list = new StaffList(ctxOf(dave), DISPUTES_LIST);
    lists.push(list as StaffList<unknown>);
    await until('the list says gone', () => list.view.reading === 'gone');
    await expect(readCase(ctxOf(dave), mid)).rejects.toThrow(/permission/i);
    for (const p of [dave, bob]) {
      const answer = await ruleMatch(ctxOf(p), { mid, w: p === bob ? bob.uid : '' });
      expect(answer.ok, p.label).toBe(false);
      expect([DISPUTES_TEXT.ruleRefused, MOD_TEXT.failed], p.label).toContain(answer.text);
    }
    expect(await reviewDispute(ctxOf(bob), { mid, uid: alice.uid }, 'rejected')).toEqual({ ok: false, text: DISPUTES_TEXT.reviewRefused });
    const m = await readMatch(mid);
    expect(m.result!.ruling).toBeUndefined();
    expect(await rest(`mod/disputes/${mid}_${alice.uid}/rv`)).toBeNull();
    expect(disputesOf(await rest('mod/disputes'))).toHaveLength(1);
  });
});
