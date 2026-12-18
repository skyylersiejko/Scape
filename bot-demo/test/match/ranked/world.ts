// The ranked unit tests' match (not a test file): CONTRACT.md §6.12's worked example. Alice
// (a) is rated 1250 after 14 games, 2 wins in a row, 4 games today, best 1262; Bob (b) 1180
// after 30, his last game lost. sa = 13, sb = 19.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { TEST_LIMITS, utcDay, type MatchResult, type RankedMeta, type RatingRow } from '../../../src/net/contract';
import type { FakeDatabase } from './fake-db';

export const A = 'aliceRanked1';
export const B = 'bobRanked2';
export const MID = '-NrankedResult000001';
export const OTHER_MID = '-NrankedResult000002';
/** Noon UTC, so that a test that crosses midnight says so. */
export const NOON = Date.UTC(2026, 11, 17, 12, 0, 0);
export const DAY = utcDay(NOON);
export const LIMITS = TEST_LIMITS;

/** tools/config/config.test.json (from bot-demo/, where vitest runs: a happy-dom test has no file URL of its own). */
export const CONFIG = JSON.parse(readFileSync(join(process.cwd(), 'tools/config/config.test.json'), 'utf8'));

export const META: RankedMeta = {
  a: A, b: B, mode: 'ranked', v: 2, at: NOON - 60_000, ra: 1250, rb: 1180, ga: 14, gb: 30, qa: 'r19', qb: 'r13', sa: 13, sb: 19, pl: false,
};

export const ALICE: RatingRow = { r: 1250, g: 14, w: 9, l: 5, st: 2, bs: 4, best: 1262, dd: DAY, dn: 4, at: 1 };
export const BOB: RatingRow = { r: 1180, g: 30, w: 14, l: 16, st: -1, bs: 3, best: 1240, dd: DAY - 3, dn: 2, at: 1 };

/** Alice concedes at `at`: Bob wins, final at once. */
export const concede = (at: number): MatchResult => ({ claim: { w: B, why: 'concede', by: A, at, seq: 9, h: 'abc' } });
/** Alice ends the game and claims it at `at`: final with Bob's ok or after disputeWindowMs. */
export const won = (at: number, by = A): MatchResult => ({ claim: { w: by, why: 'game', by, at, seq: 9, h: 'abc' } });

/** The match as pairing leaves it, plus `result`; both locks name it. */
export function seed(db: FakeDatabase, result: MatchResult | null, over: { meta?: Partial<RankedMeta> } = {}): void {
  db.write('config', CONFIG);
  db.write(`matches/${MID}/meta`, { ...META, ...over.meta });
  if (result) db.write(`matches/${MID}/result`, result);
  db.write(`ratings/${A}`, ALICE);
  db.write(`ratings/${B}`, BOB);
  db.write(`profiles/${A}`, { n: 'Alice', k: 'alice', at: 1 });
  db.write(`profiles/${B}`, { n: 'Bob', k: 'bob', at: 1 });
  db.write(`rk/pend/${A}`, MID);
  db.write(`rk/pend/${B}`, MID);
  db.write(`active/${A}`, MID);
  db.write(`active/${B}`, MID);
}

/** The paths of an update. */
export const paths = (values: Record<string, unknown>) => Object.keys(values).sort();
