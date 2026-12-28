import { vi } from 'vitest';
import type { AppUpdate, UpdateBridge } from '../../src/net/version';

/**
 * The desktop app around the page: what electron/preload.cjs gives it as `electronAPI`, with the app's
 * side in the test's hands. `says` is a change of the app's own update. Asked to look, it begins to.
 */
export function fakeApp(first: AppUpdate = { state: 'none' }) {
  let now = first;
  const hearers: Array<(update: AppUpdate) => void> = [];
  const says = (next: AppUpdate): void => {
    now = next;
    for (const hear of hearers) hear(next);
  };
  const update = {
    state: vi.fn(async () => now),
    onChange: vi.fn((hear: (update: AppUpdate) => void) => { hearers.push(hear); }),
    look: vi.fn(async () => {
      if (now.state === 'none' || now.state === 'failed') says({ state: 'looking' });
      return now;
    }),
    restart: vi.fn(async () => now.state === 'ready'),
  } satisfies UpdateBridge;
  return { electronAPI: { update }, update, says };
}
