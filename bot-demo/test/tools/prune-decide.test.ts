// The prune command's decision for one match (tools/prune/lib/decide.mjs), in every state a
// match can be in, without a database. The emulator suite (prune.emulator.test.ts) runs the
// whole command against the real rules.
import { describe, expect, it } from 'vitest';
import { LIMITS } from '../../src/net/contract';
import {
  ESTIMATE, HOLDS, KEEP_DAYS, estimateBytes, holdOf, jsonBytes, lastActivity, reportedMatches, verdict,
} from '../../tools/prune/lib/decide.mjs';

const DAY = 86_400_000;
const NOW = Date.UTC(2027, 0, 20, 12);
const KEEP = KEEP_DAYS * DAY;
const MID = '-Nprune0000000000001';
const A = 'alice1';
const B = 'bob1';
const ago = (days: number) => NOW - days * DAY;

const casual = (at: number) => ({ a: A, b: B, mode: 'casual', v: 2, at });
const ranked = (at: number) => ({ ...casual(at), mode: 'ranked', ra: 1200, rb: 1200, ga: 12, gb: 12, qa: 'r16', qb: 'r16', sa: 16, sb: 16, pl: false });
const head = (seq: number, at: number) => ({ seq, by: A, at, toAct: '', h: 'h1', na: seq, nb: 0, ws: at });
const claim = (at: number, why = 'game', by = A) => ({ w: A, why, by, at, seq: 40, h: 'h1' });
const applied = (at: number) => ({ w: A, da: 16, db: -16, by: B, at });

type Facts = Parameters<typeof verdict>[0];
const judge = (f: Facts, pend: string[] = []) => verdict(f, { pend: new Set(pend), now: NOW, keepMs: KEEP, limits: LIMITS });
const old = 20;

describe('which old match goes', () => {
  it('a casual match that ended in a game claim the loser confirmed', () => {
    expect(judge({ mid: MID, meta: casual(ago(old + 1)), head: head(40, ago(old)), result: { claim: claim(ago(old)), ok: { [B]: ago(old) } } }))
      .toMatchObject({ go: true, hold: null, old: true });
  });
  it('a casual claim nobody confirmed, final after the dispute window', () => {
    expect(judge({ mid: MID, meta: casual(ago(old)), head: head(40, ago(old)), result: { claim: claim(ago(old)) } }).go).toBe(true);
  });
  it('a concede, an abandon and both setup forfeits', () => {
    for (const why of ['concede', 'abandon', 'noreveal', 'noancient']) {
      expect(judge({ mid: MID, meta: casual(ago(old)), result: { claim: claim(ago(old), why) } }).go, why).toBe(true);
    }
  });
  it('a void: noshow, noancient, stale, maxseq', () => {
    for (const why of ['noshow', 'noancient', 'stale', 'maxseq']) {
      expect(judge({ mid: MID, meta: casual(ago(old)), result: { void: { why, by: A, at: ago(old) } } }).go, why).toBe(true);
    }
  });
  it('a ranked match once its result is applied', () => {
    expect(judge({ mid: MID, meta: ranked(ago(old)), head: head(40, ago(old)), result: { claim: claim(ago(old)), ok: { [B]: ago(old) }, applied: applied(ago(old)) } }).go).toBe(true);
  });
  it('a ranked void (nothing to apply), and one an admin ruled a no contest', () => {
    expect(judge({ mid: MID, meta: ranked(ago(old)), result: { void: { why: 'noshow', by: A, at: ago(old) } } }).go).toBe(true);
    const ruled = { void: { why: 'stale', by: A, at: ago(old) }, ruling: { w: '', by: 'admin1', at: ago(old), log: '-Nlog' } };
    expect(judge({ mid: MID, meta: ranked(ago(old)), head: head(9, ago(old)), result: ruled }).go).toBe(true);
  });
  it('a casual dispute whose records were all reviewed', () => {
    const result = { claim: claim(ago(old)), dispute: { [B]: { seq: 40, why: 'illegal', at: ago(old) } } };
    const reviews = { [B]: { by: 'admin1', r: 'upheld', at: ago(old), log: '-Nlog' } };
    expect(judge({ mid: MID, meta: casual(ago(old)), result, reviews }).go).toBe(true);
  });
  it('a ranked dispute that is reviewed and ruled: a no contest, or a winner whose result is applied', () => {
    const dispute = { [B]: { seq: 40, why: 'illegal', at: ago(old) } };
    const reviews = { [B]: { by: 'admin1', r: 'rejected', at: ago(old), log: '-Nlog1' } };
    const standing = { claim: claim(ago(old)), dispute, ruling: { w: '', by: 'admin1', at: ago(old), log: '-Nlog2' } };
    expect(judge({ mid: MID, meta: ranked(ago(old)), result: standing, reviews }).go).toBe(true);
    const won = { ...standing, ruling: { ...standing.ruling, w: A }, applied: applied(ago(old)) };
    expect(judge({ mid: MID, meta: ranked(ago(old)), result: won, reviews }).go).toBe(true);
  });
});

