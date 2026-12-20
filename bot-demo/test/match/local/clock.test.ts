// GameClock: the time and the timers of a game screen.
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
    vi.advanceTimersByTime(1199);
    expect(calls).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(calls).toEqual(['later']);
    expect(clock.now()).toBe(T + 1200);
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

  it('clearAllTimeouts stops everything pending, and the clock goes on working', () => {
    vi.useFakeTimers({ now: T });
    const clock = new GameClock();
    const calls: string[] = [];
    clock.later(() => calls.push('a'), 100);
    clock.later(() => calls.push('b'), 200);
    clock.clearAllTimeouts();
    expect(vi.getTimerCount()).toBe(0);
    clock.later(() => calls.push('again'), 10);
    vi.advanceTimersByTime(1000);
    expect(calls).toEqual(['again']);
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
