// Claim finality on a fake clock (CONTRACT.md §4.9 FINAL, §6.7), and the
// client storage of §9 (secret, debug logs and their retention).
import { describe, expect, it } from 'vitest';
import {
  DEBUG_LOGS_KEPT, DEBUG_STORAGE_PREFIX, SECRET_STORAGE_PREFIX, TEST_LIMITS,
  type MatchPresenceValue, type MatchResult, type ResultClaim,
} from '../../../src/net/contract';
import {
  buildDebugLog, disputeSeq, hasResult, isForfeit, nextFinalityAt, outcomeAt,
} from '../../../src/match/online/result';
import {
  forgetSecret, loadSecret, memoryStore, pruneDebugLogs, saveDebugLog, saveSecret, type KeyValueStore,
} from '../../../src/match/online/storage';
import { A, B, META, MID } from './fixtures';

const L = TEST_LIMITS;
const T = 2_000_000;
const claim = (over: Partial<ResultClaim> = {}): ResultClaim => ({ w: A, why: 'game', by: A, at: T, seq: 40, h: 'abc', ...over });
const on = (at: number): MatchPresenceValue => ({ on: true, at });
const off = (at: number): MatchPresenceValue => ({ on: false, at });

/** A fake server clock that the test moves by hand. */
function fakeClock(start: number) {
  let now = start;
  return { now: () => now, advance: (ms: number) => void (now += ms), set: (t: number) => void (now = t) };
}

describe('finality with a fake clock', () => {
  it('a claim with the opponent online turns final confirmMs after both the claim and their last presence write', () => {
    const clock = fakeClock(T + 10);
    const result: MatchResult = { claim: claim() };
    const presence = { [B]: on(T - 5_000) };
    expect(outcomeAt(META, result, presence, clock.now(), L)).toMatchObject({ kind: 'claimed', w: A });
    const at = nextFinalityAt(META, result, presence, clock.now(), L);
    expect(at).toBe(T + L.confirmMs);
    clock.set(at! - 1);
    expect(outcomeAt(META, result, presence, clock.now(), L).kind).toBe('claimed');
    clock.set(at!);
    expect(outcomeAt(META, result, presence, clock.now(), L)).toEqual({ kind: 'final', w: A, why: 'game' });
    expect(nextFinalityAt(META, result, presence, clock.now(), L)).toBeNull();
  });

  it('rewriting on: true restarts the confirm window', () => {
    const result: MatchResult = { claim: claim() };
    const presence = { [B]: on(T + 1_500) };
    expect(nextFinalityAt(META, result, presence, T + 1_600, L)).toBe(T + 1_500 + L.confirmMs);
    expect(outcomeAt(META, result, presence, T + L.confirmMs, L).kind).toBe('claimed');
    expect(outcomeAt(META, result, presence, T + 1_500 + L.confirmMs, L).kind).toBe('final');
  });

  it('an absent opponent makes it final abandonMs after they went off', () => {
    const clock = fakeClock(T);
    const result: MatchResult = { claim: claim() };
    const presence = { [B]: off(T - 1_000) };
    const at = nextFinalityAt(META, result, presence, clock.now(), L);
    expect(at).toBe(T - 1_000 + L.abandonMs);
    clock.set(at! - 1);
    expect(outcomeAt(META, result, presence, clock.now(), L).kind).toBe('claimed');
    clock.advance(1);
    expect(outcomeAt(META, result, presence, clock.now(), L).kind).toBe('final');
  });

  it('only the claimer\'s opponent\'s presence counts, and a missing row never finalises by time', () => {
    const result: MatchResult = { claim: claim() };
    expect(nextFinalityAt(META, result, { [A]: on(T - 99_999) }, T, L)).toBeNull();
    expect(outcomeAt(META, result, { [A]: on(T - 99_999) }, T + 99_999, L).kind).toBe('claimed');
    expect(nextFinalityAt(META, result, null, T, L)).toBeNull();
  });

  it('the opponent\'s ok makes it final at once; forfeits are final when written', () => {
    expect(outcomeAt(META, { claim: claim(), ok: { [B]: T + 1 } }, null, T + 1, L)).toEqual({ kind: 'final', w: A, why: 'game' });
    // ok from the claimer itself means nothing
    expect(outcomeAt(META, { claim: claim(), ok: { [A]: T + 1 } }, null, T + 1, L).kind).toBe('claimed');
    for (const why of ['abandon', 'noreveal'] as const) {
      expect(isForfeit(why)).toBe(true);
      expect(outcomeAt(META, { claim: claim({ why, seq: undefined, h: undefined }) }, null, T, L).kind).toBe('final');
      expect(nextFinalityAt(META, { claim: claim({ why }) }, null, T, L)).toBeNull();
    }
    expect(isForfeit('game')).toBe(false);
  });

  it('a dispute or a void is no contest, whatever the claim', () => {
    expect(outcomeAt(META, { claim: claim(), ok: { [B]: T }, dispute: { [B]: { seq: 3, why: 'digest', at: T } } }, null, T, L))
      .toEqual({ kind: 'nocontest', why: 'dispute' });
    expect(outcomeAt(META, { void: { why: 'noshow', by: A, at: T } }, null, T, L)).toEqual({ kind: 'nocontest', why: 'noshow' });
    expect(nextFinalityAt(META, { claim: claim(), dispute: { [B]: { seq: 3, why: 'digest', at: T } } }, { [B]: on(T) }, T, L)).toBeNull();
  });

  it('hasResult: a claim, a void or a dispute freezes the log; ok alone does not exist without a claim', () => {
    expect(hasResult(null)).toBe(false);
    expect(hasResult({})).toBe(false);
    expect(hasResult({ dispute: {} })).toBe(false);
    expect(hasResult({ claim: claim() })).toBe(true);
    expect(hasResult({ void: { why: 'stale', by: A, at: T } })).toBe(true);
    expect(hasResult({ dispute: { [A]: { seq: 0, why: 'start', at: T } } })).toBe(true);
    expect(outcomeAt(null, { claim: claim() }, null, T, L)).toEqual({ kind: 'open' });
  });

  it('disputeSeq clamps into the rule\'s integer range 0 … maxSeq', () => {
    expect(disputeSeq(5, L)).toBe(5);
    expect(disputeSeq(-3, L)).toBe(0);
    expect(disputeSeq(L.maxSeq + 10, L)).toBe(L.maxSeq);
    expect(disputeSeq(2.7, L)).toBe(2);
    expect(disputeSeq(Number.NaN, L)).toBe(0);
  });
});

