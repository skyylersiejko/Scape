// The turn window on the emulators with the REAL rules (CONTRACT.md §4.7 rule 3,
// §6.6, §6.8): a player who keeps the turn past windowMs is timed out, also
// before the turn time has passed, and both clients agree that this is honest.
//
// Skipped unless FIREBASE_DATABASE_EMULATOR_HOST is set. Run by path, e.g. from bot-demo/:
//   FIREBASE_DATABASE_EMULATOR_HOST=127.0.0.1:9100 FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9199 \
//     nice -n 19 npx vitest run test/match/resilience/window.emulator.test.ts
// Uses this folder's project only (demo-scape-match-res, or MATCH_RES_PROJECT_ID),
// with the generator's rules for TEST_LIMITS: turn time 3 s, window 9 s. The
// tests share two players and run in order.
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { GameAction } from '../../../src/game/actions/types';
import { getPending } from '../../../src/game/pending';
import { TEST_LIMITS as L, actionEntries, type ActionEntry, type MatchNode } from '../../../src/net/contract';
import type { OnlineMatchSession } from '../../../src/match/online/session';
import { toActOf } from '../../../src/match/online/moves';
import {
  attachResilience, type ClaimAttempt, type Resilience, type ResilienceOptions,
} from '../../../src/match/online/resilience';
import {
  DB_HOST, createPlayer, emulatorConfig, loadRules, pair, readMatch, rest, sessionFor, until, type Player,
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
  const attach = (s: OnlineMatchSession, p: Player, options: ResilienceOptions = {}) => {
    const r = attachResilience(s, { client: p.client, visibility: null, logger: { warn: () => {}, info: () => {} }, ...options });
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

  /** Moves of the turn player that keep the turn, the ones that stay in the main phase first. */
  function turnKeepers(s: OnlineMatchSession, uid: string): GameAction[] {
    const st = s.state()!;
    const me = sideOf(s, uid);
    const land = me.hand.find((c) => c.defId === 'landscape');
    const here = me.battlefield.find((c) => c.defId === 'landscape');
    return [
      ...(me.ancient ? [{ t: 'sacrificeAncient' } as const] : []),
      ...(land ? [{ t: 'playCard', cardId: land.id } as const] : []),
      ...(here ? [{ t: 'sacrificeLandscape', cardId: here.id } as const] : []),
      ...(st.phase === 'end' ? [] : [{ t: 'advancePhase' } as const]),
    ];
  }

  /** Pairs the two, runs both to play, and names who acts first (P) and who waits (W). Neither has a creature: no Nest of Swarm. */
  async function startMatch() {
    const mid = await pair(alice, bob);
    const sA = session(alice, mid);
    const sB = session(bob, mid);
    await sA.start();
    await sB.start();
    await until('both picking', () => [sA.phase, sB.phase], (ps) => ps.every((p) => p === 'picking'));
    expect(await sA.pick('misty_isle')).toEqual({ ok: true });
    expect(await sB.pick('misty_isle')).toEqual({ ok: true });
    await until('both playing', () => [sA.phase, sB.phase], (ps) => ps.every((p) => p === 'playing'));
    await inSync(sA, sB);
    const P = toActOf(sA.state()!) === alice.uid ? alice : bob;
    const W = P === alice ? bob : alice;
    return { mid, P, W, sP: P === alice ? sA : sB, sW: P === alice ? sB : sA, startAt: sA.head()!.at };
  }

  /** The log as the owner reads it, in seq order. */
  function log(m: MatchNode): ActionEntry[] {
    return actionEntries(m.actions).map(([, e]) => e as ActionEntry);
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
    // Only while W waits. With a turn time of 2 s that clock would time W's own turn out
    // at once, and W is to play on by hand below. Before the watcher, so it looks second.
    sW.onChange(() => {
      if (sW.state()?.currentTurn === W.uid) W.skew = 0;
    });
    const attempts: ClaimAttempt[] = [];
    const r = attach(sW, W, {
      abandon: false,
      onAttempt: (a) => {
        attempts.push(a);
        if (a.result.ok) r.dispose();
      },
    });

    // P acts before every turn time runs out, then idles. Its last action is so
    // late that the window ends well before the turn time of that action does.
    for (const at of [1_800, 3_600, 5_400, 7_400]) {
      await sleep(Math.max(0, startAt + at - P.serverNow()));
      expect(await sP.submit({ t: 'advancePhase' })).toMatchObject({ ok: true });
    }
    await until('the claim in the log', () => sP.head()?.seq ?? 0, (n) => n >= 5);

    const entries = log(await readMatch(mid));
    const last = entries[3];
    const claim = entries[4];
    expect(entries.slice(0, 5).map((e) => [e.t, e.by])).toEqual([
      ...Array.from({ length: 4 }, () => ['advancePhase', P.uid]),
      ['claimTimeout', W.uid],
    ]);
    // The case this test is for: the rules took it by the window, before the turn time.
    expect(claim.at - startAt).toBeGreaterThanOrEqual(L.windowMs);
    expect(claim.at - last.at).toBeLessThan(L.turnMs);

    // Both clients keep playing: no dispute, no result, and the turn has passed to W.
    await until('both clients past the claim', () => [sP.seq() >= 5 || !!sP.finding, sW.seq() >= 5 || !!sW.finding], (v) => v.every(Boolean));
    expect([sP.finding, sW.finding]).toEqual([null, null]);
    expect([sP.outcome, sW.outcome]).toEqual([{ kind: 'open' }, { kind: 'open' }]);
    expect([sP.phase, sW.phase]).toEqual(['playing', 'playing']);
    expect((await readMatch(mid)).result ?? null).toBeNull();
    expect(sP.state()!.currentTurn).toBe(W.uid);
    // P is slow, not away: the timeout took the rest of the turn and no AFK strike.
    expect(sP.state()!.timeouts?.[P.uid] ?? 0).toBe(0);
    expect(await sW.submit({ t: 'advancePhase' })).toMatchObject({ ok: true, seq: 6 });
    expect(await inSync(sP, sW)).toBe(6);
    expect(sP.state()).toEqual(sW.state());
    // One claim was taken. The others came too early: refused by the rules, or not sent
    // because P had just moved.
    expect(attempts.filter((a) => a.result.ok)).toHaveLength(1);
    const why = attempts.flatMap((a) => (a.result.ok ? [] : [a.result.code]));
    expect(why).toContain('refused');
    expect(why.filter((code) => code !== 'refused' && code !== 'stale')).toEqual([]);
  }, 60_000);

  /**
   * P acts before every deadline and never hands the turn over, until the window is over.
   * The shown turn time is 2 s; P's own client, when it runs, also advances the replenish
   * and draw steps after 1 s. The waiting player's turn time is 3 s.
   */
  it.each([
    ['their own client claims the steps that are left, at the shown end of the window', true],
    ['their client claims nothing, so the waiting player does, at the end of the window', false],
  ] as const)('a player who acts before every deadline: %s; they lose the turn, not the match, and play on in the next one', async (_label, ownClient) => {
    const { mid, P, W, sP, sW, startAt } = await startMatch();
    const refused: ClaimAttempt[] = [];
    const onAttempt = (a: ClaimAttempt) => {
      if (!a.result.ok) refused.push(a);
    };
    const rW = attach(sW, W, { onAttempt });
    if (ownClient) attach(sP, P, { onAttempt });
    let handedOver = 0; // the seq that ended P's turn
    sW.subscribe((u) => {
      if (u.move && handedOver === 0 && u.state.currentTurn === W.uid) handedOver = u.move.seq;
    });
    const over = startAt + (ownClient ? L.windowShownMs : L.windowMs);
    const byHand: number[] = [];
    for (;;) {
      // 1.4 s after each head, or 2.2 s when only W's claims could come first.
      const due = sP.head()!.at + (ownClient ? 1_400 : 2_200);
      if (due > over - 300) break;
      const seq = sP.seq();
      await sleep(Math.max(0, due - P.serverNow()));
      if (sP.seq() !== seq) continue; // its own client advanced a replenish or draw step
      await submitFirst(sP, turnKeepers(sP, P.uid));
      byHand.push(sP.seq());
    }
    expect(byHand.length).toBeGreaterThanOrEqual(3);
    expect(sP.state()!.currentTurn).toBe(P.uid);
    const last = sP.seq();

    await until("W's turn", () => handedOver, (seq) => seq > 0, 10_000);
    await inSync(sP, sW);
    // The rest of the turn went in one run of claims by the same client, from the window's end on.
    const run = log(await readMatch(mid)).slice(last, handedOver);
    expect(run.length).toBeGreaterThanOrEqual(1);
    expect(run.map((e) => [e.t, e.by])).toEqual(run.map(() => ['claimTimeout', ownClient ? P.uid : W.uid]));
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

    // W's turn (its client advances the first two steps), then P plays on as if nothing had happened.
    await until("W's play1", () => getPending(sW.state()!)?.kind, (k) => k === 'main', 10_000);
    expect(await sW.submit({ t: 'endTurn' })).toMatchObject({ ok: true });
    await until("P's next turn", () => sP.state()!.currentTurn === P.uid && sP.seq() === sP.head()?.seq);
    await submitFirst(sP, turnKeepers(sP, P.uid));
    await inSync(sP, sW);
    expect(sP.state()).toEqual(sW.state());
    expect(sP.state()).toMatchObject({ currentTurn: P.uid });
    expect(sP.state()!.timeouts?.[P.uid] ?? 0).toBe(0);
    // A whole window again: it started when W ended its turn.
    expect(rW.view().turn).toMatchObject({ pending: P.uid, claimAt: sW.head()!.at + L.turnMs });
    expect(rW.view().turn).not.toHaveProperty('byWindow');
    expect(refused).toEqual([]);
    expect((await sP.concede()).ok).toBe(true);
  }, 60_000);

  it('a player who does nothing from the start of their window: its end takes the strikes, and both clients agree that the match ends by AFK', async () => {
    const { mid, P, W, sP, sW, startAt } = await startMatch();
    // P's client claims nothing either (no watcher), so W's does it all.
    const strikes: number[] = [];
    sP.subscribe((u) => {
      if (u.move) strikes.push(u.state.timeouts?.[P.uid] ?? 0);
    });
    attach(sW, W);
    await until('the end on both sides', () => [sP.outcome.kind, sW.outcome.kind], (kinds) => kinds.every((k) => k !== 'open'), 30_000);

    const m = await readMatch(mid);
    const entries = log(m);
    expect(entries.map((e) => [e.t, e.by])).toEqual(Array.from({ length: 5 }, () => ['claimTimeout', W.uid]));
    // The replenish and the draw step went by the turn time. The three steps that count went
    // by the window alone, in one run: none of them had its turn time.
    const waited = entries.map((e, i) => e.at - (i === 0 ? startAt : entries[i - 1].at));
    expect(waited.map((ms) => ms >= L.turnMs)).toEqual([true, true, false, false, false]);
    for (const e of entries.slice(2)) {
      expect(e.at - startAt).toBeGreaterThanOrEqual(L.windowMs);
      expect(e.at - startAt).toBeLessThan(L.windowMs + 2 * SLACK_MS);
    }
    expect(strikes).toEqual([0, 0, 1, 2, 3]);

    // No dispute: the same end for both, claimed by W and confirmed by P.
    expect([sP.finding, sW.finding]).toEqual([null, null]);
    const won = { kind: 'final', w: W.uid, why: 'afk' };
    expect([sP.outcome, sW.outcome]).toEqual([won, won]);
    expect(m.result!.claim).toMatchObject({ w: W.uid, why: 'afk', by: W.uid, seq: 5, h: m.head!.h });
    expect(m.result!.ok?.[P.uid]).toBeTypeOf('number');
    expect(sP.state()).toEqual(sW.state());
    expect(sP.state()).toMatchObject({ winner: W.uid, endReason: 'afk' });
  }, 60_000);

  it('an honest turn longer than the window, with priority handed over on the way, is not touched', async () => {
    // P needs a card that hands priority to W (an Ancient hands over nothing): an Ignite or a Spike. Two hands in three have one.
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
    // W answers whatever P asks, at once.
    sW.onChange(() => {
      const kind = sW.state() && toActOf(sW.state()!) === W.uid ? getPending(sW.state()!)?.kind : undefined;
      if ((kind === 'respond' || kind === 'stack') && sW.seq() === sW.head()?.seq) void sW.submit({ t: 'passPriority' }, { ifSeq: sW.seq() });
    });
    await until("P's play1", () => getPending(sP.state()!)?.kind, (k) => k === 'main', 10_000);
    // P takes 1.5 s over every move. Its spell asks W, late in the first window.
    const after = async (act: () => Promise<unknown>) => {
      const seq = sP.seq();
      await sleep(Math.max(0, sP.head()!.at + 1_500 - P.serverNow()));
      expect(sP.seq()).toBe(seq);
      await act();
    };
    const land = sideOf(sP, P.uid).hand.find((c) => c.defId === 'landscape');
    if (land) await after(() => submitFirst(sP, [{ t: 'playCard', cardId: land.id }]));
    await after(() => submitFirst(sP, [{ t: 'playCard', cardId: card.id, target: 'opponent' }]));
    await until('W has answered', () => toActOf(sP.state()!) === P.uid && sP.seq() === sP.head()?.seq);
    const back = sP.head()!;
    expect(back.ws).toBe(back.at);
    expect(back.ws).toBeGreaterThan(startAt + 3_000);
    await after(() => submitFirst(sP, [{ t: 'passPriority' }])); // both have passed: the spell resolves
    await after(() => submitFirst(sP, [{ t: 'sacrificeAncient' }]));
    while (sP.state()!.phase !== 'end') await after(() => submitFirst(sP, [{ t: 'advancePhase' }]));
    await after(() => submitFirst(sP, [{ t: 'advancePhase' }]));

    expect(sP.state()!.currentTurn).toBe(W.uid);
    const entries = log(await readMatch(mid));
    const ended = entries.find((e) => e.n === sP.seq())!;
    expect(ended.at - startAt).toBeGreaterThan(L.windowMs);
    // Nothing was claimed but P's own replenish and draw steps.
    expect(entries.filter((e) => e.t === 'claimTimeout' && e.n <= ended.n).map((e) => [e.n, e.by])).toEqual([[1, P.uid], [2, P.uid]]);
    expect(sP.state()!.timeouts?.[P.uid] ?? 0).toBe(0);
    expect([sP.outcome.kind, sW.outcome.kind]).toEqual(['open', 'open']);
    expect((await sP.concede()).ok).toBe(true);
  }, 60_000);
});
