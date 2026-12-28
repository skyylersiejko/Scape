// Turn deadlines and the automatic claimTimeout (CONTRACT.md §6.8) on a fake
// session and fake timers, including the viewer's own AFK-ending claim held
// while the abandon claim is pending. The race against the real submit guard
// is in the emulator suite; both watchers together are in attach.test.ts,
// afk-hold.test.ts and attach-order.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GameState } from '../../../src/types';
import type { GameAction } from '../../../src/game/actions/types';
import { getPlayerState } from '../../../src/game/engine';
import { TEST_LIMITS as L } from '../../../src/net/contract';
import { DEADLINE_MARGIN_MS, DEADLINE_MAX_TRIES, DEADLINE_RETRY_MS } from '../../../src/match/online/times';
import { NO_ABANDON, watchAbandon, type AbandonWatch } from '../../../src/match/online/abandon';
import {
  NO_TURN_DEADLINE, planTurnDeadline, watchTurnDeadlines, type TurnDeadlineInput, type TurnDeadlineView,
} from '../../../src/match/online/deadlines';
import { MAX_SLEEP_MS } from '../../../src/match/online/resilience/claimer';
import type { WatchOptions } from '../../../src/match/online/resilience/watch';
import {
  FAIL, FakeSession, FakeVisibility, OK, T0, fakeClockChanges, headOf, play, quietLog, startState, turnPlan,
} from './fixtures';

const { s0, first, second } = startState(T0);
/** Three moves of the first player's after which it is still they who act: three cards of the hand for a new one, twice, then the Ancient. */
const MOVES: readonly GameAction[] = [{ t: 'discardThree', cardIds: threeOf(s0, 0) }, { t: 'discardThree', cardIds: threeOf(s0, 3) }, { t: 'useAncient' }];
/** The state after the first `n` of them, the last one made at `at`. */
const after = (n: number, at = T0): GameState => MOVES.slice(0, n).reduce((s, move) => play(s, first, move, at), s0);
const s2 = after(2);
/** The first player's own claimed timeout, one strike, and the other player's pass after it. */
const strike = (s: GameState): GameState => play(play(s, first, { t: 'claimTimeout' }, T0), second, { t: 'passPriority' }, T0);
/**
 * Two of them from S0, in play1 and play2: the states at seq 2 and 4. At t2 (the end step) the first player's
 * next own claim is the third strike, which ends the match by AFK.
 */
const t1 = strike(s0);
const t2 = strike(t1);

/** Three cards of the first player's hand, from its `from`th on. */
function threeOf(s: GameState, from: number): [string, string, string] {
  const [x, y, z] = getPlayerState(s, first).hand.slice(from);
  return [x.id, y.id, z.id];
}

const RETRY = DEADLINE_RETRY_MS + DEADLINE_MARGIN_MS;
const WAITING_AT = L.turnMs + DEADLINE_MARGIN_MS;

/** The session at seq `n` of those moves, the last one made at `at`. */
const tipAt = (session: FakeSession, n: number, at: number) => session.tip(after(n, at), n, headOf(after(n, at), n, at, first));

/** Lets settled submit replies run their callbacks. */
const flush = () => vi.advanceTimersByTimeAsync(0);

/** The watcher alone, beside an abandon watcher that claims nothing. */
function watch(session: FakeSession, extra: WatchOptions = {}, abandon: Pick<AbandonWatch, 'view'> = { view: () => NO_ABANDON }) {
  const log = quietLog();
  const w = watchTurnDeadlines(session, abandon, { visibility: null, clockChanges: null, logger: log, ...extra });
  return { w, log };
}
/** Both, the abandon watcher first. */
function watchBoth(session: FakeSession) {
  const abandon = watchAbandon(session, { visibility: null, clockChanges: null, logger: quietLog() });
  const { w } = watch(session, {}, abandon);
  return {
    dispose() {
      w.dispose();
      abandon.dispose();
    },
  };
}

