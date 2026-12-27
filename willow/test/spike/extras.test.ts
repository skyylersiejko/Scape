// Extras (D2 §3.1, §3.4, §8 T0-4/T0-5/T0-8/T0-9, §12): .validate on delete, a parent's
// .validate on a child delete, query-based read rules (SDK and REST), DAY arithmetic and
// ternaries, and how null behaves. Rules: tools/rules/spike/extras.rules.json
//
// The rules-size item is recorded in tools/rules/spike/VERDICT.md and is deliberately NOT
// a test: no stress or limit probes against the shared emulator. A single 256 KiB rule
// expression (about 15k chained `&&` terms) threw a StackOverflowError in the emulator's
// rules parser on 3 Dec 2026 and shut down every namespace until a restart.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { equalTo, get, limitToFirst, limitToLast, onValue, orderByChild, query, ref, remove, set, update } from 'firebase/database';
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
  PROJECT,
  sleep,
  type Client,
} from './helpers';

const NS = nsFor('extras');
const DAY_MS = 86_400_000;

/** Unsigned emulator ID token, the same shape rules-unit-testing builds. */
function mockIdToken(uid: string): string {
  const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const iat = Math.floor(Date.now() / 1000);
  return `${b64({ alg: 'none', typ: 'JWT' })}.${b64({
    iss: `https://securetoken.google.com/${PROJECT}`,
    aud: PROJECT,
    iat,
    exp: iat + 3600,
    auth_time: iat,
    sub: uid,
    user_id: uid,
    firebase: { sign_in_provider: 'custom', identities: {} },
  })}.`;
}

describe.skipIf(!DB_EMU)('extras', () => {
  let u: Client;
  const w = (p: string, v: unknown) => outcome(set(ref(u.db, p), v));

  beforeAll(async () => {
    await loadRules(NS, 'extras.rules.json');
    await clearNs(NS);
    u = dbClient(NS, 'u1');
  });
  afterAll(closeAll);

  describe('T0-8 .validate is ignored on delete', () => {
    it('denied: set() under .validate:false; allowed: remove() and update({k: null}) of the same node', async () => {
      await adminSet(NS, 'vdel', { k1: 'x', k2: 'x' });
      expect(await w('vdel/k1', 'y')).toBe('denied');
      expect(await outcome(remove(ref(u.db, 'vdel/k1')))).toBe('ok');
      expect(await outcome(update(ref(u.db, 'vdel'), { k2: null }))).toBe('ok');
      expect(await adminGet(NS, 'vdel')).toBeNull();
    });
  });

  describe("a parent's .validate still runs when a child is written or deleted", () => {
    it('allowed: changing a child keeps the parent valid', async () => {
      await adminSet(NS, 'pval/p1', { a: 1, b: 2 });
      expect(await w('pval/p1/a', 5)).toBe('ok');
    });

    it("denied: deleting a child the parent's hasChildren needs (remove or update null); unknown child via $other", async () => {
      expect(await outcome(remove(ref(u.db, 'pval/p1/a')))).toBe('denied');
      expect(await outcome(update(ref(u.db, 'pval/p1'), { a: null }))).toBe('denied');
      expect(await w('pval/p1/zzz', 1)).toBe('denied');
      expect(await adminGet(NS, 'pval/p1')).toEqual({ a: 5, b: 2 });
    });
  });

  describe('T0-5 query-based read rules (firebase 13 SDK and REST)', () => {
    const presence = () => ref(u.db, 'presence');

    beforeAll(() => adminSet(NS, 'presence', { a: { on: true }, b: { on: false }, c: { on: true } }));

    it("allowed: orderByChild('on').equalTo(true).limitToFirst(100 | 200), get() and a live onValue", async () => {
      const q = query(presence(), orderByChild('on'), equalTo(true), limitToFirst(100));
      expect((await get(q)).val()).toEqual({ a: { on: true }, c: { on: true } });
      expect(await outcome(get(query(presence(), orderByChild('on'), equalTo(true), limitToFirst(200))))).toBe('ok');
      const live = await new Promise<unknown>((resolve, reject) => {
        const off = onValue(
          q,
          (s) => {
            off();
            resolve(s.val());
          },
          reject,
        );
      });
      expect(live).toEqual({ a: { on: true }, c: { on: true } });
    });

    it('denied: plain read, another child, limit 201, no limit, limitToLast, equalTo(false)', async () => {
      expect(await outcome(get(presence()))).toBe('denied');
      expect(await outcome(get(query(presence(), orderByChild('at'), equalTo(true), limitToFirst(100))))).toBe('denied');
      expect(await outcome(get(query(presence(), orderByChild('on'), equalTo(true), limitToFirst(201))))).toBe('denied');
      expect(await outcome(get(query(presence(), orderByChild('on'), equalTo(true))))).toBe('denied');
      expect(await outcome(get(query(presence(), orderByChild('on'), equalTo(true), limitToLast(100))))).toBe('denied');
      expect(await outcome(get(query(presence(), orderByChild('on'), equalTo(false), limitToFirst(100))))).toBe('denied');
    });

    it('REST honours query rules: allowed with the query and ?auth=<ID token>; denied for limit 500, no query, no auth', async () => {
      const base = `http://${DB_EMU}/presence.json?ns=${NS}`;
      const qs = `orderBy=${encodeURIComponent('"on"')}&equalTo=true`;
      const tok = mockIdToken('u1');
      const ok = await fetch(`${base}&${qs}&limitToFirst=100&auth=${tok}`);
      expect(ok.status).toBe(200);
      expect(await ok.json()).toEqual({ a: { on: true }, c: { on: true } });
      expect((await fetch(`${base}&${qs}&limitToFirst=100`, { headers: { Authorization: `Bearer ${tok}` } })).status).toBe(200);
      expect((await fetch(`${base}&${qs}&limitToFirst=500&auth=${tok}`)).status).toBe(401);
      expect((await fetch(`${base}&auth=${tok}`)).status).toBe(401);
      expect((await fetch(`${base}&${qs}&limitToFirst=100`)).status).toBe(401);
    });
  });

  describe('T0-4 DAY arithmetic and ternaries', () => {
    it('DAY = (now - now % 86400000) / 86400000: allowed today, denied tomorrow and yesterday', async () => {
      if (DAY_MS - (Date.now() % DAY_MS) < 3000) await sleep(3500); // stay clear of UTC midnight
      const day = Math.floor(Date.now() / DAY_MS);
      expect(await w('day/u1', day)).toBe('ok');
      expect(await w('day/u1', day + 1)).toBe('denied');
      expect(await w('day/u1', day - 1)).toBe('denied');
    });

    it('ternary on data.exists(): counter 1, 2, 3 allowed; restart at 1 and a skip denied', async () => {
      expect(await w('tern/u1', 1)).toBe('ok');
      expect(await w('tern/u1', 2)).toBe('ok');
      expect(await w('tern/u1', 1)).toBe('denied');
      expect(await w('tern/u1', 4)).toBe('denied');
      expect(await w('tern/u1', 3)).toBe('ok');
    });
  });

  describe('T0-9 null behaviour (root.child(missing).val())', () => {
    it('allowed: === null and !== "x" evaluate normally', async () => {
      expect(await w('nulls/eqnull/x', true)).toBe('ok');
      expect(await w('nulls/neq/x', true)).toBe('ok');
    });

    it('denied: <=, -, + 1 and + "" on null are errors, and an error under ! still denies (fails closed)', async () => {
      expect(await w('nulls/lt/x', true)).toBe('denied'); // null <= 5
      expect(await w('nulls/notlt/x', true)).toBe('denied'); // !(null <= 5): not "true", an error
      expect(await w('nulls/gtnow/x', true)).toBe('denied'); // !(now - null < 1000)
      expect(await w('nulls/plus/x', 1)).toBe('denied'); // null + 1 is not 1
      expect(await w('nulls/plus/y', 'null1')).toBe('denied'); // nor "null1"
      expect(await w('nulls/concat/x', 'null')).toBe('denied'); // null + '' is not "null"
      expect(await w('nulls/concat/y', '')).toBe('denied'); // nor ""
    });

    it('an error in an evaluated || branch denies the whole rule; short-circuited branches are never evaluated', async () => {
      expect(await w('nulls/orFirst/x', true)).toBe('denied'); // (null <= 5) || true
      expect(await w('nulls/orLast/x', true)).toBe('ok'); // true || (null <= 5)
      expect(await w('nulls/andFirst/x', true)).toBe('ok'); // !(false && (null <= 5))
      expect(await w('nulls/ternSkip/x', 0)).toBe('ok'); // exists() ? null + 1 : 0
    });
  });
});
