// Match resilience against the Firebase emulators and the REAL rules
// (CONTRACT.md §6.8–§6.11): turn timeouts claimed by the pending and by the
// waiting player, the AFK end, abandon after a dropped connection, a reconnect
// in time, rejoin after leaving to the lobby, the queued-claim race against
// the session's real {ifSeq} guard, and a player who stays while the opponent
// leaves, under the production ratio afkLimit × turnShownMs = abandonMs.
//
// Skipped unless FIREBASE_DATABASE_EMULATOR_HOST is set. Run by path, e.g. from willow/:
//   FIREBASE_DATABASE_EMULATOR_HOST=127.0.0.1:9100 FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9199 \
//     nice -n 19 npx vitest run --maxWorkers=4 test/match/resilience
// Uses project demo-scape-match-res only (namespace demo-scape-match-res-default-rtdb),
// with the generator's rules for TEST_LIMITS (turnMs 3 s, abandonMs 3 s). The
// tests share two players and run in order; each ends its match by afk,
// abandon, concede or a void, or leaves it open for the next pairing to clear.
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { GameState } from '../../../src/types';
import type { AncientId, GameAction } from '../../../src/game/actions/types';
import { getPlayerState } from '../../../src/game/engine';
import { TEST_LIMITS as L, matchOutcome, type Limits, type MatchNode } from '../../../src/net/contract';
import { type OnlineMatchSession } from '../../../src/match/online/session';
import { DEADLINE_MARGIN_MS } from '../../../src/match/online/times';
import { stateDigest, toActOf } from '../../../src/match/online/moves';
import { watchAbandon } from '../../../src/match/online/abandon';
import { resumeActiveMatch } from '../../../src/match/online/rejoin';
import { attachResilience, type Resilience } from '../../../src/match/online/resilience';
import type { WatchOptions } from '../../../src/match/online/resilience/watch';
import { OnlineMatchController, type OnlineMatchControllerOptions } from '../../../src/match/online/OnlineMatchController';
import { movesOf } from '../../lib/log';
import { FakeVisibility, quietLog, turnPlan } from './fixtures';
import {
  DB_HOST, claimsOf, createPlayer, emulatorConfig, loadRules, pair, readMatch, rest, sessionFor, until, type Claim, type Player,
} from './emulator';

/** Network and timer slack for "about this long after" checks on a local emulator. */
const SLACK_MS = 900;

/** A move of the pending player's after which it is still they who act: three cards of their hand for a new one. */
const threeForOne = (s: OnlineMatchSession): GameAction => {
  const [x, y, z] = getPlayerState(s.state()!, s.viewerUid).hand;
  return { t: 'discardThree', cardIds: [x.id, y.id, z.id] };
};

