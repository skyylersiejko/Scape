import { afterEach, describe, expect, it, vi } from 'vitest';
import { isServerTimeKnown, serverNow, serverTimeOffset, watchServerTime } from '../../src/net/serverTime';
import { fakeDatabase } from './fakes';

const OFFSET = '.info/serverTimeOffset';

afterEach(() => {
  vi.useRealTimers();
});

describe('serverTime', () => {
  it('equals Date.now() until the server reports an offset', () => {
    vi.useFakeTimers({ now: 1_000_000 });
    expect(isServerTimeKnown()).toBe(false);
    expect(serverTimeOffset()).toBe(0);
    expect(serverNow()).toBe(1_000_000);
  });

  it('applies .info/serverTimeOffset to serverNow()', () => {
    vi.useFakeTimers({ now: 1_000_000 });
    const fake = fakeDatabase();
    const stop = watchServerTime(fake.client);
    fake.emit(OFFSET, null); // nothing known yet
    expect(isServerTimeKnown()).toBe(false);
    fake.emit(OFFSET, 2_500);
    expect(isServerTimeKnown()).toBe(true);
    expect(serverTimeOffset()).toBe(2_500);
    expect(serverNow()).toBe(1_002_500);
    vi.advanceTimersByTime(1_000);
    expect(serverNow()).toBe(1_003_500);
    fake.emit(OFFSET, -400); // a reconnect reports a new offset
    expect(serverNow()).toBe(1_000_600);
    stop();
  });

  it('ignores values that are not finite numbers', () => {
    const fake = fakeDatabase();
    const stop = watchServerTime(fake.client);
    fake.emit(OFFSET, 10);
    fake.emit(OFFSET, '99');
    fake.emit(OFFSET, Number.POSITIVE_INFINITY);
    expect(serverTimeOffset()).toBe(10);
    stop();
  });

  it('stops following the offset after unsubscribe', () => {
    const fake = fakeDatabase();
    const stop = watchServerTime(fake.client);
    fake.emit(OFFSET, 30);
    stop();
    stop();
    expect(fake.listenerCount(OFFSET)).toBe(0);
    fake.emit(OFFSET, 999);
    expect(serverTimeOffset()).toBe(30);
  });
});
