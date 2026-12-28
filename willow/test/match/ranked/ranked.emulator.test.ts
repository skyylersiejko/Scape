// Ranked results against the Firebase emulators and the REAL rules (CONTRACT.md §6.12): the
// ok with the apply, a sore loser, both players applying at once, the pending lock in every
// state of its match, the rating rules (floor, placement, streaks, the first win of the day, a
// day that has turned), disputes (from another match, two at once), a ruling that names a
// winner, the ranked noancient claim and the action budget.
//
// Skipped unless FIREBASE_DATABASE_EMULATOR_HOST is set. Run by path, e.g. from willow/:
//   MATCH_RANKED_PROJECT_ID=demo-scape-<id> FIREBASE_DATABASE_EMULATOR_HOST=127.0.0.1:9100 \
//     FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9199 nice -n 19 npx vitest run --maxWorkers=1 test/match/ranked
// Its own namespace: MATCH_RANKED_PROJECT_ID's, demo-scape-match-ranked unless set. It clears
// that namespace, and deletes the Auth users it made, by uid.
//
// Players are guests on Node clients: the owner writes what a ranked pairing would (the meta
// with its stakes, both locks, the ratings rows), since only the pairing asks for accounts.
// At most two clients write at once.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { buildRulesText } from '../../../tools/rules/lib/rules.mjs';
import type { GameAction } from '../../../src/game/actions/types';
import { prepareMove, toActOf } from '../../../src/match/online/moves';
import { APPLY_RETRY_MS, applyRanked, disputeMatch, rankedActivity } from '../../../src/match/online/ranked';
import { resolvePending, type PendingResolver, type PendingState } from '../../../src/match/online/resolver';
import { budgetSpentReason, isBudgetFree, type OnlineMatchSession, type OnlineMatchSessionOptions } from '../../../src/match/online/session';
import { DEADLINE_MARGIN_MS } from '../../../src/match/online/times';
import { rankedStakes } from '../../../src/net/elo';
import { resolveOnlineConfig, type OnlineConfig } from '../../../src/net/firebase';
import {
  PROTOCOL_VERSION, TEST_LIMITS, moveUpdate, rulingUpdate, utcDay,
  type DzRow, type Limits, type MatchNode, type RankedMeta, type RatingRow,
} from '../../../src/net/contract';
import { chooseAction, legalActions, seededRandom } from '../online/driver';
import { createPlayer, sessionFor, type Player } from '../online/emulator';
import { AUTH_HOST, deleteUsers } from '../../net/account-emulator';
import { CONFIG } from './world';

const DB_HOST = process.env.FIREBASE_DATABASE_EMULATOR_HOST ?? '';
const PROJECT = process.env.MATCH_RANKED_PROJECT_ID || 'demo-scape-match-ranked';
if (!PROJECT.startsWith('demo-scape-')) throw new Error(`MATCH_RANKED_PROJECT_ID must start with demo-scape-, not ${PROJECT}`);
const NS = `${PROJECT}-default-rtdb`;
/** Whoever lets their turn clock run out once has been away for long enough to lose (afk). */
const L: Limits = Object.freeze({ ...TEST_LIMITS, idleMs: TEST_LIMITS.turnClockMs / 2 });
/** A window long enough for the pending lock to see a claim that is not final yet. */
const LONG_DISPUTE: Limits = Object.freeze({ ...L, disputeWindowMs: 30_000 });
/** A player's game clock is over before their turn clock (time). */
const SHORT_GAME: Limits = Object.freeze({ ...L, gameClockMs: 1_000 });
const SEED = JSON.parse(readFileSync(join(process.cwd(), 'tools/config/seed.json'), 'utf8'));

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