describe('what never goes', () => {
  it('younger than 14 days, counted from the newest stamp in the match, not from its start', () => {
    const settled = (meta: number, end: number) => ({
      mid: MID, meta: casual(meta), head: head(40, end), result: { claim: claim(end), ok: { [B]: end } },
    });
    expect(judge(settled(ago(13), ago(13)))).toMatchObject({ go: false, old: false, hold: null });
    expect(judge(settled(ago(30), ago(13))).go).toBe(false); // ended 13 days ago
    expect(judge(settled(ago(30), NOW - KEEP + 1)).go).toBe(false); // one ms short of 14 days
    expect(judge(settled(ago(30), NOW - KEEP)).go).toBe(true);
    // A ruling or a review written lately makes the match young again.
    const ruled = { void: { why: 'stale', by: A, at: ago(30) }, ruling: { w: '', by: 'admin1', at: ago(2), log: '-Nlog' } };
    expect(judge({ mid: MID, meta: ranked(ago(31)), head: head(9, ago(30)), result: ruled }).go).toBe(false);
    const result = { claim: claim(ago(30)), dispute: { [B]: { seq: 40, why: 'digest', at: ago(30) } } };
    expect(judge({ mid: MID, meta: casual(ago(30)), result, reviews: { [B]: { by: 'admin1', r: 'engine', at: ago(1), log: '-N' } } }).go).toBe(false);
  });

  it('named by a player\'s rk/pend, whatever else it is', () => {
    const settled = { mid: MID, meta: ranked(ago(old)), result: { void: { why: 'noshow', by: A, at: ago(old) } } };
    expect(judge(settled, [MID])).toMatchObject({ go: false, old: true, hold: 'pend' });
    expect(judge(settled, ['-Nother0000000000001']).go).toBe(true);
  });

  it('still running: a ranked match with no result, a casual one less than a day old, or a claim that is not final yet', () => {
    // Ranked: its players' locks and ratings wait for it, however old it is.
    expect(judge({ mid: MID, meta: ranked(ago(old)), head: head(55, ago(old)), result: null })).toMatchObject({ go: false, hold: 'running' });
    expect(judge({ mid: MID, meta: ranked(ago(old)), result: null }).hold).toBe('running');
    expect(judge({ mid: MID, meta: ranked(ago(400)), result: {} }).hold).toBe('running');
    // Casual, younger than staleMatchMs by its meta: its players may still finish it.
    const young = NOW - LIMITS.staleMatchMs + 1;
    expect(holdOf({ mid: MID, meta: casual(young), head: head(55, young), result: null }, new Set(), NOW, LIMITS)).toBe('running');
    expect(holdOf({ mid: MID, meta: casual(young), result: {} }, new Set(), NOW, LIMITS)).toBe('running');
    // A claim the opponent hasn't confirmed and that is inside the dispute window (only an
    // impossible clock makes it old; the decision still says running).
    const fresh = { claim: claim(NOW - 1_000) };
    expect(holdOf({ mid: MID, meta: casual(ago(old)), result: fresh }, new Set(), NOW, LIMITS)).toBe('running');
  });

  it('an abandoned casual match goes: no result, older than a day by its meta and 14 days by its newest stamp', () => {
    // In play, in its handshake, or with an empty result: nobody finished it.
    expect(judge({ mid: MID, meta: casual(ago(old)), head: head(55, ago(old)), result: null })).toMatchObject({ go: true, hold: null });
    expect(judge({ mid: MID, meta: casual(ago(old)), result: null }).go).toBe(true);
    expect(judge({ mid: MID, meta: casual(ago(old)), result: {} }).go).toBe(true);
    // The day is counted from the meta, to the millisecond.
    expect(holdOf({ mid: MID, meta: casual(NOW - LIMITS.staleMatchMs), result: null }, new Set(), NOW, LIMITS)).toBeNull();
    expect(holdOf({ mid: MID, meta: casual(NOW - LIMITS.staleMatchMs + 1), result: null }, new Set(), NOW, LIMITS)).toBe('running');
    // The 14 days are counted from its last move, as for every match.
    expect(judge({ mid: MID, meta: casual(ago(old)), head: head(55, ago(13)), result: null })).toMatchObject({ go: false, old: false, hold: null });
    // Only a casual meta: a mode the rules never write stays held.
    expect(judge({ mid: MID, meta: { ...casual(ago(old)), mode: 'other' }, result: null }).hold).toBe('running');
    // Without staleMatchMs among the limits nothing is let go.
    expect(holdOf({ mid: MID, meta: casual(ago(old)), result: null }, new Set(), NOW, { disputeWindowMs: LIMITS.disputeWindowMs } as never)).toBe('running');
  });

  it('a dispute nobody reviewed: a record without a review, no record at all, or a ranked one without a ruling', () => {
    const dispute = { [B]: { seq: 40, why: 'illegal', at: ago(old) } };
    const result = { claim: claim(ago(old)), dispute };
    expect(judge({ mid: MID, meta: casual(ago(old)), result, reviews: { [B]: null } })).toMatchObject({ go: false, hold: 'unreviewed' });
    expect(judge({ mid: MID, meta: casual(ago(old)), result }).hold).toBe('unreviewed'); // reviews not read: none known
    // Both disputed, one review.
    const both = { ...result, dispute: { ...dispute, [A]: { seq: 40, why: 'digest', at: ago(old) } } };
    const one = { [B]: { by: 'admin1', r: 'upheld', at: ago(old), log: '-Nlog' }, [A]: null };
    expect(judge({ mid: MID, meta: casual(ago(old)), result: both, reviews: one }).hold).toBe('unreviewed');
    // Ranked: reviewed records are not enough without the ruling, whose update gives back both
    // rk/dz counts and the pair's rk/pz marker.
    const reviews = { [B]: { by: 'admin1', r: 'upheld', at: ago(old), log: '-Nlog' } };
    expect(judge({ mid: MID, meta: ranked(ago(old)), result, reviews }).hold).toBe('unreviewed');
    // Ranked and ruled, but a record still waits for its review.
    const ruled = { ...result, ruling: { w: '', by: 'admin1', at: ago(old), log: '-Nlog2' } };
    expect(judge({ mid: MID, meta: ranked(ago(old)), result: ruled, reviews: { [B]: null } }).hold).toBe('unreviewed');
  });

  it('a decided ranked result without its apply: final by ok, by a forfeit, by time, or ruled for a player', () => {
    const finals = [
      { claim: claim(ago(old)), ok: { [B]: ago(old) } },
      { claim: claim(ago(old), 'noancient') },
      { claim: claim(ago(old), 'concede', B) },
      { claim: claim(ago(old)) },
    ];
    for (const result of finals) {
      expect(judge({ mid: MID, meta: ranked(ago(old)), result }), JSON.stringify(result)).toMatchObject({ go: false, hold: 'unapplied' });
    }
    const dispute = { [B]: { seq: 40, why: 'illegal', at: ago(old) } };
    const ruledForA = { claim: claim(ago(old)), dispute, ruling: { w: A, by: 'admin1', at: ago(old), log: '-Nlog' } };
    const reviews = { [B]: { by: 'admin1', r: 'rejected', at: ago(old), log: '-Nlog2' } };
    expect(judge({ mid: MID, meta: ranked(ago(old)), result: ruledForA, reviews }).hold).toBe('unapplied');
    const ruledVoid = { void: { why: 'maxseq', by: A, at: ago(old) }, ruling: { w: B, by: 'admin1', at: ago(old), log: '-Nlog' } };
    expect(judge({ mid: MID, meta: ranked(ago(old)), head: head(3000, ago(old)), result: ruledVoid }).hold).toBe('unapplied');
    // The same final claim in a casual match has nothing to apply.
    expect(judge({ mid: MID, meta: casual(ago(old)), result: finals[3] }).go).toBe(true);
  });

  it('no usable meta: kept and named, whatever its age', () => {
    for (const meta of [null, {}, { a: A, b: B }, { a: A, b: '', at: ago(old) }, 'text']) {
      expect(judge({ mid: MID, meta, result: { void: { why: 'noshow', by: A, at: ago(old) } } }), JSON.stringify(meta))
        .toMatchObject({ go: false, hold: 'broken' });
    }
    expect(judge({ mid: 'not a match id', meta: casual(ago(old)), result: { void: { why: 'noshow', by: A, at: ago(old) } } }).hold).toBe('broken');
  });

  it('named by an open report about a player: held only for that, and only while the report is open', () => {
    const settled = { mid: MID, meta: casual(ago(old)), head: head(40, ago(old)), result: { claim: claim(ago(old)), ok: { [B]: ago(old) } } };
    const reported = (reports: unknown) => verdict(settled, { pend: new Set(), now: NOW, keepMs: KEEP, limits: LIMITS, reported: reportedMatches(reports) });
    const report = (more: Record<string, unknown>) => ({ by: A, k: 'player', tgt: B, why: 'cheat', at: ago(old), mid: MID, ...more });
    expect(reported({ '-Nrep1': report({}) })).toMatchObject({ go: false, old: true, hold: 'reported' });
    // Closed, about another match, of another kind (their evidence is in the report), or malformed: no hold.
    expect(reported({ '-Nrep1': report({ done: { by: 'mod1', r: 'dismissed', at: ago(1) } }) }).go).toBe(true);
    expect(reported({ '-Nrep1': report({ mid: '-Nother0000000000001' }) }).go).toBe(true);
    expect(reported({ '-Nrep1': report({ k: 'mchat', slot: 'k1', s: 1, q: 'hi' }) }).go).toBe(true);
    expect(reported({ '-Nrep1': report({ mid: 'not a match id' }), '-Nrep2': 'text', '-Nrep3': null })).toMatchObject({ go: true });
    expect(reported(null).go).toBe(true);
    // One open report among closed ones is enough.
    expect(reported({ a: report({ done: { by: 'mod1', r: 'acted', at: ago(1) } }), b: report({}) }).hold).toBe('reported');
    // An abandoned casual match is evidence too.
    const abandoned = { mid: MID, meta: casual(ago(old)), result: null };
    expect(holdOf(abandoned, new Set(), NOW, LIMITS, new Set([MID]))).toBe('reported');
    // Any other reason comes first: the count of 'reported' is what goes once the reports are closed.
    const unreviewed = { mid: MID, meta: casual(ago(old)), result: { claim: claim(ago(old)), dispute: { [B]: { seq: 40, why: 'illegal', at: ago(old) } } } };
    expect(holdOf(unreviewed, new Set(), NOW, LIMITS, new Set([MID]))).toBe('unreviewed');
    expect(holdOf(settled, new Set([MID]), NOW, LIMITS, new Set([MID]))).toBe('pend');
  });

  it('every reason a match is held is one of the summary\'s', () => {
    expect([...HOLDS].sort()).toEqual(['broken', 'pend', 'reported', 'running', 'unapplied', 'unreviewed']);
  });
});

