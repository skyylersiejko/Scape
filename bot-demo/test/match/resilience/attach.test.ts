// attachResilience(): both watchers in one call, one read model, one disposer.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TEST_LIMITS as L } from '../../../src/net/contract';
import { DEADLINE_MARGIN_MS } from '../../../src/match/online/session';
import type { OnlineMatchSession } from '../../../src/match/online/session';
import type { OnlineMatchControllerOptions } from '../../../src/match/online/OnlineMatchController';
import {
  NO_ABANDON, NO_TURN_DEADLINE, attachResilience, type ResilienceSession, type ResilienceView,
} from '../../../src/match/online/resilience';
import { FakeSession, FakeVisibility, T0, fakeClockChanges, headOf, play, quietLog, startState } from './fixtures';

// The real session is what integrate passes, through OnlineMatchController's attach option.
const realSessionFits = (s: OnlineMatchSession): ResilienceSession => s;
const controllerOptions: OnlineMatchControllerOptions = { attach: (s) => attachResilience(s, { client: null }) };
void realSessionFits;
void controllerOptions;

const { s0, first, second } = startState();
const s1 = play(s0, first, { t: 'advancePhase' }, T0);
const s2 = play(s1, first, { t: 'advancePhase' }, T0);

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
    const session = new FakeSession(second);
    const r = attachResilience(session, { visibility: vis, clockChanges: clock.source, logger: quietLog() });
    expect(r.view()).toEqual({ turn: NO_TURN_DEADLINE, abandon: NO_ABANDON });
    const seen: ResilienceView[] = [];
    r.subscribe((v) => seen.push(v));
    session.tip(s2, 2, headOf(s2, 2, T0));
    session.setPresence({ on: false, at: T0 - 1_000 });
    expect(r.view().turn).toMatchObject({ seq: 2, autoClaim: 'waiting', autoClaimAt: T0 + L.turnMs + DEADLINE_MARGIN_MS });
    expect(r.view().abandon).toMatchObject({ opponentOff: true, claimAt: T0 - 1_000 + L.abandonMs + DEADLINE_MARGIN_MS });
    expect(seen.length).toBeGreaterThanOrEqual(2);
    expect(seen.at(-1)).toEqual(r.view());
    // The abandon claim falls due first.
    await vi.advanceTimersByTimeAsync(L.abandonMs - 1_000 + DEADLINE_MARGIN_MS);
    expect(session.calls.map((c) => [c.action.t, c.opts?.ifSeq])).toEqual([['claimAbandon', 2]]);
    expect(r.deadlines).not.toBeNull();
    expect(r.abandon).not.toBeNull();
    r.dispose();
    r.dispose();
    expect(session.listeners()).toBe(0);
    expect(vis.count()).toBe(0);
    expect(clock.count()).toBe(0);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(session.calls).toHaveLength(1);
  });

  it('each watcher can be turned off', async () => {
    const session = new FakeSession(first);
    session.tip(s0, 0, headOf(s0, 0, T0));
    session.setPresence({ on: false, at: T0 - 10_000 });
    const onlyAbandon = attachResilience(session, { deadlines: false, visibility: null, clockChanges: null, logger: quietLog() });
    expect(onlyAbandon.deadlines).toBeNull();
    expect(onlyAbandon.view().turn).toBe(NO_TURN_DEADLINE);
    expect(session.calls.map((c) => c.action.t)).toEqual(['claimAbandon']);
    onlyAbandon.dispose();

    const other = new FakeSession(first);
    other.tip(s0, 0, headOf(s0, 0, T0));
    other.setPresence({ on: false, at: T0 - 10_000 });
    const onlyTurns = attachResilience(other, { abandon: false, visibility: null, clockChanges: null, logger: quietLog() });
    expect(onlyTurns.abandon).toBeNull();
    expect(onlyTurns.view().abandon).toBe(NO_ABANDON);
    await vi.advanceTimersByTimeAsync(L.turnShownMs);
    expect(other.calls.map((c) => c.action.t)).toEqual(['claimTimeout']);
    onlyTurns.dispose();
  });
});
