// The turn window on the emulators with the REAL rules (CONTRACT.md §4.7 rule 3,
// §6.6, §6.8): a player who keeps priority past windowMs is timed out, step by
// step, also before the turn time has passed, and both clients agree that this
// is honest.
//
// Skipped unless FIREBASE_DATABASE_EMULATOR_HOST is set. Run by path, e.g. from willow/:
//   FIREBASE_DATABASE_EMULATOR_HOST=127.0.0.1:9100 FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9199 \
//     nice -n 19 npx vitest run test/match/resilience/window.emulator.test.ts
// Uses this folder's project only (demo-scape-match-res, or MATCH_RES_PROJECT_ID),
// with the generator's rules for TEST_LIMITS: turn time 3 s, window 9 s. The
// tests share two players and run in order.
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { AncientId, GameAction } from '../../../src/game/actions/types';
import { TEST_LIMITS as L, type MatchNode } from '../../../src/net/contract';
import type { OnlineMatchSession } from '../../../src/match/online/session';
import { toActOf } from '../../../src/match/online/moves';
import { attachResilience, type Resilience } from '../../../src/match/online/resilience';
import { movesOf } from '../../lib/log';
import { quietLog, turnPlan } from './fixtures';
import {
  DB_HOST, claimsOf, createPlayer, emulatorConfig, loadRules, pair, readMatch, rest, sessionFor, until, type Player,
} from './emulator';

/** Network and timer slack for "about this long after" checks on a local emulator. */
const SLACK_MS = 900;

