// result/ruling (CONTRACT.md §4.9, §4.13): an admin decides a ranked no contest, with
// the open disputes it settles and the rating change that follows. The last test plays
// the whole way with the builders, from the usernames to the ruling.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ActionType } from '../../src/game/actions/types';
import {
  RULING_NOTE_MAX_LEN,
  activePath,
  appliedPath,
  applyUpdate,
  claimPath,
  claimUsernameUpdate,
  commitPath,
  disputeRecordPath,
  headPath,
  historyRowPath,
  inboxClaimUpdate,
  initRatingUpdate,
  metaPath,
  moveUpdate,
  okAndApplyUpdate,
  pickUpdate,
  presencePath,
  rankedDisputeUpdate,
  rankedPairUpdate,
  rankedQueueEntryPath,
  ratingPath,
  resultPath,
  revealPath,
  rkDzPath,
  rkPendPath,
  rkPpPath,
  rkPzPath,
  rulingPath,
  rulingUpdate,
  startUpdate,
  usernameKey,
  type ApplyInputs,
  type DzRow,
  type MoveWrite,
  type RulingInput,
} from '../../src/net/contract';
import { modLogPath } from '../../src/net/social-contract';
import { ANC_A, ANC_B, DB_EMU, L, SKEW, TS, V, addressOf, assertFails, assertSucceeds, dig, hex64, newMid, openSuite, payload, uid, upd, type Db, type Stage, type Suite } from './helpers';
import { CONFIG, applyInputs, attempt, awayFromMidnight, changed, endedMatch, pairing, rankedMatch, rated, today, withConfig, without, type RankedMatch, type Rated } from './ranked-world';

