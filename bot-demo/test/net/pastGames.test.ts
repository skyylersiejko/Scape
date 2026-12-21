// pastGames.ts, the player's last games of every kind: the row of a match once its result is settled,
// as the rules take it (their side: test/rules/past.test.ts), the ring on the fake database of
// chat-fakes.ts, and what the lists make of the rows.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WillowGame } from '../../src/net/achievementRecord';
import { LIMITS, PAST_RING, type MatchMeta, type MatchResult, type PastRow } from '../../src/net/contract';
import { lastGames, pastEntryOf, pastRowsOf, pastStats, readChange, writePast, type PastEntry, type PlayedMatch } from '../../src/net/pastGames';
import { FakeServer, guest, settle } from './chat-fakes';

const NOON = Date.UTC(2026, 11, 20, 12);
const MID = '-Nmatch0000000000001';
const META: MatchMeta = { a: 'ann', b: 'bob', mode: 'casual', v: 1, at: NOON - 600_000 };
const MATCH: PlayedMatch = {
  mid: MID, me: 'ann', meta: META, turns: 14,
  setup: { anc: { ann: { d: 'misty_isle', at: 1 }, bob: { d: 'nest_of_swarm', at: 1 } } },
  opponentName: 'Bob_1',
};
const CUP = { k: '2026-12-19', from: NOON - 3_600_000, to: NOON + 3_600_000, end: NOON + 7_200_000 };
const claim = (w: string, why = 'game', by = w, at = NOON - 60_000) => ({ w, why, by, at, seq: 9, h: 'x' }) as NonNullable<MatchResult['claim']>;
const entry = (result: MatchResult | null, now = NOON, match: PlayedMatch = MATCH, d: number | null = null) =>
  pastEntryOf(match, result, now, [CUP], LIMITS, d);
const WON: PastEntry = { m: MID, k: 'casual', o: 'bob', n: 'Bob_1', r: 'won', a: 'misty_isle', b: 'nest_of_swarm', t: 14, l: 540 };

describe('the row of a match', () => {
  it('waits for a claim nobody can dispute any more', () => {
    expect(entry(null)).toBeNull();
    const claimed = { claim: claim('ann') };
    expect(entry(claimed)).toBeNull();
    expect(entry(claimed, NOON - 60_000 + LIMITS.disputeWindowMs)).toEqual(WON);
    expect(entry({ ...claimed, ok: { bob: NOON } })).toEqual(WON);
    expect(entry({ claim: claim('ann', 'concede', 'bob') })).toEqual(WON); // final at once
    expect(entry({ claim: claim('bob'), ok: { ann: NOON } })).toEqual({ ...WON, r: 'lost' });
  });

  it('a void and a dispute are no contest; a ruling and the apply name the winner', () => {
    expect(entry({ void: { why: 'noshow', by: 'ann', at: NOON - 599_000 } })).toEqual({ ...WON, r: 'none', l: 1 });
    expect(entry({ claim: claim('ann'), dispute: { bob: { seq: 3, why: 'digest', at: NOON } } })).toEqual({ ...WON, r: 'none' });
    const ranked = { ...MATCH, meta: { ...META, mode: 'ranked' as const, at: NOON - 7_200_000 } };
    const disputed = { claim: claim('ann'), dispute: { bob: { seq: 3, why: 'digest' as const, at: NOON } } };
    expect(entry({ ...disputed, ruling: { w: 'bob', by: 'adm', at: NOON, log: 'l' } }, NOON, ranked)).toMatchObject({ k: 'ranked', r: 'lost' });
    expect(entry({ ...disputed, ruling: { w: '', by: 'adm', at: NOON, log: 'l' } }, NOON, ranked)).toMatchObject({ r: 'none' });
    const applied = { claim: claim('ann'), applied: { w: 'ann', da: 16, db: -16, by: 'bob', at: NOON } };
    expect(entry(applied, NOON, ranked, 15)).toEqual({ ...WON, k: 'ranked', l: 7140, d: 15 });
  });

  it('a ranked game paired in a cup\'s hours is the cup\'s; a quick one never', () => {
    const ok = { claim: claim('ann'), ok: { bob: NOON } };
    expect(entry(ok, NOON, { ...MATCH, meta: { ...META, mode: 'ranked' } })).toMatchObject({ k: 'ranked', c: CUP.k });
    expect(entry(ok)).not.toHaveProperty('c');
    expect(entry(ok, NOON, { ...MATCH, meta: { ...META, mode: 'ranked', at: CUP.to } })).not.toHaveProperty('c');
  });

  it('none for a match the player did not play, or one that ended before both Ancients were picked', () => {
    const ok = { claim: claim('ann'), ok: { bob: NOON } };
    expect(entry(ok, NOON, { ...MATCH, me: 'cat' })).toBeNull();
    expect(entry(ok, NOON, { ...MATCH, setup: { anc: { ann: { d: 'misty_isle', at: 1 } } } })).toBeNull();
    expect(entry(ok, NOON, { ...MATCH, opponentName: 'not a name' })).not.toHaveProperty('n');
    expect(entry(ok, NOON, { ...MATCH, opponentName: 'Guest-12', turns: 3.5 })).toMatchObject({ n: 'Guest-12', t: 3 });
  });
});

