// rankedResultOf(): where a ranked result stands, for the screen (CONTRACT.md §6.12).
import { describe, expect, it } from 'vitest';
import { rankedResultOf, type RankedResultInput } from '../../../src/match/online/result';
import type { MatchResult, RankedMeta } from '../../../src/net/contract';
import { A, B, LIMITS, META, NOON, OTHER_MID, concede, won } from './world';

const of = (result: MatchResult | null, over: Partial<RankedResultInput> = {}) =>
  rankedResultOf({ meta: META, result, viewer: B, now: NOON, limits: LIMITS, ...over });

describe('rankedResultOf()', () => {
  it('casual, or no meta yet: unranked; ranked without a result: open', () => {
    expect(of(won(NOON), { meta: { ...META, mode: 'casual' } })).toEqual({ kind: 'unranked' });
    expect(of(null, { meta: null })).toEqual({ kind: 'unranked' });
    expect(of(null)).toEqual({ kind: 'open' });
  });

  it('a claim that can still be disputed: confirming until the end of its window', () => {
    expect(of(won(NOON - 500))).toEqual({ kind: 'confirming', w: A, why: 'game', until: NOON - 500 + LIMITS.disputeWindowMs });
  });

  it('final (a concede, the ok, the window): counting; "later" once this page gave up for now', () => {
    expect(of(concede(NOON - 500))).toEqual({ kind: 'counting', w: B, why: 'concede', later: false });
    expect(of({ ...won(NOON - 500), ok: { [B]: NOON - 100 } })).toMatchObject({ kind: 'counting', w: A });
    expect(of(won(NOON - LIMITS.disputeWindowMs))).toMatchObject({ kind: 'counting', w: A, why: 'game' });
    expect(of(concede(NOON - 500), { last: 'retry-later' })).toMatchObject({ kind: 'counting', later: true });
  });

  it('applied: both changes, and each seen from the viewer', () => {
    const applied = { ...concede(NOON - 500), applied: { w: B, da: -19, db: 19, by: A, at: NOON - 100 } };
    expect(of(applied)).toEqual({ kind: 'applied', w: B, why: 'concede', da: -19, db: 19, mine: 19, theirs: -19, placement: false, at: NOON - 100 });
    expect(of(applied, { viewer: A })).toMatchObject({ mine: -19, theirs: 19 });
    expect(of(applied, { viewer: 'admin1' })).toMatchObject({ mine: null, theirs: null });
    expect(of(applied, { meta: { ...META, pl: true } as RankedMeta })).toMatchObject({ placement: true });
  });

  it('disputed: waiting for review, from the first dispute; a ruling decides it', () => {
    const disputed: MatchResult = {
      ...won(NOON - 1_000),
      dispute: { [B]: { seq: 9, why: 'claim', at: NOON - 400 }, [A]: { seq: 8, why: 'digest', at: NOON - 600 } },
    };
    expect(of(disputed)).toEqual({ kind: 'review', by: [A, B].sort(), since: NOON - 600 });
    expect(of({ ...disputed, ruling: { w: '', by: 'admin1', at: NOON, log: OTHER_MID } })).toEqual({ kind: 'nocontest', why: 'ruled' });
    expect(of({ ...disputed, ruling: { w: B, by: 'admin1', at: NOON, log: OTHER_MID } })).toEqual({ kind: 'counting', w: B, why: 'ruled', later: false });
    expect(of({
      ...disputed,
      ruling: { w: B, by: 'admin1', at: NOON, log: OTHER_MID },
      applied: { w: B, da: -19, db: 19, by: 'admin1', at: NOON },
    })).toMatchObject({ kind: 'applied', why: 'ruled', mine: 19 });
  });

  it('a void: a no contest that changes nothing', () => {
    expect(of({ void: { why: 'noshow', by: A, at: NOON } })).toEqual({ kind: 'nocontest', why: 'noshow' });
  });
});