describe('client storage (§9)', () => {
  const SECRET = 'ab'.repeat(32);

  it('keeps the secret under SECRET_STORAGE_PREFIX + mid until the result', () => {
    const store = memoryStore();
    expect(saveSecret(store, MID, SECRET)).toBe(true);
    expect(store.data.get(SECRET_STORAGE_PREFIX + MID)).toBe(SECRET);
    expect(loadSecret(store, MID)).toBe(SECRET);
    forgetSecret(store, MID);
    expect(loadSecret(store, MID)).toBeNull();
  });

  it('ignores malformed secrets and survives a broken store', () => {
    const store = memoryStore({ [SECRET_STORAGE_PREFIX + MID]: 'not hex' });
    expect(loadSecret(store, MID)).toBeNull();
    const broken: KeyValueStore = {
      getItem: () => { throw new Error('denied'); },
      setItem: () => { throw new Error('quota'); },
      removeItem: () => { throw new Error('denied'); },
      keys: () => { throw new Error('denied'); },
    };
    expect(saveSecret(broken, MID, SECRET)).toBe(false);
    expect(loadSecret(broken, MID)).toBeNull();
    expect(() => forgetSecret(broken, MID)).not.toThrow();
    expect(saveDebugLog(broken, MID, { savedAt: 1 })).toBe(false);
    expect(saveSecret(null, MID, SECRET)).toBe(false);
  });

  it('saves debug logs and keeps only the newest DEBUG_LOGS_KEPT', () => {
    const store = memoryStore({ 'other.key': 'kept' });
    for (let i = 0; i < DEBUG_LOGS_KEPT + 3; i++) {
      const mid = `-Mdebug${String(i).padStart(13, '0')}`;
      // saved out of order: the newest are the highest savedAt, not the last written
      const savedAt = 1_000 + ((i * 7) % (DEBUG_LOGS_KEPT + 3));
      expect(saveDebugLog(store, mid, { savedAt })).toBe(true);
    }
    const kept = store.keys().filter((k) => k.startsWith(DEBUG_STORAGE_PREFIX));
    expect(kept).toHaveLength(DEBUG_LOGS_KEPT);
    const times = kept.map((k) => (JSON.parse(store.getItem(k)!) as { savedAt: number }).savedAt).sort((x, y) => x - y);
    expect(times).toEqual([1_003, 1_004, 1_005, 1_006, 1_007]);
    expect(store.getItem('other.key')).toBe('kept');
  });

  it('treats unreadable debug logs as the oldest', () => {
    const store = memoryStore({ [`${DEBUG_STORAGE_PREFIX}junk`]: '{nope' });
    for (let i = 0; i < DEBUG_LOGS_KEPT; i++) saveDebugLog(store, `-Mdebug${String(i).padStart(13, '0')}`, { savedAt: i });
    pruneDebugLogs(store);
    expect(store.getItem(`${DEBUG_STORAGE_PREFIX}junk`)).toBeNull();
    expect(store.keys().filter((k) => k.startsWith(DEBUG_STORAGE_PREFIX))).toHaveLength(DEBUG_LOGS_KEPT);
  });

  it('buildDebugLog carries the §9 fields', () => {
    const log = buildDebugLog({
      mid: MID, me: A, savedAt: 5, why: 'digest', seq: 3, meta: { ...META, mode: 'casual', v: 1 }, setup: {}, head: null,
      actions: {}, presence: null, result: null, digests: ['x'], userAgent: 'test',
    });
    expect(Object.keys(log).sort()).toEqual(
      ['actions', 'digests', 'head', 'me', 'meta', 'mid', 'presence', 'result', 'savedAt', 'seq', 'setup', 'userAgent', 'v', 'why'].sort(),
    );
    expect(log.v).toBe(1);
  });
});
