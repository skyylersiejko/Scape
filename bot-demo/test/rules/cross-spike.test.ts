// The two cases of the Phase 1 rules spike (tools/rules/spike-p1/VERDICT-P1.md) that no module
// suite had, moved to the generated rules when the spike's own rules and suites went:
// 1. A2: the delete of a lock that is gone (lockRules) is open to anybody signed in, also armed to
//    fire on disconnect. The server checks it again when it fires, so a lock set since stays.
// 2. A11: an apply reads the players' rows under the uids of the meta. A meta damaged by hand (a
//    seat missing, a number, an empty text) refuses it cleanly, and once repaired the same apply lands.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { activePath, applyUpdate, metaPath, presencePath, rkPendPath } from '../../src/net/contract';
import { DB_EMU, L, SKEW, TS, assertSucceeds, newMid, openSuite, presenceValue, uid, upd, waitFor, type Suite } from './helpers';
import { applyInputs, attempt, awayFromMidnight, endedMatch } from './ranked-world';

describe.skipIf(!DB_EMU)("the spike's last cases, on the generated rules", () => {
  let s: Suite;
  beforeAll(async () => {
    await awayFromMidnight(120_000);
    s = await openSuite('cross-spike');
    await s.seedConfig();
  }, 180_000);
  afterAll(() => s?.close());

  it('A2: the delete of a lock that is gone, armed by a stranger for its disconnect, is checked again when it fires: a lock set since stays', async () => {
    for (const lock of [rkPendPath, activePath]) {
      const path = lock(uid('alice'));
      expect(await s.get(path)).toBeNull();
      const id = uid('mallory');
      const stranger = s.asGuest(id);
      await assertSucceeds(stranger.ref(path).onDisconnect().remove()); // nothing to delete yet
      // Its own row shows when the disconnect has fired; armed after the delete, and before the row is online, as the client does it.
      await assertSucceeds(stranger.ref(presencePath(id)).onDisconnect().update({ on: false, at: TS }));
      await assertSucceeds(stranger.ref(presencePath(id)).set(presenceValue(true)));
      const mid = newMid();
      await s.put(path, mid); // the next match of its player
      stranger.goOffline();
      await waitFor(async () => ((await s.get(presencePath(id)))?.on === false ? true : undefined));
      expect([path, await s.get(path)]).toEqual([path, mid]);
    }
  });

  it('A11: an apply against a meta damaged by hand is refused cleanly, and the same apply lands once it is repaired', async () => {
    const g = await endedMatch(s, { age: L.disputeWindowMs + SKEW });
    // Sent by the player of the other seat, which the damage leaves alone.
    const sender = { a: g.b, b: g.a } as const;
    const updates = { a: applyUpdate(await applyInputs(g, g.b), TS), b: applyUpdate(await applyInputs(g, g.a), TS) };
    for (const seat of ['a', 'b'] as const) {
      for (const damaged of [null, 5, '']) {
        await s.put(`${metaPath(g.mid)}/${seat}`, damaged);
        expect([seat, damaged, await attempt(upd(sender[seat].db, updates[seat]))]).toEqual([seat, damaged, 'denied']);
      }
      await s.put(`${metaPath(g.mid)}/${seat}`, g[seat].uid);
    }
    expect(await attempt(upd(g.b.db, updates.a))).toBe('accepted');
  });
});
