// Match resilience against the Firebase emulators and the REAL rules
// (CONTRACT.md §6.8–§6.11): turn timeouts claimed by the pending and by the
// waiting player, the AFK end, abandon after a dropped connection, a reconnect
// in time, rejoin after leaving to the lobby, the queued-claim race against
// the session's real {ifSeq} guard, and a player who stays while the opponent
// leaves, under the production ratio afkLimit × turnShownMs = abandonMs.
//
// Skipped unless FIREBASE_DATABASE_EMULATOR_HOST is set. Run by path, e.g. from bot-demo/:
//   FIREBASE_DATABASE_EMULATOR_HOST=127.0.0.1:9100 FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9199 \
//     nice -n 19 npx vitest run --maxWorkers=4 test/match/resilience
// Uses project demo-scape-match-res only (namespace demo-scape-match-res-default-rtdb),
// with the generator's rules for TEST_LIMITS (turnMs 3 s, abandonMs 3 s). The
// tests share two players and run in order; each ends its match by afk,
// abandon or concede, or leaves it open for the next pairing to clear.
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { GameState } from '../../../src/types';
import { getPending } from '../../../src/game/pending';
import {
  TEST_LIMITS as L, actionEntries, matchOutcome, type ActionEntry, type Limits, type MatchNode,
} from '../../../src/net/contract';
import { DEADLINE_MARGIN_MS, type OnlineMatchSession } from '../../../src/match/online/session';
import { stateDigest, toActOf } from '../../../src/match/online/moves';
import {
  attachResilience, resumeActiveMatch, type ClaimAttempt, type Resilience, type ResilienceOptions,
} from '../../../src/match/online/resilience';
import { EARLY_AUTO_CLAIM_MS } from '../../../src/match/online/deadlines';
import { OnlineMatchController, type OnlineMatchControllerOptions } from '../../../src/match/online/OnlineMatchController';
import { FakeVisibility } from './fixtures';
import {
  DB_HOST, createPlayer, emulatorConfig, loadRules, pair, readMatch, rest, sessionFor, until, type Player,
} from './emulator';

/** Network and timer slack for "about this long after" checks on a local emulator. */
const SLACK_MS = 900;
/**
 * A turn window (CONTRACT.md §6.8) that cannot end inside a test about the turn time: an
 * idle player's whole turn takes about as long as TEST_LIMITS' window. Only under test
 * limits: in production it is 92 s of 165. The window itself is in window.emulator.test.ts.
 */
const LONG_WINDOW = { windowMs: 60_000, windowShownMs: 60_000 - L.turnGraceMs } as const;

