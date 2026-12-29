// OnlineMatchSession against the Firebase emulators and the REAL rules
// (CONTRACT.md §6.3–§6.7): two Node clients, anonymous guests, paired with
// pairUpdate, playing through the handshake, moves, results and disputes.
//
// Skipped unless FIREBASE_DATABASE_EMULATOR_HOST is set. Run by path, e.g. from willow/:
//   FIREBASE_DATABASE_EMULATOR_HOST=127.0.0.1:9100 FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9199 \
//     nice -n 19 npx vitest run --maxWorkers=4 test/match/online/session.emulator.test.ts
// Uses one demo project: demo-scape-match-core (namespace demo-scape-match-core-default-rtdb),
// or the demo-scape-* project named by MATCH_CORE_PROJECT_ID (see emulator.ts).
// The tests share two players and run in order.
//
// Rules: the generator's rules for TEST_LIMITS, except in the last block, which
// plays a game to its natural end. How long that takes depends on the deal (from
// the random secrets): from under 20 moves to well over a hundred with the driver, often
// over TEST_LIMITS.maxSeq (60), so that block reloads the same rules with maxSeq
// and the action budget raised to the production values; every clock and window stays TEST_LIMITS'.
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { RulesTestEnvironment } from '@firebase/rules-unit-testing';
import type { GameState } from '../../../src/types';
import { applyAction } from '../../../src/game/reducer';
import { getPlayerState } from '../../../src/game/engine';
import { owedChoice } from '../../../src/game/pending';
import { encodeAction } from '../../../src/game/actions/parse';
import type { GameAction } from '../../../src/game/actions/types';
import {
  DEBUG_STORAGE_PREFIX, LIMITS, PROTOCOL_VERSION, SECRET_STORAGE_PREFIX, TEST_LIMITS, actionKey, commitPath, headPath, moveUpdate, pickUpdate,
  revealPath, startUpdate, type HeadBefore, type Limits, type MatchHead, type MoveWrite,
} from '../../../src/net/contract';
import { CATCH_UP_AFTER_MS, START_FALLBACK_MS, type OnlineMatchSession, type OnlineMatchSessionOptions } from '../../../src/match/online/session';
import { LEAVE_WAIT_MS } from '../../../src/match/online/matchPresence';
import { DEADLINE_MARGIN_MS, DEADLINE_RETRY_MS } from '../../../src/match/online/times';
import type { SessionUpdate } from '../../../src/match/online/types';
import type { DigestProvider } from '../../../src/match/online/sha256';
import { deriveSeed } from '../../../src/match/online/handshake';
import { buildStartState, replay } from '../../../src/match/online/replay';
import { prepareMove, stateDigest, toActOf } from '../../../src/match/online/moves';
import type { MatchUpdate } from '../../../src/match/MatchController';
import { MATCH_MOVED_ON, OnlineMatchController, STEP_ACTIONS } from '../../../src/match/online/OnlineMatchController';
import { actionOf } from '../../lib/log';
import { chooseAction, legalActions, seededRandom, type Policy } from './driver';
import {
  DB_HOST, PROJECT_ID, createPlayer, emulatorConfig, loadRules, pair, readMatch, rest, sessionFor, until, type Player,
} from './emulator';
import { NO_CLAIMS } from './fixtures';
import { instrument, type InstrumentOptions } from './instrument';

const LONG_GAME_LIMITS: Limits = Object.freeze({ ...TEST_LIMITS, maxSeq: LIMITS.maxSeq, maxActsPerPlayer: LIMITS.maxActsPerPlayer });
/** A log that can fill up: with the budget, two players run out of moves two entries before maxSeq. */
const FULL_LOG_LIMITS: Limits = Object.freeze({ ...TEST_LIMITS, maxActsPerPlayer: TEST_LIMITS.maxSeq });
const hex64 = (label: string) => createHash('sha256').update(label).digest('hex');
const sha256Hex = (hex: string) => createHash('sha256').update(Buffer.from(hex, 'hex')).digest('hex');
/** Three cards of `uid`'s hand for a new one, if they hold three: a move that the reducer alone would take from either player at any time. */
function threeForOne(s: GameState, uid: string): GameAction | null {
  const [x, y, z] = getPlayerState(s, uid).hand;
  return z ? { t: 'discardThree', cardIds: [x.id, y.id, z.id] } : null;
}