describe('the ring', () => {
  let server: FakeServer;
  beforeEach(() => {
    vi.useFakeTimers({ now: NOON });
    server = new FakeServer();
  });
  afterEach(() => vi.useRealTimers());

  it('takes each match once, as the next number, and the newest PAST_RING stay', async () => {
    const page = guest(server, 'ann');
    const write = async (m: string) => {
      const done = writePast(page.ctx, { ...WON, m });
      await settle();
      return done;
    };
    expect(await write(MID)).toBe(true);
    expect(server.value('past/ann/k1')).toEqual({ ...WON, s: 1, at: expect.any(Number) });
    expect(await write(MID)).toBe(false);
    for (let n = 2; n <= PAST_RING + 1; n += 1) expect(await write(`-Nmatch00000000000${String(n).padStart(2, '0')}`)).toBe(true);
    const rows = pastRowsOf(server.value('past/ann'));
    expect([rows.length, rows[0]!.s, rows.at(-1)!.s, server.value('past/ann/k1/s')]).toEqual([PAST_RING, PAST_RING + 1, 2, PAST_RING + 1]);
  });

  it('reads the rating change that the apply wrote', async () => {
    const page = guest(server, 'ann');
    server.put({ [`history/ann/${MID}`]: { o: 'bob', n: 'Bob_1', w: true, d: -11, r: 1189, why: 'game', at: 1 } });
    const [found, none] = [readChange(page.ctx, MID), readChange(page.ctx, '-Nmatch0000000000002')];
    await settle();
    expect([await found, await none]).toEqual([-11, null]);
  });
});

describe('the lists', () => {
  const row = (s: number, more: Partial<PastRow> = {}): PastRow => ({ ...WON, m: `-Nmatch00000000000${String(s).padStart(2, '0')}`, s, at: NOON - 1_000_000 + s, ...more });
  const willow = (at: number, r: WillowGame['r'] = 'won'): WillowGame => ({ r, a: 'misty_isle', t: 9, l: 300, at });

  it('keeps the rows that can be shown, newest first, and of each what it knows', () => {
    const { n: _n, a: _a, ...unnamed } = row(5);
    expect(pastRowsOf({ k1: row(1), k3: row(3, { c: '2026-12-19', d: 7, k: 'ranked' }), k2: { ...row(2), r: 'drawn' }, k4: 'x', k5: { ...row(5), n: 'a b', a: 'dragon' as never } }))
      .toEqual([unnamed, row(3, { c: '2026-12-19', d: 7, k: 'ranked' }), row(1)]);
    expect(pastRowsOf(null)).toEqual([]);
  });

  it('mixes online games and Willow\'s by their time, and names the kinds', () => {
    const games = lastGames([row(1), row(2, { k: 'ranked', d: 14 }), row(3, { k: 'ranked', c: '2026-12-19' })], [willow(NOON - 1_000_000 + 2.5), willow(NOON)]);
    expect(games.map(({ kind, opponent, change }) => [kind, opponent, change])).toEqual([
      ['willow', 'Willow', null], ['cup', 'Bob_1', null], ['willow', 'Willow', null], ['ranked', 'Bob_1', 14], ['quick', 'Bob_1', null],
    ]);
    const many = lastGames(Array.from({ length: 15 }, (_, i) => row(i + 1)), Array.from({ length: 15 }, (_, i) => willow(NOON + i)));
    expect([many.length, many[0]!.kind, many.at(-1)!.at]).toEqual([PAST_RING, 'willow', NOON - 1_000_000 + 11]);
  });

  it('counts games, wins, their share and the streak, past no contests', () => {
    const games = lastGames([row(1, { r: 'lost' }), row(2), row(3, { r: 'none' }), row(4)], [willow(NOON - 1_000_000 + 5)]);
    expect(pastStats(games)).toEqual({ games: 5, wins: 3, share: 0.6, streak: { result: 'won', n: 3 } });
    expect(pastStats([])).toEqual({ games: 0, wins: 0, share: null, streak: null });
    expect(pastStats(lastGames([row(1, { r: 'none' })], [])).streak).toBeNull();
  });
});
