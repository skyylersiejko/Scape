// Willow's lineage in the database (src/net/lineageRows.ts), against the stand-in servers of account-fakes.ts:
// one small read of the version a round, the whole row only when another device wrote, the changed slots with
// the next version, a merge where another device came first, and Forget. The real rules: test/rules/lineage.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Lesson } from '../../src/game/lineage/store';
import { DEVICE_ACHIEVEMENTS_KEY } from '../../src/net/achievementRecord';
import { keepStudy } from '../../src/match/local/learning';
import { DEVICE_LINEAGE_KEY, EMPTY_LINEAGE, readLineage, type LineageRecord } from '../../src/net/lineageRecord';
import { AccountLineage, RETRIES, RETRY_MS, SETTLE_MS, lineageRowOf, reconcile, slotsOf } from '../../src/net/lineageRows';
import { memoryStore } from '../../src/net/store';
import { FakeWorld } from './account-fakes';
import { SERVER_TS } from './fakes';

const NOW = Date.UTC(2026, 11, 24, 4);
const EMAIL = 'fox@test.invalid';
const FOX = { 'usernames/fox': 'u1', 'profiles/u1': { n: 'Fox', k: 'fox', at: 1 } };
const INBOX = { 'em/fox@test,invalid': 'u1' };
const A: Lesson = { k: 'k|me:in,in,mf|them:wa|wp:4|dp:0', m: 'k:in.in', n: 1, g: 4.75, u: 0, at: 1_000 };
const B: Lesson = { k: 'm|wp:4,6|ls:4-6|pay:sp|bd:e|rz:-', m: 'sp>o', n: 2, g: 3, u: 1, at: 2_000 };
const C: Lesson = { k: 'd|hand:ls,ls,sp', m: 'ls', n: 1, g: 2.5, u: 0, at: 3_000 };
/** A lesson as the update writes it. */
const sent = ({ k, m, n, g, u }: Lesson) => ({ k, m, n, g, u, at: SERVER_TS });
const record = (over: Partial<LineageRecord> = {}): LineageRecord => ({ ...EMPTY_LINEAGE, of: 'u1', ...over });

