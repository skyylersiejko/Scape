// A player who stays must not lose by their own timeout to an opponent who left
// (finding C1 of the 2026-12-03 resilience review; the owner's rule: both
// clocks run). Production LIMITS: turnShownMs 30 s × afkLimit 3 = abandonMs
// 90 s, so a viewer idle from before the opponent left reaches the third
// counted timeout before the abandon claim falls due. Both watchers, as
// attachResilience runs them, on a session that plays every submit through the
// real reducer:
//  - the opponent stays away: the viewer's first two strikes still go out, the
//    third (which would end the match by AFK) is held, and the abandon claim
//    ends the match when the away banner says it will;
//  - the opponent comes back first: the held strike goes out at once on the
//    same head (no fresh window), and the match ends by AFK.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GameState } from '../../../src/types';
import type { Uid } from '../../../src/game/actions/types';
import { getPending } from '../../../src/game/pending';
import { LIMITS, matchOutcome } from '../../../src/net/contract';
import { DEADLINE_MARGIN_MS } from '../../../src/match/online/session';
import { buildStartState } from '../../../src/match/online/replay';
import { attachResilience } from '../../../src/match/online/resilience';
import { A, AutoSession, B, MID, T0, headOf, quietLog } from './fixtures';

/** How long after a submit the session stamps the move. */
const LATENCY = 120;

/** S0 of a fixed match under production LIMITS. */
function startProd(): { s0: GameState; first: Uid; second: Uid } {
  const s = buildStartState({
    mid: MID,
    meta: { a: A, b: B, at: T0 - 60_000 },
    seed: '00112233445566778899aabbccddeeff',
    picks: { [A]: { d: 'misty_isle', at: T0 - 1_000 }, [B]: { d: 'nest_of_swarm', at: T0 - 900 } },
    limits: LIMITS,
  });
  if (!s.ok) throw new Error(s.reason);
  return { s0: s.state, first: s.toAct, second: s.toAct === A ? B : A };
}

/**
 * The first player as the viewer, both watchers attached, the opponent
 * present: past the replenish and draw steps (auto-advanced after 1 s each),
 * idle in play1, the first counted wait, since head.at H (seq seqH).
 */
async function idleInPlay1() {
  expect(LIMITS.afkLimit * LIMITS.turnShownMs).toBeGreaterThanOrEqual(LIMITS.abandonMs);
  const { s0, first: viewer, second: opponent } = startProd();
  const session = new AutoSession(viewer, LATENCY);
  session.limits = LIMITS;
  session.setPresence({ on: true, at: T0 - 5_000 });
  session.tip(s0, 0, headOf(s0, 0, T0, opponent));
  const r = attachResilience(session, { visibility: null, clockChanges: null, logger: quietLog() });
  await vi.advanceTimersByTimeAsync(3_000);
  expect(getPending(session.state()!)?.kind).toBe('main');
  expect(session.landed.map((l) => [l.t, l.timeouts])).toEqual([['claimTimeout', 0], ['claimTimeout', 0]]);
  return { session, r, viewer, opponent, H: session.head()!.at, seqH: session.seq() };
}