describe('ages and sizes', () => {
  it('the newest stamp counts every part of the match that has one', () => {
    const f = {
      mid: MID,
      meta: casual(1),
      head: head(10, 2),
      result: { claim: claim(3), ok: { [B]: 4 }, dispute: { [B]: { seq: 1, why: 'parse', at: 5 } }, void: { why: 'stale', by: A, at: 6 }, applied: applied(7), ruling: { w: '', by: 'x', at: 8, log: 'l' } },
      reviews: { [B]: { by: 'x', r: 'upheld', at: 9, log: 'l' } },
      chat: { s: 3, by: B, at: 10 },
    };
    expect(lastActivity(f)).toBe(10);
    expect(lastActivity({ ...f, chat: null })).toBe(9);
    expect(lastActivity({ mid: MID, meta: null })).toBe(0);
  });

  it('the estimate grows with the moves and the chat, and counts what was read exactly', () => {
    const base = { mid: MID, meta: casual(1), result: { claim: claim(2) }, head: head(0, 2) };
    const read = jsonBytes(base.meta) + jsonBytes(base.result) + jsonBytes(base.head);
    expect(estimateBytes(base)).toBe(read + ESTIMATE.setupBytes + ESTIMATE.presenceBytes);
    const moved = { ...base, head: head(100, 2) };
    expect(estimateBytes(moved) - estimateBytes(base)).toBe(100 * ESTIMATE.actionBytes + jsonBytes(moved.head) - jsonBytes(base.head));
    expect(estimateBytes({ ...base, chat: { s: 50, by: A, at: 3 } }) - estimateBytes(base))
      .toBe(32 * ESTIMATE.chatMessageBytes + ESTIMATE.chatHeadBytes); // the ring holds 32
    expect(jsonBytes(null)).toBe(0);
    expect(jsonBytes({ t: 'é' })).toBe(10); // bytes, not characters
  });
});
