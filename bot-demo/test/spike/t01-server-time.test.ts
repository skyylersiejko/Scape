// T0-1 (D2 §3.1): does a serverTimestamp() write satisfy `newData.val() === now`,
// and is a client-supplied clock value rejected?
// Rules: tools/rules/spike/t01-server-time.rules.json
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ref, serverTimestamp, set, update } from 'firebase/database';
import { adminGet, clearNs, closeAll, DB_EMU, dbClient, loadRules, nsFor, outcome, type Client } from './helpers';

const NS = nsFor('t01');

describe.skipIf(!DB_EMU)('T0-1 serverTimestamp() satisfies newData.val() === now', () => {
  let u: Client;

  beforeAll(async () => {
    await loadRules(NS, 't01-server-time.rules.json');
    await clearNs(NS);
    u = dbClient(NS, 'u1');
  });
  afterAll(closeAll);

  it('allowed: set(serverTimestamp()) passes === now, 10 times in a row', async () => {
    for (let i = 0; i < 10; i++) {
      const before = Date.now();
      expect(await outcome(set(ref(u.db, 'stamp/u1'), serverTimestamp()))).toBe('ok');
      const v = (await adminGet(NS, 'stamp/u1')) as number;
      expect(v).toBeGreaterThanOrEqual(before);
      expect(v).toBeLessThanOrEqual(Date.now());
    }
  });

  it('denied: client clock values Date.now() - 1000 and Date.now() + 1000', async () => {
    expect(await outcome(set(ref(u.db, 'stamp/u1'), Date.now() - 1000))).toBe('denied');
    expect(await outcome(set(ref(u.db, 'stamp/u1'), Date.now() + 1000))).toBe('denied');
  });

  it('measured: plain Date.now() from the same machine passes only when it hits the server millisecond', async () => {
    // First run: 12/30 accepted on localhost (same clock, sub-ms latency). A value that passes IS the server
    // time, so this is harmless, but deny tests must use offset values (above), never a bare Date.now().
    let passed = 0;
    const N = 20;
    for (let i = 0; i < N; i++) {
      if ((await outcome(set(ref(u.db, 'stamp/u1'), Date.now()))) === 'ok') passed++;
    }
    console.log(`[T0-1] plain Date.now() writes accepted: ${passed}/${N}`);
    expect(passed).toBeGreaterThanOrEqual(0);
  });

  it('allowed: two placeholders in one object both equal now (and each other), 10 times', async () => {
    for (let i = 0; i < 10; i++) {
      expect(await outcome(set(ref(u.db, 'obj/u1'), { at: serverTimestamp(), b: serverTimestamp() }))).toBe('ok');
      const v = await adminGet(NS, 'obj/u1');
      expect(v.at).toBe(v.b);
    }
  });

  it('allowed: placeholders across three paths of one multi-path update all equal now, 10 times', async () => {
    for (let i = 0; i < 10; i++) {
      const r = await outcome(
        update(ref(u.db, 'multi/u1'), { 'k1/at': serverTimestamp(), 'k2/at': serverTimestamp(), 'k3/at': serverTimestamp() }),
      );
      expect(r).toBe('ok');
      const v = await adminGet(NS, 'multi/u1');
      expect(new Set([v.k1.at, v.k2.at, v.k3.at]).size).toBe(1);
    }
  });

  it('denied: one client-clock path in the multi-path update fails it all', async () => {
    const before = await adminGet(NS, 'multi/u1');
    expect(
      await outcome(update(ref(u.db, 'multi/u1'), { 'k1/at': serverTimestamp(), 'k2/at': Date.now() - 5000 })),
    ).toBe('denied');
    expect(await adminGet(NS, 'multi/u1')).toEqual(before);
  });
});
