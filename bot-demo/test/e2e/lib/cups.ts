// The Saturday Cup in the browser suites: cups around the moment of the run, whatever day that is, and
// the table of one that was played. Not a test file.
import { cupRowPath, cupTopPath, type CupRow, type CupTimes } from '../../../src/net/contract.ts';

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;

/** A cup that begins at `from`, with the calendar's times; its key is its UTC day. */
export function cupFrom(from: number): { readonly k: string; readonly times: CupTimes } {
  return { k: new Date(from).toISOString().slice(0, 10), times: { from, to: from + 3 * HOUR, end: from + 4 * HOUR } };
}

/** Twelve players, the best first: name, games won and lost, points. */
const PLAYED: ReadonlyArray<readonly [string, number, number, number]> = [
  ['Thistle', 8, 1, 31], ['Moss', 8, 0, 30], ['Juniper', 6, 2, 21], ['Tansy', 5, 3, 18], ['A_very_long_name1', 4, 1, 14], ['Bracken', 3, 3, 12],
  ['Sorrel', 2, 2, 8], ['Al', 2, 1, 7], ['Birch', 1, 1, 4], ['Ivy', 1, 0, 3], ['Heath', 0, 2, 2], ['Larch', 0, 1, 1],
];

/** The rows of cup `k` and its first place: the players above, and `more` by player id. For the test's owner connection. */
export function cupTable(k: string, at: number, more: Readonly<Record<string, CupRow>> = {}): Record<string, unknown> {
  const rows = { ...Object.fromEntries(PLAYED.map(([n, w, l, p], i) => [`sample${i}`, { n, p, w, l, g: 20 + w + l, at: at + i }])), ...more };
  const [u, { n, p }] = Object.entries(rows).reduce((best, next) => (next[1].p > best[1].p ? next : best));
  return { ...Object.fromEntries(Object.entries(rows).map(([uid, row]) => [cupRowPath(k, uid), row])), [cupTopPath(k)]: { u, n, p } };
}
