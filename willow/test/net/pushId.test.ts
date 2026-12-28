// The time in a match id (net/pushId.ts), against ids that the SDK itself makes. It stays offline.
import { deleteApp, initializeApp } from 'firebase/app';
import { getDatabase, goOffline, push, ref } from 'firebase/database';
import { afterEach, expect, it, vi } from 'vitest';
import { pushIdTime } from '../../src/net/pushId';

afterEach(() => { vi.useRealTimers(); });

it('is the time at which the id was made', async () => {
  const app = initializeApp({ databaseURL: 'http://127.0.0.1:1?ns=demo-scape-none' }, 'push-id');
  const db = getDatabase(app);
  goOffline(db);
  vi.useFakeTimers({ toFake: ['Date'] });
  for (const at of [Date.UTC(2026, 11, 19, 8, 0), Date.UTC(2026, 11, 19, 8, 0, 0, 1), Date.UTC(2031, 5, 30, 23, 59, 59, 999)]) {
    vi.setSystemTime(at);
    expect(pushIdTime(push(ref(db, 'matches')).key!)).toBe(at);
  }
  await deleteApp(app);
});
