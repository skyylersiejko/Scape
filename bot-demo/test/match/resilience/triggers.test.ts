// The re-arm triggers: .info/serverTimeOffset through the client's SDK, and visibilitychange.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FirebaseClient } from '../../../src/net/firebase';
import { defaultVisibility, serverClockChanges, watchTriggers } from '../../../src/match/online/resilience/triggers';
import { FakeVisibility } from './fixtures';

function fakeClient() {
  const listeners = new Map<string, Set<() => void>>();
  const database = {
    ref: (_db: unknown, path: string) => ({ path }),
    onValue: (r: { path: string }, cb: () => void) => {
      let set = listeners.get(r.path);
      if (!set) listeners.set(r.path, (set = new Set()));
      set.add(cb);
      return () => void set!.delete(cb);
    },
  };
  return {
    client: { sdk: { database }, db: {} } as unknown as FirebaseClient,
    emit: (path: string) => {
      for (const cb of [...(listeners.get(path) ?? [])]) cb();
    },
    count: (path: string) => listeners.get(path)?.size ?? 0,
  };
}

describe('re-arm triggers', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('a new server time offset calls back on the next task (after net/serverTime stored it)', async () => {
    const fb = fakeClient();
    const calls: number[] = [];
    const off = serverClockChanges(fb.client)(() => calls.push(1));
    expect(fb.count('.info/serverTimeOffset')).toBe(1);
    fb.emit('.info/serverTimeOffset');
    expect(calls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(1);
    fb.emit('.info/serverTimeOffset');
    off();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(1);
    expect(fb.count('.info/serverTimeOffset')).toBe(0);
  });

  it('watchTriggers listens to the client and the visibility source, and removes both', async () => {
    const fb = fakeClient();
    const vis = new FakeVisibility();
    const calls: string[] = [];
    const off = watchTriggers({ client: fb.client, visibility: vis }, () => calls.push('x'));
    vis.fire();
    fb.emit('.info/serverTimeOffset');
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toEqual(['x', 'x']);
    off();
    off();
    expect(vis.count()).toBe(0);
    expect(fb.count('.info/serverTimeOffset')).toBe(0);
  });

  it('a custom clock source overrides the client; null turns each one off', () => {
    const fb = fakeClient();
    const custom: Array<() => void> = [];
    const off = watchTriggers({ client: fb.client, clockChanges: (l) => (custom.push(l), () => {}), visibility: null }, () => {});
    expect(custom).toHaveLength(1);
    expect(fb.count('.info/serverTimeOffset')).toBe(0);
    off();
    expect(() => watchTriggers({ client: null, clockChanges: null, visibility: null }, () => {})()).not.toThrow();
  });

  it('there is no document under node', () => {
    expect(defaultVisibility()).toBeNull();
  });
});
