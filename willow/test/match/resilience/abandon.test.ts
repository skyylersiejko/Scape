// The abandon claim (CONTRACT.md §6.9) on a fake session and fake timers.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TEST_LIMITS as L } from '../../../src/net/contract';
import { DEADLINE_MARGIN_MS, DEADLINE_QUICK_TRIES, DEADLINE_RETRY_MS, DEADLINE_SLOW_RETRY_MS } from '../../../src/match/online/times';
import { NO_ABANDON, planAbandon, watchAbandon, type AbandonView } from '../../../src/match/online/abandon';
import type { WatchOptions } from '../../../src/match/online/resilience/watch';
import { FAIL, FakeSession, FakeVisibility, OK, T0, headOf, play, quietLog, startState } from './fixtures';

const { s0, first, second } = startState();
const s1 = play(s0, first, { t: 'advancePhase' }, T0);
const s2 = play(s1, second, { t: 'passPriority' }, T0);

const RETRY = DEADLINE_RETRY_MS + DEADLINE_MARGIN_MS;
const flush = () => vi.advanceTimersByTimeAsync(0);

function watch(session: FakeSession, extra: WatchOptions = {}) {
  const log = quietLog();
  return { w: watchAbandon(session, { visibility: null, clockChanges: null, logger: log, ...extra }), log };
}

/** A session in play at seq 2 (the first player's play 2), the opponent present. */
function inPlay(viewer = second): FakeSession {
  const session = new FakeSession(viewer);
  session.tip(s2, 2, headOf(s2, 2, T0 - 5_000));
  session.setPresence({ on: true, at: T0 - 20_000 });
  return session;
}

describe('planAbandon (pure)', () => {
  const base = {
    limits: L, phase: 'playing' as const, connected: true, head: headOf(s2, 2, T0), result: null,
  };

  it('claims abandonMs after presence.at (plus the margin) once the opponent is off', () => {
    const p = planAbandon({ ...base, presence: { on: false, at: T0 } });
    const at = T0 + L.abandonMs + DEADLINE_MARGIN_MS;
    expect(p.view).toEqual({ opponentOff: true, claimAt: at, willClaim: true });
    expect(p.claim).toEqual({ key: expect.any(String), at, action: { t: 'claimAbandon' }, ifSeq: 2 });
  });

  it('never claims on a missing or present opponent', () => {
    expect(planAbandon({ ...base, presence: null })).toEqual({ view: NO_ABANDON, claim: null });
    expect(planAbandon({ ...base, presence: { on: true, at: T0 } })).toEqual({ view: NO_ABANDON, claim: null });
  });

  it('shows the absence but does not claim before the start marker, offline, after a result or at maxSeq', () => {
    const off = { ...base, presence: { on: false, at: T0 } };
    for (const over of [
      { phase: 'picking' as const },
      { connected: false },
      { result: { claim: { w: first, why: 'concede' as const, by: second, at: T0, seq: 2, h: 'h' } } },
      { limits: { ...L, maxSeq: 2 } },
    ]) {
      const p = planAbandon({ ...off, ...over });
      expect(p.view).toMatchObject({ opponentOff: true, willClaim: false });
      expect(p.claim).toBeNull();
    }
  });
});

