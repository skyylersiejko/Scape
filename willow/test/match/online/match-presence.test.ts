// The player's own row at a match (match/online/matchPresence.ts): what is written, and in which
// order. The rules and real connections are in session.emulator.test.ts.
import { setTimeout as sleep } from 'node:timers/promises';
import { expect, it } from 'vitest';
import { OwnMatchPresence, announceInMatch } from '../../../src/match/online/matchPresence';
import type { MatchPresenceValue } from '../../../src/net/contract';
import type { FirebaseClient } from '../../../src/net/firebase';
import { A, MID } from './fixtures';

/**
 * A connection that writes down what it is asked to do; `hold` keeps the next answer to an `arm`
 * back. The page that listens to the row is shown its own writes at once, as by the SDK.
 */
function fake() {
  const log: string[] = [];
  let shown: (row: MatchPresenceValue) => void = () => {};
  let held: Promise<void> | null = null;
  let letGo = () => {};
  const at = (path: string) => (path === `matches/${MID}/presence/${A}` ? '' : ` ${path}`);
  const database = {
    ref: (_db: unknown, path: string) => ({ path }),
    serverTimestamp: () => 0,
    set: async ({ path }: { path: string }, row: MatchPresenceValue) => {
      log.push((row.on ? 'on' : 'off') + at(path));
      shown(row);
    },
    onDisconnect: ({ path }: { path: string }) => ({
      set: async (row: { on: boolean }) => {
        log.push((row.on ? 'arm on' : 'arm') + at(path));
        await held;
      },
      cancel: async () => void log.push('cancel' + at(path)),
    }),
  };
  return {
    client: { sdk: { database }, db: {} } as unknown as FirebaseClient,
    listen: (own: OwnMatchPresence) => void (shown = (row) => own.onRow(row)),
    take: () => log.splice(0),
    hold: () => void (held = new Promise((resolve) => (letGo = resolve))),
    release: () => letGo(),
  };
}

it('what the server writes when the connection ends comes first, then "here"; nothing when it no longer counts', async () => {
  const f = fake();
  expect(await announceInMatch(f.client, MID, A)).toBe(true);
  expect(f.take()).toEqual(['arm', 'on']);
  expect(await announceInMatch(f.client, MID, A, () => true)).toBe(false);
  expect(f.take()).toEqual(['arm']);
});

it('says "here" once for each connection, and again when an earlier one is noticed to have ended', async () => {
  const f = fake();
  const own = new OwnMatchPresence(f.client, MID, A, () => {});
  f.listen(own);
  own.onConnected(true);
  await sleep(0);
  expect(f.take()).toEqual(['arm', 'on']);
  own.onRow({ on: true, at: 1 });
  expect(f.take()).toEqual([]);
  own.onRow({ on: false, at: 2 });
  await sleep(0);
  expect(f.take()).toEqual(['arm', 'on']);

  // While this connection is gone the row may well say off.
  own.onConnected(false);
  own.onRow({ on: false, at: 3 });
  await sleep(0);
  expect(f.take()).toEqual([]);
});

it('a connection that ends between the two steps leaves the row to the next one', async () => {
  const f = fake();
  const own = new OwnMatchPresence(f.client, MID, A, () => {});
  f.hold();
  own.onConnected(true);
  own.onConnected(false);
  own.onConnected(true);
  f.release();
  await sleep(0);
  expect(f.take(), 'armed twice, announced once').toEqual(['arm', 'arm', 'on']);
});

it('leaving writes "gone" and takes back what the server would have written, and nothing follows', async () => {
  const f = fake();
  const own = new OwnMatchPresence(f.client, MID, A, () => {});
  own.onConnected(true);
  await sleep(0);
  f.take();
  await own.leave();
  expect(f.take()).toEqual(['off', 'cancel']);
  own.onRow({ on: false, at: 4 });
  own.onConnected(true);
  await sleep(0);
  expect(f.take()).toEqual([]);
});