/** Loads the generator's rules for `limits` (size-checked by buildRulesText). */
async function loadRules(limits: Limits): Promise<void> {
  await rest('.settings/rules', 'PUT', undefined, buildRulesText({ limits }));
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
const TS = { '.sv': 'timestamp' };

describe.skipIf(!DB_HOST)(`ranked results on the emulators (${PROJECT})`, { timeout: 120_000 }, () => {
  let config: OnlineConfig;
  let alice: Player;
  let bob: Player;
  let carol: Player;
  const uids = new Set<string>();
  const open: OnlineMatchSession[] = [];
  const resolvers: PendingResolver[] = [];
  let limits: Limits = L;

  const session = (p: Player, mid: string, over: Partial<OnlineMatchSessionOptions> = {}) => {
    const s = sessionFor(p, mid, limits, { presence: null, ...over });
    open.push(s);
    return s;
  };
  const optionsOf = (p: Player) => ({ uid: p.uid, serverNow: p.now, limits, logger: { warn: () => {}, info: () => {} } });
  const resolverOf = (p: Player, over: { checkAfterMs?: number } = {}) => {
    const states: PendingState[] = [];
    const r = resolvePending(p.client, { ...optionsOf(p), checkAfterMs: 200, ...over });
    r.subscribe((s) => states.push(s));
    resolvers.push(r);
    return { r, kinds: () => states.map((s) => s.kind) };
  };

  const rating = (r: number, g: number, more: Partial<RatingRow> = {}): RatingRow =>
    ({ r, g, w: Math.ceil(g / 2), l: Math.floor(g / 2), st: 1, bs: 3, best: Math.max(r, 1210), dd: 0, dn: 0, at: 1, ...more });

  /** What a ranked pairing of alice (a) and bob (b) leaves, as the owner writes it, plus `extra`. */
  async function rankedMatch(ra: RatingRow, rb: RatingRow, extra: Record<string, unknown> = {}): Promise<{ mid: string; meta: RankedMeta }> {
    const db = alice.client.sdk.database;
    const mid = db.push(db.ref(alice.client.db, 'matches')).key!;
    const stakes = rankedStakes(CONFIG.elo.rows, ra.r, rb.r)!;
    const meta = {
      a: alice.uid, b: bob.uid, mode: 'ranked', v: PROTOCOL_VERSION, at: TS,
      ra: ra.r, rb: rb.r, ga: ra.g, gb: rb.g, ...stakes, pl: ra.g < CONFIG.elo.place || rb.g < CONFIG.elo.place,
    };
    await rest('', 'PATCH', {
      [`matches/${mid}/meta`]: meta,
      [`active/${alice.uid}`]: mid, [`active/${bob.uid}`]: mid,
      [`rk/pend/${alice.uid}`]: mid, [`rk/pend/${bob.uid}`]: mid,
      [`ratings/${alice.uid}`]: ra, [`ratings/${bob.uid}`]: rb,
      ...extra,
    });
    return { mid, meta: (await rest(`matches/${mid}/meta`)) as RankedMeta };
  }
  const worked = (extra: Record<string, unknown> = {}) => rankedMatch(rating(1250, 14), rating(1180, 30), extra);

  /** Both sessions through the handshake and the picks. */
  async function playing(mid: string, over: { a?: Partial<OnlineMatchSessionOptions>; b?: Partial<OnlineMatchSessionOptions> } = {}) {
    const sA = session(alice, mid, over.a);
    const sB = session(bob, mid, over.b);
    await Promise.all([sA.start(), sB.start()]);
    await until('both picking', () => [sA.phase, sB.phase], (ps) => ps.every((p) => p === 'picking'));
    expect(await sA.pick('misty_isle')).toEqual({ ok: true });
    expect(await sB.pick('nest_of_swarm')).toEqual({ ok: true });
    await until('both playing', () => [sA.phase, sB.phase], (ps) => ps.every((p) => p === 'playing'));
    await inSync(sA, sB);
    const pendingIsA = toActOf(sA.state()!) === alice.uid;
    return { sA, sB, P: pendingIsA ? sA : sB, W: pendingIsA ? sB : sA };
  }

  async function inSync(...ss: OnlineMatchSession[]): Promise<void> {
    await until('the sessions at the head', () => ss.map((s) => [s.seq(), s.head()?.seq ?? -1]).flat(), (v) => v.every((x) => x === v[0] && x >= 0));
  }

  /** One move while the game waits for `P`: its own, or `by`'s claim that its time is over. */
  async function send(by: OnlineMatchSession, t: 'claimTimeout' | 'passPriority', P = by): Promise<void> {
    expect(toActOf(by.state()!)).toBe(P.viewerUid);
    const r = await by.submit({ t });
    if (!r.ok) throw new Error(`${t}: ${r.code}: ${r.reason}`);
  }

  /** Both pass, in two steps. Then the next one waits for the pending player again. */
  async function twoSteps(P: OnlineMatchSession, W: OnlineMatchSession): Promise<void> {
    for (let i = 0; i < 2; i++) {
      await send(P, 'passPriority');
      await inSync(P, W);
      await send(W, 'passPriority');
      await inSync(P, W);
    }
  }

  /**
   * The pending player's time runs out, their own page says so, and they lose. Its claim names the
   * other player and is not final until that player's ok, or disputeWindowMs.
   */
  async function timeOut(P: OnlineMatchSession, why: 'afk' | 'time' = 'afk'): Promise<void> {
    const due = P.state()!.deadline!.at + DEADLINE_MARGIN_MS;
    await until('their time is up', () => player(P.viewerUid).now() > due);
    await send(P, 'claimTimeout');
    expect(P.result()?.claim).toMatchObject({ why, by: P.viewerUid });
  }

  const player = (uid: string) => (uid === alice.uid ? alice : bob);
  const other = (uid: string) => (uid === alice.uid ? bob : alice);

  beforeAll(async () => {
    const [host, dbPort] = DB_HOST.split(':');
    const resolved = resolveOnlineConfig({
      VITE_FB_MODE: 'emulator', VITE_FB_PROJECT_ID: PROJECT, VITE_FB_EMULATOR_HOST: host,
      VITE_FB_DATABASE_PORT: dbPort, VITE_FB_AUTH_PORT: AUTH_HOST.split(':')[1],
    });
    if (!resolved.ok) throw new Error(resolved.reason);
    config = resolved.config;
    await loadRules(L);
    await rest('', 'DELETE');
    await rest('', 'PATCH', { ...SEED, config: CONFIG });
    alice = await createPlayer(config, 'rk-alice');
    bob = await createPlayer(config, 'rk-bob', null);
    carol = await createPlayer(config, 'rk-carol');
    for (const p of [alice, bob, carol]) uids.add(p.uid);
    await rest('', 'PATCH', {
      [`profiles/${alice.uid}`]: { n: 'Alice', k: 'alice', at: 1 },
      [`profiles/${bob.uid}`]: { n: 'Bob', k: 'bob', at: 1 },
      [`admins/${carol.uid}`]: true,
    });
  }, 60_000);

  afterEach(async () => {
    for (const r of resolvers.splice(0)) r.stop();
    for (const s of open.splice(0)) await s.dispose();
    if (limits !== L) {
      limits = L;
      await loadRules(L);
    }
    await rest('', 'PATCH', { matches: null, active: null, rk: null, ratings: null, history: null, lb: null, wallet: null, mod: null, rate: null });
  });

  afterAll(async () => {
    for (const r of resolvers.splice(0)) r.stop();
    for (const s of open.splice(0)) await s.dispose().catch(() => {});
    for (const p of [alice, bob, carol]) await p?.close();
    await sleep(200);
    if (config) await rest('', 'DELETE');
    await deleteUsers(uids);
  }, 60_000);

  it.each([['afk', L], ['time', SHORT_GAME]] as const)("the claimer's opponent agrees (%s): its ok and the whole apply in one update, and both locks go", async (why, rules) => {
    limits = rules;
    await loadRules(limits);
    const { mid, meta } = await worked();
    const { P, W } = await playing(mid);
    await twoSteps(P, W);
    await timeOut(P, why);
    await until('applied', () => W.rankedResult.kind === 'applied', Boolean, 15_000);
    const m = await readMatch(mid);
    const w = W.viewerUid;
    expect(m.result!.claim).toMatchObject({ w, why, by: P.viewerUid });
    // The ok and the apply were one update: one server time, the ok's.
    expect(m.result!.applied).toMatchObject({ w, by: w, at: m.result!.ok![w] });
    const [mine, theirs] = w === alice.uid ? [meta.sa, -meta.sa] : [meta.sb, -meta.sb];
    expect(W.rankedResult).toMatchObject({ kind: 'applied', w, why, mine, theirs });
    expect(P.rankedResult).toMatchObject({ kind: 'applied', w, mine: theirs });
    expect(await rest(`history/${w}/${mid}`)).toMatchObject({ o: P.viewerUid, w: true, d: mine, why });
    expect(await rest(`history/${P.viewerUid}/${mid}`)).toMatchObject({ o: w, w: false, d: theirs, why });
    expect(await rest('rk/pend')).toBeNull();
    await until('both active locks cleared', () => rest('active'), (v) => v === null);
    expect(await rest(`wallet/${w}`)).toMatchObject({ sp: 40, m: mid });
  });

  it('a sore loser withholds the ok: the winner applies once the window has passed', async () => {
    // P is away, and its client says nothing: W claims the timeout once P's time and the grace are over (afk, W's claim).
    const { mid } = await worked();
    const loser = { autoConfirm: false, autoApply: false };
    const first = await playing(mid, { a: loser, b: loser });
    const W = first.W;
    const winner = player(W.viewerUid);
    const P = first.P;
    // W's session applies: open it again with autoApply (the same match, a "reload").
    await W.dispose();
    const sW = session(winner, mid);
    await sW.start();
    await inSync(sW, P);
    const seen: string[] = [];
    sW.onRankedResult((r) => seen.push(r.kind));
    const due = sW.state()!.deadline!.at + L.turnGraceMs + DEADLINE_MARGIN_MS;
    await until("P's time and the grace are over", () => winner.now() >= due);
    await send(sW, 'claimTimeout', P);
    const claim = sW.result()!.claim!;
    expect(claim).toMatchObject({ w: winner.uid, why: 'afk', by: winner.uid });
    expect(sW.rankedResult).toEqual({ kind: 'confirming', w: winner.uid, why: 'afk', until: claim.at + L.disputeWindowMs });
    await until('applied', () => sW.rankedResult.kind === 'applied', Boolean, 15_000);
    const m = await readMatch(mid);
    expect(m.result!.ok).toBeUndefined();
    expect(m.result!.applied!.by).toBe(winner.uid);
    expect(m.result!.applied!.at - claim.at).toBeGreaterThanOrEqual(L.disputeWindowMs);
    expect(seen).toEqual(['open', 'confirming', 'counting', 'applied']);
    expect(await rest('rk/pend')).toBeNull();
  });

  it("a concede: the winner's ok and the apply in one update; the conceder has nothing left to send", async () => {
    const { mid } = await worked();
    const { sA, sB, W, P } = await playing(mid);
    // The player who is not to act concedes: the pending one wins.
    const conceder = W;
    const winner = P;
    expect((await conceder.concede()).ok).toBe(true);
    await until('both applied', () => [sA.rankedResult.kind, sB.rankedResult.kind], (k) => k.every((x) => x === 'applied'), 15_000);
    const m = await readMatch(mid);
    expect(m.result!.claim).toMatchObject({ w: winner.viewerUid, why: 'concede', by: conceder.viewerUid });
    expect(m.result!.applied).toMatchObject({ w: winner.viewerUid, by: winner.viewerUid, at: m.result!.ok![winner.viewerUid] });
    expect(await rest(`ratings/${alice.uid}`)).toMatchObject({ g: 15, m: mid });
    expect(await rest(`ratings/${bob.uid}`)).toMatchObject({ g: 31, m: mid });
    expect(Object.keys((await rest(`history/${alice.uid}`)) ?? {})).toEqual([mid]);
    expect(await rest('rk/pend')).toBeNull();
    // The conceder never tried: it waits for the ok (or the window), and the ok came with the apply.
    expect(rankedActivity(player(conceder.viewerUid).client, mid).last).toBeNull();
  });

  it('both apply at once: one apply counts, the other is refused, reads again and finds it applied', async () => {
    const { mid } = await worked();
    await rest(`matches/${mid}/result/claim`, 'PUT', { w: bob.uid, why: 'concede', by: alice.uid, at: TS });
    const answers = await Promise.all([applyRanked(alice.client, mid, optionsOf(alice)), applyRanked(bob.client, mid, optionsOf(bob))]);
    expect([...answers].sort()).toEqual(['already', 'applied']);
    const m = await readMatch(mid);
    expect([alice.uid, bob.uid]).toContain(m.result!.applied!.by);
    expect(await rest(`ratings/${alice.uid}`)).toMatchObject({ g: 15, m: mid });
    expect(await rest(`ratings/${bob.uid}`)).toMatchObject({ g: 31, m: mid });
    expect(Object.keys((await rest(`history/${bob.uid}`)) ?? {})).toEqual([mid]);
    expect(await rest('rk/pend')).toBeNull();
  });

  it('the rules accept the floor, placement, streaks, the first win of the day and a day that has turned', async () => {
    const today = utcDay(bob.now());
    // Erin's case: Alice at 110 loses what the table says, and stops at the floor.
    let { mid, meta } = await rankedMatch(rating(110, 20, { st: -3, bs: 2, best: 1100 }), rating(120, 30, { st: 2, best: 1210 }), {});
    await rest(`matches/${mid}/result/claim`, 'PUT', { w: bob.uid, why: 'concede', by: alice.uid, at: TS });
    expect(await applyRanked(bob.client, mid, optionsOf(bob))).toBe('applied');
    expect(meta.sb).toBeGreaterThan(10);
    expect(await rest(`ratings/${alice.uid}`)).toMatchObject({ r: 100, g: 21, l: 11, st: -4, bs: 2, best: 1100, dd: today, dn: 1 });
    expect(await rest(`history/${alice.uid}/${mid}`)).toMatchObject({ d: -10, r: 100 });
    expect(await rest(`ratings/${bob.uid}`)).toMatchObject({ r: 120 + meta.sb, st: 3, bs: 3, best: 1210 });
    // Bob's first win today: 10 + 30 SP.
    expect(await rest(`wallet/${bob.uid}`)).toEqual({ sp: 40, fw: today, m: mid });
    expect(await rest(`lb/S1/${alice.uid}`)).toEqual({ r: 100, n: 'Alice' });

    // His second win today: 10 SP only. Yesterday's rows start again at 1 (the day has turned).
    await rest('', 'PATCH', { [`rk/pair/${alice.uid}/${bob.uid}`]: { d: today - 1, n: 2, m: mid }, [`rk/pair/${bob.uid}/${alice.uid}`]: { d: today - 1, n: 2, m: mid } });
    ({ mid, meta } = await rankedMatch(
      rating(1250, 14, { dd: today - 1, dn: 4 }),
      { ...((await rest(`ratings/${bob.uid}`)) as RatingRow) },
    ));
    await rest(`matches/${mid}/result/claim`, 'PUT', { w: bob.uid, why: 'concede', by: alice.uid, at: TS });
    expect(await applyRanked(alice.client, mid, optionsOf(alice))).toBe('applied');
    expect(await rest(`wallet/${bob.uid}`)).toEqual({ sp: 50, fw: today, m: mid });
    expect(await rest(`wallet/${alice.uid}`)).toEqual({ sp: 20, fw: 0, m: mid });
    expect(await rest(`ratings/${alice.uid}`)).toMatchObject({ dd: today, dn: 1, st: -1 });
    expect(await rest(`rk/pair/${alice.uid}/${bob.uid}`)).toEqual({ d: today, n: 1, m: mid });
    expect(await rest(`ratings/${bob.uid}`)).toMatchObject({ st: 4, bs: 4, dn: 2 });

    // Placement: Carol-like Alice with no games; nothing moves, and only Bob has a board row.
    await rest(`lb/S1/${alice.uid}`, 'DELETE');
    ({ mid, meta } = await rankedMatch(rating(1200, 0, { w: 0, l: 0, st: 0, bs: 0, best: 1200 }), rating(1300, 40)));
    expect(meta.pl).toBe(true);
    await rest(`matches/${mid}/result/claim`, 'PUT', { w: alice.uid, why: 'concede', by: bob.uid, at: TS });
    expect(await applyRanked(bob.client, mid, optionsOf(bob))).toBe('applied');
    expect((await readMatch(mid)).result!.applied).toMatchObject({ w: alice.uid, da: 0, db: 0 });
    expect(await rest(`ratings/${alice.uid}`)).toMatchObject({ r: 1200, g: 1, w: 1, st: 1 });
    expect(await rest(`lb/S1/${alice.uid}`)).toBeNull();
    expect(await rest(`lb/S1/${bob.uid}`)).toEqual({ r: 1300, n: 'Bob' });
  });

  it("an opponent banned from ranked (unreadable to this player): the apply goes again without the opponent's board row", async () => {
    const { mid } = await worked({ [`mod/rb/${alice.uid}`]: { until: Date.now() + 3_600_000, why: 'test', at: 1, log: '-NabcdefghijklmnopqZ' } });
    await rest(`matches/${mid}/result/claim`, 'PUT', { w: bob.uid, why: 'concede', by: alice.uid, at: TS });
    const t0 = Date.now();
    expect(await applyRanked(bob.client, mid, optionsOf(bob))).toBe('applied');
    // Refused with her row, refused again without the locks, then accepted without her row.
    expect(Date.now() - t0).toBeGreaterThanOrEqual(APPLY_RETRY_MS[0] + APPLY_RETRY_MS[1]);
    expect(await rest(`lb/S1/${alice.uid}`)).toBeNull();
    expect(await rest(`lb/S1/${bob.uid}`)).toMatchObject({ n: 'Bob' });
    expect(await rest(`ratings/${alice.uid}`)).toMatchObject({ g: 15, m: mid });
  });

  describe('the pending lock, at the next start (resolvePending)', () => {
    it('no lock: idle; a lock to a match that is applied, void, disputed or gone: deleted', async () => {
      await rest(`rk/pend/${bob.uid}`, 'DELETE');
      let r = resolverOf(bob);
      await until('idle', () => r.r.state.kind === 'idle');
      r.r.stop();
      const results: Array<[string, Record<string, unknown> | null]> = [
        ['applied', { claim: { w: bob.uid, why: 'concede', by: alice.uid, at: 1 }, applied: { w: bob.uid, da: -13, db: 13, by: alice.uid, at: 2 } }],
        ['void', { void: { why: 'noshow', by: alice.uid, at: 1 } }],
        ['dispute', { dispute: { [alice.uid]: { seq: 0, why: 'reveal', at: 1 } } }],
        ['gone', null],
      ];
      for (const [name, result] of results) {
        const { mid } = await worked();
        if (result) await rest(`matches/${mid}/result`, 'PUT', result);
        else await rest(`matches/${mid}`, 'DELETE');
        r = resolverOf(bob);
        await until(`${name}: the lock deleted`, () => rest(`rk/pend/${bob.uid}`), (v) => v === null);
        await until(`${name}: idle`, () => r.r.state.kind === 'idle');
        expect(r.kinds(), name).toEqual(['reading', 'clearing', 'idle']);
        r.r.stop();
      }
    });

    it('a final claim is applied; our own claim waits for its window, then applies', async () => {
      let { mid } = await worked();
      await rest(`matches/${mid}/result/claim`, 'PUT', { w: bob.uid, why: 'concede', by: alice.uid, at: TS });
      let r = resolverOf(bob);
      await until('idle', () => r.r.state.kind === 'idle', Boolean, 15_000);
      expect((await readMatch(mid)).result!.applied).toMatchObject({ w: bob.uid, by: bob.uid });
      expect(await rest('rk/pend')).toBeNull();
      r.r.stop();

      ({ mid } = await worked());
      await rest(`matches/${mid}/result/claim`, 'PUT', { w: bob.uid, why: 'afk', by: bob.uid, at: TS, seq: 7, h: 'abc' });
      r = resolverOf(bob);
      await until('waiting', () => r.r.state.kind === 'waiting');
      const claimAt = (await readMatch(mid)).result!.claim!.at;
      expect(r.r.state).toEqual({ kind: 'waiting', mid, until: claimAt + L.disputeWindowMs });
      await until('idle', () => r.r.state.kind === 'idle', Boolean, 15_000);
      const applied = (await readMatch(mid)).result!.applied!;
      expect(applied).toMatchObject({ w: bob.uid, by: bob.uid });
      expect(applied.at - claimAt).toBeGreaterThanOrEqual(L.disputeWindowMs);
    });

    it("the opponent's claim, never checked, with active/{me} gone: replayed headless, confirmed with the apply", async () => {
      limits = LONG_DISPUTE;
      await loadRules(limits);
      const { mid } = await worked();
      const { P, W } = await playing(mid);
      const winner = player(W.viewerUid);
      await twoSteps(P, W);
      await W.dispose(); // the winner reloads before the claim comes
      await timeOut(P);
      await rest(`active/${winner.uid}`, 'DELETE'); // the opponent may let it go
      expect(await rest(`rk/pend/${winner.uid}`)).toBe(mid);
      const r = resolverOf(winner);
      await until('idle', () => r.r.state.kind === 'idle', Boolean, 20_000);
      expect(r.kinds().slice(0, 2)).toEqual(['reading', 'checking']);
      const m = await readMatch(mid);
      expect(m.result!.applied).toMatchObject({ w: winner.uid, by: winner.uid, at: m.result!.ok![winner.uid] });
      expect(await rest('rk/pend')).toBeNull();
    });

    it('a cheat found by the headless replay while the player is in another match: disputed, that match left alone', async () => {
      limits = LONG_DISPUTE;
      await loadRules(limits);
      const { mid } = await worked();
      const { P, W } = await playing(mid);
      const cheater = player(P.viewerUid);
      const honest = other(cheater.uid);
      await W.dispose();
      await P.dispose();
      // The cheater's next move is legal, but says the game is over and that it won.
      const state = P.state()!;
      const n = P.seq();
      const action = chooseAction(state, cheater.uid, cheater.now(), seededRandom(5), 'rush') as GameAction;
      const prepared = prepareMove(state, cheater.uid, action, { mid, seq: n + 1, now: cheater.now() });
      if (!prepared.ok) throw new Error(prepared.reason);
      const m0 = await readMatch(mid);
      const db = cheater.client.sdk.database;
      await db.update(db.ref(cheater.client.db), moveUpdate(
        { ...prepared.write, toAct: '', claim: { w: cheater.uid, why: 'game' } }, db.serverTimestamp(), { meta: m0.meta, head: m0.head! },
      ));
      // The honest player is in a new casual match by now; its lock names that one.
      const newer = db.push(db.ref(cheater.client.db, 'matches')).key!;
      await rest('', 'PATCH', {
        [`matches/${newer}/meta`]: { a: honest.uid, b: carol.uid, mode: 'casual', v: PROTOCOL_VERSION, at: TS },
        [`active/${honest.uid}`]: newer,
      });
      const r = resolverOf(honest);
      await until('idle', () => r.r.state.kind === 'idle', Boolean, 20_000);
      const m = await readMatch(mid);
      expect(Object.keys(m.result!.dispute!)).toEqual([honest.uid]);
      expect(['toAct', 'claim']).toContain(m.result!.dispute![honest.uid].why);
      expect(m.result!.ok).toBeUndefined();
      expect(await rest(`mod/disputes/${mid}_${honest.uid}`)).toMatchObject({ m: mid, u: honest.uid, k: 'ranked' });
      expect(await rest(`rk/dz/${honest.uid}`)).toMatchObject({ n: 1, m: mid });
      expect(await rest(`rk/dz/${cheater.uid}`)).toMatchObject({ n: 1, m: mid });
      expect(await rest(`rk/pz/${honest.uid}/${cheater.uid}`)).toBe(mid);
      expect(await rest('rk/pend')).toBeNull();
      expect(await rest(`active/${honest.uid}`)).toBe(newer);
    });

    it('no claim: playing, for the screen to resume', async () => {
      const { mid } = await worked();
      const r = resolverOf(bob);
      await until('playing', () => r.r.state.kind === 'playing');
      expect(r.r.state).toEqual({ kind: 'playing', mid });
      expect(await rest(`rk/pend/${bob.uid}`)).toBe(mid);
    });
  });

  it('two disputes at once: the later one is sent again as not the first, and both players count one', async () => {
    const { mid, meta } = await worked();
    const input = { mid, meta, seq: 0, why: 'reveal' as const, detail: 'test' };
    const [a, b] = await Promise.all([
      disputeMatch(alice.client, input, optionsOf(alice)),
      disputeMatch(bob.client, input, optionsOf(bob)),
    ]);
    expect([a, b]).toEqual(['disputed', 'disputed']);
    const m = await readMatch(mid);
    expect(Object.keys(m.result!.dispute!).sort()).toEqual([alice.uid, bob.uid].sort());
    for (const p of [alice, bob]) {
      expect(await rest(`rk/dz/${p.uid}`)).toEqual({ n: 1, m: mid });
      expect(await rest(`mod/disputes/${mid}_${p.uid}`)).toMatchObject({ k: 'ranked', why: 'reveal' });
    }
    expect(await rest('rk/pend')).toBeNull();
  });

  it('a ruling that names a winner: the admin applies it, as ruled; the counts go down and the pair marker goes', async () => {
    const { mid, meta } = await worked();
    await rest(`matches/${mid}/result/claim`, 'PUT', { w: alice.uid, why: 'game', by: alice.uid, at: TS, seq: 7, h: 'abc' });
    expect(await disputeMatch(bob.client, { mid, meta, seq: 7, why: 'claim' }, optionsOf(bob))).toBe('disputed');
    const db = carol.client.sdk.database;
    const id = () => db.push(db.ref(carol.client.db, 'mod/log')).key!;
    const dz = { a: (await rest(`rk/dz/${alice.uid}`)) as DzRow, b: (await rest(`rk/dz/${bob.uid}`)) as DzRow };
    await db.update(db.ref(carol.client.db), rulingUpdate({
      mid, meta, by: carol.uid, w: bob.uid, note: 'the replay shows a false claim', log: id(), disputed: { dz, logs: { a: id(), b: id() } },
    }, db.serverTimestamp()));
    expect(await applyRanked(carol.client, mid, optionsOf(carol))).toBe('applied');
    const m = await readMatch(mid);
    expect(m.result!.applied).toMatchObject({ w: bob.uid, da: -meta.sb, db: meta.sb, by: carol.uid });
    expect(await rest(`history/${bob.uid}/${mid}`)).toMatchObject({ w: true, why: 'ruled' });
    expect(await rest(`rk/dz/${alice.uid}`)).toMatchObject({ n: 0 });
    expect(await rest(`rk/pz/${alice.uid}/${bob.uid}`)).toBeNull();
    // A player's client applying again finds it applied.
    expect(await applyRanked(bob.client, mid, optionsOf(bob))).toBe('already');
  });

  it("noancient in a ranked match: a forfeit claim by the player who picked, and the rating changes", async () => {
    const { mid, meta } = await worked();
    const sA = session(alice, mid);
    const sB = session(bob, mid);
    await Promise.all([sA.start(), sB.start()]);
    await until('both picking', () => sA.phase === 'picking' && sB.phase === 'picking');
    expect(await sA.pick('field_of_imagination')).toEqual({ ok: true });
    await until('applied on both sides', () => [sA.rankedResult.kind, sB.rankedResult.kind], (k) => k.every((x) => x === 'applied'), 15_000);
    const m = await readMatch(mid);
    expect(m.result!.claim).toMatchObject({ w: alice.uid, why: 'noancient', by: alice.uid });
    expect(m.result!.void).toBeUndefined();
    // A forfeit: its claimer applies at once; the other player would only at the end of the window.
    expect(m.result!.applied).toMatchObject({ w: alice.uid, da: meta.sa, db: -meta.sa, by: alice.uid });
    expect(sB.outcome).toEqual({ kind: 'final', w: alice.uid, why: 'noancient' });
    expect(await sB.pick('misty_isle')).toMatchObject({ ok: false });
  });

  it('a player who has used up its moves gets an answer of its own; it can still concede', async () => {
    // Two moves each are all there are here.
    limits = Object.freeze({ ...L, maxActsPerPlayer: 2 });
    await loadRules(limits);
    const { mid } = await worked();
    const { P, W } = await playing(mid);
    expect([P, W].map((s) => s.movesLeft())).toEqual([2, 2]);
    await twoSteps(P, W);
    expect([P, W].map((s) => s.movesLeft())).toEqual([0, 0]);
    const seq = P.seq();
    const counted = legalActions(P.state()!, P.viewerUid, P.serverNow()).find(({ action }) => !isBudgetFree(action.t));
    if (!counted) throw new Error('no legal action that the budget counts');
    const r = await P.submit(counted.action);
    expect(r).toEqual({ ok: false, code: 'budget', reason: budgetSpentReason(limits) });
    expect((await readMatch(mid)).head!.seq).toBe(seq);
    expect((await P.concede()).ok).toBe(true);
    await until('applied', () => W.rankedResult.kind === 'applied', Boolean, 15_000);
    expect((await readMatch(mid)).result!.claim).toMatchObject({ w: W.viewerUid, why: 'concede', by: P.viewerUid });
  });

  it('a match that began under another version: whoever comes back first ends it (version), it counts for nobody, and both can play ranked again', async () => {
    const { mid } = await worked();
    const { P, W } = await playing(mid);
    await send(P, 'passPriority');
    await inSync(P, W);
    await Promise.all([P.dispose(), W.dispose()]);
    const ratings = await rest('ratings');
    // As version 8 left it: its heads had no pw, ta and tb.
    await rest('', 'PATCH', { [`matches/${mid}/meta/v`]: 8, ...Object.fromEntries(['pw', 'ta', 'tb'].map((f) => [`matches/${mid}/head/${f}`, null])) });
    for (const p of [bob, alice]) {
      const s = session(p, mid);
      await s.start();
      await until('no contest', () => s.outcome, (o) => o.kind === 'nocontest');
      expect(s.outcome).toEqual({ kind: 'nocontest', why: 'version' });
      await until('their locks gone', async () => [await rest(`rk/pend/${p.uid}`), await rest(`active/${p.uid}`)], (locks) => locks.every((l) => l === null));
    }
    expect((await readMatch(mid)).result).toEqual({ void: { why: 'version', by: bob.uid, at: expect.any(Number) } });
    expect(await rest('ratings')).toEqual(ratings);
    expect([await rest('history'), await rest('rk/dz'), await rest('mod/disputes')]).toEqual([null, null, null]);
  });
});