describe('watchAbandon', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: T0 });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('claims abandonMs after presence.at, counted in server time', async () => {
    const session = inPlay();
    // The server clock runs 7 s ahead of this device.
    session.offset = 7_000;
    const { w } = watch(session);
    const off = session.serverNow() - 500; // the server noticed the drop 0.5 s ago
    session.setPresence({ on: false, at: off });
    const due = off + L.abandonMs + DEADLINE_MARGIN_MS - session.serverNow();
    await vi.advanceTimersByTimeAsync(due - 1);
    expect(session.calls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(session.calls).toHaveLength(1);
    expect(session.calls[0]).toMatchObject({ action: { t: 'claimAbandon' }, opts: { ifSeq: 2 } });
    expect(session.calls[0].at - off).toBeGreaterThanOrEqual(L.abandonMs);
    session.calls[0].reply.resolve(OK(3, s2));
    await flush();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(session.calls).toHaveLength(1);
    w.dispose();
  });

  it('on: true again stops the clock', async () => {
    const session = inPlay();
    const { w } = watch(session);
    session.setPresence({ on: false, at: T0 });
    await vi.advanceTimersByTimeAsync(L.abandonMs - 500);
    session.setPresence({ on: true, at: T0 + L.abandonMs - 500 });
    expect(w.view()).toBe(NO_ABANDON);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(session.calls).toHaveLength(0);
    w.dispose();
  });

  it('a missing presence never allows a claim', async () => {
    const session = inPlay();
    const { w } = watch(session);
    session.setPresence(null);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(session.calls).toHaveLength(0);
    expect(w.view()).toBe(NO_ABANDON);
    w.dispose();
  });

  it('waits for the start marker (the reducer refuses claimAbandon before both picks)', async () => {
    const session = new FakeSession(second);
    session.phase = 'picking';
    const { w } = watch(session);
    session.setPresence({ on: false, at: T0 });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(session.calls).toHaveLength(0);
    expect(w.view()).toMatchObject({ opponentOff: true, willClaim: false });
    // The start marker arrives (the opponent wrote it before going): claim at once, it is overdue.
    session.phase = 'playing';
    session.tip(s0, 0, headOf(s0, 0, T0 + 10));
    expect(session.calls.map((c) => [c.action.t, c.opts?.ifSeq])).toEqual([['claimAbandon', 0]]);
    w.dispose();
  });

  it('waits while this client is offline', async () => {
    const session = inPlay();
    const { w } = watch(session);
    session.setConnected(false);
    session.setPresence({ on: false, at: T0 });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(session.calls).toHaveLength(0);
    expect(w.view()).toMatchObject({ opponentOff: true, willClaim: false });
    session.setConnected(true);
    expect(session.calls).toHaveLength(1);
    w.dispose();
  });

  it('retries a refusal, slowly after DEADLINE_QUICK_TRIES of them; stops when the opponent returns', async () => {
    const session = inPlay();
    const { w } = watch(session);
    session.setPresence({ on: false, at: T0 });
    await vi.advanceTimersByTimeAsync(L.abandonMs + DEADLINE_MARGIN_MS);
    expect(session.calls).toHaveLength(1);
    session.calls[0].reply.resolve(FAIL('refused'));
    await flush();
    await vi.advanceTimersByTimeAsync(RETRY);
    expect(session.calls).toHaveLength(2);
    session.calls[1].reply.resolve(FAIL('refused'));
    await flush();
    // The refusal was the server's fresher view: the opponent is back.
    session.setPresence({ on: true, at: T0 + 3_500 });
    await vi.advanceTimersByTimeAsync(10 * RETRY);
    expect(session.calls).toHaveLength(2);
    w.dispose();

    const again = inPlay();
    const w2 = watch(again).w;
    again.setPresence({ on: false, at: Date.now() });
    await vi.advanceTimersByTimeAsync(L.abandonMs + DEADLINE_MARGIN_MS);
    for (let i = 1; i <= DEADLINE_QUICK_TRIES; i++) {
      expect(again.calls).toHaveLength(i);
      again.calls[i - 1].reply.resolve(FAIL('refused'));
      await flush();
      await vi.advanceTimersByTimeAsync(RETRY);
    }
    expect(again.calls).toHaveLength(DEADLINE_QUICK_TRIES);
    await vi.advanceTimersByTimeAsync(DEADLINE_SLOW_RETRY_MS - DEADLINE_RETRY_MS);
    expect(again.calls).toHaveLength(DEADLINE_QUICK_TRIES + 1);
    w2.dispose();
  });

  it('a claim the reducer refuses for now goes again after a moment, or with the next head', async () => {
    const session = inPlay(first);
    const { w } = watch(session);
    session.setPresence({ on: false, at: T0 });
    await vi.advanceTimersByTimeAsync(L.abandonMs + DEADLINE_MARGIN_MS);
    session.calls[0].reply.resolve(FAIL('illegal', 'discard a card first'));
    await flush();
    await vi.advanceTimersByTimeAsync(RETRY - 1);
    expect(session.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(session.calls).toHaveLength(2);
    session.calls[1].reply.resolve(FAIL('illegal', 'discard a card first'));
    await flush();
    // The viewer's own timeout default discarded: a new head, and the claim goes again at once.
    session.tip(s2, 3, { ...headOf(s2, 3, Date.now(), first) });
    expect(session.calls.map((c) => c.opts?.ifSeq)).toEqual([2, 2, 3]);
    w.dispose();
  });

  it('re-arms on visibility changes (a throttled background tab)', async () => {
    const vis = new FakeVisibility();
    const session = inPlay();
    const { w } = watch(session, { visibility: vis });
    session.setPresence({ on: false, at: T0 });
    session.offset = L.abandonMs + 1_000; // the timer has not fired, the time has passed
    expect(session.calls).toHaveLength(0);
    vis.fire();
    expect(session.calls).toHaveLength(1);
    w.dispose();
    expect(vis.count()).toBe(0);
  });

  it('the read model, notified on change; dispose stops it', async () => {
    const session = inPlay();
    const { w } = watch(session);
    const seen: AbandonView[] = [];
    w.subscribe((v) => seen.push(v));
    session.setPresence({ on: false, at: T0 });
    expect(seen).toEqual([{ opponentOff: true, claimAt: T0 + L.abandonMs + DEADLINE_MARGIN_MS, willClaim: true }]);
    session.emit();
    expect(seen).toHaveLength(1);
    session.setConnected(false);
    expect(seen[1]).toMatchObject({ willClaim: false });
    w.dispose();
    expect(session.listeners()).toBe(0);
    session.setConnected(true);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(seen).toHaveLength(2);
    expect(session.calls).toHaveLength(0);
  });
});
