// Everything outside the Phase 0 paths is denied (CONTRACT.md §1, §4.10):
// unknown and legacy top-level names, P1+ paths, unknown match children, and
// whole-container writes above the per-node rules.
import { afterAll, beforeAll, describe, it } from 'vitest';
import { DB_EMU, TS, V, assertFails, assertSucceeds, cast, newMid, openSuite, seedMatch, type Suite } from './helpers';

describe.skipIf(!DB_EMU)('denied by default', () => {
  let s: Suite;
  beforeAll(async () => {
    s = await openSuite('default');
  });
  afterAll(() => s?.close());

  it('denied: reads and writes of legacy, P1+ and unknown top-level paths, signed in or not', async () => {
    const { a } = cast();
    const paths = [
      `users/${a}`,
      'config/limits/turnMs',
      `admins/${a}`,
      `mods/${a}`,
      `profiles/${a}`,
      'usernames/alice',
      `ratings/${a}`,
      `wallet/${a}`,
      `lb/1/${a}`,
      `history/${a}/x`,
      `rate/${a}/chat`,
      'chat/g/x',
      `mod/s/${a}`,
      `pairs/${a}/x`,
      `friends/${a}/x`,
      'gameRooms/x',
      'matchmakingQueue/x',
      'globalChat/x',
      `mm/r/${a}`,
      'anything',
    ];
    for (const db of [s.as(a), s.anon()]) {
      for (const p of paths) {
        await assertFails(db.ref(p).set(true));
        await assertFails(db.ref(p).once('value'));
      }
      await assertFails(db.ref().once('value'));
      await assertFails(db.ref('matches').once('value'));
      await assertFails(db.ref('active').once('value'));
    }
  });

  it('denied: whole-container writes above the per-node rules (root, presence, mm, active, matches)', async () => {
    const { a, b } = cast();
    const db = s.as(a);
    await assertFails(db.ref().update({ x: 1 }));
    await assertFails(db.ref('presence').set({ [a]: { on: true, at: TS, n: 'Guest-1' } }));
    await assertFails(db.ref('mm').set({ q: { [a]: { at: TS, v: V } } }));
    await assertFails(db.ref('mm/q').set({ [a]: { at: TS, v: V } }));
    await assertFails(db.ref('active').set({ [a]: newMid() }));
    const m = newMid();
    await assertFails(db.ref('matches').set({ [m]: { meta: { a, b, mode: 'casual', v: V, at: TS } } }));
    await assertFails(db.ref(`matches/${m}`).set({ meta: { a, b, mode: 'casual', v: V, at: TS } }));
  });

  it('denied: unknown children of a match and of its containers, even for its players', async () => {
    const { a, b } = cast();
    const m = newMid();
    await seedMatch(s, m, { a, b, stage: 'started' });
    const db = s.as(a);
    await assertSucceeds(db.ref(`matches/${m}`).once('value'));
    for (const p of [
      `matches/${m}/chat/x`,
      `matches/${m}/state`,
      `matches/${m}/result/applied`,
      `matches/${m}/result/sp/${a}`,
      `matches/${m}/setup/seed`,
      `matches/${m}/presence`,
      `matches/${m}/actions`,
      `matches/${m}/result`,
      `matches/${m}/setup`,
    ]) {
      await assertFails(db.ref(p).set({ x: 1 }));
    }
    await assertFails(db.ref(`matches/${m}`).remove());
  });
});