describe.skipIf(!DB_HOST)(`OnlineMatchSession on the emulators (${PROJECT_ID})`, () => {
  let env: RulesTestEnvironment | null = null;
  let alice: Player;
  let bob: Player;
  let limits: Limits = TEST_LIMITS;
  const open: OnlineMatchSession[] = [];

  const session = (p: Player, mid: string, over = {}) => {
    const s = sessionFor(p, mid, limits, over);
    open.push(s);
    return s;
  };

  /** Every update a session notifies, in order. */
  function record(s: OnlineMatchSession): SessionUpdate[] {
    const seen: SessionUpdate[] = [];
    s.subscribe((u) => seen.push(u));
    return seen;
  }

  async function inSync(a: OnlineMatchSession, b: OnlineMatchSession): Promise<number> {
    const [n] = await until(
      'both sessions at the head',
      () => [a.seq(), b.seq(), a.head()?.seq ?? -1, b.head()?.seq ?? -1],
      ([x, y, hx, hy]) => x >= 0 && x === y && x === hx && y === hy,
    );
    return n;
  }

  /** Pairs alice (a) with bob (b), runs both sessions through the handshake and the picks. */
  async function startMatch(picks: [string, string] = ['misty_isle', 'nest_of_swarm']) {
    const mid = await pair(alice, bob);
    const sA = session(alice, mid);
    const sB = session(bob, mid);
    const updatesA = record(sA);
    const updatesB = record(sB);
    await Promise.all([sA.start(), sB.start()]);
    await until('both picking', () => [sA.phase, sB.phase], (ps) => ps.every((p) => p === 'picking'));
    expect(await sA.pick(picks[0])).toEqual({ ok: true });
    expect(await sB.pick(picks[1])).toEqual({ ok: true });
    await until('both playing', () => [sA.phase, sB.phase], (ps) => ps.every((p) => p === 'playing'));
    await inSync(sA, sB);
    return { mid, sA, sB, updatesA, updatesB };
  }

  /** Plays up to `moves` moves with the driver, each decided on the synced state. Returns the moves made. */
  async function play(
    sA: OnlineMatchSession, sB: OnlineMatchSession, moves: number,
    opts: { seed?: number; policy?: (uid: string) => Policy; stop?: (s: GameState) => boolean } = {},
  ): Promise<number> {
    const rand = seededRandom(opts.seed ?? 1);
    let made = 0;
    for (; made < moves; made++) {
      await inSync(sA, sB);
      const state = sA.state()!;
      if (state.winner || opts.stop?.(state)) break;
      const actor = toActOf(state);
      // The action budget: now and then a deal wants more than its 29 moves from one player within 40.
      const { na, nb } = sA.head()!;
      if ((actor === sA.meta()!.a ? na : nb) >= limits.maxActsPerPlayer) break;
      const mover = actor === sA.viewerUid ? sA : sB;
      const action = chooseAction(state, actor, mover.serverNow(), rand, opts.policy?.(actor) ?? 'rush');
      if (!action) throw new Error(`no legal action at seq ${sA.seq() + 1}`);
      const r = await mover.submit(action);
      if (!r.ok) throw new Error(`seq ${sA.seq() + 1}: ${r.code}: ${r.reason} (${JSON.stringify(action)})`);
      expect(r.seq).toBe(mover.seq());
    }
    await inSync(sA, sB);
    return made;
  }

  /** After a result: both active locks cleared, secrets forgotten, lobby status back, holds released. */
  async function cleanedUp(mid: string): Promise<void> {
    const locks = () => Promise.all([alice, bob].map((p) => rest(`active/${p.uid}`)));
    const stopAt = Date.now() + 10_000;
    for (let held = await locks(); held.some((l) => l !== null); held = await locks()) {
      if (Date.now() > stopAt) throw new Error(`active locks still set: ${JSON.stringify(held)}`);
      await sleep(50);
    }
    for (const p of [alice, bob]) {
      expect(p.store.getItem(SECRET_STORAGE_PREFIX + mid)).toBeNull();
      expect(p.statuses[p.statuses.length - 1]).toBe('lobby');
    }
    await until('holds released', () => [alice.holds, bob.holds], (h) => h.every((x) => x === 0));
  }

  /** The pending player's id and the next legal action for them. */
  function nextMove(s: OnlineMatchSession, seed = 99): { actor: string; action: GameAction } {
    const state = s.state()!;
    const actor = toActOf(state) as string;
    const action = chooseAction(state, actor, s.serverNow(), seededRandom(seed), 'rush');
    if (!action) throw new Error('no legal action');
    return { actor, action };
  }

  /** What a modified client builds its next move on: the players, and the head as the server has it. */
  async function headNow(mid: string): Promise<HeadBefore> {
    const m = await readMatch(mid);
    return { meta: m.meta, head: m.head! };
  }

  beforeAll(async () => {
    env = await loadRules(TEST_LIMITS);
    await rest('', 'PUT', null);
    const config = emulatorConfig();
    // alice hashes with Web Crypto, bob with the pure-JS fallback: they must agree.
    alice = await createPlayer(config, 'alice', undefined);
    bob = await createPlayer(config, 'bob', null);
  }, 60_000);

  afterEach(async () => {
    // A test that failed may have left its player offline.
    for (const { client } of [alice, bob]) client.sdk.database.goOnline(client.db);
    for (const s of open.splice(0)) await s.dispose();
  });

  afterAll(async () => {
    for (const s of open.splice(0)) await s.dispose();
    await alice?.close();
    await bob?.close();
    await env?.cleanup();
  });

  it('joins, commits, reveals and derives the same seed on both sides (JS and Web Crypto SHA-256)', async () => {
    const mid = await pair(alice, bob);
    const sA = session(alice, mid);
    const sB = session(bob, mid);
    expect(sA.phase).toBe('joining');
    await Promise.all([sA.start(), sB.start()]);
    expect(sA.opponent.uid).toBe(bob.uid);
    expect(sB.opponent.uid).toBe(alice.uid);
    await until('both picking', () => [sA.phase, sB.phase], (ps) => ps.every((p) => p === 'picking'));

    const m = await readMatch(mid);
    for (const p of [alice, bob]) {
      // The secret was stored before the commit, and the commit is SHA-256 of its bytes.
      const secret = p.store.getItem(SECRET_STORAGE_PREFIX + mid)!;
      expect(secret).toMatch(/^[0-9a-f]{64}$/);
      expect(m.setup!.c![p.uid].h).toBe(sha256Hex(secret));
      expect(m.setup!.r![p.uid].s).toBe(secret);
      expect(m.presence![p.uid].on).toBe(true);
    }
    expect(m.setup!.r![alice.uid].at).toBeGreaterThanOrEqual(Math.max(m.setup!.c![alice.uid].at, m.setup!.c![bob.uid].at));
    // Same seed, so the same genesis.
    expect(stateDigest(sA.state()!)).toBe(stateDigest(sB.state()!));
    const seed = await deriveSeed(m.setup!.r![alice.uid].s, m.setup!.r![bob.uid].s, mid, null);
    expect(sA.state()!.rng).toEqual(sB.state()!.rng);
    expect(sA.state()!.id).toBe(mid);
    expect(seed).toMatch(/^[0-9a-f]{32}$/);
    expect(alice.statuses).toContain('match');
    expect(sA.picks()).toEqual({ mine: null, theirs: null });

    // Picks: alice first (alone), bob second (with the start marker in the same update).
    expect(await sB.pick('not_an_ancient')).toMatchObject({ ok: false });
    expect(await sA.pick('cavern_of_the_see')).toEqual({ ok: true });
    expect(await sA.pick('misty_isle')).toMatchObject({ ok: false });
    expect(sA.picks()).toEqual({ mine: 'cavern_of_the_see', theirs: null });
    // Bob picks once he has seen alice's pick, so he is the second picker and merges the marker.
    await until('bob sees alice\'s pick', () => !!sB.setup().anc?.[alice.uid]);
    expect(sB.picks()).toEqual({ mine: null, theirs: null });
    expect(await sB.pick('smoldering_volcano')).toEqual({ ok: true });
    await until('both playing', () => [sA.phase, sB.phase], (ps) => ps.every((p) => p === 'playing'));
    await inSync(sA, sB);

    const after = await readMatch(mid);
    expect(after.head).toMatchObject({ seq: 0, by: bob.uid });
    expect(after.head!.at).toBe(after.setup!.anc![bob.uid].at);
    const s0 = buildStartState({
      mid, meta: after.meta, seed, limits,
      picks: { [alice.uid]: after.setup!.anc![alice.uid], [bob.uid]: after.setup!.anc![bob.uid] },
    });
    if (!s0.ok) throw new Error(s0.reason);
    expect(after.head!.h).toBe(s0.digest);
    expect(after.head!.toAct).toBe(s0.toAct);
    expect(sA.state()).toEqual(s0.state);
    expect(sB.state()).toEqual(s0.state);
    expect(sA.digestLog()).toEqual([s0.digest]);
    expect(sA.picks()).toEqual({ mine: 'cavern_of_the_see', theirs: 'smoldering_volcano' });
    expect(sA.seq()).toBe(0);
  }, 60_000);

  it('simultaneous picks: both picks land alone, then exactly one start marker, and both agree on S0', async () => {
    const mid = await pair(alice, bob);
    const sA = session(alice, mid);
    const sB = session(bob, mid);
    await Promise.all([sA.start(), sB.start()]);
    await until('both picking', () => sA.phase === 'picking' && sB.phase === 'picking');
    const [pa, pb] = await Promise.all([sA.pick('misty_isle'), sB.pick('cavern_of_the_see')]);
    expect(pa).toEqual({ ok: true });
    expect(pb).toEqual({ ok: true });
    await until('both playing', () => sA.phase === 'playing' && sB.phase === 'playing');
    await inSync(sA, sB);
    const m = await readMatch(mid);
    expect(m.head!.seq).toBe(0);
    expect([alice.uid, bob.uid]).toContain(m.head!.by);
    expect(sA.state()).toEqual(sB.state());
    expect(sA.digestLog()).toEqual([m.head!.h]);
    expect(sA.finding).toBeNull();
    expect(sB.finding).toBeNull();
  }, 60_000);

  it('plays legal moves from both sides, applying every entry from the log, and ends with a concede: claim, ok, final', async () => {
    // The secrets deal the cards. About one deal in fifty ends the game within 30 moves: then another one.
    let match = await startMatch();
    while (await play(match.sA, match.sB, 40, { seed: 4 }) <= 30) match = await startMatch();
    const { mid, sA, sB, updatesA, updatesB } = match;
    const n = await inSync(sA, sB);
    expect(sA.state()).toEqual(sB.state());
    expect(sA.digestLog()).toEqual(sB.digestLog());
    expect(sA.digestLog()).toHaveLength(n + 1);

    // The log in the database: one entry per seq, each with the head's server time.
    const m = await readMatch(mid);
    expect(Object.keys(m.actions!).sort()).toEqual(Array.from({ length: n }, (_, i) => actionKey(i + 1)));
    expect(m.head!.at).toBe(m.actions![actionKey(n)].at);
    expect(m.head!.h).toBe(sA.digestLog()[n]);
    // Neither page was sent a head since the start marker: each worked them all out.
    expect([sA.head(), sB.head()]).toEqual([m.head, m.head]);

    // Each seq was notified once, in order, on both sides (S0 and the genesis came as snapshots).
    for (const ups of [updatesA, updatesB]) {
      expect(ups.filter((u) => u.move).map((u) => u.move!.seq)).toEqual(Array.from({ length: n }, (_, i) => i + 1));
    }
    // Every move was replayed with its server time.
    const lastUpdate = updatesB[updatesB.length - 1];
    expect(lastUpdate.move!.at).toBe(m.actions![actionKey(n)].at);

    // The player who is not to act concedes (any time).
    const waiting = toActOf(sA.state()!) === alice.uid ? sB : sA;
    const winner = waiting === sA ? bob.uid : alice.uid;
    const r = await waiting.concede();
    expect(r.ok).toBe(true);
    await until('both final', () => [sA.outcome, sB.outcome], (os) => os.every((o) => o.kind === 'final'));
    expect(sA.outcome).toEqual({ kind: 'final', w: winner, why: 'concede' });
    expect(sB.outcome).toEqual({ kind: 'final', w: winner, why: 'concede' });
    expect(sA.phase).toBe('ended');

    const done = await readMatch(mid);
    expect(done.result!.claim).toMatchObject({ w: winner, why: 'concede', by: waiting.viewerUid, seq: n + 1, h: done.head!.h });
    expect(done.head!.toAct).toBe('');
    // The claimer's opponent confirmed automatically; the claimer did not.
    expect(Object.keys(done.result!.ok ?? {})).toEqual([winner]);
    // Locks cleared, secrets forgotten, lobby status back, holds released.
    await cleanedUp(mid);
    expect(await sA.submit({ t: 'endTurn' })).toMatchObject({ ok: false, code: 'not-playing' });
  }, 120_000);

  it('a fresh client replays the log to the same state and digest, and a restarted session resumes a finished match', async () => {
    const { mid, sA, sB } = await startMatch(['nest_of_swarm', 'misty_isle']);
    await play(sA, sB, 25, { seed: 8 });
    const n = await inSync(sA, sB);
    const r0 = await (toActOf(sA.state()!) === alice.uid ? sB : sA).concede();
    expect(r0.ok).toBe(true);
    await until('final', () => sA.outcome.kind === 'final' && sB.outcome.kind === 'final');

    // A third reader with the owner's view: seed from the reveals, S0, replay.
    const m = await readMatch(mid);
    const seed = await deriveSeed(m.setup!.r![m.meta.a].s, m.setup!.r![m.meta.b].s, mid);
    const s0 = buildStartState({ mid, meta: m.meta, seed, picks: m.setup!.anc!, limits });
    if (!s0.ok) throw new Error(s0.reason);
    const r = replay(s0.state, m.actions, { limits, head: m.head, claim: m.result!.claim });
    expect(r.finding).toBeNull();
    expect(r.seq).toBe(n + 1);
    expect(r.state).toEqual(sA.state());
    expect(r.state).toEqual(sB.state());
    expect(r.digests).toEqual(sA.digestLog());

    // A reload: a new session for alice on the same client and storage.
    await sA.dispose();
    const again = session(alice, mid);
    const seen = record(again);
    await again.start();
    await until('resumed', () => again.seq() === n + 1 && again.outcome.kind === 'final');
    expect(again.state()).toEqual(r.state);
    expect(again.digestLog()).toEqual(r.digests);
    expect(again.phase).toBe('ended');
    // The resume is one snapshot, not n moves.
    expect(seen.filter((u) => u.move !== null)).toHaveLength(0);
    expect(seen[seen.length - 1].state).toEqual(r.state);
  }, 120_000);

  it('both clients racing for the same seq: exactly one write wins and both stay in sync', async () => {
    const { mid, sA, sB } = await startMatch();
    await play(sA, sB, 6, { seed: 21 });
    const n = await inSync(sA, sB);
    const { actor, action } = nextMove(sA);
    const mover = actor === alice.uid ? sA : sB;
    const other = mover === sA ? sB : sA;
    // The pending player's move and the other player's concede, both for seq n + 1, at once.
    const [rm, rc] = await Promise.all([mover.submit(action), other.concede()]);
    expect([rm.ok, rc.ok].filter(Boolean)).toHaveLength(1);
    const loserCode = rm.ok ? (rc as { code: string }).code : (rm as { code: string }).code;
    expect(loserCode).toBe('refused');
    const m = await readMatch(mid);
    expect(m.head!.seq).toBe(n + 1);
    expect(actionOf(m.actions![actionKey(n + 1)]).t).toBe(rm.ok ? action.t : 'concede');
    expect(m.actions![actionKey(n + 2)]).toBeUndefined();
    await inSync(sA, sB);
    expect(sA.state()).toEqual(sB.state());
    expect(sA.digestLog()).toEqual(sB.digestLog());
    expect(sA.finding).toBeNull();
    expect(sB.finding).toBeNull();
    if (rm.ok) {
      // The game went on: it still finishes cleanly.
      expect((await sA.concede()).ok).toBe(true);
    }
    await until('final', () => sA.outcome.kind === 'final' && sB.outcome.kind === 'final');
    // A refused concede showed its claim locally for a moment: no cleanup ran on it.
    await cleanedUp(mid);
  }, 120_000);

  it('a cheating client that writes an illegal move: the honest client disputes, saves a debug log and ends as no contest', async () => {
    const { mid, sA, sB } = await startMatch();
    await play(sA, sB, 30, { seed: 5, stop: (s) => toActOf(s) === bob.uid && s.seq > 8 });
    const n = await inSync(sA, sB);
    expect(toActOf(sA.state()!)).toBe(bob.uid);
    await sB.dispose(); // bob runs a modified client from here
    const db = bob.client.sdk.database;
    const forged = moveUpdate({
      mid, seq: n + 1, by: bob.uid, a: encodeAction({ t: 'playCard', cardId: 'c999' }),
      h: 'deadbeefdeadbeef', toAct: alice.uid,
    }, db.serverTimestamp(), await headNow(mid));
    await db.update(db.ref(bob.client.db), forged); // the rules allow it: bob is to act
    await until('alice disputes', () => sA.outcome.kind === 'nocontest');
    expect(sA.finding).toMatchObject({ seq: n + 1, why: 'illegal' });
    expect(sA.phase).toBe('ended');
    expect(sA.seq()).toBe(n);
    const m = await readMatch(mid);
    expect(m.result!.dispute![alice.uid]).toMatchObject({ seq: n + 1, why: 'illegal' });
    const log = JSON.parse(alice.store.getItem(DEBUG_STORAGE_PREFIX + mid)!);
    expect(log).toMatchObject({ v: PROTOCOL_VERSION, mid, me: alice.uid, why: 'illegal', seq: n + 1 });
    expect(log.digests).toHaveLength(n + 1);
    expect(Object.keys(log.actions)).toContain(actionKey(n + 1));
    expect(alice.warnings.some((w) => w.includes('[scape] no contest'))).toBe(true);
    // The dispute froze the log: nothing more can be written.
    const again = moveUpdate({ mid, seq: n + 2, by: bob.uid, a: '{"t":"concede"}', h: 'abc', toAct: '', claim: { w: alice.uid, why: 'concede' } }, db.serverTimestamp(), await headNow(mid));
    await expect(db.update(db.ref(bob.client.db), again)).rejects.toThrow(/permission/i);
    await until('alice lock cleared', () => null, () => true);
    expect(await rest(`active/${alice.uid}`)).toBeNull();
  }, 120_000);

  it('a cheating client that writes a legal move with a wrong digest: the honest client disputes (digest)', async () => {
    const { mid, sA, sB } = await startMatch();
    await play(sA, sB, 30, { seed: 6, stop: (s) => toActOf(s) === bob.uid && s.seq > 6 });
    const n = await inSync(sA, sB);
    await sB.dispose();
    const { action } = nextMove(sA, 3);
    const prepared = prepareMove(sA.state()!, bob.uid, action, { mid, seq: n + 1, now: bob.now() });
    if (!prepared.ok) throw new Error(prepared.reason);
    const db = bob.client.sdk.database;
    await db.update(db.ref(bob.client.db), moveUpdate({ ...prepared.write, h: '0000000000000000' }, db.serverTimestamp(), await headNow(mid)));
    await until('alice disputes', () => sA.outcome.kind === 'nocontest');
    expect(sA.finding).toMatchObject({ seq: n + 1, why: 'digest' });
    expect((await readMatch(mid)).result!.dispute![alice.uid]).toMatchObject({ why: 'digest' });
  }, 120_000);

  it('a false win claim riding on a legal move: the claimer\'s opponent disputes instead of confirming', async () => {
    const { mid, sA, sB } = await startMatch();
    await play(sA, sB, 30, { seed: 9, stop: (s) => toActOf(s) === bob.uid && s.seq > 6 });
    const n = await inSync(sA, sB);
    await sB.dispose();
    const { action } = nextMove(sA, 5);
    const prepared = prepareMove(sA.state()!, bob.uid, action, { mid, seq: n + 1, now: bob.now() });
    if (!prepared.ok) throw new Error(prepared.reason);
    expect(prepared.next.winner).toBeFalsy();
    const db = bob.client.sdk.database;
    // A true digest, but toAct '' and a game claim naming bob: the rules cannot tell.
    await db.update(db.ref(bob.client.db), moveUpdate({ ...prepared.write, toAct: '', claim: { w: bob.uid, why: 'game' } }, db.serverTimestamp(), await headNow(mid)));
    await until('alice disputes', () => sA.outcome.kind === 'nocontest');
    expect(['toAct', 'claim']).toContain(sA.finding!.why);
    const m = await readMatch(mid);
    expect(m.result!.ok).toBeUndefined();
    expect(m.result!.dispute![alice.uid].seq).toBe(n + 1);
  }, 120_000);

  /**
   * A move of bob's that makes alice the pending player and leaves him three cards: for threeForOne(), out of turn. Not one
   * after which she owes a choice, a new Ancient for instance: until then no other move is one, not for a modified client either.
   */
  const handsOver = (s: GameState) => legalActions(s, bob.uid, bob.now()).find((l) => toActOf(l.next) === alice.uid && !owedChoice(l.next) && threeForOne(l.next, bob.uid));

  it('a cheater who lies in head.toAct while the opponent is away: the returning client finds the out-of-turn entry (toAct)', async () => {
    const { mid, sA, sB, n, state } = await untilBobHandsOver();
    // alice goes away (a reload); bob runs a modified client from here.
    await sA.dispose();
    await sB.dispose();
    const db = bob.client.sdk.database;
    for (const write of await hiddenLie(mid, state, n)) await db.update(db.ref(bob.client.db), write);
    expect((await readMatch(mid)).head).toMatchObject({ seq: n + 2, toAct: alice.uid });
    // alice comes back: the resume replays the log and checks every entry's writer.
    const again = session(alice, mid);
    await again.start();
    await until('alice disputes', () => again.outcome.kind === 'nocontest');
    expect(again.finding).toMatchObject({ seq: n + 2, why: 'toAct' });
    expect(again.seq()).toBe(n + 1);
    expect((await readMatch(mid)).result!.dispute![alice.uid]).toMatchObject({ seq: n + 2, why: 'toAct' });
  }, 120_000);

  it('the same lie, then a claim of the away player\'s timeout as soon as their clock is over, without the grace: found on return (toAct)', async () => {
    const { mid, sA, sB, n, state } = await untilBobHandsOver();
    await sA.dispose();
    await sB.dispose();
    const db = bob.client.sdk.database;
    const now = bob.now();
    const p = prepareMove(state, bob.uid, handsOver(state)!.action, { mid, seq: n + 1, now });
    if (!p.ok) throw new Error(p.reason);
    await db.update(db.ref(bob.client.db), moveUpdate({ ...p.write, toAct: bob.uid }, db.serverTimestamp(), await headNow(mid)));
    // Wait out alice's clock, which runs from the server's time of that move, and no more.
    const due = (await readMatch(mid)).head!.at + p.next.deadline!.at - now;
    await until('her clock is over', () => bob.now() >= due + DEADLINE_MARGIN_MS, Boolean, 10_000);
    const claim = prepareMove(p.next, bob.uid, { t: 'claimTimeout' }, { mid, seq: n + 2, now: bob.now() });
    if (!claim.ok) throw new Error(claim.reason);
    // Under the lying head the rules take it as bob's claim of his own (rule 1), so they ask for no grace.
    await db.update(db.ref(bob.client.db), moveUpdate(claim.write, db.serverTimestamp(), await headNow(mid)));
    const late = (await readMatch(mid)).actions![actionKey(n + 2)].at - due;
    expect(late).toBeGreaterThanOrEqual(0);
    expect(late).toBeLessThan(limits.turnGraceMs);
    const again = session(alice, mid);
    await again.start();
    await until('alice disputes', () => again.outcome.kind === 'nocontest');
    expect(again.finding).toMatchObject({ seq: n + 2, why: 'toAct' });
    expect(again.finding!.detail).toMatch(/claimTimeout/);
  }, 120_000);

  it('a claim of the other player\'s timeout as soon as the rules take one, a grace after the last move, while their clock still runs: disputed (toAct)', async () => {
    const { mid, sA, sB, n, state } = await untilBobHandsOver();
    expect(await sB.submit(handsOver(state)!.action)).toMatchObject({ ok: true, seq: n + 1 });
    await inSync(sA, sB);
    const { deadline } = sA.state()!;
    await sB.dispose();
    // bob's modified client writes what the timeout will do when it is due.
    const claim = prepareMove(sA.state()!, bob.uid, { t: 'claimTimeout' }, { mid, seq: n + 2, now: deadline!.at });
    if (!claim.ok) throw new Error(claim.reason);
    const { meta, head } = await headNow(mid);
    await until('the grace after his move', () => bob.now() > sA.head()!.at + limits.turnGraceMs + DEADLINE_MARGIN_MS);
    const db = bob.client.sdk.database;
    await db.update(db.ref(bob.client.db), moveUpdate(claim.write, db.serverTimestamp(), { meta, head }));
    // The rules don't know a turn clock: they took it. The log's times tell alice's client.
    expect((await readMatch(mid)).actions![actionKey(n + 2)].at).toBeLessThan(deadline!.at);
    await until('alice disputes', () => sA.outcome.kind === 'nocontest');
    expect(sA.finding).toMatchObject({ seq: n + 2, why: 'toAct' });
    expect(sA.finding!.detail).toMatch(/claimTimeout/);
    expect(sA.seq()).toBe(n + 1);
    expect((await readMatch(mid)).result!.dispute![alice.uid]).toMatchObject({ seq: n + 2, why: 'toAct' });
  }, 120_000);

  // Protocol review P1, the other ways back: the same lie while alice's socket is
  // down (her session stays), and against a connected alice; then the start
  // marker's version of it.

  /**
   * startMatch, then honest play until bob is to act (past seq 8) with a move that hands the turn to
   * alice. About one deal in eighty doesn't come to that within 30 moves: then another one.
   */
  async function untilBobHandsOver() {
    const there = (s: GameState) => toActOf(s) === bob.uid && s.seq > 8 && !!handsOver(s);
    for (;;) {
      const m = await startMatch();
      await play(m.sA, m.sB, 30, { seed: 5, stop: there });
      const n = await inSync(m.sA, m.sB);
      const state = m.sA.state()!;
      if (there(state)) return { ...m, n, state };
    }
  }

  /**
   * bob's modified client at seq n, bob to act: move n + 1 is legal and makes
   * alice the pending player, but its head still names bob; move n + 2 is out of
   * turn, which the rules take under that head (the online reducer refuses it, so
   * the client computes it offline), and its head tells the truth again. The two
   * updates, in order.
   */
  async function hiddenLie(mid: string, state: GameState, n: number): Promise<Array<Record<string, unknown>>> {
    const db = bob.client.sdk.database;
    const { meta, head } = await headNow(mid);
    const p = prepareMove(state, bob.uid, handsOver(state)!.action, { mid, seq: n + 1, now: bob.now() });
    if (!p.ok) throw new Error(p.reason);
    const oot = threeForOne(p.next, bob.uid)!;
    const forged = applyAction(p.next, bob.uid, oot, { now: bob.now(), online: false });
    if (!forged.ok) throw new Error(forged.reason);
    // The lie keeps the turn, so its head keeps the stored times and the second move can follow it unread.
    const lie = moveUpdate({ ...p.write, toAct: bob.uid }, db.serverTimestamp(), { meta, head });
    const move = moveUpdate({
      mid, seq: n + 2, by: bob.uid, a: encodeAction(oot), h: stateDigest(forged.state), toAct: toActOf(forged.state),
    }, db.serverTimestamp(), { meta, head: lie[headPath(mid)] as MatchHead });
    return [lie, move];
  }

  it('the same lie written while the honest client\'s connection is down: on reconnect its session finds the out-of-turn entry (toAct)', async () => {
    const { mid, sA, sB, n, state } = await untilBobHandsOver();
    const adb = alice.client.sdk.database;
    // Every head alice's SDK delivers, beside the session's own listener.
    const heads: number[] = [];
    const offHeads = adb.onValue(adb.ref(alice.client.db, headPath(mid)), (snap) => {
      const h = snap.val() as { seq?: unknown } | null;
      if (typeof h?.seq === 'number') heads.push(h.seq);
    });
    // alice's socket drops; her session stays. bob runs a modified client from here.
    adb.goOffline(alice.client.db);
    await until('alice offline', () => !sA.isConnected);
    await sB.dispose();
    const db = bob.client.sdk.database;
    for (const write of await hiddenLie(mid, state, n)) await db.update(db.ref(bob.client.db), write);
    expect((await readMatch(mid)).head).toMatchObject({ seq: n + 2, toAct: alice.uid });
    adb.goOnline(alice.client.db);
    await until('alice disputes', () => sA.outcome.kind === 'nocontest');
    offHeads();
    // The lying head (n + 1) never reached alice: only the entry's own check can find the move.
    expect(heads).not.toContain(n + 1);
    expect(sA.finding).toMatchObject({ seq: n + 2, why: 'toAct' });
    expect(sA.seq()).toBe(n + 1);
    expect((await readMatch(mid)).result!.dispute![alice.uid]).toMatchObject({ seq: n + 2, why: 'toAct' });
  }, 120_000);

  it('the same lie pipelined with the out-of-turn move to a connected client: found at the lying head or at the move (toAct), never applied', async () => {
    const { mid, sA, sB, n, state } = await untilBobHandsOver();
    await sB.dispose();
    const db = bob.client.sdk.database;
    // Both updates leave before the first is acknowledged.
    const lies = await hiddenLie(mid, state, n);
    const settled = await Promise.allSettled(lies.map((w) => db.update(db.ref(bob.client.db), w)));
    expect(settled[0].status).toBe('fulfilled');
    await until('alice disputes', () => sA.outcome.kind === 'nocontest');
    const f = sA.finding!;
    expect(f.why).toBe('toAct');
    expect([n + 1, n + 2]).toContain(f.seq);
    expect(sA.seq()).toBe(n + 1);
    expect((await readMatch(mid)).result!.dispute![alice.uid]).toMatchObject({ seq: f.seq, why: 'toAct' });
  }, 120_000);

  // With nothing written after the lie no page can see it: the one who goes by the log has their next write refused,
  // which reads the stored head. The answer waits for that, and says what it showed.
  const NO_CONTEST = { ok: false, code: 'not-playing', reason: expect.stringContaining('no contest') };
  for (const next of ['her next move', 'the claim of her own timeout'] as const) {
    it(`the same lie to a connected client, and then silence: ${next} is refused, and the stored head shows why (toAct)`, async () => {
      const { mid, sA, sB, n, state } = await untilBobHandsOver();
      await sB.dispose();
      const db = bob.client.sdk.database;
      const [lie] = await hiddenLie(mid, state, n);
      await db.update(db.ref(bob.client.db), lie);
      await until('alice has the move', () => sA.seq() === n + 1);
      expect(sA.head()).toMatchObject({ seq: n + 1, toAct: alice.uid });
      expect(sA.finding).toBeNull();
      let { action } = nextMove(sA);
      if (next === 'the claim of her own timeout') {
        const due = sA.state()!.deadline!.at + DEADLINE_MARGIN_MS;
        await until('her time is up', () => alice.now() > due, Boolean, 10_000);
        action = { t: 'claimTimeout' };
      }
      expect(await sA.submit(action)).toMatchObject(NO_CONTEST);
      await until('alice disputes', () => sA.outcome.kind === 'nocontest');
      expect(sA.finding).toMatchObject({ seq: n + 1, why: 'toAct' });
      expect(sA.seq()).toBe(n + 1);
      expect((await readMatch(mid)).result!.dispute![alice.uid]).toMatchObject({ seq: n + 1, why: 'toAct' });
    }, 120_000);
  }

  // A false toAct that is taken back. The log is right in every entry, and the last head names the right player. But
  // the rules count the time by the stored heads, so what bob took meanwhile went onto alice's game clock: with a grace
  // in between, again and again, he would win on time. Her page has the times of the log, and compares.
  for (const next of ['her next move is refused', 'she comes back'] as const) {
    it(`a false toAct that is taken back a grace later: his time is on her game clock, and that is found when ${next} (toAct)`, async () => {
      /** A move of bob's after which he is still to act, and his timeout then hands the turn to alice. */
      const trick = (s: GameState): GameAction | null => legalActions(s, bob.uid, bob.now()).find(({ next: after }) => {
        if (toActOf(after) !== bob.uid) return false;
        const passed = applyAction(after, bob.uid, { t: 'claimTimeout' }, { now: bob.now(), online: true });
        return passed.ok && toActOf(passed.state) === alice.uid;
      })?.action ?? null;
      const there = (s: GameState) => toActOf(s) === bob.uid && s.seq > 6 && !!trick(s);
      let m = await startMatch();
      for (await play(m.sA, m.sB, 30, { seed: 5, stop: there }); !there(m.sA.state()!); await play(m.sA, m.sB, 30, { seed: 5, stop: there })) m = await startMatch();
      const { mid, sA, sB } = m;
      const n = await inSync(sA, sB);
      await sB.dispose();
      const db = bob.client.sdk.database;
      const write = async (action: GameAction, toAct?: string): Promise<void> => {
        const p = prepareMove(sA.state()!, bob.uid, action, { mid, seq: sA.seq() + 1, now: bob.now() });
        if (!p.ok) throw new Error(p.reason);
        await db.update(db.ref(bob.client.db), moveUpdate({ ...p.write, ...(toAct && { toAct }) }, db.serverTimestamp(), await headNow(mid)));
        await until('alice has it', () => sA.seq() === p.write.seq || sA.finding !== null);
      };
      await write(trick(sA.state()!)!, alice.uid);
      expect(sA.head()).toMatchObject({ seq: n + 1, toAct: bob.uid });
      await sleep(limits.turnGraceMs + 100);
      await write({ t: 'claimTimeout' });
      expect([sA.seq(), sA.finding]).toEqual([n + 2, null]);
      const [own, { head }] = [sA.head()!, await readMatch(mid)];
      expect([own.toAct, head!.toAct]).toEqual([alice.uid, alice.uid]);
      expect(own.ws - head!.ws).toBeGreaterThan(limits.turnGraceMs); // by the stored head she has been asked for so much longer
      let hers = sA;
      if (next === 'she comes back') {
        await sA.dispose();
        hers = session(alice, mid);
        await hers.start();
      } else expect(await sA.submit(nextMove(sA).action)).toMatchObject(NO_CONTEST);
      await until('alice disputes', () => hers.outcome.kind === 'nocontest');
      expect(hers.finding).toMatchObject({ seq: n + 2, why: 'toAct' });
      expect(hers.finding!.detail).toContain(`ws ${head!.ws}, expected ${own.ws}`);
      expect((await readMatch(mid)).result!.dispute![alice.uid]).toMatchObject({ seq: n + 2, why: 'toAct' });
    }, 120_000);
  }

  it('a move that ends the game, written without its claim: the stored head is read when none comes (toAct)', async () => {
    const { mid, sA, sB } = await startMatch();
    const db = bob.client.sdk.database;
    // alice stays away from the board, and bob claims each of her timeouts. The one that ends the game comes from his modified client.
    for (let i = 0; ; i++) {
      if (i > 40) throw new Error('alice never timed out often enough');
      await inSync(sA, sB);
      const state = sB.state()!;
      if (toActOf(state) === bob.uid) {
        expect((await sB.submit(nextMove(sB, i).action)).ok).toBe(true);
        continue;
      }
      const due = state.deadline!.at + limits.turnGraceMs + DEADLINE_MARGIN_MS;
      await until('the claim is due', () => bob.now() > due, Boolean, 10_000);
      const n = sB.seq();
      const p = prepareMove(state, bob.uid, { t: 'claimTimeout' }, { mid, seq: n + 1, now: bob.now() });
      if (!p.ok) throw new Error(p.reason);
      const { claim, ...write } = p.write;
      if (!claim) {
        expect((await sB.submit({ t: 'claimTimeout' })).ok).toBe(true);
        continue;
      }
      await sB.dispose();
      await db.update(db.ref(bob.client.db), moveUpdate({ ...write, toAct: alice.uid }, db.serverTimestamp(), await headNow(mid)));
      await until('alice has the last move', () => sA.seq() === n + 1);
      expect(sA.state()!.winner).toBe(bob.uid);
      expect(sA.finding).toBeNull();
      await until('alice disputes', () => sA.outcome.kind === 'nocontest', Boolean, CATCH_UP_AFTER_MS + 5_000);
      expect(sA.finding).toMatchObject({ seq: n + 1, why: 'toAct' });
      expect((await readMatch(mid)).result!.dispute![alice.uid]).toMatchObject({ seq: n + 1, why: 'toAct' });
      return;
    }
  }, 120_000);

  // The start marker's version: bob picks second, writes a marker naming himself
  // where S0 names alice, then moves out of turn at seq 1. split: his pick, then
  // the marker and the move pipelined to a connected alice; merged: the marker
  // rides on the pick, as an honest second picker writes it, then the move, once
  // he has read the time that the marker got; reload: the same while alice is
  // away, so she never sees head seq 0, and only move 1's own check against S0
  // can find it.
  for (const variant of ['split', 'merged', 'reload'] as const) {
    it(`a lying start marker (${variant}): the second picker names himself where S0 names the first, then moves out of turn; found, move 1 never applied`, async () => {
      const db = bob.client.sdk.database;
      const ts = () => db.serverTimestamp();
      for (let attempt = 1; ; attempt++) {
        // Who S0 names depends on the deal, which depends on alice's random secret.
        if (attempt > 12) throw new Error('S0 named bob first in 12 deals');
        const mid = await pair(alice, bob);
        const sA = session(alice, mid);
        const sB = session(bob, mid);
        await Promise.all([sA.start(), sB.start()]);
        await until('both picking', () => [sA.phase, sB.phase], (ps) => ps.every((p) => p === 'picking'));
        await sB.dispose(); // bob runs a modified client from here
        expect(await sA.pick('misty_isle')).toEqual({ ok: true });
        const m = await readMatch(mid);
        const seed = await deriveSeed(m.setup!.r![m.meta.a].s, m.setup!.r![m.meta.b].s, mid);
        const s0 = buildStartState({
          mid, meta: m.meta, seed, limits,
          picks: { [alice.uid]: m.setup!.anc![alice.uid], [bob.uid]: { d: 'nest_of_swarm', at: bob.now() } },
        });
        if (!s0.ok) throw new Error(s0.reason);
        if (s0.toAct === bob.uid) {
          await sA.dispose(); // nothing to lie about: deal again
          continue;
        }
        const oot = threeForOne(s0.state, bob.uid)!;
        const forged = applyAction(s0.state, bob.uid, oot, { now: bob.now(), online: false });
        if (!forged.ok) throw new Error(forged.reason);
        const pick = pickUpdate(mid, bob.uid, 'nest_of_swarm', ts());
        const outOfTurn: MoveWrite = { mid, seq: 1, by: bob.uid, a: encodeAction(oot), h: stateDigest(forged.state), toAct: toActOf(forged.state) };
        const write = (u: Record<string, unknown>) => db.update(db.ref(bob.client.db), u);
        if (variant === 'reload') await sA.dispose();
        // The rules take the lying marker: they never check it against S0. The move is refused if alice disputes first.
        if (variant === 'split') {
          await write(pick);
          const picked = (await readMatch(mid)).setup!.anc![bob.uid].at;
          const marker = startUpdate(mid, bob.uid, bob.uid, s0.digest, ts(), picked);
          const move = moveUpdate(outOfTurn, ts(), { meta: m.meta, head: marker[headPath(mid)] as MatchHead });
          const settled = await Promise.allSettled([marker, move].map(write));
          expect(settled[0].status).toBe('fulfilled');
        } else {
          await write({ ...pick, ...startUpdate(mid, bob.uid, bob.uid, s0.digest, ts()) });
          await write(moveUpdate(outOfTurn, ts(), await headNow(mid))).catch(() => {});
        }
        let viewer = sA;
        if (variant === 'reload') {
          expect((await readMatch(mid)).head).toMatchObject({ seq: 1, toAct: alice.uid });
          viewer = session(alice, mid);
          await viewer.start();
        }
        await until('alice disputes', () => viewer.outcome.kind === 'nocontest');
        const f = viewer.finding!;
        if (variant === 'reload') expect(f).toMatchObject({ seq: 1, why: 'toAct' });
        else expect([{ seq: 0, why: 'start' }, { seq: 1, why: 'toAct' }]).toContainEqual({ seq: f.seq, why: f.why });
        if (f.why === 'start') expect(f.detail).toMatch(/toAct/);
        expect(viewer.seq()).toBeLessThan(1);
        expect((await readMatch(mid)).result!.dispute![alice.uid]).toMatchObject({ seq: f.seq, why: f.why });
        return;
      }
    }, 120_000);
  }

  it('a reveal that does not match its commit is disputed (reveal); a wrong start marker is disputed (start)', async () => {
    // Bob commits to one secret and reveals another.
    let mid = await pair(alice, bob);
    let sA = session(alice, mid);
    await sA.start();
    const db = bob.client.sdk.database;
    await db.set(db.ref(bob.client.db, commitPath(mid, bob.uid)), { h: sha256Hex(hex64('one')), at: db.serverTimestamp() });
    await until('alice revealed', () => !!sA.setup().r?.[alice.uid]);
    await db.set(db.ref(bob.client.db, revealPath(mid, bob.uid)), { s: hex64('two'), at: db.serverTimestamp() });
    await until('alice disputes the reveal', () => sA.outcome.kind === 'nocontest');
    expect(sA.finding).toMatchObject({ seq: 0, why: 'reveal' });

    // Bob plays the handshake honestly by hand, then writes a start marker with the wrong digest.
    mid = await pair(alice, bob);
    sA = session(alice, mid);
    await sA.start();
    const secret = hex64(`bob ${mid}`);
    await db.set(db.ref(bob.client.db, commitPath(mid, bob.uid)), { h: sha256Hex(secret), at: db.serverTimestamp() });
    await until('alice revealed', () => !!sA.setup().r?.[alice.uid]);
    await db.set(db.ref(bob.client.db, revealPath(mid, bob.uid)), { s: secret, at: db.serverTimestamp() });
    await until('alice picking', () => sA.phase === 'picking');
    expect(await sA.pick('misty_isle')).toEqual({ ok: true });
    const m = await readMatch(mid);
    const seed = await deriveSeed(m.setup!.r![m.meta.a].s, m.setup!.r![m.meta.b].s, mid);
    const s0 = buildStartState({
      mid, meta: m.meta, seed, limits,
      picks: { [alice.uid]: m.setup!.anc![alice.uid], [bob.uid]: { d: 'misty_isle', at: bob.now() } },
    });
    if (!s0.ok) throw new Error(s0.reason);
    await db.update(db.ref(bob.client.db), {
      ...pickUpdate(mid, bob.uid, 'misty_isle', db.serverTimestamp()),
      ...startUpdate(mid, bob.uid, s0.toAct, 'ffffffffffffffff', db.serverTimestamp()),
    });
    await until('alice disputes the start marker', () => sA.outcome.kind === 'nocontest');
    expect(sA.finding).toMatchObject({ seq: 0, why: 'start' });
  }, 120_000);

  it('setup deadlines: noshow void, noreveal claim (final at once), noancient void', async () => {
    // noshow: bob never commits.
    let mid = await pair(alice, bob);
    let sA = session(alice, mid);
    await sA.start();
    await until('noshow void', () => sA.outcome.kind === 'nocontest', Boolean, 15_000);
    expect(sA.outcome).toEqual({ kind: 'nocontest', why: 'noshow' });
    // Ended before it started: no state will come.
    expect(sA.rebuilding).toBe(false);
    expect(await OnlineMatchController.whenReady(sA, NO_CLAIMS)).toBeNull();
    let m = await readMatch(mid);
    expect(m.result!.void).toMatchObject({ why: 'noshow', by: alice.uid });
    expect(m.result!.void!.at - m.meta.at).toBeGreaterThanOrEqual(TEST_LIMITS.noShowMs);

    // noreveal: bob commits and never reveals; alice wins.
    mid = await pair(alice, bob);
    sA = session(alice, mid);
    await sA.start();
    const db = bob.client.sdk.database;
    await db.set(db.ref(bob.client.db, commitPath(mid, bob.uid)), { h: sha256Hex(hex64('kept')), at: db.serverTimestamp() });
    await until('noreveal claim', () => sA.outcome.kind === 'final', Boolean, 15_000);
    expect(sA.outcome).toEqual({ kind: 'final', w: alice.uid, why: 'noreveal' });
    expect(await OnlineMatchController.whenReady(sA, NO_CLAIMS)).toBeNull();
    m = await readMatch(mid);
    expect(m.result!.claim).toMatchObject({ w: alice.uid, why: 'noreveal', by: alice.uid });
    expect(m.result!.claim!.seq).toBeUndefined();
    expect(await rest(`active/${alice.uid}`)).toBeNull();

    // noancient: both sessions reach the picks; bob never picks.
    mid = await pair(alice, bob);
    sA = session(alice, mid);
    const sB = session(bob, mid);
    await Promise.all([sA.start(), sB.start()]);
    await until('both picking', () => sA.phase === 'picking' && sB.phase === 'picking');
    expect(await sA.pick('field_of_imagination')).toEqual({ ok: true });
    await until('noancient void', () => sA.outcome.kind === 'nocontest' && sB.outcome.kind === 'nocontest', Boolean, 15_000);
    expect(sB.outcome).toEqual({ kind: 'nocontest', why: 'noancient' });
    expect(await sB.pick('misty_isle')).toMatchObject({ ok: false });
    expect(sB.phase).toBe('ended');
  }, 120_000);

  it('a match that began under another version: whoever comes back first ends it (version), the other one reads that, and both are free for a new one', async () => {
    for (const stage of ['in play', 'before the picks'] as const) {
      let mid: string;
      if (stage === 'in play') {
        const m = await startMatch();
        mid = m.mid;
        await play(m.sA, m.sB, 4, { seed: 3 });
        await Promise.all([m.sA.dispose(), m.sB.dispose()]);
        // Its heads had no pw, ta and tb in version 8.
        await rest('', 'PATCH', { [`matches/${mid}/meta/v`]: 8, ...Object.fromEntries(['pw', 'ta', 'tb'].map((f) => [`matches/${mid}/head/${f}`, null])) });
      } else {
        mid = await pair(alice, bob);
        await rest(`matches/${mid}/meta/v`, 'PUT', PROTOCOL_VERSION + 1);
      }
      for (const p of [bob, alice]) {
        const s = session(p, mid);
        const updates = record(s);
        await s.start();
        await until('no contest', () => s.outcome, (o) => o.kind === 'nocontest');
        expect([s.outcome, s.phase, s.finding]).toEqual([{ kind: 'nocontest', why: 'version' }, 'ended', null]);
        expect(updates).toEqual([]); // nothing of it was replayed
      }
      const { result, setup } = await readMatch(mid);
      expect(result).toEqual({ void: { why: 'version', by: bob.uid, at: expect.any(Number) } });
      if (stage === 'before the picks') expect(setup).toBeUndefined();
      await cleanedUp(mid);
    }
    const next = await startMatch();
    expect((await next.sA.concede()).ok).toBe(true);
  }, 120_000);

  it('a match of another version whose heads look like this one\'s: whoever opens it again isn\'t kept waiting for a board', async () => {
    const { mid, sA, sB } = await startMatch();
    await play(sA, sB, 4, { seed: 3 });
    await Promise.all([sA.dispose(), sB.dispose()]);
    await rest(`matches/${mid}/meta/v`, 'PUT', PROTOCOL_VERSION + 1);
    for (const p of [bob, alice]) {
      const s = session(p, mid);
      const ready = OnlineMatchController.whenReady(s, NO_CLAIMS);
      await s.start();
      expect(await Promise.race([ready, sleep(5_000).then(() => 'still waiting')])).toBeNull();
      expect([s.outcome, s.head() !== null, s.rebuilding]).toEqual([{ kind: 'nocontest', why: 'version' }, true, false]);
    }
    await cleanedUp(mid);
  }, 60_000);

  it('a lost secret (missing or mismatched) after the commit: no reveal is possible, so the match is voided as stale, never before', async () => {
    // Both commit by hand, then lose the secret: alice's store has none (another
    // device), bob's holds a different one. Neither can reveal, so no setup
    // deadline applies to either; only stale ends the match, from meta.at +
    // staleMatchMs. Both sessions write it then: one wins, the other settles on it.
    const mid = await pair(alice, bob);
    for (const p of [alice, bob]) {
      const db = p.client.sdk.database;
      await db.set(db.ref(p.client.db, commitPath(mid, p.uid)), { h: sha256Hex(hex64(`lost ${p.label}`)), at: db.serverTimestamp() });
    }
    bob.store.setItem(SECRET_STORAGE_PREFIX + mid, hex64('not the committed secret'));
    const sA = session(alice, mid);
    const sB = session(bob, mid);
    await Promise.all([sA.start(), sB.start()]);
    const staleAt = (await readMatch(mid)).meta.at + TEST_LIMITS.staleMatchMs;
    await until('nearly stale', () => alice.now(), (t) => t >= staleAt - 1_000, 15_000);
    expect([sA.phase, sB.phase]).toEqual(['handshake', 'handshake']);
    expect((await readMatch(mid)).result).toBeUndefined();
    await until('stale void', () => [sA.outcome, sB.outcome], (os) => os.every((o) => o.kind === 'nocontest'), 15_000);
    expect(sA.outcome).toEqual({ kind: 'nocontest', why: 'stale' });
    expect(sB.outcome).toEqual({ kind: 'nocontest', why: 'stale' });
    const m = await readMatch(mid);
    expect(m.result!.void).toMatchObject({ why: 'stale' });
    expect([alice.uid, bob.uid]).toContain(m.result!.void!.by);
    expect(m.result!.void!.at).toBeGreaterThanOrEqual(staleAt);
    expect(m.setup!.r).toBeUndefined();
    await cleanedUp(mid);
  }, 60_000);

  it('a session restarted mid-game (reload) replays the log, keeps playing, and the stale guard refuses old decisions', async () => {
    const { sA, sB } = await startMatch();
    await play(sA, sB, 12, { seed: 13 });
    const n = await inSync(sA, sB);
    await sA.dispose();
    await sleep(50);
    const again = session(alice, sA.mid);
    const seen = record(again);
    await again.start();
    await inSync(again, sB);
    expect(again.seq()).toBe(n);
    expect(again.state()).toEqual(sB.state());
    expect(seen.filter((u) => u.move)).toHaveLength(0);
    // ifSeq: a decision made for an older seq is not written.
    const { actor, action } = nextMove(sB);
    const mover = actor === alice.uid ? again : sB;
    expect(await mover.submit(action, { ifSeq: n - 1 })).toMatchObject({ ok: false, code: 'stale' });
    const ok = await mover.submit(action, { ifSeq: n });
    expect(ok.ok).toBe(true);
    await play(again, sB, 10, { seed: 14 });
    expect(again.digestLog()).toEqual(sB.digestLog());
    // Not your turn: refused locally, nothing written.
    const pending = toActOf(sB.state()!);
    const idle = pending === alice.uid ? sB : again;
    expect(await idle.submit({ t: 'advancePhase' })).toMatchObject({ ok: false });
    expect((await again.concede()).ok).toBe(true);
    await until('final', () => again.outcome.kind === 'final' && sB.outcome.kind === 'final');
  }, 120_000);

  it('match presence: a dropped player goes off, the opponent sees it, a reconnect re-announces and catches up, self-heal rewrites on', async () => {
    const { mid, sA, sB } = await startMatch();
    await play(sA, sB, 20, { seed: 41, stop: (st) => toActOf(st) === alice.uid });
    expect(toActOf(sA.state()!)).toBe(alice.uid);
    expect(sA.opponentPresence()?.on).toBe(true);
    const seen: Array<boolean | undefined> = [true];
    sA.onChange(() => {
      const on = sA.opponentPresence()?.on;
      if (on !== seen.at(-1)) seen.push(on);
    });
    expect(sA.isConnected).toBe(true);

    // Bob's connection drops: his armed onDisconnect sets {on: false, at} (§4.6).
    bob.client.sdk.database.goOffline(bob.client.db);
    await until('alice sees bob off', () => sA.opponentPresence()?.on === false);
    expect(sB.isConnected).toBe(false);
    const offAt = sA.opponentPresence()!.at;
    expect(Math.abs(offAt - alice.now())).toBeLessThan(5_000);

    // Alice keeps moving while she is to act; bob misses those entries.
    let moved = 0;
    while (toActOf(sA.state()!) === alice.uid && moved < 3) {
      const { action } = nextMove(sA, 50 + moved);
      const r = await sA.submit(action);
      if (!r.ok) throw new Error(r.reason);
      moved += 1;
    }
    expect(moved).toBeGreaterThan(0);
    expect(sB.seq()).toBeLessThan(sA.seq());

    // Bob reconnects: on: true again, and the log catches up.
    bob.client.sdk.database.goOnline(bob.client.db);
    await until('bob back on', () => sA.opponentPresence()?.on === true);
    await inSync(sA, sB);
    expect(sB.state()).toEqual(sA.state());
    expect(sB.digestLog()).toEqual(sA.digestLog());
    expect(seen.slice(0, 3)).toEqual([true, false, true]);

    // A late onDisconnect from a dead connection marks bob off while he is connected: he heals it.
    // Wait on what alice observes after the write (bob was shown on before it, too).
    const mark = seen.length;
    await rest(`matches/${mid}/presence/${bob.uid}`, 'PUT', { on: false, at: Date.now() });
    await until('alice sees bob off, then on again', () => {
      const after = seen.slice(mark);
      const off = after.indexOf(false);
      return off >= 0 && after.indexOf(true, off + 1) > off;
    });
    expect(sB.presence()[bob.uid]?.on).toBe(true);
    expect(seen.filter((v) => v === false).length).toBeGreaterThanOrEqual(2);
    expect((await sA.concede()).ok).toBe(true);
    await until('final', () => sA.outcome.kind === 'final' && sB.outcome.kind === 'final');
  }, 120_000);

  it('OnlineMatchController: picks through selectAncient, moves through act() (ifSeq), one notification per seq, attach, noContest once', async () => {
    const mid = await pair(alice, bob);
    // Instrumented clients: no write either app makes may be refused.
    const wA = instrument(alice.client);
    const wB = instrument(bob.client);
    const sA = session(alice, mid, { client: wA.client });
    const sB = session(bob, mid, { client: wB.client });
    await Promise.all([sA.start(), sB.start()]);
    // alice's controller tells when its timeout claims would start and stop; nothing claims one here.
    const attached: Array<{ session: OnlineMatchSession; phase: string; stopped: boolean }> = [];
    const attach = (s: OnlineMatchSession) => {
      const a = { session: s, phase: s.phase, stopped: false };
      attached.push(a);
      return { dispose: () => void (a.stopped = true) };
    };
    const [cA, cB] = await Promise.all([OnlineMatchController.whenReady(sA, { attach }), OnlineMatchController.whenReady(sB, NO_CLAIMS)]);
    if (!cA || !cB) throw new Error('no controller');
    expect(cA.kind).toBe('online');
    expect(cA.viewerUid).toBe(alice.uid);
    expect(cA.state.id).toBe(mid);
    expect(attached).toHaveLength(0);
    const seenA: MatchUpdate[] = [];
    const seenB: MatchUpdate[] = [];
    cA.subscribe((u) => seenA.push(u));
    cB.subscribe((u) => seenB.push(u));
    expect(Math.abs(cA.now() - Date.now())).toBeLessThan(5_000);

    const picked = await cA.act({ t: 'selectAncient', defId: 'misty_isle' });
    expect(picked.ok).toBe(true);
    expect(cA.state.p1State.ancient?.defId ?? cA.state.p2State.ancient?.defId).toBe('misty_isle');
    expect((await cB.act({ t: 'selectAncient', defId: 'nest_of_swarm' })).ok).toBe(true);
    await until('both playing', () => sA.phase === 'playing' && sB.phase === 'playing');
    await inSync(sA, sB);
    expect(cA.state).toEqual(cB.state);
    expect(cA.state.started).toBe(true);
    expect(attached).toEqual([{ session: sA, phase: 'playing', stopped: false }]);

    const rand = seededRandom(31);
    for (let i = 0; i < 8; i++) {
      await inSync(sA, sB);
      const actor = toActOf(cA.state);
      const c = actor === alice.uid ? cA : cB;
      const action = chooseAction(c.state, actor, c.now(), rand, 'rush')!;
      const r = await c.act(action);
      if (!r.ok) throw new Error(r.reason);
      expect(r.state).toBe(c.state); // notified first, then resolved
    }
    await inSync(sA, sB);
    for (const seen of [seenA, seenB]) {
      const moves = seen.filter((u) => u.move);
      expect(moves).toHaveLength(8);
      expect(moves.every((u) => u.state.seq === moves[0].state.seq + moves.indexOf(u))).toBe(true);
    }
    expect(seenB[seenB.length - 1].state).toEqual(cA.state);
    // A double press of a step-advancing move: the second was made for the same state and is dropped.
    {
      let step: { c: OnlineMatchController; action: GameAction } | null = null;
      for (let i = 0; i < 10 && !step; i++) {
        await inSync(sA, sB);
        const actor = toActOf(cA.state);
        const c = actor === alice.uid ? cA : cB;
        const found = legalActions(c.state, actor, c.now()).find((l) => STEP_ACTIONS.has(l.action.t));
        if (found) {
          step = { c, action: found.action };
        } else {
          const r = await c.act(chooseAction(c.state, actor, c.now(), rand, 'rush')!);
          if (!r.ok) throw new Error(r.reason);
        }
      }
      if (!step) throw new Error('no step-advancing move came up');
      const seen = step.c === cA ? seenA : seenB;
      const before = seen.length;
      const [first, second] = await Promise.all([step.c.act(step.action), step.c.act(step.action)]);
      expect(first.ok).toBe(true);
      expect(second).toEqual({ ok: false, reason: MATCH_MOVED_ON });
      expect(seen.length).toBe(before + 1);
      await inSync(sA, sB);
    }
    // Not the viewer's turn: refused, nothing notified.
    const idle = toActOf(cA.state) === alice.uid ? cB : cA;
    const before = (idle === cA ? seenA : seenB).length;
    expect((await idle.act({ t: 'advancePhase' })).ok).toBe(false);
    expect((idle === cA ? seenA : seenB).length).toBe(before);

    // A cheat ends it as no contest: notified once. bob's client writes it on
    // his turn, the only time the rules take his write; alice moves until then
    // (one move may leave her to act, e.g. a passPriority the engine hands back).
    const n = sA.seq();
    for (let i = 0; i < 20 && toActOf(cA.state) !== bob.uid; i++) {
      const r = await cA.act(chooseAction(cA.state, alice.uid, cA.now(), rand, 'passive')!);
      if (!r.ok) throw new Error(r.reason);
      await inSync(sA, sB);
    }
    expect(toActOf(cA.state)).toBe(bob.uid);
    cB.dispose();
    const db = bob.client.sdk.database;
    await db.update(db.ref(bob.client.db), moveUpdate({
      mid, seq: sA.seq() + 1, by: bob.uid, a: encodeAction({ t: 'discard', cardId: 'c999' }), h: 'abc', toAct: alice.uid,
    }, db.serverTimestamp(), await headNow(mid)));
    await until('no contest', () => seenA.some((u) => u.noContest));
    expect(seenA.filter((u) => u.noContest)).toEqual([{ state: cA.state, events: [], move: null, noContest: { why: 'dispute' } }]);
    expect(sA.seq()).toBeGreaterThanOrEqual(n);
    // The cheat went through bob's own client, beside his session: nothing the apps wrote was refused.
    expect([wA.refused, wB.refused]).toEqual([[], []]);
    expect(attached[0].stopped).toBe(false);
    cA.dispose();
    expect(attached[0].stopped).toBe(true);
    expect(await cA.act({ t: 'concede' })).toMatchObject({ ok: false });
  }, 120_000);

  // A resume of a match that already has a result: the session rebuilds the
  // state and whenReady() shows it (the board with the outcome), as for any
  // resume; only a match that ended before it started resolves null.
  it('a return after the opponent claimed abandon: whenReady resolves the replayed result, and the lock is cleared', async () => {
    const { mid, sA, sB } = await startMatch();
    await play(sA, sB, 3, { seed: 61 });
    // alice's page closes (her match presence goes off); after abandonMs bob claims the win.
    await sA.dispose();
    await until('bob sees alice off', () => sB.opponentPresence()?.on === false);
    const off = sB.opponentPresence()!.at;
    await until('abandonMs passed', () => sB.serverNow(), (t) => t > off + TEST_LIMITS.abandonMs + DEADLINE_MARGIN_MS, 10_000);
    expect((await sB.submit({ t: 'claimAbandon' })).ok).toBe(true);
    await until('bob final', () => sB.outcome.kind === 'final');
    expect(await rest(`active/${alice.uid}`)).toBe(mid);
    // alice opens the match again.
    const back = session(alice, mid);
    await back.start();
    const ctl = await OnlineMatchController.whenReady(back, NO_CLAIMS);
    expect(ctl).toBeInstanceOf(OnlineMatchController);
    expect(ctl!.state).toEqual(sB.state());
    expect(ctl!.state.winner).toBe(bob.uid);
    expect(ctl!.state.endReason).toBe('abandon');
    expect(back.outcome).toEqual({ kind: 'final', w: bob.uid, why: 'abandon' });
    await cleanedUp(mid);
    ctl!.dispose();
  }, 60_000);

  it('a reload after the opponent\'s ending move, its claim pending: whenReady resolves the result, and the session confirms it', async () => {
    const { mid, sA, sB } = await startMatch();
    await play(sA, sB, 3, { seed: 62 });
    await sA.dispose();
    // bob concedes while alice is away: his claim names alice and waits for her ok.
    expect((await sB.concede()).ok).toBe(true);
    expect((await readMatch(mid)).result!.ok).toBeUndefined();
    const back = session(alice, mid);
    await back.start();
    const ctl = await OnlineMatchController.whenReady(back, NO_CLAIMS);
    expect(ctl).toBeInstanceOf(OnlineMatchController);
    expect(ctl!.state).toEqual(sB.state());
    expect(ctl!.state.winner).toBe(alice.uid);
    await until('alice confirmed', () => back.outcome.kind === 'final' && sB.outcome.kind === 'final');
    expect(back.outcome).toEqual({ kind: 'final', w: alice.uid, why: 'concede' });
    expect(Object.keys((await readMatch(mid)).result!.ok ?? {})).toEqual([alice.uid]);
    await cleanedUp(mid);
    ctl!.dispose();
  }, 60_000);

  /**
   * At S0 the player to act (the cheater, P) waits for the honest player (W) to
   * leave, then writes a game-ending move with a false win claim (a wrong
   * digest; the rules accept it). Returns both and the match.
   */
  async function falseClaimWhileAway() {
    const { mid, sA, sB } = await startMatch();
    const P = toActOf(sA.state()!) === alice.uid ? alice : bob;
    const W = P === alice ? bob : alice;
    await (W === alice ? sA : sB).dispose(); // W reloads, or steps out to the lobby
    await (P === alice ? sA : sB).dispose(); // P's own honest session would dispute the write below
    const db = P.client.sdk.database;
    await db.update(db.ref(P.client.db), moveUpdate({
      mid, seq: 1, by: P.uid, a: encodeAction({ t: 'advancePhase' }), h: 'bogus0000', toAct: '',
      claim: { w: P.uid, why: 'game' },
    }, db.serverTimestamp(), await headNow(mid)));
    expect(await rest(`active/${W.uid}`)).toBe(mid);
    return { mid, P, W };
  }

  /** Polls the owner's view until `accept`. */
  async function owner<T>(what: string, path: string, accept: (v: T) => boolean): Promise<T> {
    const stopAt = Date.now() + 10_000;
    for (let v = (await rest(path)) as T; ; v = (await rest(path)) as T) {
      if (accept(v)) return v;
      if (Date.now() > stopAt) throw new Error(`timed out waiting for ${what}; last ${JSON.stringify(v)}`);
      await sleep(50);
    }
  }

  it('a return after a false win claim written while this player was away: the replay disputes it, and noContest arrives', async () => {
    const { mid, W } = await falseClaimWhileAway();
    // W comes back the way the match route opens a match.
    const back = session(W, mid);
    await back.start();
    expect(back.outcome.kind).toBe('claimed');
    const ctl = await OnlineMatchController.whenReady(back, NO_CLAIMS);
    expect(ctl).toBeInstanceOf(OnlineMatchController);
    const seen: MatchUpdate[] = [];
    ctl!.subscribe((u) => seen.push(u));
    await until('noContest', () => seen.some((u) => u.noContest), Boolean, 10_000);
    expect(seen.filter((u) => u.noContest).map((u) => u.noContest)).toEqual([{ why: 'dispute' }]);
    expect(back.finding).toMatchObject({ seq: 1, why: 'digest' });
    expect((await readMatch(mid)).result!.dispute![W.uid]).toMatchObject({ seq: 1, why: 'digest' });
    expect(back.outcome).toEqual({ kind: 'nocontest', why: 'dispute' });
    await owner(`${W.label}'s lock cleared`, `active/${W.uid}`, (v) => v === null);
    ctl!.dispose();
  }, 60_000);

  it('a return that leaves again before the replay checked the opponent\'s claim keeps the lock, so the next return disputes it', async () => {
    const { mid, W } = await falseClaimWhileAway();
    // A slow hash: this session is gone (a quick reload, Back) before it could check the claim.
    const subtle = globalThis.crypto.subtle;
    const slow: DigestProvider = { digest: async (alg, data) => (await sleep(300), subtle.digest(alg, data)) };
    const quick = session(W, mid, { digestProvider: slow });
    await quick.start();
    await quick.dispose();
    await sleep(500);
    expect(await rest(`active/${W.uid}`)).toBe(mid);
    expect((await readMatch(mid)).result!.dispute).toBeUndefined();
    // The lobby offers the match again: the next return checks the claim.
    const back = session(W, mid);
    await back.start();
    const ctl = await OnlineMatchController.whenReady(back, NO_CLAIMS);
    expect(ctl).toBeInstanceOf(OnlineMatchController);
    await owner(`${W.label}'s dispute`, `matches/${mid}/result/dispute/${W.uid}`, (v: { why?: string } | null) => v?.why === 'digest');
    await owner(`${W.label}'s lock cleared`, `active/${W.uid}`, (v) => v === null);
    ctl!.dispose();
  }, 60_000);

  describe('a full log (rules with the action budget out of the way)', () => {
    beforeAll(async () => {
      await env?.cleanup();
      env = await loadRules(FULL_LOG_LIMITS);
      limits = FULL_LOG_LIMITS;
    }, 60_000);

    afterAll(async () => {
      await env?.cleanup();
      env = await loadRules(TEST_LIMITS);
      limits = TEST_LIMITS;
    }, 60_000);

    it('a full log (head seq maxSeq) is voided as maxseq: nobody could finish it', async () => {
      const { mid, sA, sB } = await startMatch();
      await play(sA, sB, TEST_LIMITS.maxSeq, { seed: 2, policy: () => 'slow' });
      expect(sA.seq()).toBe(TEST_LIMITS.maxSeq);
      // No move fits any more (the void may already be there: either way, refused).
      const { actor, action } = nextMove(sA);
      const mover = actor === alice.uid ? sA : sB;
      const late = await mover.submit(action);
      expect(late.ok).toBe(false);
      expect(['not-playing', 'refused']).toContain((late as { code: string }).code);
      // Both clients write the void once caught up: one write wins, the other settles on it.
      await until('maxseq void', () => sA.outcome.kind === 'nocontest' && sB.outcome.kind === 'nocontest');
      expect(sA.outcome).toEqual({ kind: 'nocontest', why: 'maxseq' });
      expect(sB.outcome).toEqual({ kind: 'nocontest', why: 'maxseq' });
      const m = await readMatch(mid);
      expect(m.result!.void).toMatchObject({ why: 'maxseq' });
      expect([alice.uid, bob.uid]).toContain(m.result!.void!.by);
      expect(m.head!.seq).toBe(TEST_LIMITS.maxSeq);
      expect(m.actions![actionKey(TEST_LIMITS.maxSeq + 1)]).toBeUndefined();
      await cleanedUp(mid);
    }, 120_000);
  });

  describe('a game to its natural end (rules with maxSeq and the budget raised to the production values)', () => {
    beforeAll(async () => {
      await env?.cleanup();
      env = await loadRules(LONG_GAME_LIMITS);
      limits = LONG_GAME_LIMITS;
    }, 60_000);

    afterAll(async () => {
      await env?.cleanup();
      env = await loadRules(TEST_LIMITS);
      limits = TEST_LIMITS;
    }, 60_000);

    it('plays legal moves until the engine names a winner: the ending move carries the claim, the loser confirms, both are final', async () => {
      const { mid, sA, sB } = await startMatch(['smoldering_volcano', 'nest_of_swarm']);
      await play(sA, sB, 400, { seed: 17 });
      const end = sA.state()!;
      expect(end.winner).toBeTruthy();
      // The length depends on the deal: anywhere from under 20 moves to well over 60.
      const n = sA.seq();
      await until('both final', () => sA.outcome.kind === 'final' && sB.outcome.kind === 'final');
      expect(sA.outcome).toEqual({ kind: 'final', w: end.winner, why: 'game' });
      expect(sB.outcome).toEqual({ kind: 'final', w: end.winner, why: 'game' });
      const loser = end.winner === alice.uid ? bob.uid : alice.uid;
      const m = await readMatch(mid);
      expect(m.result!.claim).toMatchObject({ w: end.winner, why: 'game', by: m.meta[m.actions![actionKey(n)].by], seq: n, h: m.head!.h });
      expect(Object.keys(m.result!.ok ?? {})).toEqual(m.result!.claim!.by === loser ? [end.winner] : [loser]);
      expect(m.head).toMatchObject({ seq: n, toAct: '' });
      expect(sA.digestLog()).toEqual(sB.digestLog());

      // A fresh replay of the whole log reaches the same state and digest.
      const seed = await deriveSeed(m.setup!.r![m.meta.a].s, m.setup!.r![m.meta.b].s, mid);
      const s0 = buildStartState({ mid, meta: m.meta, seed, picks: m.setup!.anc!, limits });
      if (!s0.ok) throw new Error(s0.reason);
      const r = replay(s0.state, m.actions, { limits, head: m.head, claim: m.result!.claim });
      expect(r.ok).toBe(true);
      expect(r.state).toEqual(end);
      expect(r.digests[n]).toBe(m.head!.h);
      await until('holds released', () => alice.holds === 0 && bob.holds === 0);
    }, 240_000);
  });

  describe('in event orders a real network produces', () => {
    const HEAD = /^\/matches\/[^/]+\/head$/;
    const NAME = /^\/presence\/[^/]+\/n$/;
    /** A session over an instrumented copy of the player's client: refused writes recorded, chosen events late. */
    const watched = (p: Player, mid: string, opts: InstrumentOptions = {}, over: Partial<OnlineMatchSessionOptions> = {}) => {
      const w = instrument(p.client, opts);
      return { s: session(p, mid, { ...over, client: w.client }), refused: w.refused };
    };
    const shownName = (p: Player) => p.name.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 24) || null;

    it('the first picker gets the second pick before the head it carried: no marker of its own, nothing refused', async () => {
      const mid = await pair(alice, bob);
      // alice's head events come late, past START_FALLBACK_MS: setup first, as browsers often see it.
      const a = watched(alice, mid, { delayListen: { path: HEAD, ms: START_FALLBACK_MS + 1_000 } });
      const b = watched(bob, mid);
      await Promise.all([a.s.start(), b.s.start()]);
      await until('both picking', () => a.s.phase === 'picking' && b.s.phase === 'picking');
      expect(await a.s.pick('misty_isle')).toEqual({ ok: true });
      await until('bob has alice\'s pick', () => b.s.setup().anc?.[alice.uid]);
      // bob is the second picker: his pick carries the start marker.
      expect(await b.s.pick('nest_of_swarm')).toEqual({ ok: true });
      await until('alice has bob\'s pick', () => a.s.setup().anc?.[bob.uid]);
      expect(a.s.head()).toBeNull();
      await until('both playing', () => a.s.phase === 'playing' && b.s.phase === 'playing', Boolean, 15_000);
      expect(a.refused).toEqual([]);
      expect(b.refused).toEqual([]);
      expect((await readMatch(mid)).head).toMatchObject({ seq: 0, by: bob.uid });
      expect(a.s.digestLog()).toEqual(b.s.digestLog());
    }, 60_000);

    it('simultaneous picks, neither carrying the marker: the later picker writes it and nothing is refused', async () => {
      const mid = await pair(alice, bob);
      const a = watched(alice, mid);
      const b = watched(bob, mid);
      await Promise.all([a.s.start(), b.s.start()]);
      await until('both picking', () => a.s.phase === 'picking' && b.s.phase === 'picking');
      const picked = await Promise.all([a.s.pick('misty_isle'), b.s.pick('nest_of_swarm')]);
      expect(picked).toEqual([{ ok: true }, { ok: true }]);
      await until('both playing', () => a.s.phase === 'playing' && b.s.phase === 'playing', Boolean, 15_000);
      expect(a.refused).toEqual([]);
      expect(b.refused).toEqual([]);
      const m = await readMatch(mid);
      const [atA, atB] = [m.setup!.anc![alice.uid].at, m.setup!.anc![bob.uid].at];
      const later = atA > atB || (atA === atB && alice.uid > bob.uid) ? alice.uid : bob.uid;
      // The first wait began with the later pick, whenever the marker was written.
      const since = Math.max(atA, atB);
      expect(m.head).toMatchObject({ seq: 0, by: later, ws: since, pw: since, ta: 0, tb: 0 });
      expect(a.s.state()!.deadline!.since).toBe(since);
      expect(a.s.state()).toEqual(b.s.state());
      expect(a.s.digestLog()).toEqual(b.s.digestLog());
    }, 60_000);

    it('a second pick without the marker from a client that then left: the first picker writes it after START_FALLBACK_MS', async () => {
      const mid = await pair(alice, bob);
      const a = watched(alice, mid);
      const sB = session(bob, mid);
      await Promise.all([a.s.start(), sB.start()]);
      await until('both picking', () => a.s.phase === 'picking' && sB.phase === 'picking');
      expect(await a.s.pick('misty_isle')).toEqual({ ok: true });
      await until('bob has alice\'s pick', () => sB.setup().anc?.[alice.uid]);
      await sB.dispose();
      const db = bob.client.sdk.database;
      await db.update(db.ref(bob.client.db), pickUpdate(mid, bob.uid, 'nest_of_swarm', db.serverTimestamp()));
      const bobPickedAt = Date.now();
      await until('alice playing', () => a.s.phase === 'playing', Boolean, 15_000);
      expect(Date.now() - bobPickedAt).toBeGreaterThanOrEqual(START_FALLBACK_MS - 300);
      expect(a.refused).toEqual([]);
      const { head, setup } = await readMatch(mid);
      const since = setup!.anc![bob.uid].at;
      expect(head).toMatchObject({ seq: 0, by: alice.uid, ws: since, pw: since });
      expect(head!.at - since).toBeGreaterThanOrEqual(START_FALLBACK_MS - 300);
      expect(a.s.state()!.deadline!.since).toBe(since);
    }, 60_000);

    it('a reload: whenReady waits for the opponent\'s name when it is read late, and gives up on it after nameWaitMs', async () => {
      const { mid, sA, sB } = await startMatch();
      await play(sA, sB, 4, { seed: 51 });
      await sA.dispose();
      // The name's answer comes 600 ms late; the state is ready long before.
      const slow = watched(alice, mid, { delayGet: { path: NAME, ms: 600 } });
      const t0 = Date.now();
      await slow.s.start();
      const c = await OnlineMatchController.whenReady(slow.s, NO_CLAIMS);
      expect(c).not.toBeNull();
      expect(slow.s.opponent.name).toBe(shownName(bob));
      expect(Date.now() - t0).toBeGreaterThanOrEqual(500);
      expect(c!.state).toEqual(sB.state());
      c!.dispose();
      // A name that does not come in time: no name, and the match goes on.
      const stuck = watched(alice, mid, { delayGet: { path: NAME, ms: 3_000 } });
      const t1 = Date.now();
      await stuck.s.start();
      const c2 = await OnlineMatchController.whenReady(stuck.s, { ...NO_CLAIMS, nameWaitMs: 300 });
      expect(c2).not.toBeNull();
      expect(Date.now() - t1).toBeLessThan(2_000);
      expect(stuck.s.opponent.name).toBeNull();
      expect(stuck.s.phase).toBe('playing');
      const n = await inSync(stuck.s, sB);
      const { actor, action } = nextMove(sB);
      const r = await (actor === alice.uid ? c2!.act(action) : sB.submit(action));
      expect(r.ok).toBe(true);
      await until('the move applied on both', () => stuck.s.seq() === n + 1 && sB.seq() === n + 1);
      c2!.dispose();
    }, 60_000);

    it('an off that arrives while the announce completes is still healed', async () => {
      const mid = await pair(alice, bob);
      // bob's announce finishes 1 s after the server took its on: true (the ack's events come first).
      const mine = new RegExp(`^/matches/[^/]+/presence/${bob.uid}$`);
      const sB = watched(bob, mid, { delaySet: { path: mine, ms: 1_000 } }, { setupDeadlines: false }).s;
      const owner = async (): Promise<{ on: boolean; at: number } | null> => rest(`matches/${mid}/presence/${bob.uid}`);
      void sB.start();
      // His on: true is on the server; his announce has not finished yet.
      let on: { on: boolean; at: number } | null = null;
      const seenOnBy = Date.now() + 5_000;
      while (!(on = await owner())?.on) {
        if (Date.now() > seenOnBy) throw new Error('bob never announced');
        await sleep(10);
      }
      await rest(`matches/${mid}/presence/${bob.uid}`, 'PUT', { on: false, at: Date.now() });
      await until('bob sees the late off', () => sB.presence()[bob.uid]?.on === false);
      // He heals it once his announce is done.
      const stopAt = Date.now() + 5_000;
      while (!(await owner())?.on) {
        if (Date.now() > stopAt) throw new Error('bob stayed off while connected');
        await sleep(25);
      }
      expect((await owner())!.at).toBeGreaterThan(on.at);
      await sB.dispose();
    }, 60_000);

    // A move counts on from the head before it, and while the turn stays it must
    // carry that head's times (ws, pw, ta, tb) to the millisecond. What the page
    // itself writes shows at once with the SDK's guess of the server's time.
    const offline = (p: Player) => p.client.sdk.database.goOffline(p.client.db);
    const online = (p: Player) => p.client.sdk.database.goOnline(p.client.db);
    /** Long enough that the SDK's guess can't be the server's time. */
    const AWAY_MS = 400;

    it('a turn won by a move sent from offline: the next move carries the stored times, not the one the SDK guessed', async () => {
      const mid = await pair(alice, bob);
      const a = watched(alice, mid);
      const b = watched(bob, mid);
      await Promise.all([a.s.start(), b.s.start()]);
      await until('both picking', () => a.s.phase === 'picking' && b.s.phase === 'picking');
      expect(await a.s.pick('misty_isle')).toEqual({ ok: true });
      expect(await b.s.pick('nest_of_swarm')).toEqual({ ok: true });
      await until('both playing', () => a.s.phase === 'playing' && b.s.phase === 'playing');
      // Phase by phase to the last step of the turn: timing the pending player out there gives the turn to the other one.
      const givesTurnTo = (s: GameState, uid: string) => {
        const r = applyAction(s, uid, { t: 'claimTimeout' }, { now: s.deadline!.at, online: true });
        return r.ok && toActOf(r.state) === uid;
      };
      let [mover, w] = toActOf(a.s.state()!) === alice.uid ? [a, b] : [b, a];
      for (let i = 0; !givesTurnTo(a.s.state()!, w.s.viewerUid); i++) {
        if (i > 12) throw new Error('no step whose timeout hands the turn over');
        expect((await mover.s.submit({ t: 'advancePhase' })).ok).toBe(true);
        await inSync(a.s, b.s);
        if (toActOf(a.s.state()!) !== mover.s.viewerUid) [mover, w] = [w, mover];
      }
      const player = w === a ? alice : bob;

      // The claim leaves from offline: the SDK guesses its time at once, and it is stored AWAY_MS later.
      const due = w.s.state()!.deadline!.at + limits.turnGraceMs + DEADLINE_MARGIN_MS;
      await until('the waiting player may claim', () => player.now(), (t) => t > due, 10_000);
      offline(player);
      await until('offline', () => !w.s.isConnected);
      const guessed = player.now();
      const claim = w.s.submit({ t: 'claimTimeout' });
      await sleep(AWAY_MS);
      // Until the server has it the match stands where it was.
      expect(w.s.head()!.seq).toBe(w.s.seq());
      online(player);
      expect((await claim).ok).toBe(true);
      await sleep(300); // the catch-up read of the reconnect is in, too
      const stored = (await readMatch(mid)).head!;
      expect(stored).toMatchObject({ toAct: player.uid, ws: stored.at });
      expect(stored.ws - guessed).toBeGreaterThan(AWAY_MS / 2);
      expect(w.s.head()).toEqual(stored);
      // The turn stays: this move has to carry the stored times.
      const next = legalActions(w.s.state()!, player.uid, player.now()).find((l) => toActOf(l.next) === player.uid);
      if (!next) throw new Error('no move that keeps the turn');
      expect((await w.s.submit(next.action)).ok).toBe(true);
      const { ws, pw, ta, tb } = stored;
      expect((await readMatch(mid)).head).toMatchObject({ seq: stored.seq + 1, toAct: player.uid, ws, pw, ta, tb });
      expect([a.refused, b.refused]).toEqual([[], []]);
      // The clocks of both go by the stored time, too.
      await inSync(a.s, b.s);
      expect(a.s.state()).toEqual(b.s.state());
    }, 60_000);

    it('a start marker that the server takes from neither page: each tries again after a while, not at once', async () => {
      const mid = await pair(alice, bob);
      const refuse = (values: object) => Object.keys(values).some((path) => path.startsWith(`matches/${mid}/head`));
      const [a, b] = [alice, bob].map((p) => watched(p, mid, { refuse }, { setupDeadlines: false }));
      await Promise.all([a.s.start(), b.s.start()]);
      await until('both picking', () => a.s.phase === 'picking' && b.s.phase === 'picking');
      expect(await a.s.pick('misty_isle')).toEqual({ ok: true });
      expect(await b.s.pick('nest_of_swarm')).toEqual({ ok: true });
      const ms = START_FALLBACK_MS + 2 * DEADLINE_RETRY_MS + 200;
      await sleep(ms);
      for (const { s, refused } of [a, b]) {
        expect(s.phase).toBe('picking');
        expect(refused.length).toBeGreaterThanOrEqual(2);
        expect(refused.length).toBeLessThanOrEqual(3 + ms / DEADLINE_RETRY_MS); // one of them with a pick
      }
    }, 60_000);

    it('a start marker sent from offline: the game goes on from the head the server stored', async () => {
      const mid = await pair(alice, bob);
      const a = watched(alice, mid, {}, { setupDeadlines: false });
      const b = watched(bob, mid, {}, { setupDeadlines: false });
      await Promise.all([a.s.start(), b.s.start()]);
      await until('both picking', () => a.s.phase === 'picking' && b.s.phase === 'picking');
      expect(await a.s.pick('misty_isle')).toEqual({ ok: true });
      await until('bob has alice\'s pick', () => b.s.setup().anc?.[alice.uid]);
      offline(bob);
      await until('offline', () => !b.s.isConnected);
      const picked = b.s.pick('nest_of_swarm'); // carries the start marker
      await until('the marker shows', () => b.s.head() !== null);
      const guessed = b.s.head()!.ws;
      await sleep(AWAY_MS);
      online(bob);
      expect(await picked).toEqual({ ok: true });
      await until('both playing', () => a.s.phase === 'playing' && b.s.phase === 'playing', Boolean, 15_000);
      const stored = (await readMatch(mid)).head!;
      expect(stored).toMatchObject({ seq: 0, by: bob.uid, na: 0, nb: 0, ws: stored.at, pw: stored.at, ta: 0, tb: 0 });
      expect(stored.ws - guessed).toBeGreaterThan(AWAY_MS / 2);
      expect([a.s.head(), b.s.head()]).toEqual([stored, stored]);
      expect([a.s, b.s].map((s) => s.state()!.deadline!.since)).toEqual([stored.ws, stored.ws]);
      await play(a.s, b.s, 3, { seed: 71 });
      expect([a.refused, b.refused]).toEqual([[], []]);
      expect(a.s.state()).toEqual(b.s.state());
    }, 60_000);

    it('a subscriber that answers an entry in the callback that brings it: the head is there already, nothing refused', async () => {
      const { mid, sA, sB } = await startMatch();
      await sB.dispose();
      const b = watched(bob, mid);
      await b.s.start();
      await until('bob playing', () => b.s.phase === 'playing');
      const rand = seededRandom(9);
      // bob answers whatever arrives in the callback that brings it, as an automatic step does.
      const answers: Array<{ seq: number; ok: boolean }> = [];
      b.s.subscribe((u) => {
        if (!u.move || u.move.by !== alice.uid || toActOf(u.state) !== bob.uid) return;
        const action = chooseAction(u.state, bob.uid, bob.now(), rand, 'passive')!;
        void b.s.submit(action).then((r) => answers.push({ seq: u.move!.seq + 1, ok: r.ok }));
      });
      const r = seededRandom(10);
      const stopAt = Date.now() + 30_000;
      while (answers.length < 3) {
        if (Date.now() > stopAt) throw new Error(`bob answered ${answers.length} times`);
        await until('both at the head', () => sA.seq() === sA.head()?.seq && b.s.seq() === sA.seq() && b.s.head()?.seq === sA.seq());
        const state = sA.state()!;
        const actor = toActOf(state);
        const mover = actor === alice.uid ? sA : b.s;
        // bob's own further steps are played here; his answers come from the callback.
        const had = answers.length;
        const moved = await mover.submit(chooseAction(state, actor, mover.serverNow(), r, 'passive')!, { ifSeq: sA.seq() });
        if (!moved.ok && moved.code !== 'stale') throw new Error(`${moved.code}: ${moved.reason}`);
        if (actor === alice.uid && toActOf(sA.state()!) === bob.uid) await until('bob answered', () => answers.length > had, Boolean, 10_000);
      }
      expect(answers.every((x) => x.ok)).toBe(true);
      expect(b.refused).toEqual([]);
    }, 60_000);

    // An own result write shows in the listeners at once and is taken back if
    // the server refuses it: the opponent acted first (here: while alice was
    // offline, so her write went out on her return) or it was early by the
    // server's clock (here: alice's clock runs ahead). Neither may end the match
    // for alice's controller or whenReady.
    const SKEW = 1_500;
    /** `phase/outcome kind` of a session at each change, repeats dropped. */
    const trailOf = (s: OnlineMatchSession): string[] => {
      const trail: string[] = [];
      const note = () => {
        const k = `${s.phase}/${s.outcome.kind}`;
        if (trail[trail.length - 1] !== k) trail.push(k);
      };
      note();
      s.onChange(note);
      return trail;
    };
    const resolvedOf = <T>(p: Promise<T>): { done: boolean } => {
      const r = { done: false };
      void p.then(() => void (r.done = true));
      return r;
    };

    it('an own noancient void sent from offline and refused on return: no noContest, the match plays on', async () => {
      const mid = await pair(alice, bob);
      const a = watched(alice, mid);
      const sB = session(bob, mid);
      await Promise.all([a.s.start(), sB.start()]);
      const [cA, cB] = await Promise.all([a.s, sB].map((s) => OnlineMatchController.whenReady(s, NO_CLAIMS)));
      if (!cA || !cB) throw new Error('no controller');
      const seenA: MatchUpdate[] = [];
      cA.subscribe((u) => seenA.push(u));
      const trail = trailOf(a.s);
      expect((await cA.act({ t: 'selectAncient', defId: 'misty_isle' })).ok).toBe(true);
      const r = (await rest(`matches/${mid}/setup/r`)) as Record<string, { at: number }>;
      const due = Math.max(...Object.values(r).map((x) => x.at)) + TEST_LIMITS.ancientMs + DEADLINE_MARGIN_MS;
      try {
        // alice's link drops after her pick; bob picks on time, which starts the match.
        offline(alice);
        expect((await cB.act({ t: 'selectAncient', defId: 'nest_of_swarm' })).ok).toBe(true);
        await until('bob playing', () => sB.phase === 'playing');
        // alice, cut off, passes her noancient deadline: her void goes out from her stale copy.
        await until('past alice\'s deadline', () => alice.now(), (t) => t > due + 500, 10_000);
      } finally {
        online(alice);
      }
      await until('alice\'s void refused', () => a.refused.includes(`set /matches/${mid}/result/void`), Boolean, 15_000);
      await until('alice playing', () => a.s.phase === 'playing', Boolean, 15_000);
      await sleep(300);
      expect(seenA.filter((u) => u.noContest)).toEqual([]);
      expect(trail.filter((k) => k.startsWith('ended'))).toEqual([]);
      expect(trail[trail.length - 1]).toBe('playing/open');
      expect(cA.state.started).toBe(true);
      expect((await readMatch(mid)).result).toBeUndefined();
      cA.dispose();
      cB.dispose();
    }, 60_000);

    it('an own noreveal claim sent from offline and refused on return: whenReady still resolves a controller', async () => {
      const mid = await pair(alice, bob);
      const a = watched(alice, mid);
      await a.s.start();
      const trail = trailOf(a.s);
      const ready = OnlineMatchController.whenReady(a.s, NO_CLAIMS);
      const settled = resolvedOf(ready);
      // bob commits by hand and keeps his secret; alice reveals on her own.
      const bdb = bob.client.sdk.database;
      const secret = hex64(`bob ${mid}`);
      await until('alice committed', () => a.s.setup().c?.[alice.uid]);
      await bdb.set(bdb.ref(bob.client.db, commitPath(mid, bob.uid)), { h: sha256Hex(secret), at: bdb.serverTimestamp() });
      await until('alice revealed', () => a.s.setup().r?.[alice.uid]);
      const c = (await rest(`matches/${mid}/setup/c`)) as Record<string, { at: number }>;
      const due = Math.max(...Object.values(c).map((x) => x.at)) + TEST_LIMITS.revealMs + DEADLINE_MARGIN_MS;
      try {
        await until('shortly before alice\'s deadline', () => alice.now(), (t) => t > due - 400, 10_000);
        offline(alice);
        await until('past alice\'s deadline', () => alice.now(), (t) => t > due + 500, 10_000);
        // bob reveals late, before any result reached the server.
        await bdb.set(bdb.ref(bob.client.db, revealPath(mid, bob.uid)), { s: secret, at: bdb.serverTimestamp() });
      } finally {
        online(alice);
      }
      await until('whenReady resolved', () => settled.done, Boolean, 15_000);
      const ctl = await ready;
      expect(ctl).toBeInstanceOf(OnlineMatchController);
      await until('alice\'s claim refused', () => a.refused.includes(`set /matches/${mid}/result/claim`), Boolean, 15_000);
      await sleep(300);
      expect(a.s.phase).toBe('picking');
      expect(trail.filter((k) => k.startsWith('ended'))).toEqual([]);
      expect((await readMatch(mid)).result).toBeUndefined();
      ctl!.dispose();
    }, 60_000);

    it('an own noancient void the server refuses as early (clock ahead): no noContest, the match plays on', async () => {
      const mid = await pair(alice, bob);
      const a = watched(alice, mid, {}, { serverNow: () => alice.now() + SKEW });
      const sB = session(bob, mid);
      await Promise.all([a.s.start(), sB.start()]);
      const [cA, cB] = await Promise.all([a.s, sB].map((s) => OnlineMatchController.whenReady(s, NO_CLAIMS)));
      if (!cA || !cB) throw new Error('no controller');
      const seenA: MatchUpdate[] = [];
      cA.subscribe((u) => seenA.push(u));
      const trail = trailOf(a.s);
      expect((await cA.act({ t: 'selectAncient', defId: 'misty_isle' })).ok).toBe(true);
      const mark = a.refused.length;
      await until('alice\'s early void refused', () => a.refused.slice(mark).includes(`set /matches/${mid}/result/void`), Boolean, 10_000);
      // bob picks inside the server's window.
      expect((await cB.act({ t: 'selectAncient', defId: 'nest_of_swarm' })).ok).toBe(true);
      await until('both playing', () => a.s.phase === 'playing' && sB.phase === 'playing', Boolean, 15_000);
      await sleep(300);
      expect(seenA.filter((u) => u.noContest)).toEqual([]);
      expect(trail.filter((k) => k.startsWith('ended'))).toEqual([]);
      expect(cA.state.started).toBe(true);
      expect((await readMatch(mid)).result).toBeUndefined();
      cA.dispose();
      cB.dispose();
    }, 60_000);

    it('an own noshow void the server refuses as early: whenReady resolves a controller once the opponent is in', async () => {
      const mid = await pair(alice, bob);
      const a = watched(alice, mid, {}, { serverNow: () => alice.now() + SKEW });
      await a.s.start();
      const trail = trailOf(a.s);
      const ready = OnlineMatchController.whenReady(a.s, NO_CLAIMS);
      const settled = resolvedOf(ready);
      await until('alice\'s early void refused', () => a.refused.includes(`set /matches/${mid}/result/void`), Boolean, 10_000);
      // bob's client joins late, but inside the server's noShowMs.
      const sB = session(bob, mid);
      await sB.start();
      await until('whenReady resolved', () => settled.done, Boolean, 15_000);
      const ctl = await ready;
      expect(ctl).toBeInstanceOf(OnlineMatchController);
      await until('both picking', () => a.s.phase === 'picking' && sB.phase === 'picking', Boolean, 15_000);
      expect(trail.filter((k) => k.startsWith('ended'))).toEqual([]);
      expect((await readMatch(mid)).result).toBeUndefined();
      ctl!.dispose();
    }, 60_000);

    // Leaving: dispose() writes match presence off and cancels the armed
    // onDisconnect. The SDK drops the callback of a request already sent when
    // the connection closes (goOffline after the last hold, a network drop),
    // and a put stays pending until the next connection.
    const presenceOf = (uid: string) => new RegExp(`^/matches/[^/]+/presence/${uid}$`);
    const within = <T>(p: Promise<T>, ms: number): Promise<T | 'pending'> =>
      Promise.race([p, sleep(ms).then(() => 'pending' as const)]);

    it('leaving while the onDisconnect cancel never answers: presence still goes off, and dispose() settles', async () => {
      const mid = await pair(alice, bob);
      const a = watched(alice, mid, { dropCancel: presenceOf(alice.uid) });
      const sB = session(bob, mid);
      await Promise.all([a.s.start(), sB.start()]);
      await until('both picking', () => a.s.phase === 'picking' && sB.phase === 'picking');
      expect(await a.s.pick('misty_isle')).toEqual({ ok: true });
      expect(await sB.pick('nest_of_swarm')).toEqual({ ok: true });
      await until('both playing', () => a.s.phase === 'playing' && sB.phase === 'playing');
      await until('bob sees alice on', () => sB.opponentPresence()?.on === true);
      const leaving = a.s.dispose();
      await until('bob sees alice off', () => sB.opponentPresence()?.on === false, Boolean, 5_000);
      expect((await rest(`matches/${mid}/presence/${alice.uid}`))?.on).toBe(false);
      expect(await within(leaving, LEAVE_WAIT_MS + 1_000)).not.toBe('pending');
    }, 60_000);

    it('leaving while the server is slow to answer the off write: dispose() settles after LEAVE_WAIT_MS, presence goes off', async () => {
      const mid = await pair(alice, bob);
      const a = watched(alice, mid, { delaySet: { path: presenceOf(alice.uid), ms: LEAVE_WAIT_MS + 3_000 } }, { setupDeadlines: false });
      const sB = session(bob, mid, { setupDeadlines: false });
      await Promise.all([a.s.start(), sB.start()]);
      await until('bob sees alice on', () => sB.opponentPresence()?.on === true);
      const t0 = Date.now();
      expect(await within(a.s.dispose(), LEAVE_WAIT_MS + 1_000)).not.toBe('pending');
      expect(Date.now() - t0).toBeGreaterThanOrEqual(LEAVE_WAIT_MS - 100);
      await until('bob sees alice off', () => sB.opponentPresence()?.on === false, Boolean, 5_000);
    }, 60_000);
  });
});
