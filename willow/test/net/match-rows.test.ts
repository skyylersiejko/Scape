import { describe, expect, it } from 'vitest';
import { PROTOCOL_VERSION } from '../../src/net/contract';
import { fromServer, headOf, metaOf } from '../../src/net/matchRows';
import { fakeDatabase } from '../match/ranked/fake-db';

const MID = '-NabcdefghijklmnopqZ';
const casual = { a: 'alice01', b: 'bob0001', mode: 'casual', v: PROTOCOL_VERSION, at: 1_000 };
const ranked = { ...casual, mode: 'ranked', qa: 'r16', qb: 'r16', sa: 13, sb: 19, ra: 1250, rb: 1180, ga: 14, gb: 30, pl: false };
const head = { seq: 3, by: 'alice01', at: 5_000, toAct: 'bob0001', h: '0123456789abcdef', na: 2, nb: 1, ws: 4_000, pw: 3_000, ta: 900, tb: 0 };

/** The row without `key`, and the row with something else there. */
const spoilt = (row: object, key: string): unknown[] => [
  Object.fromEntries(Object.entries(row).filter(([k]) => k !== key)),
  { ...row, [key]: { no: 1 } },
];

describe('metaOf', () => {
  it('takes a casual match and a ranked one as they are', () => {
    expect(metaOf(casual)).toBe(casual);
    expect(metaOf(ranked)).toBe(ranked);
  });

  it('takes nothing else', () => {
    expect([null, undefined, 'x', 7, [], {}].map(metaOf)).toEqual([null, null, null, null, null, null]);
    for (const key of ['a', 'b', 'mode', 'at']) expect(spoilt(casual, key).map(metaOf), key).toEqual([null, null]);
    for (const key of ['sa', 'sb', 'ra', 'rb', 'ga', 'gb', 'pl']) expect(spoilt(ranked, key).map(metaOf), key).toEqual([null, null]);
    expect(metaOf({ ...casual, b: casual.a }), 'one player twice').toBeNull();
    expect(metaOf({ ...casual, mode: 'cup' }), 'a mode that this page does not know').toBeNull();
  });
});

describe('headOf', () => {
  it('takes a whole head, also one that nobody has to act on', () => {
    expect(headOf(head)).toBe(head);
    expect(headOf({ ...head, toAct: '' })).toEqual({ ...head, toAct: '' });
  });

  it('takes nothing else', () => {
    expect([null, undefined, 3, [], {}].map(headOf)).toEqual([null, null, null, null, null]);
    for (const key of Object.keys(head)) expect(spoilt(head, key).map(headOf), key).toEqual([null, null]);
  });
});

it('asks the server for one child of a match, and answers null where there is none', async () => {
  const server = fakeDatabase();
  const reads: string[] = [];
  server.onRead = (path) => void reads.push(path);
  server.write(`matches/${MID}`, { meta: casual, head });
  const client = server.client('alice01');
  expect(await fromServer(client, MID, 'head')).toEqual(head);
  expect(await fromServer(client, MID, 'result')).toBeNull();
  expect(reads, 'only that child is read').toEqual([`matches/${MID}/head`, `matches/${MID}/result`]);
});
