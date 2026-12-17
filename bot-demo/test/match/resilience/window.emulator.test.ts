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
import { TEST_LIMITS as L, actionEntries, type ActionEntry, type MatchNode } from '../../../src/net/contract';
import type { OnlineMatchSession } from '../../../src/match/online/session';
import { toActOf } from '../../../src/match/online/moves';
import {
  attachResilience, type ClaimAttempt, type Resilience, type ResilienceOptions,
} from '../../../src/match/online/resilience';
import {
  DB_HOST, createPlayer, emulatorConfig, loadRules, pair, readMatch, rest, sessionFor, until, type Player,
} from './emulator';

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

  /** Pairs the two, runs both to play, and names who acts first (P) and who waits (W). */
  async function startMatch() {
    const mid = await pair(alice, bob);
    const sA = session(alice, mid);
    const sB = session(bob, mid);
    await sA.start();
    await sB.start();
    await until('both picking', () => [sA.phase, sB.phase], (ps) => ps.every((p) => p === 'picking'));
    expect(await sA.pick('misty_isle')).toEqual({ ok: true });
    expect(await sB.pick('nest_of_swarm')).toEqual({ ok: true });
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
    // Every attempt before the window's end was refused by the rules, and only those.
    expect(attempts.filter((a) => a.result.ok)).toHaveLength(1);
    expect(attempts.filter((a) => !a.result.ok && a.result.code !== 'refused')).toEqual([]);
  }, 60_000);
});
