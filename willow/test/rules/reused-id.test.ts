// A match id is never used twice (CONTRACT.md §4.4; review `ranked`, R1 and R2). The pairing
// client picks the id, and the prune (tools/prune) deletes old matches with their chats but
// keeps what each player has under the id. So the meta of a new match, ranked or casual, is
// refused when either player has kept one of these:
// - a dispute record: the dispute of a new match always brings its record, which is written
//   once, so the victim could never dispute a false claim (R1);
// - a history row, written once by the apply: no apply could be accepted, and the victim's
//   rk/pend would stay for good (R2);
// - an open-dispute count that names the id: the new match's first dispute could leave that
//   count out, so the game would not be counted.
// The last two tests take the review's routes with the real prune.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DAY_MS,
  activePath,
  disputePath,
  disputeRecordPath,
  disputeRecordUpdate,
  disputeReviewUpdate,
  historyRowPath,
  metaPath,
  okAndApplyUpdate,
  pairUpdate,
  presencePath,
  queueEntryPath,
  rankedPairUpdate,
  rankedQueueEntryPath,
  ratingPath,
  resultDispute,
  rkDzPath,
  rkPendPath,
  utcDay,
} from '../../src/net/contract';
import { emulatorDatabase } from '../../tools/prune/lib/db.mjs';
import { prune } from '../../tools/prune/lib/run.mjs';
import { DB_EMU, PROJECT, TS, V, matchNode, newMid, openSuite, uid, upd, type Db, type Suite } from './helpers';
import { applyInputs, attempt, awayFromMidnight, endedMatch, pairing, queue, rated, type Rated } from './ranked-world';

/** The suite's namespace is the prune's for project PRUNE_PROJECT: emulatorDatabase() adds -default-rtdb. */
const SUITE = 'reuse-default-rtdb';
const PRUNE_PROJECT = `${PROJECT}-reuse`;
const MODES = ['ranked', 'casual'] as const;
type Mode = (typeof MODES)[number];
const KINDS = ['record', 'history', 'count'] as const;
type Kind = (typeof KINDS)[number];

