// T0-7 (D2 §3.1, §3.3(h)): onDisconnect().set({ on: false, at: serverTimestamp() })
// against `at === now`. Is the rule checked when the op is SET, and again when it FIRES?
// Rules: tools/rules/spike/t07-on-disconnect.rules.json
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { goOffline, onDisconnect, ref, serverTimestamp, set } from 'firebase/database';
import {
  adminGet,
  adminSet,
  clearNs,
  closeAll,
  DB_EMU,
  dbClient,
  loadRules,
  nsFor,
  outcome,
  sleep,
  waitFor,
  type Client,
} from './helpers';

const NS = nsFor('t07');

/** Online presence plus the two onDisconnect ops (presence, then an ungated canary). */
async function arm(uid: string): Promise<Client> {
  await adminSet(NS, `gate/${uid}`, true);
  const c = dbClient(NS, uid);
  expect(await outcome(set(ref(c.db, `presence/${uid}`), { on: true, at: serverTimestamp() }))).toBe('ok');
  expect(await outcome(onDisconnect(ref(c.db, `presence/${uid}`)).set({ on: false, at: serverTimestamp() }))).toBe('ok');
  expect(await outcome(onDisconnect(ref(c.db, `canary/${uid}`)).set(serverTimestamp()))).toBe('ok');
  return c;
}

const offline = (uid: string) =>
  waitFor(async () => {
    const v = await adminGet(NS, `presence/${uid}`);
    return v?.on === false ? (v as { on: false; at: number }) : undefined;
  }, 10_000);

describe.skipIf(!DB_EMU)('T0-7 onDisconnect().set({ at: serverTimestamp() }) and `=== now`', () => {
  beforeAll(async () => {
    await loadRules(NS, 't07-on-disconnect.rules.json');
    await clearNs(NS);
  });
  afterAll(closeAll);

  it('allowed: fires on goOffline(); `at` is the server time of the disconnect, not of the set', async () => {
    const c = await arm('u1');
    const tSet = Date.now();
    await sleep(1500);
    const tOff = Date.now();
    goOffline(c.db);
    const p = await offline('u1');
    expect(p.at).toBeGreaterThanOrEqual(tOff);
    expect(p.at - tSet).toBeGreaterThanOrEqual(1500);
    const canary = (await adminGet(NS, 'canary/u1')) as number;
    console.log(`[T0-7] set->disconnect ${tOff - tSet} ms; fired at = disconnect + ${p.at - tOff} ms; canary - presence = ${canary - p.at} ms`);
    expect(Math.abs(canary - p.at)).toBeLessThan(1000);
  }, 20_000);

  it('allowed: fires when the app is deleted', async () => {
    const c = await arm('u2');
    const tOff = Date.now();
    await c.close();
    const p = await offline('u2');
    expect(p.at).toBeGreaterThanOrEqual(tOff);
  }, 20_000);

  it('denied at SET time: a client-clock `at`, or another uid, rejects the onDisconnect().set() call', async () => {
    await adminSet(NS, 'gate/u3', true);
    const c = dbClient(NS, 'u3');
    expect(await outcome(onDisconnect(ref(c.db, 'presence/u3')).set({ on: false, at: Date.now() - 5000 }))).toBe(
      'denied',
    );
    expect(await outcome(onDisconnect(ref(c.db, 'presence/u1')).set({ on: false, at: serverTimestamp() }))).toBe(
      'denied',
    );
  });

  it('denied at FIRE time: allowed when set, dropped when the rule fails at disconnect (gate flipped)', async () => {
    const c = await arm('u4');
    await adminSet(NS, 'gate/u4', false);
    goOffline(c.db);
    // The canary proves the disconnect ops ran; the gated presence op must not have.
    await waitFor(async () => ((await adminGet(NS, 'canary/u4')) === null ? undefined : true), 10_000);
    await sleep(500);
    expect(await adminGet(NS, 'presence/u4/on')).toBe(true);
  }, 20_000);
});