describe.skipIf(!DB_EMU)('rulings', () => {
  let s: Suite;
  let boss: { uid: string; db: Db };
  beforeAll(async () => {
    await awayFromMidnight();
    s = await openSuite('ruling');
    await s.seedConfig();
    const id = uid('boss');
    boss = { uid: id, db: await s.asAdmin(id) };
  }, 90_000);
  afterAll(() => s?.close());

  const send = (by: { db: Db }, update: Record<string, unknown>) => attempt(upd(by.db, update));
  const read = async (by: { db: Db }, path: string) => (await by.db.ref(path).once('value')).val();
  const disputeOf = (g: RankedMatch, who: 'a' | 'b', first = true) =>
    rankedDisputeUpdate({ mid: g.mid, meta: g.meta, by: g[who].uid, seq: 4, why: 'claim', first, clearPend: first, active: g.mid }, TS);

  /** A ranked match that a won by its own claim, and that b has disputed. */
  async function disputed(o: Parameters<typeof endedMatch>[1] = {}): Promise<RankedMatch> {
    const g = await endedMatch(s, o);
    expect(await send(g.b, disputeOf(g, 'b'))).toBe('accepted');
    return g;
  }
  /** What rulingUpdate() needs, the counts read by the admin. */
  const input = async (g: RankedMatch, o: Partial<RulingInput> = {}): Promise<RulingInput> => ({
    mid: g.mid,
    meta: g.meta,
    by: boss.uid,
    w: g.b.uid,
    log: newMid(),
    disputed: { dz: { a: (await read(boss, rkDzPath(g.a.uid))) as DzRow, b: (await read(boss, rkDzPath(g.b.uid))) as DzRow }, logs: { a: newMid(), b: newMid() } },
    ...o,
  });
  const rule = async (g: RankedMatch, o: Partial<RulingInput> = {}) => rulingUpdate(await input(g, o), TS);
  /** The rest of an apply's input, for rulingUpdate(). */
  const applyPart = async (g: RankedMatch): Promise<NonNullable<RulingInput['apply']>> => {
    const { ratings, names, pairs, wallets, config, day }: ApplyInputs = await applyInputs(g, boss);
    return { ratings, names, pairs, wallets, config, day };
  };
  const marks = async (g: RankedMatch) => [await s.get(rkPzPath(g.a.uid, g.b.uid)), await s.get(rkPzPath(g.b.uid, g.a.uid))];

  it('allowed: for either player or for nobody; both open disputes are one fewer, and the two may meet again', async () => {
    for (const w of ['a', 'b', ''] as const) {
      const g = await disputed();
      await s.put(`${rkDzPath(g.a.uid)}/n`, 3);
      const what = await input(g, { w: w && g[w].uid, note: 'n'.repeat(RULING_NOTE_MAX_LEN) });
      expect([w, await send(boss, rulingUpdate(what, TS))]).toEqual([w, 'accepted']);
      const ruling = await s.get(rulingPath(g.mid));
      expect(ruling).toEqual({ w: w && g[w].uid, by: boss.uid, at: expect.any(Number), log: what.log, note: what.note });
      expect(await s.get(modLogPath(what.log))).toEqual({ by: boss.uid, act: 'ruling', tgt: g.mid, w: w && g[w].uid, at: ruling.at });
      const { logs } = what.disputed!;
      expect([await s.get(rkDzPath(g.a.uid)), await s.get(rkDzPath(g.b.uid))]).toEqual([{ n: 2, m: g.mid, log: logs.a }, { n: 0, m: g.mid, log: logs.b }]);
      expect(await marks(g)).toEqual([null, null]);
      expect(await s.get(appliedPath(g.mid))).toBeNull();
    }
  });

  it('denied: a player, a mod, a stranger, somebody whose entry in admins/ is not true, an admin who signs for another', async () => {
    const g = await disputed();
    const what = await input(g);
    const id = uid('mod');
    const mod = { uid: id, db: await s.asMod(id) };
    for (const by of [g.a, g.b, mod]) {
      expect(await send(by, rulingUpdate(what, TS))).toBe('denied');
      expect(await send(by, rulingUpdate({ ...what, by: by.uid }, TS))).toBe('denied');
      expect(await send(by, { [rulingPath(g.mid)]: { w: g.b.uid, by: by.uid, at: TS, log: what.log } })).toBe('denied');
    }
    expect(await send({ db: s.anon() }, rulingUpdate(what, TS))).toBe('denied');
    await s.put(`admins/${g.a.uid}`, false); // only `true` makes an admin
    expect(await send(g.a, rulingUpdate({ ...what, by: g.a.uid }, TS))).toBe('denied');
    const second = uid('boss');
    const other = { uid: second, db: await s.asAdmin(second) };
    expect(await send(other, rulingUpdate(what, TS))).toBe('denied');
    expect(await send(other, rulingUpdate({ ...what, by: second }, TS))).toBe('accepted');
  });

  it('only a ranked match that is disputed, or that had started and is void as maxseq or stale', async () => {
    const voided = (why: string, stage: Stage) => async () => {
      const g = await rankedMatch(s, { stage });
      await s.put(`${resultPath(g.mid)}/void`, { why, by: g.a.uid, at: Date.now() });
      return g;
    };
    const as = (mode: string, make: () => Promise<RankedMatch>) => async () => {
      const g = await make();
      await s.put(`${metaPath(g.mid)}/mode`, mode);
      return g;
    };
    const cases: Array<[string, () => Promise<RankedMatch>, 'accepted' | 'denied']> = [
      ['a game that goes on', () => rankedMatch(s), 'denied'],
      ['a claim that can still be disputed', () => endedMatch(s), 'denied'],
      ['a final claim', () => endedMatch(s, { age: L.disputeWindowMs + SKEW }), 'denied'],
      ['a concede', () => endedMatch(s, { why: 'concede' }), 'denied'],
      ['void as maxseq', voided('maxseq', 'started'), 'accepted'],
      ['void as stale, after the start', voided('stale', 'started'), 'accepted'],
      ['void as stale, before the start', voided('stale', 'picked'), 'denied'],
      ['void as maxseq without a head', voided('maxseq', 'picked'), 'denied'],
      ['void as noshow', voided('noshow', 'meta'), 'denied'],
      ['void as noshow, though there is a head', voided('noshow', 'started'), 'denied'],
      ['void as noancient, though there is a head', voided('noancient', 'started'), 'denied'],
      ['void as version', voided('version', 'started'), 'denied'],
      ['a casual dispute', as('casual', () => disputed()), 'denied'],
      ['a casual maxseq', as('casual', voided('maxseq', 'started')), 'denied'],
      ['a dispute', () => disputed(), 'accepted'],
    ];
    for (const [what, make, says] of cases) {
      const g = await make();
      for (const w of says === 'denied' ? ['', g.a.uid] : [g.a.uid]) expect([what, w, await send(boss, await rule(g, { w, disputed: null }))]).toEqual([what, w, says]);
    }
    const nowhere = await rankedMatch(s);
    expect(await send(boss, await rule({ ...nowhere, mid: newMid() }, { disputed: null }))).toBe('denied');
    // A dispute that comes in the same update is none yet: the ruling would come before it.
    // (The no contest stands: a winner of the admin's own match is refused anyway, R3.)
    const g = await endedMatch(s);
    await s.put(`admins/${g.b.uid}`, true);
    expect(await send(g.b, { ...disputeOf(g, 'b'), ...(await rule(g, { by: g.b.uid, w: '', disputed: null })) })).toBe('denied');
  });

  it('a dispute from before the game began can be ruled too', async () => {
    const g = await rankedMatch(s, { stage: 'revealed' });
    expect(await send(g.b, disputeOf(g, 'b'))).toBe('accepted');
    expect(await send(boss, await rule(g))).toBe('accepted');
  });

  it('denied: without its own new log entry, or with one that says something else', async () => {
    const g = await disputed();
    const what = await input(g);
    const good = rulingUpdate(what, TS);
    const [row, entry] = [rulingPath(g.mid), modLogPath(what.log)];
    expect(await send(boss, without(good, entry))).toBe('denied');
    for (const fields of [{ w: g.a.uid }, { w: '' }, { w: undefined }, { tgt: newMid() }, { tgt: g.b.uid }, { act: 'review' }, { act: 'dz' }, { by: g.a.uid }, { at: Date.now() - SKEW }]) {
      expect([fields, await send(boss, changed(good, entry, fields))]).toEqual([fields, 'denied']);
    }
    for (const fields of [{ log: newMid() }, { log: what.disputed!.logs.a }, { log: 'short' }, { log: 7 }, { log: undefined }]) {
      expect([fields, await send(boss, changed(good, row, fields))]).toEqual([fields, 'denied']);
    }
    const used = newMid();
    await s.put(modLogPath(used), { by: boss.uid, act: 'ruling', tgt: g.mid, w: g.b.uid, at: 1 });
    expect(await send(boss, without(await rule(g, { log: used }), modLogPath(used)))).toBe('denied');
    expect(await send(boss, good)).toBe('accepted');
  });

  it('denied: a winner from outside, another field, one too few, a note too long, the own clock', async () => {
    const g = await disputed();
    const what = await input(g);
    const good = rulingUpdate(what, TS);
    const [row, entry] = [rulingPath(g.mid), modLogPath(what.log)];
    const carol = await rated(s, 'carol');
    for (const w of [carol.uid, boss.uid, ' ', g.b.uid.slice(1), 'true']) expect([w, await send(boss, changed(changed(good, row, { w }), entry, { w }))]).toEqual([w, 'denied']);
    for (const fields of [{ w: 1 }, { w: true }, { w: undefined }, { by: g.a.uid }, { by: undefined }, { at: Date.now() - SKEW }, { at: Date.now() + SKEW }, { at: undefined }, { note: 'n'.repeat(RULING_NOTE_MAX_LEN + 1) }, { note: 1 }, { da: 5 }]) {
      expect([fields, await send(boss, changed(good, row, fields))]).toEqual([fields, 'denied']);
    }
    expect(await send(boss, { ...good, [row]: g.b.uid })).toBe('denied');
    expect(await send(boss, good)).toBe('accepted');
  });

  it('once: not again, not changed, not deleted, whatever it said', async () => {
    for (const w of ['b', ''] as const) {
      const g = await disputed();
      expect(await send(boss, await rule(g, { w: w && g[w].uid }))).toBe('accepted');
      const row = rulingPath(g.mid);
      for (const next of [g.a.uid, g.b.uid, '']) expect([w, next, await send(boss, await rule(g, { w: next, disputed: null }))]).toEqual([w, next, 'denied']);
      for (const write of [{ [row]: null }, { [`${row}/w`]: g.a.uid }, { [`${row}/note`]: 'later' }, { [`${resultPath(g.mid)}/dispute`]: null }, { [resultPath(g.mid)]: null }]) {
        for (const by of [boss, g.a, g.b]) expect([write, await send(by, write)]).toEqual([write, 'denied']);
      }
      expect(await send(g.a, disputeOf(g, 'a', false))).toBe('denied'); // and no late second dispute
    }
  });

  describe('what it settles', () => {
    it('the counts: an admin sets them, each with a log entry of its own that says the same number', async () => {
      const g = await disputed();
      const path = rkDzPath(g.b.uid);
      const log = newMid();
      const set = (o: { row?: Record<string, unknown>; entry?: Record<string, unknown> } = {}) => ({
        [path]: { n: 0, m: g.mid, log, ...o.row },
        [modLogPath(log)]: { by: boss.uid, act: 'dz', tgt: g.b.uid, n: 0, at: TS, ...o.entry },
      });
      const good = set();
      expect(await send(boss, without(good, modLogPath(log)))).toBe('denied');
      expect(await send(boss, without(good, path))).toBe('denied'); // no entry without its act (SOCIAL.md §4.10)
      const wrong: Array<[row: Record<string, unknown>, entry: Record<string, unknown>]> = [
        [{ n: 7 }, {}],
        [{}, { n: 7 }],
        [{}, { n: '0' }],
        [{ n: -1 }, { n: -1 }],
        [{ n: 0.5 }, { n: 0.5 }],
        [{ n: '0' }, { n: '0' }],
        [{}, { tgt: g.a.uid }],
        [{}, { act: 'ruling' }],
        [{}, { by: g.b.uid }],
        [{ log: newMid() }, {}],
        [{ x: 1 }, {}],
        [{ m: 7 }, {}],
      ];
      for (const [row, entry] of wrong) expect([row, entry, await send(boss, set({ row, entry }))]).toEqual([row, entry, 'denied']);
      for (const f of ['n', 'm', 'log']) expect([f, await send(boss, changed(good, path, { [f]: undefined }))]).toEqual([f, 'denied']);
      expect(await send(boss, changed(good, modLogPath(log), { n: undefined }))).toBe('denied');
      const mod = { db: await s.asMod(uid('mod')) };
      for (const by of [g.b, g.a, mod]) expect(await send(by, good)).toBe('denied');
      expect(await send(boss, { [path]: null })).toBe('denied');
      expect(await send(boss, good)).toBe('accepted');
      const up = newMid();
      expect(await send(boss, { [path]: { n: 2, m: g.mid, log: up }, [modLogPath(up)]: { by: boss.uid, act: 'dz', tgt: g.b.uid, n: 2, at: TS } })).toBe('accepted');
      expect(await send(boss, without(good, modLogPath(log)))).toBe('denied'); // the entry of the first change again
    });

    it('one log entry does not do for both counts', async () => {
      const g = await disputed();
      const what = await input(g);
      const { a } = what.disputed!.logs;
      const update = changed(rulingUpdate(what, TS), rkDzPath(g.b.uid), { log: a });
      expect(await send(boss, update)).toBe('denied');
      expect(await send(boss, { ...update, [rulingPath(g.mid)]: null })).toBe('denied');
    });

    it('the marker: gone only with the ruling or after it, and only by an admin', async () => {
      const g = await disputed();
      const [x, y] = [rkPzPath(g.a.uid, g.b.uid), rkPzPath(g.b.uid, g.a.uid)];
      for (const by of [boss, g.a, g.b]) for (const write of [{ [x]: null }, { [x]: null, [y]: null }, { [x]: newMid() }]) expect(await send(by, write)).toBe('denied');
      const good = await rule(g, { w: '' });
      expect(await send(boss, without(good, x, y))).toBe('accepted'); // the admin forgot both
      expect(await marks(g)).toEqual([g.mid, g.mid]);
      for (const by of [g.a, g.b]) expect(await send(by, { [x]: null, [y]: null })).toBe('denied');
      expect(await send(boss, { [x]: newMid() })).toBe('denied');
      expect(await send(boss, { [x]: null, [y]: null })).toBe('accepted');
      const other = await disputed(); // the ruling of one match frees no other pair
      expect(await send(boss, { [rkPzPath(other.a.uid, other.b.uid)]: null })).toBe('denied');
    });

    it('with the reviews and the whole apply in one update, all of it or nothing', async () => {
      const g = await disputed();
      expect(await send(g.a, disputeOf(g, 'a', false))).toBe('accepted');
      const what = await input(g, {
        apply: await applyPart(g),
        reviews: [{ uid: g.b.uid, r: 'upheld', log: newMid() }, { uid: g.a.uid, r: 'rejected', note: 'no', log: newMid() }],
      });
      const good = rulingUpdate(what, TS);
      expect(await send(boss, changed(good, ratingPath(g.b.uid), { r: g.b.rating.r + 17 }))).toBe('denied');
      expect(await send(boss, changed(good, disputeRecordPath(g.mid, g.b.uid) + '/rv', { r: 'guilty' }))).toBe('denied');
      const forA = rulingUpdate({ ...what, w: g.a.uid }, TS);
      expect(await send(boss, { ...good, [rulingPath(g.mid)]: forA[rulingPath(g.mid)], [modLogPath(what.log)]: forA[modLogPath(what.log)] })).toBe('denied');
      const nobody = await rule(g, { w: '' });
      const applyPaths = Object.keys(applyUpdate({ ...(await applyPart(g)), mid: g.mid, by: boss.uid, meta: g.meta, result: { ruling: { w: g.b.uid } }, clearPend: false, active: null }, TS));
      expect(await send(boss, { ...nobody, ...Object.fromEntries(applyPaths.map((p) => [p, good[p]])) })).toBe('denied');
      expect(await s.get(rulingPath(g.mid))).toBeNull();
      expect(await send(boss, good)).toBe('accepted');
      expect(await s.get(appliedPath(g.mid))).toMatchObject({ w: g.b.uid, da: -16, db: 16, by: boss.uid });
      expect((await s.get(ratingPath(g.b.uid))).r).toBe(g.b.rating.r + 16);
      expect((await s.get(historyRowPath(g.a.uid, g.mid))).why).toBe('ruled');
      expect((await s.get(disputeRecordPath(g.mid, g.a.uid))).rv).toMatchObject({ r: 'rejected', note: 'no' });
    });

    it('a maxseq void: ruled for a player with the apply, though it counted nothing and marked nobody', async () => {
      const g = await rankedMatch(s);
      await s.patch({ [`${headPath(g.mid)}/seq`]: L.maxSeq });
      const gone = { [`${resultPath(g.mid)}/void`]: { why: 'maxseq', by: g.a.uid, at: TS }, [rkPendPath(g.a.uid)]: null, [rkPendPath(g.b.uid)]: null, [activePath(g.a.uid)]: null };
      expect(await send(g.a, gone)).toBe('accepted');
      expect(await send(boss, await rule(g, { w: g.a.uid, disputed: null, apply: await applyPart(g) }))).toBe('accepted');
      expect(await s.get(appliedPath(g.mid))).toMatchObject({ w: g.a.uid, da: 16, db: -16 });
    });
  });

  describe('an admin who plays ranked itself (review `ranked`, R3)', () => {
    /** A rated player who is an admin too: its own client, with admins/{uid} = true. */
    const playingAdmin = async (): Promise<Rated> => {
      const p = await rated(s, 'adm');
      await s.asAdmin(p.uid);
      return p;
    };
    /** The admin's own count set to n with its log entry, the way an admin sets another player's. */
    const ownCount = (admin: Rated, n: number, m: string) => {
      const log = newMid();
      return { [rkDzPath(admin.uid)]: { n, m, log }, [modLogPath(log)]: { by: admin.uid, act: 'dz', tgt: admin.uid, n, at: TS } };
    };
    /** A ranked match that the other player won by its own claim, and that `who` has disputed. */
    const disputedBy = async (who: 'a' | 'b', o: Parameters<typeof endedMatch>[1] = {}): Promise<RankedMatch> => {
      const winner = who === 'a' ? 'b' : 'a';
      const g = await endedMatch(s, { ...o, by: winner, w: winner });
      expect(await send(g[who], disputeOf(g, who))).toBe('accepted');
      return g;
    };

    it("on its own match it names no winner, in either seat, with the apply or without; on the other player's dispute it may let the no contest stand, both counts one lower", async () => {
      for (const seat of ['a', 'b'] as const) {
        const admin = await playingAdmin();
        const g = seat === 'a' ? await disputedBy('b', { a: admin }) : await disputedBy('a', { b: admin }); // the other player disputed
        const opponent = seat === 'a' ? g.b : g.a;
        const what = await input(g, { by: admin.uid, w: '' });
        const good = rulingUpdate(what, TS);
        const [row, entry] = [rulingPath(g.mid), modLogPath(what.log)];
        for (const w of [admin.uid, opponent.uid]) {
          const named = changed(changed(good, row, { w }), entry, { w });
          const apply = applyUpdate({ ...(await applyPart(g)), mid: g.mid, by: admin.uid, meta: g.meta, result: { ruling: { w } }, clearPend: false, active: null }, TS);
          expect([seat, w, await send(admin, named)]).toEqual([seat, w, 'denied']);
          expect([seat, w, 'apply', await send(admin, { ...named, ...apply })]).toEqual([seat, w, 'apply', 'denied']);
        }
        expect(await send(admin, good)).toBe('accepted');
        expect(await s.get(row)).toMatchObject({ w: '', by: admin.uid });
        const { logs } = what.disputed!;
        expect([await s.get(rkDzPath(g.a.uid)), await s.get(rkDzPath(g.b.uid))]).toEqual([{ n: 0, m: g.mid, log: logs.a }, { n: 0, m: g.mid, log: logs.b }]);
        expect(await marks(g)).toEqual([null, null]);
        expect(await s.get(appliedPath(g.mid))).toBeNull();
      }
    });

    it('a dispute it raised itself on a match of its own: no ruling of its own, not even the no contest, and its count stays', async () => {
      for (const seat of ['a', 'b'] as const) {
        const admin = await playingAdmin();
        const g = await disputedBy(seat, seat === 'a' ? { a: admin } : { b: admin }); // the admin disputed
        expect(await s.get(rkDzPath(admin.uid))).toEqual({ n: 1, m: g.mid });
        const what = await input(g, { by: admin.uid, w: '' });
        expect([seat, 'with both counts one lower', await send(admin, rulingUpdate(what, TS))]).toEqual([seat, 'with both counts one lower', 'denied']);
        expect([seat, 'alone', await send(admin, await rule(g, { by: admin.uid, w: '', disputed: null }))]).toEqual([seat, 'alone', 'denied']);
        expect([seat, 'its count alone', await send(admin, ownCount(admin, 0, g.mid))]).toEqual([seat, 'its count alone', 'denied']);
        expect(await s.get(rkDzPath(admin.uid))).toEqual({ n: 1, m: g.mid });
        expect(await s.get(rulingPath(g.mid))).toBeNull();
        expect((await marks(g)).every((mark) => mark === g.mid)).toBe(true);
      }
    });

    it('its own count: never outside the ruling of a disputed match of its own, and in it exactly one lower', async () => {
      const admin = await playingAdmin();
      const g = await disputed({ a: admin });
      expect(await s.get(rkDzPath(admin.uid))).toEqual({ n: 1, m: g.mid });
      // Outside a ruling: no value at all, though the same write of another player's count is taken.
      for (const n of [0, 1, 2]) expect([n, await send(admin, ownCount(admin, n, g.mid))]).toEqual([n, 'denied']);
      const other = await rated(s, 'carol');
      await s.put(rkDzPath(other.uid), { n: 1, m: g.mid });
      const otherLog = newMid();
      expect(await send(admin, { [rkDzPath(other.uid)]: { n: 0, m: g.mid, log: otherLog }, [modLogPath(otherLog)]: { by: admin.uid, act: 'dz', tgt: other.uid, n: 0, at: TS } })).toBe('accepted');
      // In its own ruling: one lower, naming that match, and nothing else.
      const h = await disputed({ a: admin }); // another disputed match of its own, not ruled here: the count is 2
      const what = await input(g, { by: admin.uid, w: '' });
      const good = rulingUpdate(what, TS);
      const [own, ownEntry] = [rkDzPath(admin.uid), modLogPath(what.disputed!.logs.a)];
      expect(good[own]).toEqual({ n: 1, m: g.mid, log: what.disputed!.logs.a });
      for (const n of [2, 0]) expect([n, await send(admin, changed(changed(good, own, { n }), ownEntry, { n }))]).toEqual([n, 'denied']);
      expect(await send(admin, changed(good, own, { m: h.mid }))).toBe('denied');
      expect(await send(admin, without(good, rulingPath(g.mid), modLogPath(what.log)))).toBe('denied'); // the counts without the ruling
      expect(await send(admin, good)).toBe('accepted');
      expect(await s.get(own)).toEqual({ n: 1, m: g.mid, log: what.disputed!.logs.a });
      // A match of its own that is ruled already lowers nothing more.
      expect(await send(admin, ownCount(admin, 0, g.mid))).toBe('denied');
    });

    it('the builder names the ruled match on its own count, which may name a newer one; 0 stays 0, and a row that is gone counts as 1', async () => {
      const admin = await playingAdmin();
      const one = await disputed({ a: admin });
      const two = await disputed({ a: admin });
      expect(await s.get(rkDzPath(admin.uid))).toEqual({ n: 2, m: two.mid });
      const what = await input(one, { by: admin.uid, w: '' });
      const update = rulingUpdate(what, TS);
      expect(update[rkDzPath(admin.uid)]).toEqual({ n: 1, m: one.mid, log: what.disputed!.logs.a });
      expect(update[rkDzPath(one.b.uid)]).toEqual({ n: 0, m: one.mid, log: what.disputed!.logs.b }); // the other player's keeps its own m
      expect(await send(admin, changed(update, rkDzPath(admin.uid), { m: two.mid }))).toBe('denied'); // as the count read
      expect(await send(admin, update)).toBe('accepted');
      // 0 stays 0: another admin has set the count to 0 already.
      const log = newMid();
      expect(await send(boss, { [rkDzPath(admin.uid)]: { n: 0, m: two.mid, log }, [modLogPath(log)]: { by: boss.uid, act: 'dz', tgt: admin.uid, n: 0, at: TS } })).toBe('accepted');
      const twice = await input(two, { by: admin.uid, w: '' });
      const again = rulingUpdate(twice, TS);
      expect(again[rkDzPath(admin.uid)]).toMatchObject({ n: 0, m: two.mid });
      const lower = (u: Record<string, unknown>, log: string, n: number) => changed(changed(u, rkDzPath(admin.uid), { n }), modLogPath(log), { n });
      expect(await send(admin, lower(again, twice.disputed!.logs.a, -1))).toBe('denied');
      expect(await send(admin, again)).toBe('accepted');
      // A row that is gone (the console) counts as this one dispute, as the Disputes tab reads it.
      const three = await disputed({ a: admin });
      await s.put(rkDzPath(admin.uid), null);
      const gone = await input(three, { by: admin.uid, w: '' });
      const last = rulingUpdate({ ...gone, disputed: { ...gone.disputed!, dz: { a: { n: 1, m: three.mid }, b: gone.disputed!.dz.b } } }, TS);
      expect(await send(admin, lower(last, gone.disputed!.logs.a, 1))).toBe('denied');
      expect(await send(admin, last)).toBe('accepted');
      expect(await s.get(rkDzPath(admin.uid))).toEqual({ n: 0, m: three.mid, log: gone.disputed!.logs.a });
    });

    it('a maxseq or stale void of its own match it may rule, which lowers no count of its own; in the ruling of a match it did not play, its own count stays', async () => {
      const admin = await playingAdmin();
      const counted = await disputed({ a: admin }); // its count is 1
      for (const why of ['maxseq', 'stale']) {
        const voided = await rankedMatch(s, { a: admin });
        await s.put(`${resultPath(voided.mid)}/void`, { why, by: voided.b.uid, at: Date.now() });
        const own = await rule(voided, { by: admin.uid, w: '', disputed: null });
        expect([why, await send(admin, { ...own, ...ownCount(admin, 0, voided.mid) })]).toEqual([why, 'denied']);
        expect([why, await send(admin, own)]).toEqual([why, 'accepted']);
      }
      const theirs = await disputed();
      const ruling = await rule(theirs, { by: admin.uid, w: theirs.b.uid });
      for (const m of [theirs.mid, counted.mid]) expect([m, await send(admin, { ...ruling, ...ownCount(admin, 0, m) })]).toEqual([m, 'denied']);
      expect(await send(admin, ruling)).toBe('accepted'); // a winner of another pair's match, as before
      expect(await s.get(rkDzPath(admin.uid))).toEqual({ n: 1, m: counted.mid });
    });

    it("another admin rules on the playing admin's match as on anybody's, whoever disputed: for either player with the apply, or the no contest", async () => {
      for (const who of ['a', 'b'] as const) { // the admin plays a: a is its own dispute, b the other player's
        for (const w of ['a', 'b', ''] as const) {
          const admin = await playingAdmin();
          const g = await disputedBy(who, { a: admin });
          const what = await input(g, { w: w && g[w].uid, ...(w ? { apply: await applyPart(g) } : {}) });
          expect([who, w, await send(boss, rulingUpdate(what, TS))]).toEqual([who, w, 'accepted']);
          const applied = await s.get(appliedPath(g.mid));
          if (w) expect(applied).toMatchObject({ w: g[w].uid, by: boss.uid });
          else expect(applied).toBeNull();
          expect(await s.get(rkDzPath(admin.uid))).toEqual({ n: 0, m: g.mid, log: what.disputed!.logs.a });
        }
      }
    });
  });

  it('the whole way by the players themselves: names, ratings, queue, a game and its apply; a second game, its dispute and the ruling', async () => {
    const must = async (by: { db: Db }, what: string, update: Record<string, unknown>) => expect([what, await send(by, update)]).toEqual([what, 'accepted']);
    const join = async (n: string): Promise<Rated> => {
      const id = uid('player');
      const p = { uid: id, db: s.asAccount(id), n, k: usernameKey(n), email: addressOf(id) };
      await must(p, 'a username', claimUsernameUpdate(id, n, TS));
      await must(p, 'the inbox', inboxClaimUpdate(id, p.email));
      await must(p, 'a rating', initRatingUpdate(id, CONFIG.elo.start, TS));
      await must(p, 'presence', { [presencePath(id)]: { on: true, at: TS, n, st: 'lobby' } });
      return { ...p, rating: await read(p, ratingPath(id)) };
    };
    const enqueue = async (...players: Rated[]) => {
      for (const p of players) await must(p, 'the queue', { [rankedQueueEntryPath(p.uid)]: { at: TS, v: V, r: (await read(p, ratingPath(p.uid))).r } });
    };
    const pairUp = async (a: Rated, b: Rated) => {
      const now = async (p: Rated): Promise<Rated> => ({ ...p, rating: await read(a, ratingPath(p.uid)) });
      const pairings = { a: await read(a, rkPpPath(a.uid, b.uid)), b: await read(a, rkPpPath(b.uid, a.uid)) };
      const i = pairing(await now(a), await now(b), { mid: a.db.ref('matches').push().key!, pairings });
      return { i, update: rankedPairUpdate(i, TS) };
    };
    const play = async (a: Rated, b: Rated): Promise<RankedMatch> => {
      await enqueue(a, b);
      const { i, update } = await pairUp(a, b);
      await must(a, 'the pairing', update);
      for (const p of [a, b]) await must(p, 'out of the queue', { [rankedQueueEntryPath(p.uid)]: null });
      const g: RankedMatch = { mid: i.mid, a, b, meta: await read(b, metaPath(i.mid)) };
      for (const p of [a, b]) await must(p, 'commit', { [commitPath(g.mid, p.uid)]: { h: hex64(`c${p.uid}`), at: TS } });
      for (const p of [a, b]) await must(p, 'reveal', { [revealPath(g.mid, p.uid)]: { s: hex64(`r${p.uid}`), at: TS } });
      await must(a, 'the first pick', pickUpdate(g.mid, a.uid, ANC_A, TS));
      await must(b, 'the second pick and the start', { ...pickUpdate(g.mid, b.uid, ANC_B, TS), ...startUpdate(g.mid, b.uid, a.uid, dig('start'), TS) });
      const move = async (p: Rated, t: ActionType, toAct: string, claim?: MoveWrite['claim']) => {
        const head = await read(p, headPath(g.mid));
        const seq = head.seq + 1;
        await must(p, `move ${seq}`, moveUpdate({ mid: g.mid, seq, by: p.uid, a: payload(t), h: dig(`s${seq}`), toAct, claim }, TS, { meta: g.meta, head }));
      };
      await move(a, 'advancePhase', a.uid);
      await move(a, 'passPriority', b.uid);
      await move(b, 'passPriority', a.uid);
      await move(a, 'passPriority', '', { w: a.uid, why: 'game' });
      return g;
    };

    const [a, b] = [await join('Zoe_Zett'), await join('Yann_Y')];
    const one = await play(a, b);
    expect(one.meta).toMatchObject({ a: a.uid, b: b.uid, mode: 'ranked', sa: 16, sb: 16, pl: true });
    await must(b, 'the ok with the apply', okAndApplyUpdate(await applyInputs(one, b), TS));
    expect(await read(a, ratingPath(b.uid))).toMatchObject({ r: CONFIG.elo.start, g: 1, l: 1, m: one.mid });
    await must(a, 'the own lock', { [activePath(a.uid)]: null });

    const two = await play(b, a); // b claims this one
    const late = await applyInputs(two, b);
    expect(await send(b, applyUpdate(late, TS))).toBe('denied');
    await must(a, 'the dispute', disputeOf(two, 'b'));
    await must(b, 'the own lock', { [activePath(b.uid)]: null });
    await enqueue(a, b);
    expect(await send(a, (await pairUp(a, b)).update)).toBe('denied'); // the two wait for the ruling
    await must(boss, 'the ruling', await rule(two, { w: a.uid, apply: await applyPart(two) }));
    expect(await read(b, ratingPath(a.uid))).toMatchObject({ r: CONFIG.elo.start, g: 2, w: 2, st: 2, m: two.mid });
    expect((await read(b, historyRowPath(b.uid, two.mid))).why).toBe('ruled');
    const again = await pairUp(a, b);
    expect(await send(a, again.update)).toBe('denied'); // two applied games: the test's limit of the day for a pair
    await withConfig(s, 'limits/pairPerDay', 3, () => must(a, 'the next pairing', again.update));
    expect(again.i.pairings.a?.n).toBe(2);
    expect((await read(b, metaPath(again.i.mid))).pl).toBe(false); // two games each: placement is over
    expect(today()).toBe(late.day);
    await assertFails(b.db.ref(claimPath(two.mid)).remove());
    await assertSucceeds(b.db.ref(resultPath(two.mid)).once('value'));
  });
});