describe.skipIf(!DB_EMU)('a match id is never used twice', () => {
  let s: Suite;
  let boss: { uid: string; db: Db };
  beforeAll(async () => {
    await awayFromMidnight(90_000);
    s = await openSuite(SUITE);
    await s.seedConfig();
    const id = uid('boss');
    boss = { uid: id, db: await s.asAdmin(id) };
  }, 120_000);
  afterAll(() => s?.close());

  const send = (by: { db: Db }, update: Record<string, unknown>) => attempt(upd(by.db, update));

  /** The update with which `a` pairs itself with `b` under the id `mid`, both queued for it. */
  async function pairOn(mode: Mode, a: Rated, b: Rated, mid: string): Promise<Record<string, unknown>> {
    if (mode === 'ranked') {
      await queue(s, a, b);
      return rankedPairUpdate(pairing(a, b, { mid }), TS);
    }
    const at = Date.now() - 500;
    await s.patch(Object.fromEntries([a, b].flatMap((p) => [[presencePath(p.uid), { on: true, at, n: p.n, st: 'queue' }], [queueEntryPath(p.uid), { at, v: V }]])));
    return pairUpdate(mid, a.uid, b.uid, TS);
  }

  /** What the prune keeps of an old match `mid` of x against y, as it was written then. */
  const kept = (kind: Kind, mid: string, x: Rated, y: Rated): Record<string, unknown> => {
    const old = Date.now() - 20 * DAY_MS;
    if (kind === 'record') {
      return { [disputeRecordPath(mid, x.uid)]: { m: mid, u: x.uid, k: 'casual', why: 'illegal', seq: 3, at: old, rv: { by: boss.uid, r: 'upheld', at: old, log: newMid() } } };
    }
    if (kind === 'history') return { [historyRowPath(x.uid, mid)]: { o: y.uid, n: y.n, w: true, d: 13, r: x.rating.r, why: 'concede', at: old } };
    return { [rkDzPath(x.uid)]: { n: 0, m: mid, log: newMid() } };
  };

  /** Each kind of row, kept by either player under an id of its own, makes that id unusable for the two. */
  async function refusesEach(kinds: readonly Kind[]): Promise<void> {
    for (const mode of MODES) {
      const [a, b] = [await rated(s, 'ann'), await rated(s, 'ben')];
      for (const kind of kinds) {
        for (const [x, y] of [[a, b], [b, a]]) {
          const mid = newMid();
          await s.patch(kept(kind, mid, x, y));
          const seat = x === a ? 'a' : 'b';
          expect([mode, kind, seat, await send(a, await pairOn(mode, a, b, mid))]).toEqual([mode, kind, seat, 'denied']);
          expect(await s.get(`matches/${mid}`)).toBeNull();
        }
      }
      // The same two, the same update, a new id: nothing else stood in the way.
      const mid = newMid();
      expect([mode, await send(a, await pairOn(mode, a, b, mid))]).toEqual([mode, 'accepted']);
    }
  }

  it('R1: denied, ranked and casual: a pairing on an id under which either player has a dispute record', () => refusesEach(['record']));

  it('R2: denied, ranked and casual: a pairing on an id under which either player has a history row', () => refusesEach(['history']));

  it("denied, ranked and casual: a pairing on an id that either player's count of open disputes names", () => refusesEach(['count']));

  it('allowed: the honest pairing, ranked and casual, on a fresh push id, whatever the two kept under other ids', async () => {
    for (const mode of MODES) {
      const [a, b] = [await rated(s, 'ann'), await rated(s, 'ben')];
      for (const kind of KINDS) for (const [x, y] of [[a, b], [b, a]]) await s.patch(kept(kind, newMid(), x, y));
      const mid = a.db.ref('matches').push().key!;
      expect([mode, await send(a, await pairOn(mode, a, b, mid))]).toEqual([mode, 'accepted']);
      expect(await s.get(metaPath(mid))).toMatchObject({ a: a.uid, b: b.uid, mode });
      expect([await s.get(activePath(a.uid)), await s.get(activePath(b.uid))]).toEqual([mid, mid]);
    }
  });

  /** The owner's prune (OPERATIONS.md, "Pruning old matches"), with --apply, 15 days from now. Returns the deleted ids. */
  async function pruned(): Promise<string[]> {
    const deleted: string[] = [];
    await prune(emulatorDatabase({ host: DB_EMU, project: PRUNE_PROJECT }), {
      apply: true,
      now: Date.now() + 15 * DAY_MS,
      report: (e: { kind: string; mid: string }) => {
        if (e.kind === 'deleted') deleted.push(e.mid);
      },
    });
    return deleted;
  }

  it("R1 by the review's route, with the real prune: no new match gets the id of an old game in which the victim disputed", async () => {
    const victim = await rated(s, 'vic', { r: 1300 });
    const cheat = await rated(s, 'gri', { r: 1280 });
    // A casual game of the two; the victim's honest client disputes it and files the record; an admin reviews it.
    const M = newMid();
    await s.patch({ [`matches/${M}`]: matchNode({ a: cheat.uid, b: victim.uid, stage: 'started' }) });
    expect(await send(victim, { [disputePath(M, victim.uid)]: resultDispute({ seq: 1, why: 'illegal' }, TS) })).toBe('accepted');
    expect(await send(victim, disputeRecordUpdate({ mid: M, by: victim.uid, seq: 1, why: 'illegal', day: utcDay(Date.now()), rate: null }, TS))).toBe('accepted');
    expect(await send(boss, disputeReviewUpdate({ mid: M, uid: victim.uid, by: boss.uid, r: 'upheld', log: newMid() }, TS))).toBe('accepted');
    // The prune deletes the match and keeps the record.
    expect(await pruned()).toContain(M);
    expect(await s.get(`matches/${M}`)).toBeNull();
    expect(await s.get(disputeRecordPath(M, victim.uid))).toMatchObject({ m: M, u: victim.uid, k: 'casual' });
    // The cheat's modified client gives a new match that id: refused, in either seat and either mode.
    for (const mode of MODES) {
      expect([mode, await send(cheat, await pairOn(mode, cheat, victim, M))]).toEqual([mode, 'denied']);
      expect([mode, await send(victim, await pairOn(mode, victim, cheat, M))]).toEqual([mode, 'denied']);
    }
    expect(await s.get(`matches/${M}`)).toBeNull();
    expect([await s.get(rkPendPath(victim.uid)), await s.get(activePath(victim.uid))]).toEqual([null, null]);
    // The two may still meet, under a new id.
    expect(await send(cheat, await pairOn('ranked', cheat, victim, newMid()))).toBe('accepted');
  });

  it("R2 by the review's route, with the real prune: no new match gets the id of the victim's applied game, and the victim stays free to queue", async () => {
    const victim = await rated(s, 'vic', { r: 1300 });
    const old = await rated(s, 'old', { r: 1310 });
    // An ordinary ranked game, conceded and applied: both history rows are written.
    const first = await endedMatch(s, { a: victim, b: old, w: 'a', by: 'b', why: 'concede' });
    const M = first.mid;
    expect(await send(victim, okAndApplyUpdate(await applyInputs(first, victim), TS))).toBe('accepted');
    expect(await s.get(rkPendPath(victim.uid))).toBeNull();
    // The prune deletes the match; the history rows stay.
    expect(await pruned()).toContain(M);
    expect(await s.get(`matches/${M}`)).toBeNull();
    expect(await s.get(historyRowPath(victim.uid, M))).toMatchObject({ o: old.uid, w: true });
    // A spare account pairs itself with the victim under that id: refused, in either mode.
    const spare = await rated(s, 'gri', { r: 1290 });
    const now: Rated = { ...victim, rating: await s.get(ratingPath(victim.uid)) };
    for (const mode of MODES) expect([mode, await send(spare, await pairOn(mode, spare, now, M))]).toEqual([mode, 'denied']);
    expect([await s.get(rkPendPath(victim.uid)), await s.get(activePath(victim.uid))]).toEqual([null, null]);
    // So nothing holds the victim: it joins the ranked queue, and a pairing under a new id is accepted.
    await s.put(rankedQueueEntryPath(victim.uid), null);
    expect(await send(victim, { [rankedQueueEntryPath(victim.uid)]: { at: TS, v: V, r: now.rating.r } })).toBe('accepted');
    expect(await send(spare, await pairOn('ranked', spare, now, newMid()))).toBe('accepted');
  });
});
