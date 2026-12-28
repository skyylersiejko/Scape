// Turn deadlines and the automatic claimTimeout (CONTRACT.md §6.8) on a fake
// session and fake timers, including the viewer's own claim by which they would
// lose on time, held while the abandon claim is pending. Whole turns of a player
// whose time is up are in time-up.test.ts. The race against the real submit guard
// is in the emulator suite; both watchers together are in attach.test.ts,
// afk-hold.test.ts and attach-order.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GameState } from '../../../src/types';
import type { GameAction } from '../../../src/game/actions/types';
import { ADDED, timeUp } from '../../../src/game/clock';
import { getPlayerState } from '../../../src/game/engine';
import { TEST_LIMITS as L } from '../../../src/net/contract';
import { DEADLINE_MARGIN_MS, DEADLINE_QUICK_TRIES, DEADLINE_RETRY_MS, DEADLINE_SLOW_RETRY_MS } from '../../../src/match/online/times';
import { NO_ABANDON, watchAbandon, type AbandonWatch } from '../../../src/match/online/abandon';
import { planTurnDeadline, watchTurnDeadlines, type TurnDeadlineInput } from '../../../src/match/online/deadlines';
import { MAX_SLEEP_MS } from '../../../src/match/online/resilience/claimer';
import type { WatchOptions } from '../../../src/match/online/resilience/watch';
import { timed, type Stand } from '../../lib/timed';
import {
  FAIL, FakeSession, FakeVisibility, OK, T0, fakeClockChanges, headOf, play, quietLog, startState, turnPlan,
} from './fixtures';

const { s0, first, second } = startState(T0);
/** Three moves of the first player's after which it is still they who act: three cards of the hand for a new one, twice, then the Ancient. */
const MOVES: readonly GameAction[] = [{ t: 'discardThree', cardIds: threeOf(s0, 0) }, { t: 'discardThree', cardIds: threeOf(s0, 3) }, { t: 'useAncient' }];
/** The state after the first `n` of them, the last one made at `at` and the others at T0. */
const after = (n: number, at = T0): GameState => MOVES.slice(0, n).reduce((s, move, i) => play(s, first, move, i === n - 1 ? at : T0), s0);
const s2 = after(2);
/** The first player at seq 2, asked since T0 with their clocks as `stand` says, in seconds: by default the whole turn clock and game clock. */
const asked = (stand: Partial<Stand> = {}): GameState => timed(s2, T0, {
  [first]: { turn: L.turnClockMs / 1_000, game: L.gameClockMs / 1_000, ...stand }, [second]: { turn: L.answerClockMs / 1_000, game: L.gameClockMs / 1_000 },
}, L);
/** Asked for so long before without an answer, they lose at the end of this turn clock. */
const AFK = { idle: (L.idleMs - L.turnClockMs) / 1_000 } as const;
/** The game clock is over with the turn clock. */
const TIME = { game: (L.clockDelayMs + L.turnClockMs) / 1_000 } as const;
/** Both, and a clock with a millisecond less on it: there the game answers for them. */
const LOST = [['afk', AFK, { idle: AFK.idle - 0.001 }], ['time', TIME, { game: TIME.game + 0.001 }]] as const;

/** Three cards of the first player's hand, from its `from`th on. */
function threeOf(s: GameState, from: number): [string, string, string] {
  const [x, y, z] = getPlayerState(s, first).hand.slice(from);
  return [x.id, y.id, z.id];
}