describe("the viewer's own AFK-ending claim while the opponent is away (production LIMITS, both watchers)", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: T0 });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  for (const gapMs of [10_000, 2_000, 500]) {
    it(`the opponent leaves ${gapMs} ms into the viewer's idle play step: two strikes go out, the third is held, the abandon claim wins`, async () => {
      const { session, r, viewer, opponent, H, seqH } = await idleInPlay1();
      await vi.advanceTimersByTimeAsync(gapMs);
      const P = Date.now();
      session.setPresence({ on: false, at: P });
      const banner = r.view().abandon;
      expect(banner).toMatchObject({ opponentOff: true, willClaim: true, claimAt: P + LIMITS.abandonMs + DEADLINE_MARGIN_MS });

      // Both clocks run: the viewer's first two counted timeouts still go out at the shown deadline.
      await vi.advanceTimersByTimeAsync(H + 2 * (LIMITS.turnShownMs + LATENCY) + 1_000 - Date.now());
      expect(session.landed.slice(2).map((l) => [l.t, l.timeouts])).toEqual([['claimTimeout', 1], ['claimTimeout', 2]]);
      // The third would end the match by AFK in the absent opponent's favour: held.
      expect(r.view().turn).toMatchObject({ seq: seqH + 2, mine: true, kind: 'main', afkHeld: true, autoClaimAt: null });

      await vi.advanceTimersByTimeAsync(120_000);
      // The abandon claim ended the match, when the banner said it would.
      expect(session.result()?.claim).toMatchObject({ w: viewer, why: 'abandon', by: viewer });
      const last = session.landed.at(-1)!;
      expect(last).toMatchObject({ t: 'claimAbandon', seq: seqH + 3, winner: viewer, timeouts: LIMITS.afkLimit - 1 });
      expect(last.at - banner.claimAt!).toBeGreaterThanOrEqual(0);
      expect(last.at - banner.claimAt!).toBeLessThanOrEqual(LATENCY);
      // The held strike was never sent.
      expect(session.calls.map((c) => [c.action.t, c.opts?.ifSeq])).toEqual([
        ['claimTimeout', 0], ['claimTimeout', 1], ['claimTimeout', seqH], ['claimTimeout', seqH + 1], ['claimAbandon', seqH + 2],
      ]);
      const presence = { [opponent]: { on: false, at: P }, [viewer]: { on: true, at: T0 } };
      expect(matchOutcome({ a: A, b: B }, session.result(), presence, last.at, LIMITS))
        .toEqual({ kind: 'final', w: viewer, why: 'abandon' });
      r.dispose();
    });
  }

  it('the opponent comes back before the abandon claim: the held strike goes out at once on the same head, and the match ends by AFK', async () => {
    const { session, r, viewer, opponent, seqH } = await idleInPlay1();
    await vi.advanceTimersByTimeAsync(10_000);
    session.setPresence({ on: false, at: Date.now() });
    const claimAt = r.view().abandon.claimAt!;

    // Two strikes, then the third waits, overdue, for as long as the opponent is away.
    await vi.advanceTimersByTimeAsync(claimAt - 5_000 - Date.now());
    const held = session.head()!;
    expect(held.seq).toBe(seqH + 2);
    expect(Date.now()).toBeGreaterThan(held.at + LIMITS.turnShownMs);
    expect(r.view().turn).toMatchObject({ seq: held.seq, afkHeld: true, autoClaimAt: null });
    expect(session.calls.map((c) => [c.action.t, c.opts?.ifSeq])).toEqual([
      ['claimTimeout', 0], ['claimTimeout', 1], ['claimTimeout', seqH], ['claimTimeout', seqH + 1],
    ]);

    // Back in time: the AFK clock applies as normal, from head.at (no fresh window).
    const back = Date.now();
    session.setPresence({ on: true, at: back });
    expect(r.view().abandon.opponentOff).toBe(false);
    expect(r.view().turn).toMatchObject({ seq: held.seq, afkHeld: false, autoClaim: 'own', autoClaimAt: held.at + LIMITS.turnShownMs });
    expect(session.calls.at(-1)).toMatchObject({ action: { t: 'claimTimeout' }, opts: { ifSeq: held.seq }, at: back });
    await vi.advanceTimersByTimeAsync(LATENCY);
    expect(session.result()?.claim).toMatchObject({ w: opponent, why: 'afk', by: viewer });
    expect(session.landed.at(-1)).toMatchObject({ t: 'claimTimeout', seq: held.seq + 1, timeouts: LIMITS.afkLimit, winner: opponent });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(session.callsOf('claimAbandon')).toEqual([]);
    r.dispose();
  });
});
