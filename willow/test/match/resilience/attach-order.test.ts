// Both claims overdue at once, on a resume or a reconnect: claimAbandon goes
// first (finding C1 of the 2026-12-03 resilience review). attachResilience runs
// the abandon watcher first on every change, so its claim is queued ahead of a
// claimTimeout decided on the same head, which then writes nothing; and the
// viewer's own claim by which they would lose on time is not sent at all while
// the abandon claim is pending. Production LIMITS, on a session that plays every
// submit through the real reducer.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GameState } from '../../../src/types';
import type { Uid } from '../../../src/game/actions/types';
import { timeUp, type TimeUp } from '../../../src/game/clock';
import { LIMITS } from '../../../src/net/contract';
import { buildStartState } from '../../../src/match/online/replay';
import { attachResilience } from '../../../src/match/online/resilience';
import { timed, type Stand } from '../../lib/timed';
import { A, AutoSession, B, MID, T0, headOf, play, quietLog } from './fixtures';

/** The seq that the match is at. */
const SEQ = 2;
/** With these clocks the viewer's time runs out as the first one says. */
const CLOCKS: Readonly<Record<TimeUp, Partial<Stand>>> = { answer: {}, afk: { idle: 149 }, time: { game: 20 } };

/**
 * The first player's match under production LIMITS after a claimed timeout of their
 * own in play1 and the opponent's pass, so it waits for the first player again,
 * since `since`: with a whole turn clock, at whose end `up` comes of it. Returns
 * their session, caught up at that head, which is at SEQ.
 */
function resumed(up: TimeUp, since = T0 - 400_000): { session: AutoSession; state: GameState; viewer: Uid } {
  const s = buildStartState({
    mid: MID,
    meta: { a: A, b: B, at: since - 200_000 },
    seed: '00112233445566778899aabbccddeeff',
    picks: { [A]: { d: 'misty_isle', at: since - 101_000 }, [B]: { d: 'nest_of_swarm', at: since - 100_000 } },
    limits: LIMITS,
  });
  if (!s.ok) throw new Error(s.reason);
  const viewer = s.toAct;
  const opponent = viewer === A ? B : A;
  const passed = play(play(s.state, viewer, { t: 'claimTimeout' }, since - 1_000), opponent, { t: 'passPriority' }, since);
  const whole: Stand = { turn: LIMITS.turnClockMs / 1_000, game: LIMITS.gameClockMs / 1_000 };
  const state = timed(passed, since, { [viewer]: { ...whole, ...CLOCKS[up] }, [opponent]: whole });
  const session = new AutoSession(viewer, 100);
  session.limits = LIMITS;
  session.tip(state, SEQ, headOf(state, SEQ, since, opponent));
  expect([state.timeouts?.[viewer], session.head()!.toAct, timeUp(state, true)]).toEqual([1, viewer, up]);
  return { session, state, viewer };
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

  it.each(['afk', 'time'] as const)("a resume at a wait that the viewer has lost ('%s'), the opponent long gone: that claim is not sent, and claimAbandon wins", async (up) => {
    const { session, viewer } = resumed(up);
    session.setPresence({ on: false, at: T0 - 200_000 });
    const r = attach(session);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(order(session)).toEqual([['claimAbandon', SEQ]]);
    expect(session.result()?.claim).toMatchObject({ w: viewer, why: 'abandon', by: viewer });
    r.dispose();
  });

  it('a resume with a timeout that does not end the match: claimAbandon is queued ahead of it, wins, and the timeout writes nothing', async () => {
    const { session, viewer } = resumed('answer');
    session.setPresence({ on: false, at: T0 - 200_000 });
    const r = attach(session);
    expect(order(session)).toEqual([['claimAbandon', SEQ], ['claimTimeout', SEQ]]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(session.result()?.claim).toMatchObject({ w: viewer, why: 'abandon', by: viewer });
    expect(session.landed.map((l) => l.t)).toEqual(['claimAbandon']);
    await expect(session.calls[1].reply.promise).resolves.toMatchObject({ ok: false, code: 'not-playing' });
    r.dispose();
  });

  it('a reconnect with both claims overdue: claimAbandon is queued ahead of the timeout', async () => {
    const { session, state, viewer } = resumed('answer', T0);
    session.setPresence({ on: true, at: T0 - 1_000 });
    const r = attach(session);
    session.setConnected(false);
    // While this client is offline, the opponent leaves; both claims fall due.
    session.setPresence({ on: false, at: T0 + 1_000 });
    await vi.advanceTimersByTimeAsync(LIMITS.abandonMs + 5_000);
    expect(Date.now()).toBeGreaterThan(state.deadline!.at);
    expect(session.calls).toEqual([]);
    session.setConnected(true);
    expect(order(session)).toEqual([['claimAbandon', SEQ], ['claimTimeout', SEQ]]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(session.result()?.claim).toMatchObject({ w: viewer, why: 'abandon', by: viewer });
    expect(session.landed.map((l) => l.t)).toEqual(['claimAbandon']);
    r.dispose();
  });
});
