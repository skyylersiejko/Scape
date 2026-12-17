// GameClock: the time and the timers of a game screen (Phase 1, willow-driver).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GameClock } from '../../../src/match/local/clock';

const T = 1_700_000_000_000;

afterEach(() => { vi.useRealTimers(); });

describe('GameClock', () => {
  it('uses the clock in place when it is called, not the one it was imported or made with', () => {
    // Made on the real clock; the fake one goes in afterwards, as a page's does.
    const clock = new GameClock();
    vi.useFakeTimers({ now: T });
    expect(clock.now()).toBe(T);
    const calls: string[] = [];
    clock.later(() => calls.push('later'), 1200);
    const every = clock.every(() => calls.push('every'), 500);
    vi.advanceTimersByTime(1199);
    expect(calls).toEqual(['every', 'every']);
    vi.advanceTimersByTime(1);
    expect(calls).toEqual(['every', 'every', 'later']);
    expect(clock.now()).toBe(T + 1200);
    clock.clearEvery(every);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('delay resolves once its time has passed', async () => {
    vi.useFakeTimers({ now: T });
    const clock = new GameClock();
    let done = false;
    void clock.delay(400).then(() => { done = true; });
    await vi.advanceTimersByTimeAsync(399);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toBe(true);
  });

  it('clearLater stops one timer and takes null', () => {
    vi.useFakeTimers({ now: T });
    const clock = new GameClock();
    const calls: string[] = [];
    const a = clock.later(() => calls.push('a'), 100);
    clock.later(() => calls.push('b'), 100);
    clock.clearLater(a);
    clock.clearLater(null);
    vi.advanceTimersByTime(1000);
    expect(calls).toEqual(['b']);
  });

  it('clearAllTimeouts stops everything pending, delays too, and leaves the intervals', async () => {
    vi.useFakeTimers({ now: T });
    const clock = new GameClock();
    const calls: string[] = [];
    clock.later(() => calls.push('later'), 100);
    void clock.delay(100).then(() => calls.push('delay'));
    const every = clock.every(() => calls.push('every'), 100);
    clock.clearAllTimeouts();
    await vi.advanceTimersByTimeAsync(250);
    expect(calls).toEqual(['every', 'every']);
    // It goes on working: only what was pending is gone.
    clock.later(() => calls.push('again'), 10);
    vi.advanceTimersByTime(10);
    expect(calls).toEqual(['every', 'every', 'again']);
    clock.clearEvery(every);
  });

  it('keeps two clocks apart: leaving one screen does not stop the timers of another', () => {
    vi.useFakeTimers({ now: T });
    const [left, open] = [new GameClock(), new GameClock()];
    const calls: string[] = [];
    left.later(() => calls.push('left'), 100);
    open.later(() => calls.push('open'), 100);
    left.clearAllTimeouts();
    vi.advanceTimersByTime(100);
    expect(calls).toEqual(['open']);
  });
});