const RETRY = DEADLINE_RETRY_MS + DEADLINE_MARGIN_MS;
/** The turn clock of a player who is asked from T0 on is over this long after it. */
const TURN = L.clockDelayMs + L.turnClockMs;
/** What each of MOVES adds to it. */
const ADDS = ADDED.act * L.addedSecondMs;
/** After the deadline the waiting player's client waits this long. */
const GRACE = L.turnGraceMs + DEADLINE_MARGIN_MS;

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

  it('the viewer claims at the deadline', () => {
    expect(planTurnDeadline({ ...base, viewer: first, state: s0, head: headOf(s0, 0, T0) })).toEqual({
      seq: 0, pending: first, kind: 'main', mine: true, shownAt: T0 + TURN, claimAt: T0 + TURN + L.turnGraceMs,
      autoClaimAt: T0 + TURN, autoClaim: 'own', held: false, key: expect.any(String),
    });
  });

  it('the waiting player claims turnGraceMs after it, plus the margin', () => {
    expect(planTurnDeadline({ ...base, viewer: second, state: s0, head: headOf(s0, 0, T0) })).toEqual({
      seq: 0, pending: first, kind: 'main', mine: false, shownAt: T0 + TURN, claimAt: T0 + TURN + L.turnGraceMs,
      autoClaimAt: T0 + TURN + L.turnGraceMs + DEADLINE_MARGIN_MS, autoClaim: 'waiting', held: false, key: expect.any(String),
    });
  });

  it('the deadline is the end of the turn clock with the extra time, or of the game clock when that comes first', () => {
    const at = (stand: Partial<Stand>) => {
      const state = asked(stand);
      const [own, waiting] = [first, second].map((viewer) => planTurnDeadline({ ...base, viewer, state, head: headOf(state, 2, T0) })!);
      expect(waiting.autoClaimAt).toBe(own.autoClaimAt! + GRACE);
      return own.autoClaimAt! - T0;
    };
    expect(at({})).toBe(TURN);
    expect(at({ turn: 0.7 })).toBe(L.clockDelayMs + 700);
    expect(at({ turn: 0.7, extra: 2 })).toBe(L.clockDelayMs + 700 + 2 * L.extraTimeMs);
    expect(at({ game: 0.9 })).toBe(900);
    // Nothing left of the turn clock, or of the game clock when they were asked: at once, and the grace after that.
    expect(at({ turn: 0 })).toBe(0);
    expect(at({ game: 0 })).toBe(0);
    expect(at({ game: -0.4 })).toBe(-400);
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

  it.each(LOST)("while the abandon claim is pending, holds the viewer's own claim by which they would lose ('%s'), and only that", (up, stand, less) => {
    const plan = (viewer: string, state: GameState, abandonPending?: boolean) =>
      planTurnDeadline({ ...base, viewer, state, head: headOf(state, 2, T0), abandonPending })!;
    const lost = asked(stand);
    expect(timeUp(lost, true)).toBe(up);
    const held = plan(first, lost, true);
    expect(held).toEqual({
      seq: 2, pending: first, kind: 'main', mine: true, shownAt: T0 + TURN, claimAt: T0 + TURN + L.turnGraceMs,
      autoClaimAt: null, autoClaim: null, held: true, key: expect.any(String),
    });
    // The same head's decision: once the hold ends, this claim goes out on this head, at its deadline.
    const free = plan(first, lost, false);
    expect(free).toMatchObject({ held: false, autoClaim: 'own', autoClaimAt: T0 + TURN });
    expect(held.key).toBe(free.key);
    expect(plan(first, lost).held).toBe(false);
    // Not held: the waiting player's claim, by which the player who is away loses.
    expect(plan(second, lost, true)).toMatchObject({ mine: false, held: false, autoClaim: 'waiting', autoClaimAt: T0 + TURN + GRACE });
    // Nor a claim after which the match goes on.
    const answered = asked(less);
    expect(timeUp(answered, true)).toBe('answer');
    expect(plan(first, answered, true)).toMatchObject({ mine: true, held: false, autoClaim: 'own', autoClaimAt: T0 + TURN });
  });
});

