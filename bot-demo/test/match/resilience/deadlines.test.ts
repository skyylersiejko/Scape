// Turn deadlines and the automatic claimTimeout (CONTRACT.md §6.8) on a fake
// session and fake timers, including the viewer's own AFK-ending claim held
// while the abandon claim is pending. The race against the real submit guard
// is in the emulator suite; both watchers together are in attach.test.ts,
// afk-hold.test.ts and attach-order.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EARLY_AUTO_MS } from '../../../src/game/pending';
import { TEST_LIMITS as L } from '../../../src/net/contract';
import { DEADLINE_MARGIN_MS, DEADLINE_MAX_TRIES, DEADLINE_RETRY_MS } from '../../../src/match/online/session';
import {
  NO_TURN_DEADLINE, planTurnDeadline, watchTurnDeadlines, type TurnDeadlineInput,
  type TurnDeadlineOptions, type TurnDeadlineView,
} from '../../../src/match/online/deadlines';
import { MAX_SLEEP_MS } from '../../../src/match/online/resilience/claimer';
import {
  FAIL, FakeSession, FakeVisibility, OK, T0, fakeClockChanges, headOf, play, quietLog, startState,
} from './fixtures';

const { s0, first, second } = startState();
/** The first player's draw step (kind early) and first main step (play1). */
const s1 = play(s0, first, { t: 'advancePhase' }, T0);
const s2 = play(s1, first, { t: 'advancePhase' }, T0);
/** play2: the same player is still pending after their own move. */
const s3 = play(s2, first, { t: 'advancePhase' }, T0);
/**
 * The first player's own claimed timeouts from S0: replenish and draw (early,
 * never counted), then play1 and play2 (one strike each). At t4 (the end step)
 * the next own claim is the third strike, which ends the match by AFK.
 */
const t2 = play(play(s0, first, { t: 'claimTimeout' }, T0), first, { t: 'claimTimeout' }, T0);
const t3 = play(t2, first, { t: 'claimTimeout' }, T0);
const t4 = play(t3, first, { t: 'claimTimeout' }, T0);

const RETRY = DEADLINE_RETRY_MS + DEADLINE_MARGIN_MS;
const WAITING_AT = L.turnMs + DEADLINE_MARGIN_MS;

/** Lets settled submit replies run their callbacks. */
const flush = () => vi.advanceTimersByTimeAsync(0);

function watch(session: FakeSession, extra: TurnDeadlineOptions = {}) {
  const log = quietLog();
  const w = watchTurnDeadlines(session, { visibility: null, clockChanges: null, logger: log, ...extra });
  return { w, log };
}

