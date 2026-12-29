// The page's look at the player's running match (net/activeMatch.ts): one listener for all who ask.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { activeMatchOf } from '../../src/net/activeMatch';
import { NOON, player, world } from '../ui/friends-fixtures';
import { settle } from './chat-fakes';

const MID = '-Nx_9abcdefghijklmno';
beforeEach(() => void vi.useFakeTimers({ now: NOON }));
afterEach(() => void vi.useRealTimers());

it('says which match goes on, tells when that changes, and reads it once for the page', async () => {
  const server = world();
  const { ctx } = player(server, 'ann', 'Ann');
  const active = activeMatchOf(ctx);
  expect([active.mid, active.known]).toEqual([null, false]);
  const heard = vi.fn();
  const off = active.subscribe(heard);
  await settle();
  expect([active.mid, active.known]).toEqual([null, true]);
  heard.mockClear();
  server.put({ 'active/ann': MID });
  await settle();
  expect([active.mid, heard.mock.calls.length > 0, activeMatchOf(ctx)]).toEqual([MID, true, active]);
  off();
  heard.mockClear();
  server.put({ 'active/ann': null });
  await settle();
  expect([active.mid, heard.mock.calls.length]).toEqual([null, 0]);
});