describe('watchTurnDeadlines', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: T0 });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("sends the viewer's own claimTimeout at the deadline, for the head it was armed for", async () => {
    const session = new FakeSession(first);
    session.tip(s2, 2, headOf(s2, 2, T0));
    const { w } = watch(session);
    const end = TURN + 2 * ADDS;
    await vi.advanceTimersByTimeAsync(end - 1);
    expect(session.calls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(session.calls).toHaveLength(1);
    expect(session.calls[0]).toMatchObject({ action: { t: 'claimTimeout' }, opts: { ifSeq: 2 }, at: T0 + end });
    w.dispose();
  });

  it("claims the opponent's timeout once turnGraceMs has passed after it, and not before", async () => {
    const session = new FakeSession(second);
    session.tip(s0, 0, headOf(s0, 0, T0));
    const { w } = watch(session);
    await vi.advanceTimersByTimeAsync(TURN + L.turnGraceMs);
    expect(session.calls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(DEADLINE_MARGIN_MS - 1);
    expect(session.calls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(session.calls).toHaveLength(1);
    expect(session.calls[0]).toMatchObject({ action: { t: 'claimTimeout' }, opts: { ifSeq: 0 }, at: T0 + TURN + GRACE });
    w.dispose();
  });

  it('re-arms on every head change and never sends twice for one head', async () => {
    const session = new FakeSession(first);
    session.tip(s0, 0, headOf(s0, 0, T0));
    const { w } = watch(session);
    await vi.advanceTimersByTimeAsync(600);
    // The viewer made a move: a new head. The clock runs on, with the time that the move adds.
    tipAt(session, 1, T0 + 600);
    await vi.advanceTimersByTimeAsync(TURN + ADDS - 600 - 1);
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

  it('the queued-claim race: armed for N, the viewer’s own move lands as N+1 first; N+1 gets the time that the move adds', async () => {
    const session = new FakeSession(first);
    session.tip(s2, 2, headOf(s2, 2, T0));
    const { w } = watch(session);
    await vi.advanceTimersByTimeAsync(TURN + 2 * ADDS);
    expect(session.calls).toHaveLength(1);
    expect(session.calls[0].opts).toEqual({ ifSeq: 2 });
    // The claim queued behind the viewer's own move, which landed first as seq 3
    // with the same player still pending ...
    const landed = Date.now();
    tipAt(session, 3, landed);
    // ... so the session's guard refuses the claim without writing.
    session.calls[0].reply.resolve(FAIL('stale'));
    await flush();
    expect(session.calls).toHaveLength(1);
    expect(turnPlan(session)).toMatchObject({ seq: 3, kind: 'main', autoClaimAt: landed + ADDS });
    await vi.advanceTimersByTimeAsync(ADDS - 1);
    expect(session.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(session.calls.map((c) => c.opts?.ifSeq)).toEqual([2, 3]);
    w.dispose();
  });

  it('retries a refusal after DEADLINE_RETRY_MS + DEADLINE_MARGIN_MS, DEADLINE_QUICK_TRIES times, and slowly from then on without giving up', async () => {
    const session = new FakeSession(second);
    session.tip(s0, 0, headOf(s0, 0, T0));
    const { w, log } = watch(session);
    await vi.advanceTimersByTimeAsync(TURN + GRACE);
    /** Refuses attempt number `i`: the next one comes `after` ms later, and no sooner. */
    const refuse = async (i: number, after: number): Promise<void> => {
      expect(session.calls).toHaveLength(i);
      session.calls[i - 1].reply.resolve(FAIL('refused'));
      await flush();
      await vi.advanceTimersByTimeAsync(after - 1);
      expect(session.calls).toHaveLength(i);
      await vi.advanceTimersByTimeAsync(1);
      expect(session.calls).toHaveLength(i + 1);
    };
    for (let i = 1; i < DEADLINE_QUICK_TRIES; i++) await refuse(i, RETRY);
    expect(log.lines).toEqual([]);
    // A page whose clock is far ahead of the server's: the time comes, and the claim with it.
    for (const more of [0, 1, 2]) await refuse(DEADLINE_QUICK_TRIES + more, DEADLINE_SLOW_RETRY_MS + DEADLINE_MARGIN_MS);
    expect(log.lines.filter((l) => l.includes('more slowly'))).toHaveLength(1);
    expect(session.calls.every((c) => c.opts?.ifSeq === 0)).toBe(true);
    session.calls.at(-1)!.reply.resolve(OK(1, s0));
    await flush();
    await vi.advanceTimersByTimeAsync(10 * MAX_SLEEP_MS);
    expect(session.calls).toHaveLength(DEADLINE_QUICK_TRIES + 3);
    w.dispose();
  });

  it('stops retrying once the head moves, and arms the next head instead', async () => {
    const session = new FakeSession(second);
    session.tip(s0, 0, headOf(s0, 0, T0));
    const { w } = watch(session);
    await vi.advanceTimersByTimeAsync(TURN + GRACE);
    session.calls[0].reply.resolve(FAIL('refused'));
    await flush();
    // The opponent moved after all (the refusal was the head moving), and has the time that the move adds.
    const moved = Date.now() + 10;
    tipAt(session, 1, moved);
    await vi.advanceTimersByTimeAsync(RETRY + 100);
    expect(session.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(moved + ADDS + GRACE - 1 - Date.now());
    expect(session.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(session.calls.map((c) => c.opts?.ifSeq)).toEqual([0, 1]);
    w.dispose();
  });

  it('does not retry what cannot change: stale, not-your-turn, disposed', async () => {
    for (const code of ['stale', 'not-your-turn', 'disposed'] as const) {
      const session = new FakeSession(first);
      const { s0: begun } = startState(Date.now());
      session.tip(begun, 0, headOf(begun, 0, Date.now()));
      const { w } = watch(session);
      await vi.advanceTimersByTimeAsync(TURN);
      expect(session.calls).toHaveLength(1);
      session.calls[0].reply.resolve(FAIL(code));
      await flush();
      await vi.advanceTimersByTimeAsync(5 * RETRY);
      expect(session.calls).toHaveLength(1);
      w.dispose();
    }
  });

  it('retries what holds only for now: not-playing while a result of this page\'s own is on its way, illegal after its clock was put back', async () => {
    for (const code of ['not-playing', 'illegal'] as const) {
      const session = new FakeSession(first);
      const { s0: begun } = startState(Date.now());
      session.tip(begun, 0, headOf(begun, 0, Date.now()));
      const { w } = watch(session);
      await vi.advanceTimersByTimeAsync(TURN);
      expect(session.calls).toHaveLength(1);
      session.calls[0].reply.resolve(FAIL(code));
      await flush();
      await vi.advanceTimersByTimeAsync(RETRY - 1);
      expect(session.calls).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(session.calls.map((c) => c.opts?.ifSeq)).toEqual([0, 0]);
      // The match really is over: nothing more.
      session.setResult({ claim: { w: second, why: 'time', by: second, at: Date.now(), seq: 1, h: 'h1' } });
      session.calls[1].reply.resolve(FAIL(code));
      await flush();
      await vi.advanceTimersByTimeAsync(5 * RETRY);
      expect(session.calls).toHaveLength(2);
      w.dispose();
    }
  });

  it('waits after a refusal by a clock that nobody sets: one that was a minute ahead holds the claim up no longer than it was wrong', async () => {
    const session = new FakeSession(second);
    session.offset = 60_000;
    session.tip(s0, 0, headOf(s0, 0, T0));
    const { w } = watch(session);
    // By the page's clock the time is over long ago. The server knows better.
    await vi.advanceTimersByTimeAsync(0);
    expect(session.calls).toHaveLength(1);
    session.calls[0].reply.resolve(FAIL('refused'));
    await flush();
    session.offset = 0;
    session.emit();
    const due = T0 + TURN + GRACE;
    await vi.advanceTimersByTimeAsync(due - 1 - Date.now());
    expect(session.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(session.calls).toHaveLength(2);
    w.dispose();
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
    wa.dispose();
    wb.dispose();
  });

  it('gives nothing but its dispose: the clocks on the screen are the state\'s', () => {
    const session = new FakeSession(first);
    session.tip(s0, 0, headOf(s0, 0, T0));
    const { w } = watch(session);
    expect(Object.keys(w)).toEqual(['dispose']);
    w.dispose();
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
    await vi.advanceTimersByTimeAsync(TURN);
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
    await vi.advanceTimersByTimeAsync(TURN + ADDS + 1000);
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
    const end = TURN + 2 * ADDS;
    session.offset = 1500;
    await vi.advanceTimersByTimeAsync(400);
    expect(session.calls).toHaveLength(0);
    clock.fire();
    await vi.advanceTimersByTimeAsync(end - 1500 - 400 - 1);
    expect(session.calls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(session.calls).toHaveLength(1);
    expect(session.calls[0].at).toBe(T0 + end);
    session.calls[0].reply.resolve(OK(3, after(3)));
    await flush();

    // A throttled background tab: the timer has not fired, the deadline is past.
    tipAt(session, 3, session.serverNow());
    session.offset += ADDS + 500;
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
    w.dispose();
  });

  it.each(LOST)("the claim by which the viewer loses ('%s') waits while the opponent is away, and goes out at once on the same head when they are back", async (up, stand) => {
    const lost = asked(stand);
    expect(timeUp(lost, true)).toBe(up);
    const session = new FakeSession(first);
    session.tip(lost, 2, headOf(lost, 2, T0));
    // The opponent leaves late enough that the abandon claim isn't due before they are back.
    session.setPresence({ on: false, at: T0 + TURN + 1_000 - L.abandonMs });
    const both = watchBoth(session);
    await vi.advanceTimersByTimeAsync(TURN + 1_000);
    expect(session.calls).toEqual([]);
    // Offline, this client would not claim abandon: nothing is held, and nothing is sent either.
    session.setConnected(false);
    expect(turnPlan(session)).toMatchObject({ held: false });
    expect(session.calls).toEqual([]);
    session.setConnected(true);
    expect(session.calls).toEqual([]);
    // Back: the clock as it stands, with no time given. The claim was due long ago.
    session.setPresence({ on: true, at: Date.now() });
    expect(session.calls.map((c) => [c.action.t, c.opts?.ifSeq])).toEqual([['claimTimeout', 2]]);
    both.dispose();
  });

  it("a claim after which the match goes on is sent at the deadline, the opponent away or not", async () => {
    const session = new FakeSession(first);
    session.tip(s2, 2, headOf(s2, 2, T0));
    session.setPresence({ on: false, at: T0 });
    const both = watchBoth(session);
    await vi.advanceTimersByTimeAsync(TURN + 2 * ADDS);
    expect(session.calls.map((c) => [c.action.t, c.opts?.ifSeq, c.at - T0])).toEqual([['claimTimeout', 2, TURN + 2 * ADDS]]);
    both.dispose();
  });

  it.each(LOST)("holds nothing for an opponent without a presence row ('%s')", async (_up, stand) => {
    const session = new FakeSession(first);
    const lost = asked(stand);
    session.tip(lost, 2, headOf(lost, 2, T0));
    session.setPresence(null);
    const both = watchBoth(session);
    await vi.advanceTimersByTimeAsync(TURN);
    expect(session.calls.map((c) => [c.action.t, c.opts?.ifSeq])).toEqual([['claimTimeout', 2]]);
    both.dispose();
  });
});