describe('planTurnDeadline (pure)', () => {
  const base = { limits: L, phase: 'playing' as const, result: null };

  it('the viewer in a replenish or draw step claims after EARLY_AUTO_MS', () => {
    const p = planTurnDeadline({ ...base, viewer: first, state: s0, seq: 0, head: headOf(s0, 0, T0) });
    expect(p.view).toEqual({
      seq: 0, pending: first, kind: 'early', mine: true,
      shownAt: T0 + L.turnShownMs, claimAt: T0 + L.turnMs,
      autoClaimAt: T0 + EARLY_AUTO_MS, autoClaim: 'early', afkHeld: false,
    });
    expect(p.key).not.toBeNull();
  });

  it('the viewer in any other wait claims at the shown deadline', () => {
    const p = planTurnDeadline({ ...base, viewer: first, state: s2, seq: 2, head: headOf(s2, 2, T0) });
    expect(p.view).toMatchObject({ seq: 2, kind: 'main', mine: true, autoClaim: 'own', autoClaimAt: T0 + L.turnShownMs });
  });

  it('the waiting player claims after turnMs plus the margin', () => {
    const p = planTurnDeadline({ ...base, viewer: second, state: s0, seq: 0, head: headOf(s0, 0, T0) });
    expect(p.view).toMatchObject({ pending: first, mine: false, autoClaim: 'waiting', autoClaimAt: T0 + WAITING_AT });
  });

  it('nothing runs out of play, behind the head, after a result, at maxSeq or against the state', () => {
    const ok: TurnDeadlineInput = { ...base, viewer: first, state: s2, seq: 2, head: headOf(s2, 2, T0) };
    expect(planTurnDeadline(ok).key).not.toBeNull();
    const none = (over: Partial<TurnDeadlineInput>) => planTurnDeadline({ ...ok, ...over });
    expect(none({ phase: 'picking' }).view).toBe(NO_TURN_DEADLINE);
    expect(none({ phase: 'ended' }).view).toBe(NO_TURN_DEADLINE);
    expect(none({ seq: 1 }).view).toBe(NO_TURN_DEADLINE);
    expect(none({ head: null }).view).toBe(NO_TURN_DEADLINE);
    expect(none({ head: { ...headOf(s2, 2, T0), toAct: '' } }).view).toBe(NO_TURN_DEADLINE);
    expect(none({ head: { ...headOf(s2, 2, T0), toAct: second } }).view).toBe(NO_TURN_DEADLINE);
    expect(none({ state: null }).view).toBe(NO_TURN_DEADLINE);
    expect(none({ result: { void: { why: 'stale', by: first, at: T0 } } }).view).toBe(NO_TURN_DEADLINE);
    expect(none({ limits: { ...L, maxSeq: 2 } }).view).toBe(NO_TURN_DEADLINE);
    expect(none({ limits: { ...L, maxSeq: 3 } }).key).not.toBeNull();
  });

  it("while the abandon claim is pending, holds the viewer's own claim that would end the match by AFK, and only that", () => {
    const plan = (viewer: string, state: typeof s0, seq: number, abandonPending?: boolean) =>
      planTurnDeadline({ ...base, viewer, state, seq, head: headOf(state, seq, T0), abandonPending });
    expect(t4.timeouts?.[first]).toBe(L.afkLimit - 1);
    const held = plan(first, t4, 4, true);
    expect(held.view).toEqual({
      seq: 4, pending: first, kind: 'main', mine: true, shownAt: T0 + L.turnShownMs, claimAt: T0 + L.turnMs,
      autoClaimAt: null, autoClaim: null, afkHeld: true,
    });
    // The same head's decision: once the hold ends, this claim goes out on this head, from head.at.
    const free = plan(first, t4, 4, false);
    expect(free.view).toMatchObject({ afkHeld: false, autoClaim: 'own', autoClaimAt: T0 + L.turnShownMs });
    expect(held.key).toBe(free.key);
    expect(plan(first, t4, 4).view.afkHeld).toBe(false);
    // Not held: a strike that leaves the viewer short of afkLimit, an early step
    // (never counted), and the waiting player's claim (the absent player's strike).
    expect(plan(first, t3, 3, true).view).toMatchObject({ afkHeld: false, autoClaim: 'own' });
    const early = { ...s0, timeouts: { [first]: L.afkLimit - 1 } };
    expect(plan(first, early, 0, true).view).toMatchObject({ kind: 'early', afkHeld: false, autoClaim: 'early' });
    expect(plan(second, t4, 4, true).view).toMatchObject({ mine: false, afkHeld: false, autoClaim: 'waiting' });
  });
});

