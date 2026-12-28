// Both claims overdue at once, on a resume or a reconnect: claimAbandon goes
// first (finding C1 of the 2026-12-03 resilience review). attachResilience runs
// the abandon watcher first on every change, so its claim is queued ahead of a
// claimTimeout decided on the same head, which then writes nothing; and the
// viewer's own claim that would end the match by AFK is not sent at all while
// the abandon claim is pending. Production LIMITS, on a session that plays every
// submit through the real reducer.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GameState } from '../../../src/types';
import type { Uid } from '../../../src/game/actions/types';
import { computeDeadline } from '../../../src/game/pending';
import { LIMITS } from '../../../src/net/contract';
import { buildStartState } from '../../../src/match/online/replay';
import { attachResilience } from '../../../src/match/online/resilience';
import { A, AutoSession, B, MID, T0, headOf, play, quietLog } from './fixtures';

/**
 * The first player's match under production LIMITS after `own` of their own
 * claimed timeouts, 30 s apart and long ago, in play1 and play2 (one strike
 * each). The opponent passed right after each, so the match waits for the first
 * player again. Returns their session, caught up at that head, which is at `seq`.
 */
function resumed(own: number): { session: AutoSession; state: GameState; seq: number; viewer: Uid } {
  const s = buildStartState({
    mid: MID,
    meta: { a: A, b: B, at: T0 - 600_000 },
    seed: '00112233445566778899aabbccddeeff',
    picks: { [A]: { d: 'misty_isle', at: T0 - 431_000 }, [B]: { d: 'nest_of_swarm', at: T0 - 430_000 } },
    limits: LIMITS,
  });
  if (!s.ok) throw new Error(s.reason);
  const viewer = s.toAct;
  const opponent = viewer === A ? B : A;
  let state = s.state;
  let at = T0 - 400_000;
  for (let i = 0; i < own; i++) {
    state = play(state, viewer, { t: 'claimTimeout' }, at);
    state = play(state, opponent, { t: 'passPriority' }, at);
    at += 30_000;
  }
  const seq = 2 * own;
  const session = new AutoSession(viewer, 100);
  session.limits = LIMITS;
  session.tip(state, seq, headOf(state, seq, at - 30_000, opponent));
  expect([state.timeouts?.[viewer], session.head()!.toAct]).toEqual([own, viewer]);
  return { session, state, seq, viewer };
}

const order = (session: AutoSession) => session.calls.map((c) => [c.action.t, c.opts?.ifSeq]);
const attach = (session: AutoSession) => attachResilience(session, { visibility: null, clockChanges: null, logger: quietLog() });

describe('both claims overdue on a resume or a reconnect: claimAbandon goes first', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: T0 });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("a resume at the viewer's AFK-ending step, the opponent long gone: the strike is not sent, and claimAbandon wins", async () => {
    const { session, state, seq, viewer } = resumed(2);
    expect(state.timeouts?.[viewer]).toBe(LIMITS.afkLimit - 1);
    session.setPresence({ on: false, at: T0 - 200_000 });
    const r = attach(session);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(order(session)).toEqual([['claimAbandon', seq]]);
    expect(session.result()?.claim).toMatchObject({ w: viewer, why: 'abandon', by: viewer });
    r.dispose();
  });

  it('a resume with a strike that does not end the match: claimAbandon is queued ahead of it, wins, and the strike writes nothing', async () => {
    const { session, state, seq, viewer } = resumed(1);
    expect(state.timeouts?.[viewer]).toBe(1);
    session.setPresence({ on: false, at: T0 - 200_000 });
    const r = attach(session);
    expect(order(session)).toEqual([['claimAbandon', seq], ['claimTimeout', seq]]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(session.result()?.claim).toMatchObject({ w: viewer, why: 'abandon', by: viewer });
    expect(session.landed.map((l) => l.t)).toEqual(['claimAbandon']);
    await expect(session.calls[1].reply.promise).resolves.toMatchObject({ ok: false, code: 'not-playing' });
    r.dispose();
  });

  it('a reconnect with both claims overdue: claimAbandon is queued ahead of the strike', async () => {
    const { session, state, seq, viewer } = resumed(1);
    // A fresh wait: the strike falls due at T0 + turnShownMs.
    const fresh = { ...state, deadline: computeDeadline({ ...state, deadline: null }, { now: T0, online: true }) };
    session.tip(fresh, seq, headOf(fresh, seq, T0));
    session.setPresence({ on: true, at: T0 - 1_000 });
    const r = attach(session);
    session.setConnected(false);
    // While this client is offline, the opponent leaves; both claims fall due.
    session.setPresence({ on: false, at: T0 + 1_000 });
    await vi.advanceTimersByTimeAsync(LIMITS.abandonMs + 5_000);
    expect(session.calls).toEqual([]);
    session.setConnected(true);
    expect(order(session)).toEqual([['claimAbandon', seq], ['claimTimeout', seq]]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(session.result()?.claim).toMatchObject({ w: viewer, why: 'abandon', by: viewer });
    expect(session.landed.map((l) => l.t)).toEqual(['claimAbandon']);
    r.dispose();
  });
});
