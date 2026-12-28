// The ranked pairing (CONTRACT.md §4.4, §4.12): one update that creates the match,
// claims both queue entries, sets four locks and counts the pairing. Everything the
// rating change depends on later is checked here and frozen in the meta.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  activePath,
  metaPath,
  pairUpdate,
  presencePath,
  queueClaimPath,
  queueEntryPath,
  rankedPairUpdate,
  rankedQueueClaimPath,
  rankedQueueEntryPath,
  ratingPath,
  rkDzPath,
  rkPairPath,
  rkPendPath,
  rkPpPath,
  rkPzPath,
  type RankedPairInput,
} from '../../src/net/contract';
import { blockPath, rankedBanPath } from '../../src/net/social-contract';
import { DB_EMU, SKEW, TS, V, assertFails, assertSucceeds, newMid, openSuite, uid, upd, type Suite } from './helpers';
import { CONFIG, attempt, awayFromMidnight, byOtherSignIn, changed, pairing, queue, queuedPair, rankedMatch, rated, ratingOf, today, withConfig, without, type Rated } from './ranked-world';

const RANKED_FIELDS = ['ra', 'rb', 'ga', 'gb', 'qa', 'qb', 'sa', 'sb', 'pl'];

describe.skipIf(!DB_EMU)('ranked pairing', () => {
  let s: Suite;
  beforeAll(async () => {
    await awayFromMidnight(90_000);
    s = await openSuite('ranked-pair');
    await s.seedConfig();
  }, 120_000);
  afterAll(() => s?.close());

  const says = (p: Rated, update: Record<string, unknown>) => attempt(upd(p.db, update));
  const untouched = async (mid: string, ...players: Rated[]) => {
    const locks = await Promise.all(players.flatMap((p) => [s.get(activePath(p.uid)), s.get(rkPendPath(p.uid))]));
    return (await s.get(`matches/${mid}`)) === null && locks.every((l) => l === null);
  };

  it('allowed: the whole update, with the ratings and the stakes of both frozen in the meta; both players leave the queue', async () => {
    const { a, b, mid, update } = await queuedPair(s, { r: 1250, g: 14 }, { r: 1180, g: 30 });
    expect(await says(a, update)).toBe('accepted');
    expect(await s.get(metaPath(mid))).toMatchObject({
      a: a.uid, b: b.uid, mode: 'ranked', v: V, ra: 1250, rb: 1180, ga: 14, gb: 30, qa: 'r19', qb: 'r13', sa: 13, sb: 19, pl: false, // the worked example of §6.12
    });
    for (const p of [a, b]) {
      expect([await s.get(activePath(p.uid)), await s.get(rkPendPath(p.uid))]).toEqual([mid, mid]);
      expect(await s.get(rankedQueueClaimPath(p.uid))).toEqual({ by: a.uid, m: mid });
      await assertFails(p.db.ref(rankedQueueEntryPath(p.uid)).set({ at: TS, v: V, r: p.rating.r })); // claimed and locked
      await assertSucceeds(p.db.ref(rankedQueueEntryPath(p.uid)).remove());
      await assertSucceeds(p.db.ref(`matches/${mid}`).once('value'));
    }
    for (const [x, y] of [[a, b], [b, a]]) expect(await s.get(rkPpPath(x.uid, y.uid))).toEqual({ d: today(), n: 1, m: mid });
    await assertFails(s.asGuest(uid('guy')).ref(`matches/${mid}`).once('value'));
    const boss = await s.asAdmin(uid('boss'));
    await assertSucceeds(boss.ref(`matches/${mid}`).once('value'));
    await assertFails(boss.ref(`${metaPath(mid)}/sa`).set(31)); // frozen, for an admin too
  });

  it('denied: without any one of its nine parts, or with one of them for another match', async () => {
    const { a, b, mid, update } = await queuedPair(s);
    expect(Object.keys(update)).toHaveLength(9);
    for (const path of Object.keys(update)) expect([path, await says(a, without(update, path))]).toEqual([path, 'denied']);
    const other = newMid();
    for (const path of Object.keys(update)) {
      if (path === metaPath(mid)) continue;
      const wrong = typeof update[path] === 'string' ? { ...update, [path]: other } : changed(update, path, { m: other });
      expect([path, await says(a, wrong)]).toEqual([path, 'denied']);
    }
    expect(await untouched(mid, a, b)).toBe(true);
    expect(await says(a, update)).toBe('accepted');
  });

  it('the claims: they name the writer and this new match, and nothing else; an old match of the two is no consent', async () => {
    const { a, b, update } = await queuedPair(s);
    const claims = [a, b].map((p) => rankedQueueClaimPath(p.uid));
    for (const path of claims) {
      for (const fields of [{ by: b.uid }, { by: undefined }, { by: 1 }, { m: undefined }, { x: 1 }]) expect([fields, await says(a, changed(update, path, fields))]).toEqual([fields, 'denied']);
    }
    const old = await rankedMatch(s, { a, b });
    for (const by of [a, b]) for (const path of claims) expect(await says(by, { [path]: { by: by.uid, m: old.mid } })).toBe('denied');
    expect(await says(a, update)).toBe('denied'); // the old match still holds both
    await s.patch(Object.fromEntries([a, b].flatMap((p) => [[activePath(p.uid), null], [rkPendPath(p.uid), null]])));
    expect(await says(a, update)).toBe('accepted');
  });

  it('allowed: by a Gmail account, whose inbox is kept without the dots of its address', async () => {
    const gina = await s.seedPlayer(uid('gina'), { email: 'Gi.Na.P@googlemail.com' });
    const a = { ...gina, rating: ratingOf() };
    await s.put(ratingPath(a.uid), a.rating);
    const b = await rated(s, 'bob');
    await queue(s, a, b);
    expect(await says(a, rankedPairUpdate(pairing(a, b), TS))).toBe('accepted');
  });

  it('denied: any frozen number that is not the truth, or missing, and any other field', async () => {
    const { a, b, mid, update } = await queuedPair(s, { r: 1250, g: 14 }, { r: 1180, g: 30 });
    const meta = update[metaPath(mid)] as Record<string, any>;
    const bad: Array<Record<string, unknown>> = [];
    for (const f of ['ra', 'rb', 'ga', 'gb', 'sa', 'sb']) bad.push({ [f]: meta[f] + 1 }, { [f]: meta[f] - 1 }, { [f]: String(meta[f]) }, { [f]: undefined });
    for (const f of ['qa', 'qb']) bad.push({ [f]: 'r18' }, { [f]: 'r20' }, { [f]: undefined }, { [f]: 19 });
    bad.push({ pl: true }, { pl: undefined }, { pl: 0 }, { pl: 'false' });
    bad.push({ qa: 'r13', qb: 'r19', sa: 19, sb: 13 }); // each with the other one's row
    bad.push({ ra: 1180, rb: 1250 }, { ra: 1250.5 });
    bad.push({ a: b.uid, b: a.uid }, { v: V + 1 }, { v: undefined }, { at: Date.now() - SKEW }, { at: Date.now() + SKEW }, { at: undefined }, { w: a.uid }, { mode: 'friendly' }, { mode: undefined });
    for (const fields of bad) expect([fields, await says(a, changed(update, metaPath(mid), fields))]).toEqual([fields, 'denied']);
    expect(await untouched(mid, a, b)).toBe(true);
    expect(await says(a, update)).toBe('accepted');
  });

  it('the modes never mix: a casual meta has no ranked field, a ranked one has them all, and each needs its own queue', async () => {
    const { a, b, mid, update } = await queuedPair(s);
    await s.patch(Object.fromEntries([a, b].map((p) => [queueEntryPath(p.uid), { at: Date.now() - SKEW, v: V }])));
    const meta = update[metaPath(mid)] as Record<string, unknown>;
    const casual = pairUpdate(mid, a.uid, b.uid, TS);
    // A match that calls itself ranked out of the casual queue.
    expect(await says(a, changed(casual, metaPath(mid), { mode: 'ranked' }))).toBe('denied');
    expect(await says(a, { ...casual, [metaPath(mid)]: meta })).toBe('denied');
    expect(await says(a, { ...without(update, rankedQueueClaimPath(a.uid), rankedQueueClaimPath(b.uid)), [queueClaimPath(a.uid)]: { by: a.uid, m: mid }, [queueClaimPath(b.uid)]: { by: a.uid, m: mid } })).toBe('denied');
    // A casual match with a ranked one's fields or rows.
    expect(await says(a, changed(update, metaPath(mid), { mode: 'casual' }))).toBe('denied');
    for (const f of RANKED_FIELDS) expect([f, await says(a, changed(casual, metaPath(mid), { [f]: meta[f] }))]).toEqual([f, 'denied']);
    expect(await says(a, changed(casual, metaPath(mid), Object.fromEntries(RANKED_FIELDS.map((f) => [f, meta[f]]))))).toBe('denied'); // all nine
    for (const path of [rkPendPath(a.uid), rkPendPath(b.uid), rkPpPath(a.uid, b.uid)]) expect([path, await says(a, { ...casual, [path]: update[path] })]).toEqual([path, 'denied']);
    expect(await untouched(mid, a, b)).toBe(true);
    expect(await says(a, casual)).toBe('accepted');
  });

  it('the stakes come from the one row of the table that holds the difference: both ends of all 33 rows, and for each seat both rows beside it', async () => {
    const rows = Object.entries(CONFIG.elo.rows);
    const ends = rows.flatMap(([q, { lo, hi }]) => [lo, hi - 1].filter((d) => Math.abs(d) <= CONFIG.limits.maxGap).map((d) => [q, d] as const));
    expect(ends.length).toBe(64); // the open ends of the first and the last row are out of reach
    const beside = (q: string) => [-1, 1].map((by) => `r${String(Number(q.slice(1)) + by).padStart(2, '0')}`).filter((r) => r in CONFIG.elo.rows);
    for (const [q, d] of ends) {
      const { a, mid, update } = await queuedPair(s, { r: 1300 + d }, { r: 1300 });
      const meta = update[metaPath(mid)] as Record<string, any>;
      expect([d, meta.qa, meta.sa + meta.sb]).toEqual([d, q, 32]);
      for (const r of beside(meta.qa)) expect([d, r, await says(a, changed(update, metaPath(mid), { qa: r, sa: CONFIG.elo.rows[r].g }))]).toEqual([d, r, 'denied']);
      for (const r of beside(meta.qb)) expect([d, r, await says(a, changed(update, metaPath(mid), { qb: r, sb: CONFIG.elo.rows[r].g }))]).toEqual([d, r, 'denied']);
      expect([d, await says(a, update)]).toEqual([d, 'accepted']);
    }
  }, 60_000);

  it('denied: a row key that is none, and a table that is missing or damaged', async () => {
    const { a, mid, update } = await queuedPair(s); // equals: r16, 16 points
    for (const q of ['r1', 'r016', 'R16', 'r16 ', 'r16\n', '', 'x16', 'r33', 'r16/', '../rows/r16', 'r16/../r16', 16, true, { a: 1 }]) {
      for (const seat of ['qa', 'qb']) expect([seat, q, await says(a, changed(update, metaPath(mid), { [seat]: q }))]).toEqual([seat, q, 'denied']);
    }
    const row = CONFIG.elo.rows.r16;
    for (const [path, value] of [['rows', null], ['rows/r16', null], ['rows/r16/lo', null], ['rows/r16/hi', null], ['rows/r16/g', null], ['rows/r16/lo', 'x'], ['rows/r16/hi', true], ['rows/r16', row.g]] as const) {
      await withConfig(s, `elo/${path}`, value, async () => {
        expect([path, await says(a, update), await says(a, changed(update, metaPath(mid), { sa: undefined }))]).toEqual([path, 'denied', 'denied']);
      });
    }
    expect(await says(a, update)).toBe('accepted');
  });

  it('denied: further apart than maxGap, in either direction', async () => {
    const gap = CONFIG.limits.maxGap;
    for (const [ra, rb, verdict] of [[1200, 1200 + gap, 'accepted'], [1200 + gap, 1200, 'accepted'], [1200, 1201 + gap, 'denied'], [1201 + gap, 1200, 'denied']] as const) {
      const { a, update } = await queuedPair(s, { r: ra }, { r: rb });
      expect([ra, rb, await says(a, update)]).toEqual([ra, rb, verdict]);
    }
  });

  it('placement: frozen as true while either player has too few games', async () => {
    const place = CONFIG.elo.place;
    for (const [ga, gb, pl] of [[place, place, false], [place - 1, place, true], [place, place - 1, true], [0, 0, true]] as const) {
      const { a, mid, update } = await queuedPair(s, { g: ga }, { g: gb });
      expect((update[metaPath(mid)] as any).pl).toBe(pl);
      expect([ga, gb, await says(a, changed(update, metaPath(mid), { pl: !pl }))]).toEqual([ga, gb, 'denied']);
      expect([ga, gb, await says(a, update)]).toEqual([ga, gb, 'accepted']);
    }
  });

  it("denied: at either player's limit of the day, or at the pair's; yesterday's counts are none", async () => {
    const { rankedPerDay, pairPerDay } = CONFIG.limits;
    const day = today();
    const cases: Array<[what: string, x: object, y: object, pairs: { d: number; n: number } | null, verdict: string]> = [
      ['a is at its limit', { dd: day, dn: rankedPerDay }, {}, null, 'denied'],
      ['b is at its limit', {}, { dd: day, dn: rankedPerDay }, null, 'denied'],
      ['both have one left', { dd: day, dn: rankedPerDay - 1 }, { dd: day, dn: rankedPerDay - 1 }, null, 'accepted'],
      ['both were at it yesterday', { dd: day - 1, dn: rankedPerDay }, { dd: day - 1, dn: rankedPerDay }, null, 'accepted'],
      ['the pair is at its limit', {}, {}, { d: day, n: pairPerDay }, 'denied'],
      ['the pair has one left', {}, {}, { d: day, n: pairPerDay - 1 }, 'accepted'],
      ['the pair was at it yesterday', {}, {}, { d: day - 1, n: pairPerDay }, 'accepted'],
    ];
    for (const [what, x, y, pairs, verdict] of cases) {
      const { a, b, update } = await queuedPair(s, x, y);
      if (pairs) await s.patch({ [rkPairPath(a.uid, b.uid)]: { ...pairs, m: newMid() }, [rkPairPath(b.uid, a.uid)]: { ...pairs, m: newMid() } });
      expect([what, await says(a, update)]).toEqual([what, verdict]);
    }
  });

  it('counts the pairings of the two, in both directions, up to the limit of the day', async () => {
    const [a, b] = [await rated(s, 'alice'), await rated(s, 'bob')];
    const rows = async () => ({ a: await s.get(rkPpPath(a.uid, b.uid)), b: await s.get(rkPpPath(b.uid, a.uid)) });
    const again = async (o: Partial<RankedPairInput> = {}) => {
      await s.patch(Object.fromEntries([a, b].flatMap((p) => [[activePath(p.uid), null], [rkPendPath(p.uid), null]])));
      await queue(s, a, b);
      return pairing(a, b, { pairings: await rows(), ...o });
    };
    await s.patch({ [rkPpPath(a.uid, b.uid)]: { d: today() - 1, n: 99, m: newMid() } }); // yesterday's, in one direction only
    for (let n = 1; n <= CONFIG.limits.pairingsPerDay; n++) {
      const input = await again();
      const update = rankedPairUpdate(input, TS);
      for (const [x, y] of [[a, b], [b, a]]) {
        const path = rkPpPath(x.uid, y.uid);
        for (const fields of [{ n: n + 1 }, { n: n - 1 }, { d: today() - 1 }, { d: today() + 1 }, { n: undefined }, { d: undefined }, { x: 1 }]) expect([n, fields, await says(a, changed(update, path, fields))]).toEqual([n, fields, 'denied']);
      }
      expect([n, await says(a, update)]).toEqual([n, 'accepted']);
      expect((await rows()).b).toEqual({ d: today(), n, m: input.mid });
    }
    expect(await says(a, rankedPairUpdate(await again(), TS))).toBe('denied');
    expect(await says(a, rankedPairUpdate(await again({ pairings: { a: null, b: null } }), TS))).toBe('denied'); // and no way to start over
  });

  it('denied: a disputed match of the two waits for its ruling, a ranked ban of either, a block in either direction', async () => {
    type Marks = (a: string, b: string) => Record<string, unknown>;
    const ban = (until: unknown) => ({ until, why: 'x', at: 1, log: newMid() });
    const cases: Array<[what: string, marks: Marks, verdict: string]> = [
      ['the marker of the pair', (a, b) => ({ [rkPzPath(a, b)]: newMid(), [rkPzPath(b, a)]: newMid() }), 'denied'],
      ['a banned', (a) => ({ [rankedBanPath(a)]: ban(Date.now() + 60_000) }), 'denied'],
      ['b banned', (_a, b) => ({ [rankedBanPath(b)]: ban(Date.now() + 60_000) }), 'denied'],
      ['bans that are over', (a, b) => ({ [rankedBanPath(a)]: ban(Date.now() - SKEW), [rankedBanPath(b)]: ban(1) }), 'accepted'],
      ['a blocked b', (a, b) => ({ [blockPath(a, b)]: { at: 1 } }), 'denied'],
      ['b blocked a', (a, b) => ({ [blockPath(b, a)]: { at: 1 } }), 'denied'],
      ['a third one blocked both', (a, b) => ({ [blockPath('x', a)]: { at: 1 }, [blockPath('x', b)]: { at: 1 }, [blockPath(a, 'x')]: { at: 1 } }), 'accepted'],
      ["another pair's marker", (a, b) => ({ [rkPzPath(a, 'x')]: newMid(), [rkPzPath('x', b)]: newMid() }), 'accepted'],
    ];
    for (const [what, marks, verdict] of cases) {
      const { a, b, update } = await queuedPair(s);
      await s.patch(marks(a.uid, b.uid));
      expect([what, await says(a, update)]).toEqual([what, verdict]);
    }
  });

  it('casual pairing: refused by a block in either direction too, and by nothing else of ranked', async () => {
    for (const [by, verdict] of [['a', 'denied'], ['b', 'denied'], [null, 'accepted']] as const) {
      const [a, b] = [uid('ann'), uid('ben')];
      await s.patch(Object.fromEntries([a, b].flatMap((u) => [[queueEntryPath(u), { at: Date.now(), v: V }], [presencePath(u), { on: true, at: 1, n: 'Guest-1' }]])));
      if (by) await s.put(by === 'a' ? blockPath(a, b) : blockPath(b, a), { at: 1 });
      await s.put(rkPzPath(a, b), newMid());
      expect([by, await attempt(upd(s.asGuest(a), pairUpdate(newMid(), a, b, TS)))]).toEqual([by, verdict]);
    }
  });

  it('denied: without the consent of both: not queued, claimed, another version, b offline, a lock of either', async () => {
    const entry = { at: Date.now(), v: V, r: 1200 };
    type Break = (a: string, b: string) => Record<string, unknown>;
    const cases: Array<[string, Break]> = [
      ['a is not queued', (a) => ({ [rankedQueueEntryPath(a)]: null })],
      ['b is not queued', (_a, b) => ({ [rankedQueueEntryPath(b)]: null })],
      ['b only in the casual queue', (_a, b) => ({ [rankedQueueEntryPath(b)]: null, [queueEntryPath(b)]: { at: 1, v: V } })],
      ['a is claimed', (a) => ({ [rankedQueueClaimPath(a)]: { by: 'x', m: newMid() } })],
      ['b is claimed', (_a, b) => ({ [rankedQueueClaimPath(b)]: { by: 'x', m: newMid() } })],
      ['a runs another version', (a) => ({ [rankedQueueEntryPath(a)]: { ...entry, v: V - 1 } })],
      ['b runs another version', (_a, b) => ({ [rankedQueueEntryPath(b)]: { ...entry, v: V + 1 } })],
      ['b is offline', (_a, b) => ({ [`${presencePath(b)}/on`]: false })],
      ['b was never online', (_a, b) => ({ [presencePath(b)]: null })],
      ['a is in a match', (a) => ({ [activePath(a)]: newMid() })],
      ['b is in a match', (_a, b) => ({ [activePath(b)]: newMid() })],
      ['a has an unsettled match', (a) => ({ [rkPendPath(a)]: newMid() })],
      ['b has an unsettled match', (_a, b) => ({ [rkPendPath(b)]: newMid() })],
      ['b has no rating', (_a, b) => ({ [ratingPath(b)]: null })],
    ];
    for (const [what, broken] of cases) {
      const { a, b, mid, update } = await queuedPair(s);
      await s.patch(broken(a.uid, b.uid));
      expect([what, await says(a, update), await s.get(`matches/${mid}`)]).toEqual([what, 'denied', null]);
    }
  });

  it('denied: a writer who is not its a, is not allowed to play ranked any more, or pairs with itself', async () => {
    const { a, b, mid, update } = await queuedPair(s);
    const c = await rated(s, 'carol');
    await queue(s, c);
    expect([await says(b, update), await says(c, update), await attempt(upd(s.anon(), update))]).toEqual(['denied', 'denied', 'denied']);
    for (const db of [s.asGuest(a.uid), s.asAccount(a.uid, { verified: false }), s.asAccount(a.uid, { email: b.email }), byOtherSignIn(s, a)]) expect(await attempt(upd(db, update))).toBe('denied');
    const self = { ...without(update, ...Object.keys(update).filter((p) => p.includes(b.uid))), [metaPath(mid)]: { ...(update[metaPath(mid)] as object), b: a.uid }, [rkPpPath(a.uid, 'x')]: null };
    expect(await says(a, without(self, rkPpPath(a.uid, 'x')))).toBe('denied');
    expect(await says(a, update)).toBe('accepted');
  });

  it('denied: while ranked is closed, and when any value of /config that a pairing needs is missing', async () => {
    const { a, update } = await queuedPair(s);
    for (const [path, value] of [['flags/ranked', false], ['flags/ranked', null], ['limits/maxGap', null], ['limits/rankedPerDay', null], ['limits/pairPerDay', null], ['limits/pairingsPerDay', null], ['elo/place', null], ['limits', null], ['elo', null]] as const) {
      await withConfig(s, path, value, async () => expect([path, value, await says(a, update)]).toEqual([path, value, 'denied']));
    }
    expect(await says(a, update)).toBe('accepted');
  });

  it('denied: a third player drawn into the update, or a second match in it', async () => {
    const { a, b, mid, update } = await queuedPair(s);
    const c = await rated(s, 'carol');
    await queue(s, c);
    for (const extra of [{ [rankedQueueClaimPath(c.uid)]: { by: a.uid, m: mid } }, { [activePath(c.uid)]: mid }, { [rkPendPath(c.uid)]: mid }, ...[[a, c], [c, a], [b, c], [c, b]].map(([x, y]) => ({ [rkPpPath(x.uid, y.uid)]: { d: today(), n: 1, m: mid } }))]) {
      expect([extra, await says(a, { ...update, ...extra })]).toEqual([extra, 'denied']);
    }
    const second = rankedPairUpdate(pairing(a, c), TS);
    expect(await says(a, { ...update, ...without(second, ...Object.keys(update)) })).toBe('denied');
    expect(await says(a, update)).toBe('accepted');
  });

  it('two players who pair each other at once: exactly one match', async () => {
    for (let i = 0; i < 5; i++) {
      const { a, b, mid, update } = await queuedPair(s);
      const other = pairing(b, a);
      const results = await Promise.all([says(a, update), says(b, rankedPairUpdate(other, TS))]);
      expect(results.filter((r) => r === 'accepted')).toHaveLength(1);
      const m = results[0] === 'accepted' ? mid : other.mid;
      expect([await s.get(activePath(a.uid)), await s.get(activePath(b.uid)), await s.get(rkPendPath(a.uid))]).toEqual([m, m, m]);
      expect(await s.get(`matches/${m === mid ? other.mid : mid}`)).toBeNull();
    }
  });

  describe('rk/pend/{uid}: the match that is not settled', () => {
    const clear = (p: Rated, of: Rated) => attempt(p.db.ref(rkPendPath(of.uid)).remove());

    it('denied: set outside a pairing, changed, or cleared while the match goes on or waits for its apply', async () => {
      const g = await rankedMatch(s);
      const c = await rated(s, 'carol');
      for (const m of [newMid(), g.mid, 'x', true]) await assertFails(c.db.ref(rkPendPath(c.uid)).set(m));
      await assertFails(g.a.db.ref(rkPendPath(g.a.uid)).set(newMid()));
      expect([await clear(g.a, g.a), await clear(g.b, g.a)]).toEqual(['denied', 'denied']);
      // A claim frees active, not this lock: the result still has to change the ratings.
      await s.put(`matches/${g.mid}/result`, { claim: { w: g.a.uid, why: 'concede', by: g.b.uid, at: 1, seq: 1, h: 'h1' } });
      expect([await clear(g.a, g.a), await clear(g.b, g.a)]).toEqual(['denied', 'denied']);
      await assertSucceeds(g.a.db.ref(activePath(g.a.uid)).remove());
    });

    it('allowed: cleared by either player or an admin once the match is applied, void or disputed, or is not there', async () => {
      const boss = { db: await s.asAdmin(uid('boss')) } as Rated;
      const ends: Record<string, unknown> = {
        applied: { applied: { w: 'x', da: 0, db: 0, by: 'x', at: 1 } },
        void: { void: { why: 'stale', by: 'x', at: 1 } },
        dispute: { dispute: { x: { seq: 1, why: 'claim', at: 1 } } },
      };
      for (const result of Object.values(ends)) {
        const g = await rankedMatch(s);
        await s.put(`matches/${g.mid}/result`, result);
        const c = await rated(s, 'carol');
        expect([await clear(c, g.a), await attempt(s.anon().ref(rkPendPath(g.a.uid)).remove())]).toEqual(['denied', 'denied']);
        for (const by of [g.a, g.b, boss]) expect(await attempt(by.db.ref(rkPendPath(g.a.uid)).set(newMid()))).toBe('denied'); // taken away, never changed
        expect([await clear(g.a, g.b), await clear(boss, g.a)]).toEqual(['accepted', 'accepted']);
        await s.patch({ [rkPendPath(g.a.uid)]: g.mid, [rkPendPath(g.b.uid)]: g.mid });
        expect([await clear(g.b, g.a), await clear(g.b, g.b)]).toEqual(['accepted', 'accepted']);
        // Once it is gone, the old match can't bring it back.
        for (const by of [g.a, g.b]) for (const of of [g.a, g.b]) expect(await attempt(by.db.ref(rkPendPath(of.uid)).set(g.mid))).toBe('denied');
      }
      const p = await rated(s, 'alice');
      await s.put(rkPendPath(p.uid), newMid());
      expect(await clear(p, p)).toBe('accepted');
    });

    it('a lock that is gone already may be "deleted" by anyone signed in, and that sets nothing', async () => {
      const [p, c] = [await rated(s, 'alice'), await rated(s, 'carol')];
      expect(await clear(c, p)).toBe('accepted');
      expect(await attempt(s.anon().ref(rkPendPath(p.uid)).remove())).toBe('denied');
      await assertFails(c.db.ref(rkPendPath(p.uid)).set(newMid()));
    });
  });

  it('rk/pp and rk/pair are refused outside a pairing and an apply, also for a match of the two', async () => {
    const g = await rankedMatch(s);
    const row = { d: today(), n: 1, m: g.mid };
    for (const path of [rkPpPath(g.a.uid, g.b.uid), rkPairPath(g.a.uid, g.b.uid)]) {
      await assertFails(g.a.db.ref(path).set(row));
      await assertFails(g.a.db.ref(path).set({ ...row, n: 0 }));
      await s.put(path, row);
      await assertFails(g.a.db.ref(path).remove());
      await assertFails(g.a.db.ref(`${path}/n`).set(0));
    }
  });

  it('reads: the rows of a pair are for the two (and for admins where a ruling needs them), open disputes for their player', async () => {
    const g = await rankedMatch(s);
    const [a, b] = [g.a.uid, g.b.uid];
    const stranger = await rated(s, 'carol');
    const boss = await s.asAdmin(uid('boss'));
    const read = (db: Rated['db'], path: string) => attempt(db.ref(path).once('value'));
    for (const [path, admin] of [[rkPpPath(a, b), 'denied'], [rkPairPath(a, b), 'accepted'], [rkPzPath(a, b), 'accepted']] as const) {
      expect([path, await read(g.a.db, path), await read(g.b.db, path), await read(stranger.db, path), await read(boss, path)]).toEqual([path, 'accepted', 'accepted', 'denied', admin]);
    }
    for (const [path, admin] of [[rkDzPath(a), 'accepted'], [rkPendPath(a), 'denied']] as const) {
      expect([path, await read(g.a.db, path), await read(g.b.db, path), await read(boss, path)]).toEqual([path, 'accepted', 'denied', admin]);
    }
  });
});