describe('watchTurnDeadlines', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: T0 });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("sends the viewer's own claimTimeout at the shown deadline, for the head it was armed for", async () => {
    const session = new FakeSession(first);
    session.tip(s2, 2, headOf(s2, 2, T0));
    const { w } = watch(session);
    await vi.advanceTimersByTimeAsync(L.turnShownMs - 1);
    expect(session.calls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(session.calls).toHaveLength(1);
    expect(session.calls[0]).toMatchObject({ action: { t: 'claimTimeout' }, opts: { ifSeq: 2 }, at: T0 + L.turnShownMs });
    w.dispose();
  });

  it('sends the early auto-advance as a claimTimeout 1 s after head.at', async () => {
    const session = new FakeSession(first);
    session.tip(s0, 0, headOf(s0, 0, T0));
    const { w } = watch(session);
    await vi.advanceTimersByTimeAsync(EARLY_AUTO_MS - 1);
    expect(session.calls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(session.calls.map((c) => [c.action.t, c.opts?.ifSeq, c.at])).toEqual([['claimTimeout', 0, T0 + EARLY_AUTO_MS]]);
    w.dispose();
  });

  it("claims the opponent's timeout once turnMs has passed, and not before", async () => {
    const session = new FakeSession(second);
    session.tip(s0, 0, headOf(s0, 0, T0));
    const { w } = watch(session);
    // The early step is the opponent's: no 1 s auto-advance for the waiting player.
    await vi.advanceTimersByTimeAsync(L.turnMs);
    expect(session.calls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(DEADLINE_MARGIN_MS - 1);
    expect(session.calls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(session.calls).toHaveLength(1);
    expect(session.calls[0].at).toBeGreaterThanOrEqual(T0 + L.turnMs);
    expect(session.calls[0]).toMatchObject({ action: { t: 'claimTimeout' }, opts: { ifSeq: 0 } });
    w.dispose();
  });

  it('re-arms on every head change and never sends twice for one head', async () => {
    const session = new FakeSession(first);
    session.tip(s0, 0, headOf(s0, 0, T0));
    const { w } = watch(session);
    await vi.advanceTimersByTimeAsync(600);
    // The viewer advanced by hand: a new head, a new deadline from its own at.
    session.tip(s1, 1, headOf(s1, 1, T0 + 600, first));
    await vi.advanceTimersByTimeAsync(EARLY_AUTO_MS - 1); // T0 + 1599
    expect(session.calls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(session.calls.map((c) => c.opts?.ifSeq)).toEqual([1]);
    // In flight: changes and time do not send it again.
    session.emit();
    session.emit();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(session.calls).toHaveLength(1);
    // Done: still once, whatever happens to the same head.
    session.calls[0].reply.resolve(OK(2, s2));
    await flush();
    session.emit();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(session.calls).toHaveLength(1);
    w.dispose();
  });

  it('the queued-claim race: armed for N, the viewer’s own move lands as N+1 first; N+1 gets its own full deadline', async () => {
    const session = new FakeSession(first);
    session.tip(s2, 2, headOf(s2, 2, T0));
    const { w } = watch(session);
    await vi.advanceTimersByTimeAsync(L.turnShownMs);
    expect(session.calls).toHaveLength(1);
    expect(session.calls[0].opts).toEqual({ ifSeq: 2 });
    // The claim queued behind the viewer's own move, which landed first as seq 3
    // with the same player still pending (play1 -> play2) ...
    const landed = T0 + L.turnShownMs;
    session.tip(s3, 3, headOf(s3, 3, landed, first));
    // ... so the session's guard refuses the claim without writing.
    session.calls[0].reply.resolve(FAIL('stale'));
    await flush();
    expect(session.calls).toHaveLength(1);
    expect(w.view()).toMatchObject({ seq: 3, kind: 'main', autoClaimAt: landed + L.turnShownMs });
    await vi.advanceTimersByTimeAsync(L.turnShownMs - 1);
    expect(session.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(session.calls.map((c) => c.opts?.ifSeq)).toEqual([2, 3]);
    w.dispose();
  });

  it(`retries a refusal after DEADLINE_RETRY_MS + DEADLINE_MARGIN_MS, at most DEADLINE_MAX_TRIES times`, async () => {
    const session = new FakeSession(second);
    session.tip(s0, 0, headOf(s0, 0, T0));
    const { w, log } = watch(session);
    await vi.advanceTimersByTimeAsync(WAITING_AT);
    for (let i = 1; i <= DEADLINE_MAX_TRIES; i++) {
      expect(session.calls).toHaveLength(i);
      session.calls[i - 1].reply.resolve(FAIL('refused'));
      await flush();
      if (i === DEADLINE_MAX_TRIES) break;
      await vi.advanceTimersByTimeAsync(RETRY - 1);
      expect(session.calls).toHaveLength(i);
      await vi.advanceTimersByTimeAsync(1);
    }
    await vi.advanceTimersByTimeAsync(10 * MAX_SLEEP_MS);
    expect(session.calls).toHaveLength(DEADLINE_MAX_TRIES);
    expect(session.calls.every((c) => c.opts?.ifSeq === 0)).toBe(true);
    expect(log.lines.some((l) => l.includes('giving up'))).toBe(true);
    w.dispose();
  });

  it('stops retrying once the head moves, and arms the next head instead', async () => {
    const session = new FakeSession(second);
    session.tip(s0, 0, headOf(s0, 0, T0));
    const { w } = watch(session);
    await vi.advanceTimersByTimeAsync(WAITING_AT);
    session.calls[0].reply.resolve(FAIL('refused'));
    await flush();
    // The opponent moved after all (the refusal was the head moving).
    const moved = T0 + WAITING_AT + 10;
    session.tip(s1, 1, headOf(s1, 1, moved, first));
    await vi.advanceTimersByTimeAsync(RETRY + 100);
    expect(session.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(moved + WAITING_AT - Date.now());
    expect(session.calls.map((c) => c.opts?.ifSeq)).toEqual([0, 1]);
    w.dispose();
  });

  it('does not retry what cannot change: stale, illegal, not-playing', async () => {
    for (const code of ['stale', 'illegal', 'not-playing'] as const) {
      const session = new FakeSession(first);
      session.tip(s2, 2, headOf(s2, 2, Date.now()));
      const { w } = watch(session);
      await vi.advanceTimersByTimeAsync(L.turnShownMs);
      expect(session.calls).toHaveLength(1);
      session.calls[0].reply.resolve(FAIL(code));
      await flush();
      await vi.advanceTimersByTimeAsync(5 * RETRY);
      expect(session.calls).toHaveLength(1);
      w.dispose();
    }
  });

  it('stops when the match ends: a result, or the phase ended', async () => {
    const a = new FakeSession(second);
    a.tip(s0, 0, headOf(s0, 0, T0));
    const wa = watch(a).w;
    const b = new FakeSession(first);
    b.tip(s2, 2, headOf(s2, 2, T0));
    const wb = watch(b).w;
    await vi.advanceTimersByTimeAsync(1000);
    a.setResult({ claim: { w: first, why: 'concede', by: second, at: T0 + 1000, seq: 1, h: 'h1' } });
    b.setPhase('ended');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(a.calls).toHaveLength(0);
    expect(b.calls).toHaveLength(0);
    expect(wa.view()).toBe(NO_TURN_DEADLINE);
    wa.dispose();
    wb.dispose();
  });

  it('dispose stops everything, also a reply that arrives later', async () => {
    const vis = new FakeVisibility();
    const clock = fakeClockChanges();
    const session = new FakeSession(first);
    session.tip(s0, 0, headOf(s0, 0, T0));
    const { w } = watch(session, { visibility: vis, clockChanges: clock.source });
    expect(session.listeners()).toBe(1);
    expect(vis.count()).toBe(1);
    expect(clock.count()).toBe(1);
    await vi.advanceTimersByTimeAsync(EARLY_AUTO_MS);
    expect(session.calls).toHaveLength(1);
    w.dispose();
    w.dispose();
    expect(session.listeners()).toBe(0);
    expect(vis.count()).toBe(0);
    expect(clock.count()).toBe(0);
    session.calls[0].reply.resolve(FAIL('refused'));
    await flush();
    session.tip(s1, 1, headOf(s1, 1, Date.now(), first));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(session.calls).toHaveLength(1);
  });

  it('waits while the log is behind the head and while this client is offline', async () => {
    const session = new FakeSession(first);
    session.tip(s0, 0, headOf(s0, 0, T0));
    const { w } = watch(session);
    // A head ahead of the applied state (the log is still arriving).
    session.setHead(headOf(s1, 1, T0 + 100, first));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(session.calls).toHaveLength(0);
    expect(w.view()).toBe(NO_TURN_DEADLINE);
    // Caught up: armed for seq 1 from its own at; long overdue, so at once.
    session.tip(s1, 1, headOf(s1, 1, T0 + 100, first));
    expect(session.calls.map((c) => c.opts?.ifSeq)).toEqual([1]);
    session.calls[0].reply.resolve(OK(2, s2));
    await flush();
    session.tip(s2, 2, headOf(s2, 2, Date.now(), first));
    session.setConnected(false);
    await vi.advanceTimersByTimeAsync(L.turnShownMs + 1000);
    expect(session.calls).toHaveLength(1);
    session.setConnected(true);
    expect(session.calls.map((c) => c.opts?.ifSeq)).toEqual([1, 2]);
    w.dispose();
  });

  it('re-arms when the server clock offset changes and when the page becomes visible', async () => {
    const vis = new FakeVisibility();
    const clock = fakeClockChanges();
    const session = new FakeSession(first);
    session.tip(s2, 2, headOf(s2, 2, T0));
    const { w } = watch(session, { visibility: vis, clockChanges: clock.source });
    // The server clock turns out to be 1.5 s ahead: the deadline is nearer.
    session.offset = 1500;
    await vi.advanceTimersByTimeAsync(400);
    expect(session.calls).toHaveLength(0);
    clock.fire();
    await vi.advanceTimersByTimeAsync(L.turnShownMs - 1500 - 400 - 1);
    expect(session.calls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(session.calls).toHaveLength(1);
    expect(session.calls[0].at).toBe(T0 + L.turnShownMs);
    session.calls[0].reply.resolve(OK(3, s3));
    await flush();

    // A throttled background tab: the timer has not fired, the deadline is past.
    session.tip(s3, 3, headOf(s3, 3, session.serverNow(), first));
    session.offset += L.turnShownMs + 500;
    expect(session.calls).toHaveLength(1);
    vis.fire();
    expect(session.calls.map((c) => c.opts?.ifSeq)).toEqual([2, 3]);
    w.dispose();
  });

  it('stops at maxSeq: no move can follow it', async () => {
    const session = new FakeSession(first);
    session.limits = { ...L, maxSeq: 2 };
    session.tip(s2, 2, headOf(s2, 2, T0));
    const { w } = watch(session);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(session.calls).toHaveLength(0);
    expect(w.view()).toBe(NO_TURN_DEADLINE);
    w.dispose();
  });

  it('the read model: pending player, kind, deadlines and this client’s claim; notified only on change', async () => {
    const session = new FakeSession(second);
    const { w } = watch(session);
    expect(w.view()).toBe(NO_TURN_DEADLINE);
    const seen: TurnDeadlineView[] = [];
    w.subscribe((v) => seen.push(v));
    session.tip(s2, 2, headOf(s2, 2, T0));
    expect(w.view()).toEqual({
      seq: 2, pending: first, kind: 'main', mine: false,
      shownAt: T0 + L.turnShownMs, claimAt: T0 + L.turnMs, autoClaimAt: T0 + WAITING_AT, autoClaim: 'waiting',
      afkHeld: false,
    });
    session.emit();
    session.emit();
    expect(seen).toHaveLength(1);
    session.setPhase('ended');
    expect(seen).toHaveLength(2);
    expect(seen[1]).toBe(NO_TURN_DEADLINE);
    w.dispose();
  });

  it('abandonClaims: the AFK-ending claim waits while the opponent is away, and goes out at once on the same head when they are back', async () => {
    const session = new FakeSession(first);
    session.tip(t4, 4, headOf(t4, 4, T0));
    session.setPresence({ on: false, at: T0 });
    const { w } = watch(session, { abandonClaims: true });
    expect(w.view()).toMatchObject({ seq: 4, afkHeld: true, autoClaimAt: null });
    await vi.advanceTimersByTimeAsync(3 * L.turnShownMs);
    expect(session.calls).toEqual([]);
    // Offline, this client would not claim abandon: nothing is held, and nothing is sent either.
    session.setConnected(false);
    expect(w.view()).toMatchObject({ afkHeld: false });
    session.setConnected(true);
    expect(w.view()).toMatchObject({ afkHeld: true });
    expect(session.calls).toEqual([]);
    // Back: the AFK clock as normal, no fresh window; the claim was due long ago.
    session.setPresence({ on: true, at: Date.now() });
    expect(w.view()).toMatchObject({ afkHeld: false, autoClaim: 'own', autoClaimAt: T0 + L.turnShownMs });
    expect(session.calls.map((c) => [c.action.t, c.opts?.ifSeq])).toEqual([['claimTimeout', 4]]);
    w.dispose();
  });

  it('holds nothing without abandonClaims, with no presence row, or once a result exists', () => {
    const session = new FakeSession(first);
    session.tip(t4, 4, headOf(t4, 4, T0));
    session.setPresence({ on: false, at: T0 });
    const alone = watch(session).w;
    expect(alone.view()).toMatchObject({ afkHeld: false, autoClaim: 'own' });
    alone.dispose();
    const { w } = watch(session, { abandonClaims: true });
    expect(w.view().afkHeld).toBe(true);
    session.setPresence(null);
    expect(w.view()).toMatchObject({ afkHeld: false, autoClaim: 'own' });
    session.setPresence({ on: false, at: T0 });
    expect(w.view().afkHeld).toBe(true);
    session.setResult({ claim: { w: first, why: 'concede', by: second, at: T0 } });
    expect(w.view()).toBe(NO_TURN_DEADLINE);
    w.dispose();
  });
});