describe('planTurnDeadline (pure)', () => {
  const base = { limits: L, phase: 'playing' as const, result: null };

  it('the viewer claims at the shown deadline', () => {
    expect(planTurnDeadline({ ...base, viewer: first, state: s0, head: headOf(s0, 0, T0) })).toEqual({
      seq: 0, pending: first, kind: 'main', mine: true, byWindow: false,
      shownAt: T0 + L.turnShownMs, claimAt: T0 + L.turnMs,
      autoClaimAt: T0 + L.turnShownMs, autoClaim: 'own', afkHeld: false, key: expect.any(String),
    });
  });

  it('the waiting player claims after turnMs plus the margin', () => {
    expect(planTurnDeadline({ ...base, viewer: second, state: s0, head: headOf(s0, 0, T0) })).toMatchObject({ pending: first, mine: false, autoClaim: 'waiting', autoClaimAt: T0 + WAITING_AT });
  });

  it('nothing runs out of play, after a result, at maxSeq or against the state', () => {
    const ok: TurnDeadlineInput = { ...base, viewer: first, state: s2, head: headOf(s2, 2, T0) };
    expect(planTurnDeadline(ok)).not.toBeNull();
    const none = (over: Partial<TurnDeadlineInput>) => planTurnDeadline({ ...ok, ...over });
    expect(none({ phase: 'picking' })).toBeNull();
    expect(none({ phase: 'ended' })).toBeNull();
    expect(none({ head: null })).toBeNull();
    expect(none({ head: { ...headOf(s2, 2, T0), toAct: '' } })).toBeNull();
    expect(none({ head: { ...headOf(s2, 2, T0), toAct: second } })).toBeNull();
    expect(none({ state: null })).toBeNull();
    expect(none({ result: { void: { why: 'stale', by: first, at: T0 } } })).toBeNull();
    expect(none({ limits: { ...L, maxSeq: 2 } })).toBeNull();
    expect(none({ limits: { ...L, maxSeq: 3 } })).not.toBeNull();
  });

  it("while the abandon claim is pending, holds the viewer's own claim that would end the match by AFK, and only that", () => {
    const plan = (viewer: string, state: typeof s0, seq: number, abandonPending?: boolean) =>
      planTurnDeadline({ ...base, viewer, state, head: headOf(state, seq, T0), abandonPending })!;
    expect(t2.timeouts?.[first]).toBe(L.afkLimit - 1);
    const held = plan(first, t2, 4, true);
    expect(held).toEqual({
      seq: 4, pending: first, kind: 'respond', mine: true, byWindow: false, shownAt: T0 + L.turnShownMs, claimAt: T0 + L.turnMs,
      autoClaimAt: null, autoClaim: null, afkHeld: true, key: expect.any(String),
    });
    // The same head's decision: once the hold ends, this claim goes out on this head, from head.at.
    const free = plan(first, t2, 4, false);
    expect(free).toMatchObject({ afkHeld: false, autoClaim: 'own', autoClaimAt: T0 + L.turnShownMs });
    expect(held.key).toBe(free.key);
    expect(plan(first, t2, 4).afkHeld).toBe(false);
    // Not held: a strike that leaves the viewer short of afkLimit, and the waiting player's
    // claim (the absent player's strike).
    expect(plan(first, t1, 2, true)).toMatchObject({ mine: true, afkHeld: false, autoClaim: 'own' });
    expect(plan(second, t2, 4, true)).toMatchObject({ mine: false, afkHeld: false, autoClaim: 'waiting' });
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

  it("claims the opponent's timeout once turnMs has passed, and not before", async () => {
    const session = new FakeSession(second);
    session.tip(s0, 0, headOf(s0, 0, T0));
    const { w } = watch(session);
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
    // The viewer made a move: a new head, a new deadline from its own at.
    tipAt(session, 1, T0 + 600);
    await vi.advanceTimersByTimeAsync(L.turnShownMs - 1);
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
    // with the same player still pending ...
    const landed = T0 + L.turnShownMs;
    tipAt(session, 3, landed);
    // ... so the session's guard refuses the claim without writing.
    session.calls[0].reply.resolve(FAIL('stale'));
    await flush();
    expect(session.calls).toHaveLength(1);
    expect(turnPlan(session)).toMatchObject({ seq: 3, kind: 'main', autoClaimAt: landed + L.turnShownMs });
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
    tipAt(session, 1, moved);
    await vi.advanceTimersByTimeAsync(RETRY + 100);
    expect(session.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(moved + WAITING_AT - Date.now());
    expect(session.calls.map((c) => c.opts?.ifSeq)).toEqual([0, 1]);
    w.dispose();
  });

  it('does not retry what cannot change: stale, illegal, not-playing', async () => {
    for (const code of ['stale', 'illegal', 'not-playing'] as const) {
      const session = new FakeSession(first);
      tipAt(session, 2, Date.now());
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
    await vi.advanceTimersByTimeAsync(L.turnShownMs);
    expect(session.calls).toHaveLength(1);
    w.dispose();
    w.dispose();
    expect(session.listeners()).toBe(0);
    expect(vis.count()).toBe(0);
    expect(clock.count()).toBe(0);
    session.calls[0].reply.resolve(FAIL('refused'));
    await flush();
    tipAt(session, 1, Date.now());
    await vi.advanceTimersByTimeAsync(30_000);
    expect(session.calls).toHaveLength(1);
  });

  it('waits while this client is offline, and claims what is overdue when it is back', async () => {
    const session = new FakeSession(first);
    tipAt(session, 1, T0);
    const { w } = watch(session);
    session.setConnected(false);
    await vi.advanceTimersByTimeAsync(L.turnShownMs + 1000);
    expect(session.calls).toHaveLength(0);
    session.setConnected(true);
    expect(session.calls.map((c) => c.opts?.ifSeq)).toEqual([1]);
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
    session.calls[0].reply.resolve(OK(3, after(3)));
    await flush();

    // A throttled background tab: the timer has not fired, the deadline is past.
    tipAt(session, 3, session.serverNow());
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

  it('the read model: whether the game waits on the viewer, and in a window that ends soon; notified only on change', async () => {
    const session = new FakeSession(first);
    const { w } = watch(session);
    expect(w.view()).toBe(NO_TURN_DEADLINE);
    const seen: TurnDeadlineView[] = [];
    w.subscribe((v) => seen.push(v));
    session.tip(s2, 2, headOf(s2, 2, T0));
    expect(w.view()).toEqual({ mine: true, byWindow: false });
    session.emit();
    tipAt(session, 3, T0 + 100);
    expect(seen).toHaveLength(1);
    session.setPhase('ended');
    expect(seen).toHaveLength(2);
    expect(seen[1]).toBe(NO_TURN_DEADLINE);
    w.dispose();
  });

  it('the AFK-ending claim waits while the opponent is away, and goes out at once on the same head when they are back', async () => {
    const session = new FakeSession(first);
    session.tip(t2, 4, headOf(t2, 4, T0));
    // The opponent leaves late enough that the abandon claim isn't due before they are back.
    const off = T0 + 3 * L.turnShownMs - L.abandonMs;
    session.setPresence({ on: false, at: off });
    const both = watchBoth(session);
    await vi.advanceTimersByTimeAsync(3 * L.turnShownMs);
    expect(session.calls).toEqual([]);
    // Offline, this client would not claim abandon: nothing is held, and nothing is sent either.
    session.setConnected(false);
    expect(turnPlan(session)).toMatchObject({ afkHeld: false });
    expect(session.calls).toEqual([]);
    session.setConnected(true);
    expect(session.calls).toEqual([]);
    // Back: the AFK clock as normal, no fresh window; the claim was due long ago.
    session.setPresence({ on: true, at: Date.now() });
    expect(session.calls.map((c) => [c.action.t, c.opts?.ifSeq])).toEqual([['claimTimeout', 4]]);
    both.dispose();
  });

  it('holds nothing for an opponent without a presence row', async () => {
    const session = new FakeSession(first);
    session.tip(t2, 4, headOf(t2, 4, T0));
    session.setPresence(null);
    const both = watchBoth(session);
    await vi.advanceTimersByTimeAsync(L.turnShownMs);
    expect(session.calls.map((c) => [c.action.t, c.opts?.ifSeq])).toEqual([['claimTimeout', 4]]);
    both.dispose();
  });
});