describe.skipIf(!DB_HOST)('the turn window on the emulators', () => {
  let alice: Player;
  let bob: Player;
  const sessions: OnlineMatchSession[] = [];
  const attached: Resilience[] = [];

  const session = (p: Player, mid: string) => {
    const s = sessionFor(p, mid, L);
    sessions.push(s);
    return s;
  };
  const attach = (s: OnlineMatchSession, p: Player) => {
    const r = attachResilience(s, { client: p.client, visibility: null, logger: quietLog() });
    attached.push(r);
    return r;
  };

  async function inSync(a: OnlineMatchSession, b: OnlineMatchSession): Promise<number> {
    const [n] = await until(
      'both sessions at the head',
      () => [a.seq(), b.seq(), a.head()?.seq ?? -1, b.head()?.seq ?? -1],
      ([x, y, hx, hy]) => x >= 0 && x === y && x === hx && y === hy,
    );
    return n;
  }

  /** The first of `actions` that the session takes. */
  async function submitFirst(s: OnlineMatchSession, actions: readonly GameAction[]): Promise<GameAction> {
    for (const action of actions) if ((await s.submit(action)).ok) return action;
    throw new Error(`none of these was legal: ${actions.map((a) => a.t).join(', ')}`);
  }

  const sideOf = (s: OnlineMatchSession, uid: string) => (s.state()!.player1 === uid ? s.state()!.p1State : s.state()!.p2State);

  /** Three cards of `uid`'s hand, without `keep`, for a new one: three times from the seven cards of the start, or two with one of them kept. */
  function threeForOne(s: OnlineMatchSession, uid: string, keep?: string): GameAction[] {
    const [x, y, z] = sideOf(s, uid).hand.filter((c) => c.id !== keep);
    return z ? [{ t: 'discardThree', cardIds: [x.id, y.id, z.id] }] : [];
  }

  /** A move that is no pass, for a player with a creature: it goes into the ritual zone, or comes back. This can go on for ever. */
  function stepKeeper(s: OnlineMatchSession, uid: string): GameAction[] {
    const { ritualZone: [laid], battlefield: [creature] } = sideOf(s, uid);
    return [laid ? { t: 'ritualRemove', cardId: laid.id } : { t: 'ritualAdd', cardId: creature.id }];
  }

  /**
   * Pairs the two, runs both to play, and names who acts first (P, from `startAt` on) and who waits (W).
   * With Misty Isle neither has a creature: P's play 1 leads straight to play 2.
   */
  async function startMatch(ancient: AncientId = 'misty_isle') {
    const mid = await pair(alice, bob);
    const sA = session(alice, mid);
    const sB = session(bob, mid);
    await sA.start();
    await sB.start();
    await until('both picking', () => [sA.phase, sB.phase], (ps) => ps.every((p) => p === 'picking'));
    expect(await sA.pick(ancient)).toEqual({ ok: true });
    expect(await sB.pick(ancient)).toEqual({ ok: true });
    await until('both playing', () => [sA.phase, sB.phase], (ps) => ps.every((p) => p === 'playing'));
    await inSync(sA, sB);
    const P = toActOf(sA.state()!) === alice.uid ? alice : bob;
    const W = P === alice ? bob : alice;
    return { mid, P, W, sP: P === alice ? sA : sB, sW: P === alice ? sB : sA, startAt: sA.head()!.at };
  }

  /**
   * A match in P's first turn, where three waits for P make one window, from `startAt` on. P has two Insects.
   * Before the attackers W has answered P's pass with its Ancient and then passed, so P's next pass ends that
   * step. The attackers are P's alone to choose, and with none P's play 2 follows.
   */
  async function beforeTheAttack() {
    const match = await startMatch('nest_of_swarm');
    const { P, sP, sW } = match;
    const [pass, useAncient] = [{ t: 'passPriority' }, { t: 'useAncient' }] as const;
    for (const [s, move] of [[sP, useAncient], [sP, pass], [sW, pass], [sP, pass], [sW, useAncient], [sW, pass]] as const) {
      await submitFirst(s, [move]);
      await inSync(sP, sW);
    }
    expect(sP.state()).toMatchObject({ currentTurn: P.uid, combatStep: 'pre', priorityPlayer: P.uid });
    // P's window begins with W's last move.
    expect(sP.head()!.ws).toBe(sP.head()!.at);
    return { ...match, startAt: sP.head()!.ws };
  }

  /** The log as the owner reads it, in seq order. */
  const log = (m: MatchNode) => movesOf(m.meta, m.actions);

  beforeAll(async () => {
    await loadRules(L);
    await rest('', 'PUT', null);
    const config = emulatorConfig();
    alice = await createPlayer(config, 'alice');
    bob = await createPlayer(config, 'bob');
  }, 60_000);

  afterEach(async () => {
    for (const r of attached.splice(0)) r.dispose();
    for (const p of [alice, bob]) p.skew = 0;
    for (const s of sessions.splice(0)) await s.dispose();
  });

  afterAll(async () => {
    for (const r of attached.splice(0)) r.dispose();
    for (const s of sessions.splice(0)) await s.dispose().catch(() => {});
    await alice?.close();
    await bob?.close();
  });

  it("the waiting player's clock 2 s ahead, the other idle past the window: the timeout before the turn time is honest, and the match goes on", async () => {
    const { mid, P, W, sP, sW, startAt } = await startMatch();
    // P's client sends nothing by itself (no watcher): what times P out is W's claim.
    W.skew = 2_000;
    // Only while W waits. With a turn time of 2 s that clock would time W's own wait out
    // at once, and W is to pass by hand below. Before the watcher, so it looks second.
    sW.onChange(() => {
      if (sW.state()?.priorityPlayer === W.uid) W.skew = 0;
    });
    const attempts = claimsOf(sW);
    const r = attach(sW, W);
    // One claim is enough: the rest of the match is played by hand.
    sW.subscribe((u) => {
      if (u.move?.action.t === 'claimTimeout') r.dispose();
    });

    // P acts before every turn time runs out and never passes, then idles, still in play 1. Its last
    // action is so late that the window ends well before the turn time of that action does.
    const ancient = (): GameAction[] => [{ t: 'useAncient' }];
    const threeCards = () => threeForOne(sP, P.uid);
    for (const [at, move] of [[1_800, threeCards], [3_600, threeCards], [5_400, threeCards], [7_400, ancient]] as const) {
      await sleep(Math.max(0, startAt + at - P.serverNow()));
      await submitFirst(sP, move());
    }
    await until('the claim in the log', () => sP.head()?.seq ?? 0, (n) => n >= 5);

    const entries = log(await readMatch(mid));
    const last = entries[3];
    const claim = entries[4];
    expect(entries.slice(0, 5).map((e) => [e.t, e.by])).toEqual([
      ['discardThree', P.uid], ['discardThree', P.uid], ['discardThree', P.uid], ['useAncient', P.uid], ['claimTimeout', W.uid],
    ]);
    // The case this test is for: the rules took it by the window, before the turn time.
    expect(claim.at - startAt).toBeGreaterThanOrEqual(L.windowMs);
    expect(claim.at - last.at).toBeLessThan(L.turnMs);

    // Both clients keep playing: no dispute, no result.
    await until('both clients past the claim', () => [sP.seq() >= 5 || !!sP.finding, sW.seq() >= 5 || !!sW.finding], (v) => v.every(Boolean));
    expect([sP.finding, sW.finding]).toEqual([null, null]);
    expect([sP.outcome, sW.outcome]).toEqual([{ kind: 'open' }, { kind: 'open' }]);
    expect([sP.phase, sW.phase]).toEqual(['playing', 'playing']);
    expect((await readMatch(mid)).result ?? null).toBeNull();
    // The timeout was P's pass and no more: W is asked, still in P's play 1.
    expect(sP.state()).toMatchObject({ currentTurn: P.uid, phase: 'play1', priorityPlayer: W.uid });
    // P is slow, not away: no AFK strike.
    expect(sP.state()!.timeouts?.[P.uid] ?? 0).toBe(0);
    // W passes too, and P's next step begins.
    expect(await sW.submit({ t: 'passPriority' })).toMatchObject({ ok: true, seq: 6 });
    expect(await inSync(sP, sW)).toBe(6);
    expect(sP.state()).toEqual(sW.state());
    expect(sP.state()).toMatchObject({ currentTurn: P.uid, phase: 'play2', priorityPlayer: P.uid });
    // One claim was taken. The others came too early: refused by the rules, or not sent
    // because P had just moved.
    expect(attempts.filter((a) => a.result.ok)).toHaveLength(1);
    const why = attempts.flatMap((a) => (a.result.ok ? [] : [a.result.code]));
    expect(why).toContain('refused');
    expect(why.filter((code) => code !== 'refused' && code !== 'stale')).toEqual([]);
  }, 60_000);

  /**
   * P acts before every deadline and never hands priority over, until the window is over.
   * The shown turn time is 2 s, the waiting player's 3 s.
   */
  it.each([
    ['their own client claims the steps that are left, at the shown end of the window', true],
    ['their client claims nothing, so the waiting player does, at the end of the window', false],
  ] as const)('a player who acts before every deadline: %s; they lose those steps, not the match, and play on in the next one', async (_label, ownClient) => {
    const { mid, P, W, sP, sW, startAt } = await beforeTheAttack();
    const claims = [claimsOf(sW), claimsOf(sP)];
    attach(sW, W);
    if (ownClient) attach(sP, P);
    let handedOver = 0; // the seq that ended P's window
    sW.subscribe((u) => {
      if (u.move && handedOver === 0 && toActOf(u.state) === W.uid) handedOver = u.move.seq;
    });
    const over = startAt + (ownClient ? L.windowShownMs : L.windowMs);
    const byHand: number[] = [];
    for (;;) {
      // 1.4 s after each head, or 2.2 s when only W's claims could come first.
      const due = sP.head()!.at + (ownClient ? 1_400 : 2_200);
      if (due > over - 300) break;
      await sleep(Math.max(0, due - P.serverNow()));
      // The first move is a pass, and the window goes on all the same: W has passed already, and the attackers are P's to choose.
      await submitFirst(sP, byHand.length === 0 ? [{ t: 'passPriority' }] : stepKeeper(sP, P.uid));
      byHand.push(sP.seq());
    }
    expect(byHand.length).toBeGreaterThanOrEqual(3);
    expect(sP.state()).toMatchObject({ currentTurn: P.uid, combatStep: 'attackers', priorityPlayer: P.uid });
    expect(sP.head()!.ws).toBe(startAt);
    const last = sP.seq();

    await until('W is asked', () => handedOver, (seq) => seq > 0, 10_000);
    await inSync(sP, sW);
    // The attackers and P's play 2 went in one run of claims by the same client, from the window's end on.
    const entries = log(await readMatch(mid));
    const run = entries.slice(last, handedOver);
    expect(run.map((e) => [e.t, e.by])).toEqual(Array.from({ length: 2 }, () => ['claimTimeout', ownClient ? P.uid : W.uid]));
    expect(sP.state()).toMatchObject({ currentTurn: P.uid, phase: 'play2', priorityPlayer: W.uid });
    // By the window: the turn time of P's last move had not passed.
    expect(run[0].at - entries[last - 1].at).toBeLessThan(ownClient ? L.turnShownMs : L.turnMs);
    let from = over;
    for (const e of run) {
      // The server stamps the claim when it arrives; a client's clock estimate may be a few ms off.
      expect(e.at).toBeGreaterThanOrEqual(from - 100);
      expect(e.at).toBeLessThan(from + SLACK_MS);
      from = e.at;
    }
    // No strike, no dispute, nothing decided.
    expect(sP.state()!.timeouts?.[P.uid] ?? 0).toBe(0);
    expect([sP.finding, sW.finding]).toEqual([null, null]);
    expect([sP.outcome.kind, sW.outcome.kind]).toEqual(['open', 'open']);

    // W passes, then P plays on in its end step as if nothing had happened.
    expect(await sW.submit({ t: 'passPriority' })).toMatchObject({ ok: true });
    await until("P's next step", () => toActOf(sP.state()!) === P.uid && sP.seq() === sP.head()?.seq);
    await submitFirst(sP, stepKeeper(sP, P.uid));
    await inSync(sP, sW);
    expect(sP.state()).toEqual(sW.state());
    expect(sP.state()).toMatchObject({ currentTurn: P.uid, phase: 'end', priorityPlayer: P.uid });
    expect(sP.state()!.timeouts?.[P.uid] ?? 0).toBe(0);
    // A whole window again: it started when W passed.
    expect(turnPlan(sW)).toMatchObject({ pending: P.uid, claimAt: sW.head()!.at + L.turnMs, byWindow: false });
    expect(claims.flat().filter((c) => !c.result.ok)).toEqual([]);
    expect((await sP.concede()).ok).toBe(true);
  }, 60_000);

  it('a player who does nothing from the start of their window: its end takes the strikes, and both clients agree that the match ends by AFK', async () => {
    const { mid, P, W, sP, sW, startAt } = await beforeTheAttack();
    const before = sP.seq();
    // P's client claims nothing either (no watcher), so W's does it all.
    const strikes: number[] = [];
    sP.subscribe((u) => {
      if (u.move) strikes.push(u.state.timeouts?.[P.uid] ?? 0);
    });
    attach(sW, W);
    // W's claim is final once P has confirmed it.
    await until('the end on both sides', () => [sP.outcome.kind, sW.outcome.kind], (kinds) => kinds.every((k) => k === 'final' || k === 'nocontest'), 30_000);

    const m = await readMatch(mid);
    const entries = log(m).slice(before);
    expect(entries.map((e) => [e.t, e.by])).toEqual(Array.from({ length: 3 }, () => ['claimTimeout', W.uid]));
    // The step before the attackers and the attackers went by the turn time. Play 2 went by the window, before its turn time.
    const waited = entries.map((e, i) => e.at - (i === 0 ? startAt : entries[i - 1].at));
    expect(waited.map((ms) => ms >= L.turnMs)).toEqual([true, true, false]);
    expect(entries[2].at - startAt).toBeGreaterThanOrEqual(L.windowMs);
    expect(entries[2].at - startAt).toBeLessThan(L.windowMs + SLACK_MS);
    expect(strikes).toEqual([1, 2, 3]);

    // No dispute: the same end for both, claimed by W and confirmed by P.
    expect([sP.finding, sW.finding]).toEqual([null, null]);
    const won = { kind: 'final', w: W.uid, why: 'afk' };
    expect([sP.outcome, sW.outcome]).toEqual([won, won]);
    expect(m.result!.claim).toMatchObject({ w: W.uid, why: 'afk', by: W.uid, seq: before + 3, h: m.head!.h });
    expect(m.result!.ok?.[P.uid]).toBeTypeOf('number');
    expect(sP.state()).toEqual(sW.state());
    expect(sP.state()).toMatchObject({ winner: W.uid, endReason: 'afk' });
  }, 60_000);

  it('an honest turn longer than the window, with priority handed over on the way, is not touched', async () => {
    // P needs a card for W to answer (an Ancient asks nobody): an Ignite or a Spike. Two hands in three have one.
    let match = await startMatch();
    const asking = () => sideOf(match.sP, match.P.uid).hand.find((c) => c.defId === 'ignite' || c.defId === 'spike');
    for (let i = 0; i < 12 && !asking(); i++) {
      expect((await match.sP.concede()).ok).toBe(true);
      match = await startMatch();
    }
    const { mid, P, W, sP, sW, startAt } = match;
    const card = asking()!;
    expect(card).toBeDefined();
    attach(sP, P);
    attach(sW, W);
    // In P's turn W answers whatever it is asked, at once.
    sW.onChange(() => {
      const s = sW.state();
      if (s?.currentTurn === P.uid && toActOf(s) === W.uid && sW.seq() === sW.head()?.seq) void sW.submit({ t: 'passPriority' }, { ifSeq: sW.seq() });
    });
    // P takes 1.5 s over every move.
    const after = async (act: () => Promise<unknown>) => {
      const seq = sP.seq();
      await sleep(Math.max(0, sP.head()!.at + 1_500 - P.serverNow()));
      expect(sP.seq()).toBe(seq);
      await act();
    };
    /** P's pass, and W's: P has a whole window again, from W's pass on. */
    const askW = async (pass: GameAction) => {
      await after(() => submitFirst(sP, [pass]));
      await until('W has answered', () => toActOf(sP.state()!) === P.uid && sP.seq() === sP.head()?.seq);
      const back = sP.head()!;
      expect(back.ws).toBe(back.at);
    };
    for (let i = 0; i < 2; i++) await after(() => submitFirst(sP, threeForOne(sP, P.uid, card.id)));
    await after(() => submitFirst(sP, [{ t: 'playCard', cardId: card.id, target: 'opponent' }]));
    // Whoever casts a card keeps priority: only the pass after it, the fourth move, asks W, late in the first window.
    expect(sP.head()).toMatchObject({ toAct: P.uid, ws: startAt });
    await askW({ t: 'passPriority' });
    expect(sP.head()!.ws).toBeGreaterThan(startAt + 5_000);
    expect(sP.state()).toMatchObject({ phase: 'play1', stack: [] }); // both have passed: the spell has resolved
    while (sP.state()!.phase !== 'end') await askW({ t: 'advancePhase' });
    await after(() => submitFirst(sP, [{ t: 'advancePhase' }]));
    await until("W's turn", () => sP.state()!.currentTurn === W.uid && sP.seq() === sP.head()?.seq);

    const entries = log(await readMatch(mid));
    const ended = entries.find((e) => e.n === sP.seq())!;
    expect(ended.at - startAt).toBeGreaterThan(L.windowMs);
    // Nothing was claimed. W was asked over the spell, and at the end of play 1, play 2 and the end step.
    expect(entries.filter((e) => e.t === 'claimTimeout' && e.n <= ended.n)).toEqual([]);
    expect(entries.filter((e) => e.by === W.uid && e.n <= ended.n).map((e) => e.t)).toEqual(Array.from({ length: 4 }, () => 'passPriority'));
    expect(sP.state()!.timeouts?.[P.uid] ?? 0).toBe(0);
    expect([sP.outcome.kind, sW.outcome.kind]).toEqual(['open', 'open']);
    expect((await sP.concede()).ok).toBe(true);
  }, 60_000);
});
