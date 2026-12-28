// A dispute in a ranked match (CONTRACT.md §4.9, §4.13; rk/dz and rk/pz in §4.12): it
// brings its record for the admins, and the match's first one also counts against
// both players and keeps the two apart until an admin has ruled. What the record
// itself says is in disputes.test.ts.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  activePath,
  appliedPath,
  applyUpdate,
  disputePath,
  disputeRecordPath,
  okPath,
  rankedDisputeUpdate,
  resultPath,
  rkDzPath,
  rkPendPath,
  rkPzPath,
  type ClaimWhy,
  type RankedDisputeInput,
} from '../../src/net/contract';
import { DB_EMU, L, SKEW, TS, assertFails, newMid, openSuite, uid, upd, type Db, type Suite } from './helpers';
import { applyInputs, attempt, byField, changed, endedMatch, rankedMatch, rated, withConfig, without, type RankedMatch } from './ranked-world';

/** firebase's increment(n). */
const plus = (n: number) => ({ '.sv': { increment: n } });

describe.skipIf(!DB_EMU)('a ranked dispute', () => {
  let s: Suite;
  let boss: { uid: string; db: Db };
  beforeAll(async () => {
    s = await openSuite('rkdispute');
    await s.seedConfig();
    const id = uid('boss');
    boss = { uid: id, db: await s.asAdmin(id) };
  });
  afterAll(() => s?.close());

  const send = (by: { db: Db }, update: Record<string, unknown>) => attempt(upd(by.db, update));
  const dispute = (g: RankedMatch, who: 'a' | 'b', o: Partial<RankedDisputeInput> = {}) =>
    rankedDisputeUpdate({ mid: g.mid, meta: g.meta, by: g[who].uid, seq: 4, why: 'claim', first: true, clearPend: true, active: g.mid, ...o }, TS);
  const each = async <T>(g: RankedMatch, path: (x: string, y: string) => string): Promise<T[]> => [await s.get(path(g.a.uid, g.b.uid)), await s.get(path(g.b.uid, g.a.uid))];
  /** What a dispute leaves behind for a and for b. */
  const left = async (g: RankedMatch) => ({
    by: Object.keys((await s.get(`${resultPath(g.mid)}/dispute`)) ?? {}),
    open: (await each<{ n: number } | null>(g, rkDzPath)).map((row) => row?.n ?? 0),
    apart: await each(g, rkPzPath),
    pend: await each(g, rkPendPath),
    active: await each(g, activePath),
  });

  it('allowed: either player, at any stage; it counts for both, keeps the two apart, and lets both play on against others', async () => {
    const stages = [() => endedMatch(s), () => rankedMatch(s), () => rankedMatch(s, { stage: 'revealed' }), () => rankedMatch(s, { stage: 'meta' })];
    for (const who of ['a', 'b'] as const) {
      for (const make of stages) {
        const g = await make();
        expect(await send(g[who], dispute(g, who))).toBe('accepted');
        expect(await left(g)).toEqual({ by: [g[who].uid], open: [1, 1], apart: [g.mid, g.mid], pend: [null, null], active: who === 'a' ? [null, g.mid] : [g.mid, null] });
        expect(await s.get(rkDzPath(g.a.uid))).toEqual({ n: 1, m: g.mid });
        expect(await s.get(disputeRecordPath(g.mid, g[who].uid))).toMatchObject({ m: g.mid, u: g[who].uid, k: 'ranked' });
      }
    }
  });

  it('denied: without any one of its six rows, with one of them for another match of the same two, or one of them alone', async () => {
    const g = await endedMatch(s);
    const other = await endedMatch(s, { a: g.a, b: g.b });
    await s.patch({ [rkPendPath(g.a.uid)]: g.mid, [rkPendPath(g.b.uid)]: g.mid, [activePath(g.b.uid)]: g.mid });
    const good = dispute(g, 'b');
    const theirs = dispute(other, 'b');
    const rows = Object.keys(good).filter((p) => good[p] !== null);
    expect(rows).toHaveLength(6);
    for (const path of rows) {
      expect([path, await send(g.b, without(good, path))]).toEqual([path, 'denied']);
      expect([path, await send(g.b, { [path]: good[path] })]).toEqual([path, 'denied']);
      const elsewhere = path.replace(g.mid, other.mid);
      expect([path, await send(g.b, { ...without(good, path), [elsewhere]: theirs[elsewhere] })]).toEqual([path, 'denied']);
    }
    expect((await left(g)).by).toEqual([]);
    expect(await send(g.b, good)).toBe('accepted');
  });

  it('the counts: one more for each from where it stands, though the writer can read only its own', async () => {
    const g = await endedMatch(s);
    const [mine, theirs] = [rkDzPath(g.b.uid), rkDzPath(g.a.uid)];
    await s.put(theirs, { n: 2, m: newMid(), log: newMid() });
    await assertFails(g.b.db.ref(theirs).once('value'));
    const good = dispute(g, 'b');
    const wrong: Array<Record<string, unknown>> = [{ n: plus(2) }, { n: plus(0) }, { n: plus(-1) }, { n: plus(0.5) }, { n: 0 }, { n: 2 }, { n: 4 }, { n: '3' }, { n: '1' }, { n: true }, { n: undefined }, { m: undefined }, { m: newMid() }, { m: 7 }, { log: newMid() }, { x: 1 }];
    for (const path of [mine, theirs]) {
      for (const fields of wrong) expect([path, fields, await send(g.b, changed(good, path, fields))]).toEqual([path, fields, 'denied']);
      expect(await send(g.b, { ...good, [path]: g.mid })).toBe('denied');
    }
    expect(await send(g.b, byField(good, theirs))).toBe('denied'); // it would keep the old row's log
    expect(await send(g.b, good)).toBe('accepted');
    expect([await s.get(theirs), await s.get(mine)]).toEqual([{ n: 3, m: g.mid }, { n: 1, m: g.mid }]);
    // The number itself is as good as increment(1), for who knows it.
    const h = await endedMatch(s, { a: g.b });
    expect(await send(h.a, changed(dispute(h, 'a'), mine, { n: 2 }))).toBe('accepted');
  });

  it('the second dispute of a match: allowed, and it counts nobody again; denied when it comes as a first one', async () => {
    const g = await endedMatch(s);
    expect(await send(g.a, dispute(g, 'a', { first: false }))).toBe('denied'); // not the second
    expect(await send(g.b, dispute(g, 'b'))).toBe('accepted');
    const first = dispute(g, 'a');
    expect(await send(g.a, first)).toBe('denied');
    expect(await send(g.a, without(first, rkPzPath(g.a.uid, g.b.uid), rkPzPath(g.b.uid, g.a.uid)))).toBe('denied'); // the counts alone
    const second = dispute(g, 'a', { first: false });
    expect(Object.keys(second)).not.toContain(rkDzPath(g.a.uid));
    expect(await send(g.a, without(second, disputeRecordPath(g.mid, g.a.uid)))).toBe('denied');
    expect(await send(g.a, second)).toBe('accepted');
    expect(await left(g)).toEqual({ by: [g.a.uid, g.b.uid].sort(), open: [1, 1], apart: [g.mid, g.mid], pend: [null, null], active: [null, null] });
  });

  it('both at once: one is the first, and the other one goes through as the second', async () => {
    for (let i = 0; i < 5; i++) {
      const g = await endedMatch(s);
      const says = await Promise.all((['a', 'b'] as const).map((who) => send(g[who], dispute(g, who))));
      expect([...says].sort()).toEqual(['accepted', 'denied']);
      const late = says[0] === 'denied' ? 'a' : 'b';
      expect(await send(g[late], dispute(g, late, { first: false }))).toBe('accepted');
      expect((await left(g)).open).toEqual([1, 1]);
    }
  });

  it('denied: the counts and the marker without a dispute, for a casual match, or for somebody who is not in it', async () => {
    const g = await endedMatch(s);
    const carol = await rated(s, 'carol');
    const good = dispute(g, 'b');
    const companions = without(good, disputePath(g.mid, g.b.uid), disputeRecordPath(g.mid, g.b.uid));
    for (const by of [g.a, g.b, carol, boss]) expect(await send(by, companions)).toBe('denied');
    expect(await send(carol, { [rkDzPath(g.a.uid)]: { n: plus(1), m: g.mid } })).toBe('denied');
    for (const extra of [
      { [rkDzPath(carol.uid)]: { n: plus(1), m: g.mid } },
      ...[g.a, g.b].flatMap((p) => [{ [rkPzPath(p.uid, carol.uid)]: g.mid }, { [rkPzPath(carol.uid, p.uid)]: g.mid }]),
      { [`rk/pz/${g.b.uid}/${g.b.uid}`]: g.mid },
    ]) {
      expect([extra, await send(g.b, { ...good, ...extra })]).toEqual([extra, 'denied']);
    }
    // Two first disputes in one update share a player, and one row can't count for both.
    const h = await endedMatch(s, { a: g.b });
    expect(await send(g.b, { ...good, ...dispute(h, 'a') })).toBe('denied');

    const casual = await endedMatch(s);
    await s.put(`matches/${casual.mid}/meta/mode`, 'casual');
    const update = changed(dispute(casual, 'b', { clearPend: false }), disputeRecordPath(casual.mid, casual.b.uid), { k: 'casual' });
    const row = disputePath(casual.mid, casual.b.uid);
    expect(await send(casual.b, update)).toBe('denied');
    for (const path of Object.keys(companions).filter((p) => p.startsWith('rk/d') || p.startsWith('rk/pz'))) {
      const own = path.replace(g.a.uid, casual.a.uid).replace(g.b.uid, casual.b.uid);
      expect([own, await send(casual.b, { [row]: update[row], [own]: update[own] })]).toEqual([own, 'denied']);
    }
    expect(await send(casual.b, { [row]: update[row] })).toBe('accepted'); // a casual dispute needs none of it
    expect((await left(casual)).open).toEqual([0, 0]);
  });

  it('denied: an outsider, an admin, a stranger, and a player in the name of the other', async () => {
    const g = await endedMatch(s);
    const carol = await rated(s, 'carol');
    const mine = dispute(g, 'b');
    for (const x of [carol, boss]) {
      expect(await send(x, mine)).toBe('denied');
      const own = Object.fromEntries(Object.entries(mine).map(([p, v]) => [p.endsWith(g.b.uid) && !p.startsWith('rk/') && !p.startsWith('active/') ? p.slice(0, -g.b.uid.length) + x.uid : p, v]));
      expect(await send(x, changed(own, disputeRecordPath(g.mid, x.uid), { u: x.uid }))).toBe('denied');
    }
    expect(await send(g.a, mine)).toBe('denied');
    expect(await send({ db: s.anon() }, mine)).toBe('denied');
    expect(await send({ db: s.asGuest(g.b.uid) }, mine)).toBe('accepted'); // the token may have changed since the game began
  });

  it('only until the claim is final: after that neither the dispute nor any of its counts', async () => {
    const finals: Array<{ why?: ClaimWhy; age?: number; ok?: boolean }> = [{ age: L.disputeWindowMs + SKEW }, { why: 'afk', age: L.disputeWindowMs + SKEW }, { why: 'time', age: L.disputeWindowMs + SKEW }, { why: 'concede' }, { why: 'abandon' }, { why: 'noreveal' }, { why: 'noancient' }, { ok: true }];
    for (const { ok, ...claim } of finals) {
      const g = await endedMatch(s, claim);
      if (ok) await s.put(okPath(g.mid, g.b.uid), Date.now());
      for (const who of ['a', 'b'] as const) expect([claim, who, await send(g[who], dispute(g, who))]).toEqual([claim, who, 'denied']);
      expect(await left(g)).toMatchObject({ by: [], open: [0, 0], apart: [null, null], pend: [g.mid, g.mid] });
    }
    for (const claim of [{ why: 'game', age: L.disputeWindowMs - SKEW }, { why: 'afk' }, { why: 'time' }] as const) {
      const g = await endedMatch(s, claim);
      expect([claim, await send(g.b, dispute(g, 'b'))]).toEqual([claim, 'accepted']);
    }
  });

  it('no dispute together with the apply it would stop, or after it', async () => {
    const g = await endedMatch(s, { why: 'concede' });
    const apply = applyUpdate(await applyInputs(g, g.a), TS);
    expect(await send(g.a, { ...apply, ...dispute(g, 'a') })).toBe('denied');
    expect(await send(g.a, apply)).toBe('accepted');
    expect(await send(g.b, dispute(g, 'b', { clearPend: false }))).toBe('denied');
    const h = await endedMatch(s);
    const both = { ...applyUpdate(await applyInputs(h, h.b), TS), [okPath(h.mid, h.b.uid)]: TS, ...dispute(h, 'b') };
    expect(await send(h.b, both)).toBe('denied');
    expect(await s.get(appliedPath(h.mid))).toBeNull();
  });

  it('never limited: one game after another, above the number that closes the queue, with ranked closed, and without /config', async () => {
    const a = await rated(s, 'alice');
    for (let i = 1; i <= 6; i++) {
      const g = await endedMatch(s, { a });
      expect([i, await send(g.a, dispute(g, 'a'))]).toEqual([i, 'accepted']);
      expect((await s.get(rkDzPath(a.uid))).n).toBe(i);
    }
    const closed = await endedMatch(s, { a });
    await withConfig(s, 'flags/ranked', false, async () => expect(await send(closed.a, dispute(closed, 'a'))).toBe('accepted'));
    const bare = await endedMatch(s, { a });
    await s.put('config', null);
    try {
      expect(await send(bare.a, dispute(bare, 'a'))).toBe('accepted');
    } finally {
      await s.seedConfig();
    }
  });

  it('the locks: one that is gone does not matter; one of a newer match refuses it, and then it goes without them', async () => {
    const gone = await endedMatch(s);
    await s.patch({ [rkPendPath(gone.a.uid)]: null, [rkPendPath(gone.b.uid)]: null, [activePath(gone.b.uid)]: null });
    expect(await send(gone.b, dispute(gone, 'b'))).toBe('accepted');
    const g = await endedMatch(s);
    const newer = await rankedMatch(s, { a: g.a });
    expect(await send(g.b, dispute(g, 'b'))).toBe('denied');
    expect(await send(g.b, dispute(g, 'b', { clearPend: false }))).toBe('accepted');
    expect(await left(g)).toMatchObject({ pend: [newer.mid, g.mid], active: [newer.mid, null] });
  });

  it('nobody takes it back: no player, no mod, and no admin before the ruling', async () => {
    const g = await endedMatch(s);
    expect(await send(g.b, dispute(g, 'b'))).toBe('accepted');
    const mod = { db: await s.asMod(uid('mod')) };
    const [dz, pz] = [rkDzPath(g.b.uid), rkPzPath(g.b.uid, g.a.uid)];
    const writes: Array<Record<string, unknown>> = [
      { [dz]: null },
      { [dz]: { n: 0, m: g.mid } },
      { [dz]: { n: plus(-1), m: g.mid } },
      { [dz]: { n: plus(1), m: g.mid } },
      { [`${dz}/n`]: 0 },
      { [pz]: null },
      { [pz]: newMid() },
      { [pz]: null, [rkPzPath(g.a.uid, g.b.uid)]: null },
      { [`${resultPath(g.mid)}/dispute`]: null },
      { [disputePath(g.mid, g.b.uid)]: null },
      { [`${disputePath(g.mid, g.b.uid)}/why`]: 'digest' },
      { [disputeRecordPath(g.mid, g.b.uid)]: null },
    ];
    for (const by of [g.b, g.a, mod, boss]) for (const write of writes) expect([write, await send(by, write)]).toEqual([write, 'denied']);
    expect(await left(g)).toMatchObject({ by: [g.b.uid], open: [1, 1], apart: [g.mid, g.mid] });
  });
});