describe.skipIf(!DB_HOST)('match resilience on the emulators (demo-scape-match-res)', () => {
  let alice: Player;
  let bob: Player;
  const sessions: OnlineMatchSession[] = [];
  const attached: Array<{ dispose(): void }> = [];

  let limits: Limits = L;
  const session = (p: Player, mid: string) => {
    const s = sessionFor(p, mid, limits);
    sessions.push(s);
    return s;
  };
  const attach = (s: OnlineMatchSession, p: Player, options: WatchOptions = {}) => {
    const r = attachResilience(s, { client: p.client, visibility: null, logger: quietLog(), ...options });
    attached.push(r);
    return r;
  };
  /** The abandon watcher alone, so that no timeout claims muddle the log. */
  const attachAbandon = (s: OnlineMatchSession, p: Player) => {
    const w = watchAbandon(s, { client: p.client, visibility: null, logger: quietLog() });
    attached.push(w);
    return w;
  };
  const playerOf = (uid: string) => (uid === alice.uid ? alice : bob);

  async function inSync(a: OnlineMatchSession, b: OnlineMatchSession): Promise<number> {
    const [n] = await until(
      'both sessions at the head',
      () => [a.seq(), b.seq(), a.head()?.seq ?? -1, b.head()?.seq ?? -1],
      ([x, y, hx, hy]) => x >= 0 && x === y && x === hx && y === hy,
    );
    return n;
  }

  /**
   * Pairs alice with bob, runs both sessions through the handshake and the
   * picks (alice's and bob's Ancient), and names who acts first (P, pending at
   * S0) and who waits (W).
   */
  async function startMatch(
    before?: (sA: OnlineMatchSession, sB: OnlineMatchSession) => void,
    [pickA, pickB]: readonly [AncientId, AncientId] = ['misty_isle', 'nest_of_swarm'],
  ) {
    const mid = await pair(alice, bob);
    const sA = session(alice, mid);
    const sB = session(bob, mid);
    before?.(sA, sB);
    await sA.start();
    await sB.start();
    await until('both picking', () => [sA.phase, sB.phase], (ps) => ps.every((p) => p === 'picking'));
    expect(await sA.pick(pickA)).toEqual({ ok: true });
    expect(await sB.pick(pickB)).toEqual({ ok: true });
    await until('both playing', () => [sA.phase, sB.phase], (ps) => ps.every((p) => p === 'playing'));
    await inSync(sA, sB);
    const first = toActOf(sA.state()!);
    const P = playerOf(first);
    const W = P === alice ? bob : alice;
    const sP = P === alice ? sA : sB;
    const sW = P === alice ? sB : sA;
    const startAt = sA.head()!.at;
    return { mid, P, W, sP, sW, startAt };
  }

  /**
   * The player of `s` is there: they pass at once whenever a move leaves them to act. Play 1, play 2 and
   * the end step are over only when both players have passed, so an idle opponent's next wait begins with this.
   */
  const passes = (s: OnlineMatchSession) => s.subscribe((u) => {
    if (u.move && toActOf(u.state) === s.viewerUid) void s.submit({ t: 'passPriority' });
  });

  /** The log as the owner reads it, in seq order. */
  const log = (m: MatchNode) => movesOf(m.meta, m.actions);

  /** Every state notified per seq (the opponent's view of the claims). */
  function record(s: OnlineMatchSession): Array<{ seq: number; state: GameState; kinds: string[] }> {
    const seen: Array<{ seq: number; state: GameState; kinds: string[] }> = [];
    s.subscribe((u) => {
      if (!u.move) return;
      seen.push({ seq: u.move.seq, state: u.state, kinds: u.events.flatMap((e) => (e.k === 'timeout' ? [e.kind] : [])) });
    });
    return seen;
  }

  beforeAll(async () => {
    await loadRules(L);
    await rest('', 'PUT', null);
    const config = emulatorConfig();
    alice = await createPlayer(config, 'alice');
    bob = await createPlayer(config, 'bob');
  }, 60_000);

  afterEach(async () => {
    for (const r of attached.splice(0)) r.dispose();
    // Online first: an offline client's leave writes would wait for the connection.
    for (const p of [alice, bob]) {
      p.skew = 0;
      p.goOnline();
    }
    await until('both connected', () => alice.presence.isConnected() && bob.presence.isConnected());
    for (const s of sessions.splice(0)) await s.dispose();
  });

  afterAll(async () => {
    for (const r of attached.splice(0)) r.dispose();
    for (const s of sessions.splice(0)) await s.dispose().catch(() => {});
    await alice?.close();
    await bob?.close();
  });

  it("the waiting player's claimTimeout: refused before turnMs, accepted after; three timeouts end the game (afk), final", async () => {
    const { mid, P, W, sP, sW, startAt } = await startMatch();
    const seen = record(sP);
    passes(sW);
    // W's clock runs 1.3 s ahead of the server, so every claim is first tried
    // before turnMs has passed on the server: the rules refuse it, and the
    // watcher retries until the server's clock agrees. P never claims (no watcher).
    // (A whole turn time ahead, W's own waits would be over before W could pass.)
    W.skew = 1_300;
    const attempts = claimsOf(sW);
    attach(sW, W);
    expect(turnPlan(sW)).toMatchObject({ seq: 0, pending: P.uid, kind: 'main', mine: false, autoClaim: 'waiting' });

    await until('the afk claim, final on both sides', () => [sP.outcome.kind, sW.outcome.kind], (k) => k.every((x) => x === 'final'), 40_000);
    await until('P applied every move', () => seen.length, (n) => n === 5);
    const m = await readMatch(mid);
    const entries = log(m);
    // play1, play2 and the end step, a strike each: the third one ends it. W's own pass ends the first two steps.
    expect(entries.map((e) => [e.t, e.by])).toEqual([
      ['claimTimeout', W.uid], ['passPriority', W.uid], ['claimTimeout', W.uid], ['passPriority', W.uid], ['claimTimeout', W.uid],
    ]);
    let headAt = startAt;
    for (const e of entries) {
      // Only the claims have to wait.
      const due = e.t === 'claimTimeout' ? L.turnMs : 0;
      expect(e.at - headAt).toBeGreaterThanOrEqual(due);
      expect(e.at - headAt).toBeLessThan(due + SLACK_MS);
      headAt = e.at;
    }
    // P sat idle for longer than a turn window (ws, CONTRACT.md §4.7), whose end would have let W's
    // claims in early: W's passes started a new one for each step.
    expect(headAt - startAt).toBeGreaterThan(L.windowMs);
    const refused = attempts.filter((a) => !a.result.ok && a.result.code === 'refused');
    const accepted = attempts.filter((a) => a.result.ok);
    expect(accepted.map((a) => a.ifSeq)).toEqual([0, 2, 4]);
    expect([...new Set(refused.map((a) => a.ifSeq))]).toEqual([0, 2, 4]);
    // Never stale or illegal: each head was claimed once it was due, never twice.
    expect(attempts.every((a) => a.result.ok || (!a.result.ok && a.result.code === 'refused'))).toBe(true);

    // The claim names the other player, rides on seq 5, and P (connected) confirms it.
    expect(m.result!.claim).toMatchObject({ w: W.uid, why: 'afk', by: W.uid, seq: 5, h: m.head!.h });
    expect(m.head!.toAct).toBe('');
    expect(seen.map((x) => x.kinds)).toEqual([['main'], [], ['main'], [], ['respond']]);
    // W's passes leave P's count alone, and W has none.
    expect(seen.map((x) => [P, W].map((p) => x.state.timeouts?.[p.uid] ?? 0))).toEqual([[1, 0], [1, 0], [2, 0], [2, 0], [3, 0]]);
    expect(sP.state()!).toMatchObject({ winner: W.uid, endReason: 'afk' });
    expect(m.result!.ok?.[P.uid]).toBeTypeOf('number');
    expect(turnPlan(sW)).toBeNull();
  }, 90_000);

  it("the pending player's own claims: the default at turnShownMs; its third timeout loses (afk)", async () => {
    // Both watch from before the start (as the match screen attaches them); the
    // pending player's own claims always come before the waiting player's turnMs.
    const attempts = new Map<string, Claim[]>();
    const { mid, P, W, sP, sW, startAt } = await startMatch((sA, sB) => {
      for (const [s, p] of [[sA, alice], [sB, bob]] as const) {
        attempts.set(p.uid, claimsOf(s));
        attach(s, p);
      }
    });
    const seen = record(sW);
    passes(sW);
    const attemptsP = attempts.get(P.uid)!;
    const attemptsW = attempts.get(W.uid)!;

    await until('the afk claim, final on both sides', () => [sP.outcome.kind, sW.outcome.kind], (k) => k.every((x) => x === 'final'), 30_000);
    await until('W applied every move', () => seen.length, (n) => n === 5);
    const m = await readMatch(mid);
    const entries = log(m);
    expect(entries.map((e) => [e.t, e.by])).toEqual([
      ['claimTimeout', P.uid], ['passPriority', W.uid], ['claimTimeout', P.uid], ['passPriority', W.uid], ['claimTimeout', P.uid],
    ]);
    let headAt = startAt;
    for (const e of entries) {
      // The server stamps the claim when it arrives; this client's clock estimate may differ by a few ms.
      const due = e.t === 'claimTimeout' ? L.turnShownMs : 0;
      expect(e.at - headAt).toBeGreaterThanOrEqual(due - 100);
      expect(e.at - headAt).toBeLessThan(due + SLACK_MS);
      headAt = e.at;
    }
    // The defaults: P's pass in play1, play2 and the end step, which leaves W to act each time. The
    // last one comes before the forfeit, and it is still P's turn: W has not passed.
    expect(seen.map((x) => [x.state.phase, x.state.currentTurn, x.state.priorityPlayer])).toEqual([
      ['play1', P.uid, W.uid], ['play2', P.uid, P.uid], ['play2', P.uid, W.uid], ['end', P.uid, P.uid], ['end', P.uid, W.uid],
    ]);
    expect(seen.map((x) => x.kinds)).toEqual([['main'], [], ['main'], [], ['respond']]);
    expect(seen.map((x) => [P, W].map((p) => x.state.timeouts?.[p.uid] ?? 0))).toEqual([[1, 0], [1, 0], [2, 0], [2, 0], [3, 0]]);
    // The idle player's own client wrote the afk claim, naming the other player; W confirms it.
    expect(m.result!.claim).toMatchObject({ w: W.uid, why: 'afk', by: P.uid, seq: 5 });
    expect(attemptsP.map((a) => [a.action, a.ifSeq, a.result.ok])).toEqual([0, 2, 4].map((n) => ['claimTimeout', n, true]));
    expect(attemptsW).toEqual([]);
    expect(m.result!.ok?.[W.uid]).toBeTypeOf('number');
  }, 60_000);

  it('abandon: a dropped client goes off through its onDisconnect, and after abandonMs the other claims; final at once', async () => {
    const { mid, P, W, sP, sW } = await startMatch();
    const attempts = claimsOf(sW);
    const abandon = attachAbandon(sW, W);
    expect(abandon.view()).toMatchObject({ opponentOff: false, willClaim: false });
    P.goOffline();
    await until('W sees P off', () => sW.opponentPresence()?.on === false);
    const offAt = sW.opponentPresence()!.at;
    expect(abandon.view()).toEqual({ opponentOff: true, claimAt: offAt + L.abandonMs + DEADLINE_MARGIN_MS, willClaim: true });
    await until('P knows it is offline', () => sP.isConnected === false);

    await until('the abandon claim', () => sW.result()?.claim ?? null, Boolean, 15_000);
    const m = await readMatch(mid);
    const last = log(m).at(-1)!;
    expect(last).toMatchObject({ t: 'claimAbandon', by: W.uid });
    expect(last.at - offAt).toBeGreaterThanOrEqual(L.abandonMs);
    expect(last.at - offAt).toBeLessThan(L.abandonMs + SLACK_MS);
    expect(m.result!.claim).toMatchObject({ w: W.uid, why: 'abandon', by: W.uid, seq: last.n });
    expect(m.presence![P.uid]).toMatchObject({ on: false, at: offAt });
    // A forfeit: final at once, with no ok from the absent player.
    expect(matchOutcome(m.meta, m.result, last.at, L)).toEqual({ kind: 'final', w: W.uid, why: 'abandon' });
    expect(sW.outcome).toEqual({ kind: 'final', w: W.uid, why: 'abandon' });
    expect(attempts.filter((a) => a.result.ok).map((a) => a.action)).toEqual(['claimAbandon']);
    // W's session cleared its lock.
    const stopAt = Date.now() + 5_000;
    while ((await rest(`active/${W.uid}`)) !== null) {
      if (Date.now() > stopAt) throw new Error('W still locked');
      await sleep(50);
    }
  }, 60_000);

  it('a reconnect within abandonMs: the clock stops and nobody claims', async () => {
    const { mid, P, W, sW } = await startMatch();
    const attempts = claimsOf(sW);
    const abandon = attachAbandon(sW, W);
    P.goOffline();
    await until('W sees P off', () => sW.opponentPresence()?.on === false);
    const offAt = sW.opponentPresence()!.at;
    await sleep(1_000);
    P.goOnline();
    await until('W sees P back', () => sW.opponentPresence()?.on === true, Boolean, 5_000);
    expect(W.serverNow()).toBeLessThan(offAt + L.abandonMs);
    expect(abandon.view()).toEqual({ opponentOff: false, claimAt: null, willClaim: false });
    // Well past the claim time of the absence that ended.
    await sleep(Math.max(0, offAt + L.abandonMs + 1_500 - W.serverNow()));
    const m = await readMatch(mid);
    expect(m.result ?? null).toBeNull();
    expect(log(m).filter((e) => e.t === 'claimAbandon')).toEqual([]);
    expect(attempts).toEqual([]);
    expect(sW.phase).toBe('playing');
  }, 60_000);

  it('rejoin: leave to the lobby, come back within abandonMs: the same state and digests, and play continues', async () => {
    const { mid, P, W, sP, sW } = await startMatch();
    // Two moves by hand, so the resume replays a log: play1 ends when both have passed.
    expect(await sP.submit({ t: 'advancePhase' })).toMatchObject({ ok: true, seq: 1 });
    await inSync(sP, sW);
    expect(await sW.submit({ t: 'passPriority' })).toMatchObject({ ok: true, seq: 2 });
    await inSync(sP, sW);
    const before = { seq: sP.seq(), digests: [...sP.digestLog()], digest: stateDigest(sP.state()!), state: sP.state() };
    const attempts = claimsOf(sW);
    attachAbandon(sW, W);

    // Exit to the lobby (§6.11): match presence off, the game stays active.
    await sP.dispose();
    await until('W sees P leave', () => sW.opponentPresence()?.on === false);
    const offAt = sW.opponentPresence()!.at;
    expect(await rest(`active/${P.uid}`)).toBe(mid);

    // Back (§6.10): the lock names the match, and a new session resumes it.
    expect(await resumeActiveMatch({ client: P.client, uid: P.uid })).toEqual({ mid });
    const sP2 = session(P, mid);
    await sP2.start();
    await until('P resumed at the same seq', () => sP2.phase === 'playing' && sP2.seq() === before.seq);
    expect(sP2.digestLog()).toEqual(before.digests);
    expect(stateDigest(sP2.state()!)).toBe(before.digest);
    expect(sP2.state()).toEqual(before.state);
    await until('W sees P back', () => sW.opponentPresence()?.on === true, Boolean, 5_000);
    expect(W.serverNow()).toBeLessThan(offAt + L.abandonMs);

    // Play continues from the resumed session: play2 ends with P's pass from there, and W's.
    expect(await sP2.submit({ t: 'advancePhase' })).toMatchObject({ ok: true, seq: 3 });
    await inSync(sP2, sW);
    expect(sW.state()).toEqual(sP2.state());
    expect(await sW.submit({ t: 'passPriority' })).toMatchObject({ ok: true, seq: 4 });
    await inSync(sP2, sW);
    expect(sW.state()).toEqual(sP2.state());
    expect(sP2.state()).toMatchObject({ phase: 'end', currentTurn: P.uid, priorityPlayer: P.uid });
    // The absence ended in time: no abandon claim, ever.
    await sleep(Math.max(0, offAt + L.abandonMs + 1_000 - W.serverNow()));
    expect(attempts).toEqual([]);
    expect((await readMatch(mid)).result ?? null).toBeNull();
    expect((await sP2.concede()).ok).toBe(true);
    await until('final', () => sW.outcome.kind === 'final' && sP2.outcome.kind === 'final');
  }, 60_000);

  it('the queued-claim race against the real guard: a claim armed for seq N, queued behind the player’s own move N+1, writes nothing', async () => {
    const { mid, P, sP } = await startMatch();
    // P's clock is far behind: its own claim is not due yet.
    P.skew = -60_000;
    const attempts = claimsOf(sP);
    const vis = new FakeVisibility();
    attach(sP, P, { visibility: vis });
    expect(turnPlan(sP)).toMatchObject({ seq: 0, kind: 'main', mine: true, autoClaim: 'own' });

    // One synchronous block: the player's own move is submitted first, one after
    // which P is still to act (a claim that got through would pass play1); then the
    // deadline passes on P's clock and the watcher looks again (the page became
    // visible) while seq 0 is still the head, so its claim queues behind the move.
    const move = sP.submit(threeForOne(sP));
    P.skew = 5_000;
    vis.fire();
    P.skew = -60_000; // the next head's deadline stays far away
    expect(sP.seq()).toBe(0);

    expect(await move).toMatchObject({ ok: true, seq: 1 });
    await until('the claim settled', () => attempts.length, (n) => n === 1);
    expect(attempts[0]).toMatchObject({ action: 'claimTimeout', ifSeq: 0, result: { ok: false, code: 'stale' } });
    // Nothing was written for it: seq 1 is the move, and play1 was not passed.
    await sleep(300);
    const m = await readMatch(mid);
    expect(log(m).map((e) => [e.n, e.t, e.by])).toEqual([[1, 'discardThree', P.uid]]);
    expect(sP.state()).toMatchObject({ phase: 'play1', priorityPlayer: P.uid });
    // Re-armed for seq 1 (still P's turn), from its own head.
    expect(turnPlan(sP)).toMatchObject({ seq: 1, kind: 'main', mine: true, autoClaimAt: m.head!.at + L.turnShownMs });
    expect(attempts).toHaveLength(1);
    expect((await sP.concede()).ok).toBe(true);
  }, 60_000);

  it("integrate's call: OnlineMatchController.whenReady(session, {attach}) starts the claims in play and stops them with the controller", async () => {
    const mid = await pair(alice, bob);
    const sA = session(alice, mid);
    const sB = session(bob, mid);
    const attempts = new Map<string, Claim[]>([[alice.uid, claimsOf(sA)], [bob.uid, claimsOf(sB)]]);
    const options = (p: Player): OnlineMatchControllerOptions => ({
      attach: (s) => attachResilience(s, { client: p.client, visibility: null, logger: quietLog() }),
    });
    const readyA = OnlineMatchController.whenReady(sA, options(alice));
    const readyB = OnlineMatchController.whenReady(sB, options(bob));
    await sA.start();
    await sB.start();
    const [cA, cB] = await Promise.all([readyA, readyB]);
    // The picks through the controller (selectAncient while picking is the handshake pick).
    expect(await cA!.act({ t: 'selectAncient', defId: 'misty_isle' })).toMatchObject({ ok: true });
    expect(await cB!.act({ t: 'selectAncient', defId: 'nest_of_swarm' })).toMatchObject({ ok: true });
    await until('both playing', () => [sA.phase, sB.phase], (ps) => ps.every((p) => p === 'playing'));
    const first = toActOf(sA.state()!);
    const second = first === alice.uid ? bob.uid : alice.uid;
    const startAt = sA.head()!.at;
    const applied = record(sA);

    // Nobody touches anything: play1 waits for the first player, then for the second, and each one's
    // own client claims at the shown end of the turn time. Both are away, so each takes a strike.
    await until('two claims applied', () => Math.min(sA.seq(), sB.seq()), (n) => n >= 2, 10_000);
    const m = await readMatch(mid);
    const [e1, e2] = log(m);
    expect([e1, e2].map((e) => [e.t, e.by])).toEqual([['claimTimeout', first], ['claimTimeout', second]]);
    expect(e1.at - startAt).toBeGreaterThanOrEqual(L.turnShownMs - 100);
    expect(e1.at - startAt).toBeLessThan(L.turnShownMs + SLACK_MS);
    expect(e2.at - e1.at).toBeGreaterThanOrEqual(L.turnShownMs - 100);
    expect(e2.at - e1.at).toBeLessThan(L.turnShownMs + SLACK_MS);
    expect([first, second].map((uid) => attempts.get(uid)![0]).map((a) => [a.ifSeq, a.result.ok])).toEqual([[0, true], [1, true]]);
    expect(applied.slice(0, 2).map((x) => [x.kinds, x.state.timeouts])).toEqual([
      [['main'], { [first]: 1 }], [['respond'], { [first]: 1, [second]: 1 }],
    ]);

    // Disposing the controllers disposes the attached watchers: no more claims.
    cA!.dispose();
    cB!.dispose();
    const seen = log(await readMatch(mid)).length;
    await sleep(L.turnMs + 500);
    expect(log(await readMatch(mid))).toHaveLength(seen);
  }, 60_000);

  it("a player who stays while the opponent leaves: both clocks run, the AFK-ending strike waits, and the abandon claim wins (abandonMs = afkLimit × turnShownMs)", async () => {
    // The production ratio (3 × 30 s = 90 s) on TEST_LIMITS' clock: abandonMs 6 s. As in production,
    // the turn window that the three strikes lie in (8 s as shown) ends later.
    // Before the fix, the stayer's own third strike landed first: the leaver won by afk, final.
    limits = { ...L, abandonMs: L.afkLimit * L.turnShownMs };
    await loadRules(limits);
    try {
      const attempts = new Map<string, Claim[]>();
      const watchers = new Map<string, Resilience>();
      const { mid, P, W, sP, sW } = await startMatch((sA, sB) => {
        for (const [s, p] of [[sA, alice], [sB, bob]] as const) {
          attempts.set(p.uid, claimsOf(s));
          watchers.set(p.uid, attach(s, p));
        }
      }, ['nest_of_swarm', 'nest_of_swarm']);
      const rP = watchers.get(P.uid)!;
      // By hand to where P has three waits in a row: before the attackers, at the attackers and in
      // play2. P's Nest of Swarm gives two Insects that could attack. W answers P's pass before the
      // attackers with its own Ancient and passes, so that step ends with P's next pass.
      const byHand = [
        [sP, 'useAncient'], [sP, 'passPriority'], [sW, 'passPriority'], [sP, 'passPriority'], [sW, 'useAncient'], [sW, 'passPriority'],
      ] as const;
      for (const [s, t] of byHand) {
        expect(await s.submit({ t })).toMatchObject({ ok: true });
        await inSync(sP, sW);
      }
      const from = byHand.length;
      const idleAt = sP.head()!.at;
      expect(sP.state()).toMatchObject({ phase: 'combat', combatStep: 'pre', priorityPlayer: P.uid });
      // P stays, and idles from now on. W leaves for the lobby a second later
      // (the match screen's destroy: its watchers, then the session).
      await sleep(1_000);
      watchers.get(W.uid)!.dispose();
      await sW.dispose();
      await until('P sees W off', () => sP.opponentPresence()?.on === false);
      const off = sP.opponentPresence()!.at;
      const banner = rP.view().abandon;
      expect(banner).toMatchObject({ opponentOff: true, willClaim: true, claimAt: off + limits.abandonMs + DEADLINE_MARGIN_MS });
      let held: { seq: number; timeouts: number } | null = null;
      sP.onChange(() => {
        const plan = turnPlan(sP);
        if (plan?.afkHeld) held ??= { seq: plan.seq, timeouts: sP.state()?.timeouts?.[P.uid] ?? 0 };
      });

      // Two strikes go out at turnShownMs; the third would hand W the match (afk): held until the abandon claim.
      await until('a result', () => sP.result()?.claim ?? null, Boolean, 20_000);
      expect(sP.result()!.claim).toMatchObject({ w: P.uid, why: 'abandon', by: P.uid });
      expect(held).toEqual({ seq: from + 2, timeouts: L.afkLimit - 1 });
      const m = await readMatch(mid);
      const entries = log(m).slice(from);
      const [first, second, third] = entries;
      expect(entries.map((e) => [e.t, e.by])).toEqual([['claimTimeout', P.uid], ['claimTimeout', P.uid], ['claimAbandon', P.uid]]);
      expect(first.at - idleAt).toBeGreaterThanOrEqual(L.turnShownMs - 100);
      expect(first.at - idleAt).toBeLessThan(L.turnShownMs + SLACK_MS);
      expect(second.at - first.at).toBeGreaterThanOrEqual(L.turnShownMs - 100);
      expect(second.at - first.at).toBeLessThan(L.turnShownMs + SLACK_MS);
      expect(third.at - off).toBeGreaterThanOrEqual(limits.abandonMs);
      expect(third.at - off).toBeLessThan(limits.abandonMs + SLACK_MS);
      // The third strike was due before that: only the hold kept it back.
      expect(third.at - second.at).toBeGreaterThan(L.turnShownMs);
      expect(m.result!.claim).toMatchObject({ w: P.uid, why: 'abandon', by: P.uid, seq: from + 3 });
      expect(attempts.get(P.uid)!.map((a) => [a.action, a.ifSeq, a.result.ok])).toEqual([
        ['claimTimeout', from, true], ['claimTimeout', from + 1, true], ['claimAbandon', from + 2, true],
      ]);
      expect(attempts.get(W.uid)).toEqual([]);
      // A forfeit: final at once, for the player who stayed.
      expect(sP.outcome).toEqual({ kind: 'final', w: P.uid, why: 'abandon' });
      expect(matchOutcome(m.meta, m.result, third.at, limits)).toEqual({ kind: 'final', w: P.uid, why: 'abandon' });
    } finally {
      limits = L;
      await loadRules(L);
    }
  }, 60_000);

  it('at maxSeq the watchers send nothing, and the session voids the match (maxseq): no contest, both locks cleared', async () => {
    // The real rules with a short log (2 moves); every window stays TEST_LIMITS'.
    limits = { ...L, maxSeq: 2 };
    await loadRules(limits);
    try {
      const attempts: Claim[][] = [];
      const { mid, P, sP, sW } = await startMatch((sA, sB) => {
        for (const [s, p] of [[sA, alice], [sB, bob]] as const) {
          attempts.push(claimsOf(s));
          attach(s, p);
        }
      });
      // The pending player fills the log by hand, with two moves after which it is still to act.
      for (let n = 1; n <= 2; n++) expect(await sP.submit(threeForOne(sP))).toMatchObject({ ok: true, seq: n });
      expect(await sP.submit({ t: 'advancePhase' })).toMatchObject({ ok: false });
      await until('no contest on both sides', () => [sP.outcome, sW.outcome], (o) => o.every((x) => x.kind === 'nocontest'));
      const m = await readMatch(mid);
      expect(m.result!.void).toMatchObject({ why: 'maxseq' });
      expect(log(m).map((e) => [e.t, e.by])).toEqual(Array.from({ length: 2 }, () => ['discardThree', P.uid]));
      // P was due to claim its play1 at turnShownMs: past it now, and nothing was sent.
      await sleep(Math.max(0, m.head!.at + L.turnShownMs + 500 - P.serverNow()));
      expect(attempts).toEqual([[], []]);
      const stopAt = Date.now() + 5_000;
      for (;;) {
        const locks = await Promise.all([alice, bob].map((p) => rest(`active/${p.uid}`)));
        if (locks.every((l) => l === null)) break;
        if (Date.now() > stopAt) throw new Error(`locks still set: ${JSON.stringify(locks)}`);
        await sleep(50);
      }
    } finally {
      limits = L;
      await loadRules(L);
    }
  }, 60_000);
});
