// T0-2 (design gate, D2 §3.1/§4.3): in ONE multi-path update(), can the rule
// at path X read path Y's NEW value, and does one failing path fail it all?
// Rules: tools/rules/spike/t02-cross-path.rules.json
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { get, ref, serverTimestamp, update } from 'firebase/database';
import { adminGet, adminSet, clearNs, closeAll, DB_EMU, dbClient, loadRules, nsFor, outcome, type Client } from './helpers';

const NS = nsFor('t02');

describe.skipIf(!DB_EMU)('T0-2 cross-path newData in one multi-path update', () => {
  let alice: Client;

  beforeAll(async () => {
    await loadRules(NS, 't02-cross-path.rules.json');
    await clearNs(NS);
    alice = dbClient(NS, 'alice');
  });
  afterAll(closeAll);

  const move = (n: number, extra: Record<string, unknown> = {}) => ({
    [`actions/${n}`]: { n, by: 'alice', ...extra },
    head: { seq: n, by: 'alice' },
  });

  it('allowed: sibling-relative newData.parent()… sees the new head/seq and the new actions/{seq}', async () => {
    // Before the first move neither node exists, so each rule can only pass by reading the other's NEW value.
    expect(await outcome(update(ref(alice.db, 'rel/m1'), move(1)))).toBe('ok');
    expect(await outcome(update(ref(alice.db, 'rel/m1'), move(2)))).toBe('ok');
    // (Read per path: a REST read of rel/m1/actions comes back as an array, see the keys check.)
    expect(await adminGet(NS, 'rel/m1/actions/1')).toEqual({ n: 1, by: 'alice' });
    expect(await adminGet(NS, 'rel/m1/actions/2')).toEqual({ n: 2, by: 'alice' });
    expect(await adminGet(NS, 'rel/m1/head')).toEqual({ seq: 2, by: 'alice' });
  });

  it('denied: head without its action, action without head, mismatched pair', async () => {
    expect(await outcome(update(ref(alice.db, 'rel/m1'), { head: { seq: 3, by: 'alice' } }))).toBe('denied');
    expect(await outcome(update(ref(alice.db, 'rel/m1'), { 'actions/3': { n: 3, by: 'alice' } }))).toBe('denied');
    expect(
      await outcome(update(ref(alice.db, 'rel/m1'), { 'actions/4': { n: 4, by: 'alice' }, head: { seq: 3, by: 'alice' } })),
    ).toBe('denied');
    expect(await adminGet(NS, 'rel/m1/head/seq')).toBe(2);
    expect(await adminGet(NS, 'rel/m1/actions/3')).toBeNull();
  });

  it('allowed: root-relative NR (newData.parent() x depth) in .write and .validate, update at the match and at the root', async () => {
    expect(await outcome(update(ref(alice.db, 'abs/m1'), { 'actions/1': { n: 1 }, head: { seq: 1 } }))).toBe('ok');
    // Same move written as an update at the database root with deep paths.
    expect(await outcome(update(ref(alice.db), { 'abs/m1/actions/2': { n: 2 }, 'abs/m1/head': { seq: 2 } }))).toBe('ok');
    expect(await adminGet(NS, 'abs/m1/head/seq')).toBe(2);
  });

  it('denied: root-relative NR, action or head alone', async () => {
    expect(await outcome(update(ref(alice.db, 'abs/m1'), { 'actions/3': { n: 3 } }))).toBe('denied');
    expect(await outcome(update(ref(alice.db, 'abs/m1'), { head: { seq: 3 } }))).toBe('denied');
    expect(await adminGet(NS, 'abs/m1/head/seq')).toBe(2);
  });

  it('`root` is the PRE-write tree: allowed when n = old seq + 1, denied when n = new seq + 1', async () => {
    await adminSet(NS, 'pre/m1/head/seq', 0);
    // root head/seq is 0 (old) while newData head/seq is 1: passes only under pre-write semantics.
    expect(await outcome(update(ref(alice.db, 'pre/m1'), { 'head/seq': 1, 'actions/1': { n: 1 } }))).toBe('ok');
    // Would pass if `root` showed the new head/seq (2 + 1 = 3); denied because root still shows 1.
    expect(await outcome(update(ref(alice.db, 'pre/m1'), { 'head/seq': 2, 'actions/3': { n: 3 } }))).toBe('denied');
  });

  it('allowed: cross-subtree root update; chat rule sees the new rate stamp, resolved from serverTimestamp() (BUMPED macro)', async () => {
    const r = await outcome(
      update(ref(alice.db), {
        'chat/c1': { by: 'alice', t: 'hi', at: serverTimestamp() },
        'rate/alice/chat': serverTimestamp(),
      }),
    );
    expect(r).toBe('ok');
    const [msg, stamp] = await Promise.all([adminGet(NS, 'chat/c1'), adminGet(NS, 'rate/alice/chat')]);
    expect(msg.at).toBe(stamp);
  });

  it('denied: chat without bumping the stamp in the same update, or with a client-clock stamp', async () => {
    await adminSet(NS, 'rate/alice/chat', Date.now() - 60_000);
    expect(await outcome(update(ref(alice.db), { 'chat/c2': { by: 'alice', t: 'hi', at: serverTimestamp() } }))).toBe(
      'denied',
    );
    expect(
      await outcome(
        update(ref(alice.db), {
          'chat/c3': { by: 'alice', t: 'hi', at: serverTimestamp() },
          'rate/alice/chat': Date.now() - 1000,
        }),
      ),
    ).toBe('denied');
    expect(await adminGet(NS, 'chat/c2')).toBeNull();
    expect(await adminGet(NS, 'chat/c3')).toBeNull();
  });

  it('a delete in the same update is visible: x needs y gone (allowed with y:null, denied without)', async () => {
    await adminSet(NS, 'swap/u1', { y: 1 });
    expect(await outcome(update(ref(alice.db, 'swap/u1'), { x: 1 }))).toBe('denied');
    expect(await outcome(update(ref(alice.db, 'swap/u1'), { x: 1, y: null }))).toBe('ok');
    expect(await adminGet(NS, 'swap/u1')).toEqual({ x: 1 });
  });

  it('atomic: one failing path rejects the whole update and nothing is written', async () => {
    // A valid move plus a path whose .write is false.
    expect(
      await outcome(
        update(ref(alice.db), {
          'rel/m9/actions/1': { n: 1, by: 'alice' },
          'rel/m9/head': { seq: 1, by: 'alice' },
          'deny/z': 1,
        }),
      ),
    ).toBe('denied');
    // A valid action plus a head that fails its own .validate (by is not the writer).
    expect(
      await outcome(update(ref(alice.db, 'rel/m9'), { 'actions/1': { n: 1, by: 'alice' }, head: { seq: 1, by: 'bob' } })),
    ).toBe('denied');
    expect(await adminGet(NS, 'rel/m9')).toBeNull();
    expect(await adminGet(NS, 'deny')).toBeNull();
    // Control: the same move without the bad path goes through.
    expect(await outcome(update(ref(alice.db, 'rel/m9'), move(1)))).toBe('ok');
  });

  it('compare-and-set: two connections racing for the same slot, exactly one wins', async () => {
    await adminSet(NS, 'rel/race', { head: { seq: 1, by: 'alice' }, actions: { 1: { n: 1, by: 'alice' } } });
    const tabs = [dbClient(NS, 'alice'), dbClient(NS, 'alice')];
    await Promise.all(tabs.map((c) => get(ref(c.db, 'rel/race/head')))); // both connected before the race
    const results = await Promise.all(
      tabs.map((c, i) => outcome(update(ref(c.db, 'rel/race'), move(2, { w: `tab${i}` })))),
    );
    expect([...results].sort()).toEqual(['denied', 'ok']);
    const winner = results.indexOf('ok');
    expect(await adminGet(NS, 'rel/race/actions/2/w')).toBe(`tab${winner}`);
    expect(await adminGet(NS, 'rel/race/head/seq')).toBe(2);
  });
});