const opened: AccountLineage[] = [];
/** A page of the account u1, ready (its inbox verified and its own) unless said otherwise, with this in the database and on the device. */
async function page(rows: Record<string, unknown> = {}, device?: LineageRecord, who: { verified?: boolean; email?: string } = { verified: true, email: EMAIL }) {
  const world = new FakeWorld({ uid: 'u1', ...who });
  world.put({ ...FOX, ...INBOX, ...rows });
  const store = memoryStore({
    [DEVICE_ACHIEVEMENTS_KEY]: JSON.stringify({ of: 'u1', got: {}, willow: 0, combat: 0 }),
    ...(device ? { [DEVICE_LINEAGE_KEY]: JSON.stringify(device) } : {}),
  });
  const reads: string[] = [];
  world.mayRead = (path) => { reads.push(path); return true; };
  const lineage = new AccountLineage(world.client, 'u1', store);
  opened.push(lineage);
  await later(0);
  const writes = () => world.log.filter((line) => /^(update|set|remove) /.test(line) && line.includes('lineage'));
  return { world, store, lineage, reads: () => reads.filter((p) => p.startsWith('lineage')), writes, row: () => (world.tree as Record<string, Record<string, unknown> | undefined>).lineage?.u1 as Record<string, unknown> | undefined };
}
const later = (ms = SETTLE_MS + 50) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => { vi.useFakeTimers({ now: NOW }); });
afterEach(() => {
  for (const one of opened.splice(0)) one.stop();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('the row and the device, side by side', () => {
  it('reads a row: its version, its switch and the lessons the contract allows', () => {
    expect(lineageRowOf({ on: true, v: 3, at: 5, e: { e000: A, e001: { ...A, k: 'K' }, e250: A } })).toEqual({ v: 3, on: true, e: { e000: A } });
    for (const none of [null, 'x', { v: -1 }, { v: 1.5, on: 'yes' }]) expect(lineageRowOf(none)).toEqual({ v: 0, on: false, e: {} });
  });

  it('in step, behind another device, or forgotten since', () => {
    const mine = record({ on: true, v: 2, e: { e000: A, e001: C }, dirty: ['e001'] });
    expect(reconcile(mine, { v: 2, on: true, e: {} })).toBe(mine);
    // A newer row: its lessons, and what changed here merged into them.
    expect(reconcile(mine, { v: 4, on: false, e: { e000: A, e002: B } })).toEqual(record({ on: false, v: 4, e: { e000: A, e002: B, e001: C }, dirty: ['e001'] }));
    // An older one: Forget was pressed elsewhere. No row at all: the same, and the switch stays this device's.
    expect(reconcile(mine, { v: 1, on: false, e: {} })).toEqual(record({ on: false, v: 1 }));
    expect(reconcile(mine, { v: 0, on: false, e: {} })).toEqual(record({ on: true, v: 0 }));
  });

  it('writes a changed slot as its lesson, or null where it went', () => {
    expect(slotsOf(record({ e: { e000: A }, dirty: ['e000', 'e003'] }))).toEqual({ e000: { k: A.k, m: A.m, n: 1, g: 4.75, u: 0 }, e003: null });
  });
});

describe("the database's copy", () => {
  it('a guest, or an account whose inbox is not verified yet: nothing read, nothing written', async () => {
    for (const who of [{}, { email: EMAIL, verified: false }]) {
      const p = await page({}, record({ on: true, e: { e000: A }, dirty: ['e000'] }), who);
      await later();
      expect([p.lineage.view.ready, p.reads(), p.writes()]).toEqual([false, [], []]);
      p.lineage.setOn(true);
      expect(await p.lineage.forget()).toBe(false);
      expect(p.writes()).toEqual([]);
    }
  });

  it('learning never turned on: one read of the version, nothing written', async () => {
    const p = await page();
    await later();
    expect(p.reads()).toEqual(['lineage/u1/v']);
    expect(p.writes()).toEqual([]);
    expect(p.lineage.view).toEqual({ ready: true, on: false, learned: 0, busy: false });
  });

  it('the switch: Willow plays by it here at once; written as version 1, then 2', async () => {
    const p = await page();
    p.lineage.setOn(true);
    expect(readLineage(p.store)).toMatchObject({ of: 'u1', on: true });
    expect(p.lineage.view.busy).toBe(true);
    await later(0);
    expect(p.row()).toEqual({ on: true, v: 1, at: SERVER_TS });
    expect([p.lineage.view, readLineage(p.store).v]).toEqual([{ ready: true, on: true, learned: 0, busy: false }, 1]);
    await later(RETRY_MS);
    p.lineage.setOn(false);
    await later(0);
    expect(p.row()).toMatchObject({ on: false, v: 2 });
    expect(readLineage(p.store)).toMatchObject({ on: false, v: 2 });
  });

  it("a game's lessons: the changed slots with the next version, and the device in step after it", async () => {
    const p = await page({ 'lineage/u1': { on: true, v: 3, at: NOW - 60_000, e: { e000: { ...A, at: 7 } } } }, record({ on: true, v: 3, e: { e000: { ...A, at: 7 } } }));
    await later();
    expect(p.writes()).toEqual([]);
    keepStudy(p.store, 'u1', { lineage: { e000: { ...A, at: 7, n: 2 }, e001: B }, slots: ['e000', 'e001'], learned: 1, compared: 4, checked: 1, cut: false });
    await later();
    expect(p.writes()).toEqual(['update lineage/u1/on lineage/u1/v lineage/u1/at lineage/u1/e/e000 lineage/u1/e/e001']);
    expect(p.row()).toEqual({ on: true, v: 4, at: SERVER_TS, e: { e000: sent({ ...A, n: 2 }), e001: sent(B) } });
    expect(readLineage(p.store)).toMatchObject({ v: 4, dirty: [] });
    expect(p.lineage.view.learned).toBe(2);
  });

  it('another device wrote first: the row read whole, this device\'s lessons merged in, written with the version after it', async () => {
    const theirs = { on: true, v: 6, at: NOW - 60_000, e: { e000: { ...A, at: 9 }, e001: { ...B, at: 9 } } };
    const p = await page({ 'lineage/u1': theirs }, record({ on: true, v: 4, e: { e000: { ...A, at: 7 }, e001: C }, dirty: ['e001'] }));
    await later();
    expect(p.reads()).toEqual(['lineage/u1/v', 'lineage/u1']);
    expect(p.row()).toEqual({ ...theirs, v: 7, at: SERVER_TS, e: { ...theirs.e, e002: sent(C) } });
    expect(readLineage(p.store)).toEqual(record({ on: true, v: 7, e: { e000: { ...A, at: 9 }, e001: { ...B, at: 9 }, e002: C }, dirty: [] }));
  });

  it('Forget pressed on another device: this one forgets too', async () => {
    const p = await page({ 'lineage/u1': { on: true, v: 1, at: NOW - 60_000 } }, record({ on: true, v: 9, e: { e000: A, e001: B } }));
    await later();
    expect(readLineage(p.store)).toEqual(record({ on: true, v: 1 }));
    expect(p.writes()).toEqual([]);
    expect(p.lineage.view.learned).toBe(0);
  });

  it(`a refused write (too soon, or refused outright): it waits out the gap and tries again, ${RETRIES} times a round`, async () => {
    const p = await page();
    let refuse = 1;
    p.world.rule = (writes) => !Object.keys(writes).some((path) => path.startsWith('lineage')) || refuse-- <= 0;
    p.lineage.setOn(true);
    await later(0);
    expect(p.writes()).toHaveLength(1);
    expect(p.lineage.view.busy).toBe(true);
    await later(RETRY_MS);
    expect(p.writes()).toHaveLength(2);
    expect(p.row()).toEqual({ on: true, v: 1, at: SERVER_TS });
    expect(p.lineage.view.busy).toBe(false);
    // Refused every time: three tries, then it waits for the next change.
    p.world.rule = (writes) => !Object.keys(writes).some((path) => path.startsWith('lineage'));
    p.lineage.setOn(false);
    await later(RETRIES * RETRY_MS + 1_000);
    expect(p.writes()).toHaveLength(2 + RETRIES);
    expect(readLineage(p.store)).toMatchObject({ on: false, v: 1 });
  });

  it('Forget: the row deleted, the lessons gone here, the switch written again at version 1; a refused one keeps all', async () => {
    const row = { on: true, v: 5, at: NOW - 60_000, e: { e000: { ...A, at: 7 } } };
    const p = await page({ 'lineage/u1': row }, record({ on: true, v: 5, e: { e000: { ...A, at: 7 } } }));
    await later();
    p.world.rule = (writes) => !('lineage/u1' in writes);
    expect(await p.lineage.forget()).toBe(false);
    expect([p.row(), readLineage(p.store).e]).toEqual([row, { e000: { ...A, at: 7 } }]);
    p.world.rule = () => true;
    expect(await p.lineage.forget()).toBe(true);
    expect(readLineage(p.store)).toMatchObject({ on: true, v: 0, e: {}, dirty: [] });
    await later(0);
    expect(p.row()).toEqual({ on: true, v: 1, at: SERVER_TS });
    expect(p.lineage.view).toEqual({ ready: true, on: true, learned: 0, busy: false });
  });

  it("another account's copy on this device counts for nothing: this account's row is taken", async () => {
    const p = await page({ 'lineage/u1': { on: true, v: 2, at: 1, e: { e004: { ...B, at: 5 } } } }, { ...record({ on: true, v: 8, e: { e000: A } }), of: 'u9' });
    await later();
    expect(readLineage(p.store)).toEqual(record({ on: true, v: 2, e: { e004: { ...B, at: 5 } } }));
  });
});
