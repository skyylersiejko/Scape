// attachResilience(): both watchers in one call, one read model, one disposer.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TEST_LIMITS as L } from '../../../src/net/contract';
import { DEADLINE_MARGIN_MS } from '../../../src/match/online/times';
import type { OnlineMatchSession } from '../../../src/match/online/session';
import type { OnlineMatchControllerOptions } from '../../../src/match/online/OnlineMatchController';
import { NO_ABANDON } from '../../../src/match/online/abandon';
import { attachResilience, type ResilienceSession, type ResilienceView } from '../../../src/match/online/resilience';
import { FakeSession, FakeVisibility, T0, fakeClockChanges, headOf, play, quietLog, startState } from './fixtures';

// The real session is what integrate passes, through OnlineMatchController's attach option.
const realSessionFits = (s: OnlineMatchSession): ResilienceSession => s;
const controllerOptions: OnlineMatchControllerOptions = { attach: (s) => attachResilience(s, { client: null }) };
void realSessionFits;
void controllerOptions;

const { s0, first, second } = startState();
const s1 = play(s0, first, { t: 'advancePhase' }, T0);
const s2 = play(s1, second, { t: 'passPriority' }, T0);

describe('attachResilience', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: T0 });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('runs both watchers, with one read model', async () => {
    const vis = new FakeVisibility();
    const clock = fakeClockChanges();
    const session = new FakeSession(first);
    const r = attachResilience(session, { visibility: vis, clockChanges: clock.source, logger: quietLog() });
    expect(r.view()).toEqual({ abandon: NO_ABANDON });
    const seen: ResilienceView[] = [];
    const off = r.subscribe(() => seen.push(r.view()));
    session.tip(s2, 2, headOf(s2, 2, T0));
    expect(seen).toEqual([]); // the turn deadline has nothing to show
    session.setPresence({ on: false, at: T0 - 2_000 });
    const claimAt = T0 - 2_000 + L.abandonMs + DEADLINE_MARGIN_MS;
    expect(seen).toEqual([{ abandon: { opponentOff: true, claimAt, willClaim: true } }]);
    off();
    session.setConnected(false);
    session.setConnected(true);
    expect(seen).toHaveLength(1);
    // The abandon claim falls due first, then the viewer's own timeout.
    const deadline = s2.deadline!.at;
    expect(claimAt).toBeLessThan(deadline);
    await vi.advanceTimersByTimeAsync(claimAt - T0);
    expect(session.calls.map((c) => [c.action.t, c.opts?.ifSeq])).toEqual([['claimAbandon', 2]]);
    await vi.advanceTimersByTimeAsync(deadline - claimAt);
    expect(session.calls.map((c) => [c.action.t, c.opts?.ifSeq])).toEqual([['claimAbandon', 2], ['claimTimeout', 2]]);
    r.dispose();
    r.dispose();
    expect(session.listeners()).toBe(0);
    expect(vis.count()).toBe(0);
    expect(clock.count()).toBe(0);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(session.calls).toHaveLength(2);
  });
});