describe.skipIf(!DB_HOST)('match resilience on the emulators (demo-scape-match-res)', () => {
  let alice: Player;
  let bob: Player;
  const sessions: OnlineMatchSession[] = [];
  const attached: Resilience[] = [];

  let limits: Limits = L;
  const session = (p: Player, mid: string) => {
    const s = sessionFor(p, mid, limits);
    sessions.push(s);
    return s;
  };
  const attach = (s: OnlineMatchSession, p: Player, options: ResilienceOptions = {}) => {
    const r = attachResilience(s, { client: p.client, visibility: null, logger: { warn: () => {}, info: () => {} }, ...options });
    attached.push(r);
    return r;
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
   * picks, and names who acts first (P, pending at S0) and who waits (W).
   */
  async function startMatch(before?: (sA: OnlineMatchSession, sB: OnlineMatchSession) => void) {
    const mid = await pair(alice, bob);
    const sA = session(alice, mid);
    const sB = session(bob, mid);
    before?.(sA, sB);
    await sA.start();
    await sB.start();
    await until('both picking', () => [sA.phase, sB.phase], (ps) => ps.every((p) => p === 'picking'));
    expect(await sA.pick('misty_isle')).toEqual({ ok: true });
    expect(await sB.pick('nest_of_swarm')).toEqual({ ok: true });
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

  /** The log as the owner reads it, in seq order. */
  function log(m: MatchNode): ActionEntry[] {
    return actionEntries(m.actions).map(([, e]) => e as ActionEntry);
  }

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

  it("the waiting player's claimTimeout: refused before turnMs, accepted after; three counted timeouts end the game (afk), final", async () => {
    // This test is about turnMs. P sits idle through a whole turn here, so the turn
    // window (ws, CONTRACT.md §4.7) must not end first: it would let W's claims in early.
    limits = { ...L, ...LONG_WINDOW };
    await loadRules(limits);
    try {
      const { mid, P, W, sP, sW, startAt } = await startMatch();
      const seen = record(sP);
      // W's clock runs 2 s ahead of the server, so every claim is first tried
      // before turnMs has passed on the server: the rules refuse it, and the
      // watcher retries until the server's clock agrees. P never claims (no watcher).
      W.skew = 2_000;
      const attempts: ClaimAttempt[] = [];
      const r = attach(sW, W, { abandon: false, onAttempt: (a) => attempts.push(a) });
      expect(r.view().turn).toMatchObject({ seq: 0, pending: P.uid, kind: 'early', mine: false, autoClaim: 'waiting' });

      await until('the afk claim, final on both sides', () => [sP.outcome.kind, sW.outcome.kind], (k) => k.every((x) => x === 'final'), 40_000);
      await until('P applied every claim', () => seen.length, (n) => n === 5);
      const m = await readMatch(mid);
      const entries = log(m);
      // replenish, draw (early: no AFK), play1, play2, end (each counts): the third counted one ends it.
      expect(entries.map((e) => [e.t, e.by])).toEqual(Array.from({ length: 5 }, () => ['claimTimeout', W.uid]));
      let headAt = startAt;
      for (const e of entries) {
        expect(e.at - headAt).toBeGreaterThanOrEqual(L.turnMs);
        expect(e.at - headAt).toBeLessThan(L.turnMs + SLACK_MS);
        headAt = e.at;
      }
      const refused = attempts.filter((a) => !a.result.ok && a.result.code === 'refused');
      const accepted = attempts.filter((a) => a.result.ok);
      expect(accepted.map((a) => a.ifSeq)).toEqual([0, 1, 2, 3, 4]);
      expect(refused.length).toBeGreaterThanOrEqual(5);
      // Never stale or illegal: each head was claimed once it was due, never twice.
      expect(attempts.every((a) => a.result.ok || (!a.result.ok && a.result.code === 'refused'))).toBe(true);

      // The claim names the other player, rides on seq 5, and P (connected) confirms it.
      expect(m.result!.claim).toMatchObject({ w: W.uid, why: 'afk', by: W.uid, seq: 5, h: m.head!.h });
      expect(m.head!.toAct).toBe('');
      expect(seen.map((x) => x.kinds)).toEqual([['early'], ['early'], ['main'], ['main'], ['main']]);
      expect(seen.map((x) => x.state.timeouts?.[P.uid] ?? 0)).toEqual([0, 0, 1, 2, 3]);
      expect(sP.state()!).toMatchObject({ winner: W.uid, endReason: 'afk' });
      expect(m.result!.ok?.[P.uid]).toBeTypeOf('number');
      expect(r.view().turn.seq).toBeNull();
    } finally {
      limits = L;
      await loadRules(L);
    }
  }, 90_000);

  it("the pending player's own claims: the early auto-advance after 1 s, the default at turnShownMs; its third counted timeout loses (afk)", async () => {
    limits = { ...L, ...LONG_WINDOW };
    await loadRules(limits);
    try {
      // Both watch from before the start (as the match screen attaches them); the
      // pending player's own claims always come before the waiting player's turnMs.
      const attempts = new Map<string, ClaimAttempt[]>([[alice.uid, []], [bob.uid, []]]);
      const { mid, P, W, sP, sW, startAt } = await startMatch((sA, sB) => {
        attach(sA, alice, { onAttempt: (a) => attempts.get(alice.uid)!.push(a) });
        attach(sB, bob, { onAttempt: (a) => attempts.get(bob.uid)!.push(a) });
      });
      const seen = record(sW);
      const attemptsP = attempts.get(P.uid)!;
      const attemptsW = attempts.get(W.uid)!;

      await until('the afk claim, final on both sides', () => [sP.outcome.kind, sW.outcome.kind], (k) => k.every((x) => x === 'final'), 30_000);
      await until('W applied every claim', () => seen.length, (n) => n === 5);
      const m = await readMatch(mid);
      const entries = log(m);
      expect(entries.map((e) => [e.t, e.by])).toEqual(Array.from({ length: 5 }, () => ['claimTimeout', P.uid]));
      const gaps: number[] = [];
      let headAt = startAt;
      for (const e of entries) {
        gaps.push(e.at - headAt);
        headAt = e.at;
      }
      const due = [EARLY_AUTO_CLAIM_MS, EARLY_AUTO_CLAIM_MS, L.turnShownMs, L.turnShownMs, L.turnShownMs];
      gaps.forEach((g, i) => {
        // The server stamps the claim when it arrives; this client's clock estimate may differ by a few ms.
        expect(g).toBeGreaterThanOrEqual(due[i] - 100);
        expect(g).toBeLessThan(due[i] + SLACK_MS);
      });
      // The defaults: advancePhase through replenish, draw, play1, play2 and end; AFK only for the main steps.
      // The last default ends P's turn (end -> the opponent's replenish) before the forfeit.
      expect(seen.map((x) => x.state.phase)).toEqual(['draw', 'play1', 'play2', 'end', 'replenish']);
      expect(seen.map((x) => x.kinds)).toEqual([['early'], ['early'], ['main'], ['main'], ['main']]);
      expect(seen.map((x) => x.state.timeouts?.[P.uid] ?? 0)).toEqual([0, 0, 1, 2, 3]);
      // The idle player's own client wrote the afk claim, naming the other player; W confirms it.
      expect(m.result!.claim).toMatchObject({ w: W.uid, why: 'afk', by: P.uid, seq: 5 });
      expect(attemptsP.map((a) => [a.action, a.ifSeq, a.result.ok])).toEqual([0, 1, 2, 3, 4].map((n) => ['claimTimeout', n, true]));
      expect(attemptsW).toEqual([]);
      expect(m.result!.ok?.[W.uid]).toBeTypeOf('number');
    } finally {
      limits = L;
      await loadRules(L);
    }
  }, 60_000);

  it('abandon: a dropped client goes off through its onDisconnect, and after abandonMs the other claims; final at once', async () => {
    const { mid, P, W, sP, sW } = await startMatch();
    // W watches for abandon only (no timeout claims muddle the log); P drops.
    const attempts: ClaimAttempt[] = [];
    const r = attach(sW, W, { deadlines: false, onAttempt: (a) => attempts.push(a) });
    expect(r.view().abandon).toMatchObject({ opponentOff: false, willClaim: false });
    P.goOffline();
    await until('W sees P off', () => sW.opponentPresence()?.on === false);
    const offAt = sW.opponentPresence()!.at;
    expect(r.view().abandon).toEqual({
      opponentOff: true, offSince: offAt, claimAt: offAt + L.abandonMs + 150, willClaim: true,
    });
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
    expect(matchOutcome(m.meta, m.result, m.presence, last.at, L)).toEqual({ kind: 'final', w: W.uid, why: 'abandon' });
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
    const attempts: ClaimAttempt[] = [];
    const r = attach(sW, W, { deadlines: false, onAttempt: (a) => attempts.push(a) });
    P.goOffline();
    await until('W sees P off', () => sW.opponentPresence()?.on === false);
    const offAt = sW.opponentPresence()!.at;
    await sleep(1_000);
    P.goOnline();
    await until('W sees P back', () => sW.opponentPresence()?.on === true, Boolean, 5_000);
    expect(W.serverNow()).toBeLessThan(offAt + L.abandonMs);
    expect(r.view().abandon).toEqual({ opponentOff: false, offSince: null, claimAt: null, willClaim: false });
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
    // Two moves by hand, so the resume replays a log.
    expect(await sP.submit({ t: 'advancePhase' })).toMatchObject({ ok: true, seq: 1 });
    expect(await sP.submit({ t: 'advancePhase' })).toMatchObject({ ok: true, seq: 2 });
    await inSync(sP, sW);
    const before = { seq: sP.seq(), digests: [...sP.digestLog()], digest: stateDigest(sP.state()!), state: sP.state() };
    const attempts: ClaimAttempt[] = [];
    attach(sW, W, { deadlines: false, onAttempt: (a) => attempts.push(a) });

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

    // Play continues from the resumed session.
    expect(await sP2.submit({ t: 'advancePhase' })).toMatchObject({ ok: true, seq: 3 });
    await inSync(sP2, sW);
    expect(sW.state()).toEqual(sP2.state());
    // The absence ended in time: no abandon claim, ever.
    await sleep(Math.max(0, offAt + L.abandonMs + 1_000 - W.serverNow()));
    expect(attempts).toEqual([]);
    expect((await readMatch(mid)).result ?? null).toBeNull();
    expect((await sP2.concede()).ok).toBe(true);
    await until('final', () => sW.outcome.kind === 'final' && sP2.outcome.kind === 'final');
  }, 60_000);

  it('the queued-claim race against the real guard: a claim armed for seq N, queued behind the player’s own move N+1, writes nothing', async () => {
    const { mid, P, sP } = await startMatch();
    // P's clock is far behind: its early auto-advance is not due yet.
    P.skew = -60_000;
    const attempts: ClaimAttempt[] = [];
    const vis = new FakeVisibility();
    const r = attach(sP, P, { abandon: false, visibility: vis, onAttempt: (a) => attempts.push(a) });
    expect(r.view().turn).toMatchObject({ seq: 0, kind: 'early', mine: true, autoClaim: 'early' });

    // One synchronous block: the player's own move is submitted first; then the
    // deadline passes on P's clock and the watcher looks again (the page became
    // visible) while seq 0 is still the head, so its claim queues behind the move.
    const move = sP.submit({ t: 'advancePhase' });
    P.skew = 5_000;
    vis.fire();
    P.skew = -60_000; // the next head's deadline stays far away
    expect(sP.seq()).toBe(0);

    expect(await move).toMatchObject({ ok: true, seq: 1 });
    await until('the claim settled', () => attempts.length, (n) => n === 1);
    expect(attempts[0]).toMatchObject({ action: 'claimTimeout', ifSeq: 0, attempt: 1, result: { ok: false, code: 'stale' } });
    // Nothing was written for it: seq 1 is the move, and the draw step was not skipped.
    await sleep(300);
    const m = await readMatch(mid);
    expect(log(m).map((e) => [e.n, e.t, e.by])).toEqual([[1, 'advancePhase', P.uid]]);
    expect(sP.state()!.phase).toBe('draw');
    // Re-armed for seq 1 (still P's early step), from its own head.
    expect(r.view().turn).toMatchObject({ seq: 1, kind: 'early', mine: true, autoClaimAt: m.head!.at + EARLY_AUTO_CLAIM_MS });
    expect(attempts).toHaveLength(1);
    expect((await sP.concede()).ok).toBe(true);
  }, 60_000);

  it("integrate's call: OnlineMatchController.whenReady(session, {attach}) starts the claims in play (the early auto-advance) and stops them with the controller", async () => {
    const mid = await pair(alice, bob);
    const sA = session(alice, mid);
    const sB = session(bob, mid);
    const attempts = new Map<string, ClaimAttempt[]>([[alice.uid, []], [bob.uid, []]]);
    const options = (p: Player): OnlineMatchControllerOptions => ({
      attach: (s) => attachResilience(s, {
        client: p.client, visibility: null, logger: { warn: () => {}, info: () => {} },
        onAttempt: (a) => attempts.get(p.uid)!.push(a),
      }),
    });
    const readyA = OnlineMatchController.whenReady(sA, options(alice));
    const readyB = OnlineMatchController.whenReady(sB, options(bob));
    await sA.start();
    await sB.start();
    const [cA, cB] = await Promise.all([readyA, readyB]);
    expect(cA?.claimsTimeouts).toBe(true);
    expect(cB?.claimsTimeouts).toBe(true);
    // The picks through the controller (selectAncient while picking is the handshake pick).
    expect(await cA!.act({ t: 'selectAncient', defId: 'misty_isle' })).toMatchObject({ ok: true });
    expect(await cB!.act({ t: 'selectAncient', defId: 'nest_of_swarm' })).toMatchObject({ ok: true });
    await until('both playing', () => [sA.phase, sB.phase], (ps) => ps.every((p) => p === 'playing'));
    const first = toActOf(sA.state()!);
    const startAt = sA.head()!.at;

    // Nobody touches anything: the first player's replenish and draw steps advance by themselves.
    await until('two early claims applied', () => Math.min(sA.seq(), sB.seq()), (n) => n >= 2, 10_000);
    const m = await readMatch(mid);
    const [e1, e2] = log(m);
    expect([e1, e2].map((e) => [e.t, e.by])).toEqual([['claimTimeout', first], ['claimTimeout', first]]);
    expect(e1.at - startAt).toBeGreaterThanOrEqual(EARLY_AUTO_CLAIM_MS - 100);
    expect(e1.at - startAt).toBeLessThan(EARLY_AUTO_CLAIM_MS + SLACK_MS);
    expect(e2.at - e1.at).toBeLessThan(EARLY_AUTO_CLAIM_MS + SLACK_MS);
    expect(attempts.get(first)!.slice(0, 2).map((a) => [a.ifSeq, a.result.ok])).toEqual([[0, true], [1, true]]);

    // Disposing the controllers disposes the attached watchers: no more claims.
    cA!.dispose();
    cB!.dispose();
    const seen = log(await readMatch(mid)).length;
    await sleep(L.turnMs + 500);
    expect(log(await readMatch(mid))).toHaveLength(seen);
  }, 60_000);

  it("a player who stays while the opponent leaves: both clocks run, the AFK-ending strike waits, and the abandon claim wins (abandonMs = afkLimit × turnShownMs)", async () => {
    // The production ratio (3 × 30 s = 90 s) on TEST_LIMITS' clock: abandonMs 6 s.
    // Before the fix, the stayer's own third strike landed first: the leaver won by afk, final.
    limits = { ...L, ...LONG_WINDOW, abandonMs: L.afkLimit * L.turnShownMs };
    await loadRules(limits);
    try {
      const attempts = new Map<string, ClaimAttempt[]>([[alice.uid, []], [bob.uid, []]]);
      const watchers = new Map<string, Resilience>();
      const { mid, P, W, sP, sW } = await startMatch((sA, sB) => {
        watchers.set(alice.uid, attach(sA, alice, { onAttempt: (a) => attempts.get(alice.uid)!.push(a) }));
        watchers.set(bob.uid, attach(sB, bob, { onAttempt: (a) => attempts.get(bob.uid)!.push(a) }));
      });
      const rP = watchers.get(P.uid)!;
      // P stays; its replenish and draw steps advance by themselves, then it idles in play1.
      await until("P's play1", () => {
        const st = sP.state();
        const h = sP.head();
        return !!st && !!h && h.seq === sP.seq() && h.toAct === P.uid && getPending(st)?.kind === 'main';
      }, Boolean, 10_000);
      const H = sP.head()!.at;
      const seqH = sP.seq();
      // W leaves for the lobby a second later (the match screen's destroy: its watchers, then the session).
      await sleep(1_000);
      watchers.get(W.uid)!.dispose();
      await sW.dispose();
      await until('P sees W off', () => sP.opponentPresence()?.on === false);
      const off = sP.opponentPresence()!.at;
      const banner = rP.view().abandon;
      expect(banner).toMatchObject({ opponentOff: true, willClaim: true, claimAt: off + limits.abandonMs + DEADLINE_MARGIN_MS });
      let held: { seq: number | null; timeouts: number } | null = null;
      rP.subscribe((v) => {
        if (v.turn.afkHeld && !held) held = { seq: v.turn.seq, timeouts: sP.state()?.timeouts?.[P.uid] ?? 0 };
      });

      // Two strikes go out at turnShownMs; the third would hand W the match (afk): held until the abandon claim.
      await until('a result', () => sP.result()?.claim ?? null, Boolean, 20_000);
      expect(sP.result()!.claim).toMatchObject({ w: P.uid, why: 'abandon', by: P.uid });
      expect(held).toEqual({ seq: seqH + 2, timeouts: L.afkLimit - 1 });
      const m = await readMatch(mid);
      const tail = log(m).filter((e) => e.n > seqH);
      expect(tail.map((e) => [e.t, e.by])).toEqual([['claimTimeout', P.uid], ['claimTimeout', P.uid], ['claimAbandon', P.uid]]);
      expect(tail[0].at - H).toBeGreaterThanOrEqual(L.turnShownMs - 100);
      expect(tail[0].at - H).toBeLessThan(L.turnShownMs + SLACK_MS);
      expect(tail[1].at - tail[0].at).toBeGreaterThanOrEqual(L.turnShownMs - 100);
      expect(tail[1].at - tail[0].at).toBeLessThan(L.turnShownMs + SLACK_MS);
      expect(tail[2].at - off).toBeGreaterThanOrEqual(limits.abandonMs);
      expect(tail[2].at - off).toBeLessThan(limits.abandonMs + SLACK_MS);
      expect(m.result!.claim).toMatchObject({ w: P.uid, why: 'abandon', by: P.uid, seq: tail[2].n });
      expect(attempts.get(P.uid)!.map((a) => [a.action, a.ifSeq, a.result.ok])).toEqual([
        ['claimTimeout', 0, true], ['claimTimeout', 1, true], ['claimTimeout', seqH, true], ['claimTimeout', seqH + 1, true],
        ['claimAbandon', seqH + 2, true],
      ]);
      expect(attempts.get(W.uid)).toEqual([]);
      // A forfeit: final at once, for the player who stayed.
      expect(sP.outcome).toEqual({ kind: 'final', w: P.uid, why: 'abandon' });
      expect(matchOutcome(m.meta, m.result, m.presence, tail[2].at, limits)).toEqual({ kind: 'final', w: P.uid, why: 'abandon' });
    } finally {
      limits = L;
      await loadRules(L);
    }
  }, 60_000);

  it('at maxSeq the watchers send nothing, and the session voids the match (maxseq): no contest, both locks cleared', async () => {
    // The real rules with a short log (4 moves); every window stays TEST_LIMITS'.
    limits = { ...L, maxSeq: 4 };
    await loadRules(limits);
    try {
      const attempts: ClaimAttempt[] = [];
      const { mid, P, sP, sW } = await startMatch((sA, sB) => {
        attach(sA, alice, { onAttempt: (a) => attempts.push(a) });
        attach(sB, bob, { onAttempt: (a) => attempts.push(a) });
      });
      // The pending player fills the log by hand: replenish, draw, play1, play2, end.
      for (let n = 1; n <= 4; n++) expect(await sP.submit({ t: 'advancePhase' })).toMatchObject({ ok: true, seq: n });
      expect(await sP.submit({ t: 'advancePhase' })).toMatchObject({ ok: false });
      await until('no contest on both sides', () => [sP.outcome, sW.outcome], (o) => o.every((x) => x.kind === 'nocontest'));
      const m = await readMatch(mid);
      expect(m.result!.void).toMatchObject({ why: 'maxseq' });
      expect(log(m).map((e) => [e.t, e.by])).toEqual(Array.from({ length: 4 }, () => ['advancePhase', P.uid]));
      // P was due to claim its end step at turnShownMs: past it now, and nothing was sent.
      await sleep(Math.max(0, m.head!.at + L.turnShownMs + 500 - P.serverNow()));
      expect(attempts).toEqual([]);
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
