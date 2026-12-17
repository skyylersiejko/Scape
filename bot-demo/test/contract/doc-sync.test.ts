// Keeps docs/multiplayer/CONTRACT.md and src/net/contract.ts in step: the
// doc's machine-readable tables must equal the code's exports. What must be
// listed is read from the exports, so nothing can be added to contract.ts
// without documenting it.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import * as C from '../../src/net/contract';

const DOC = readFileSync(fileURLToPath(new URL('../../../docs/multiplayer/CONTRACT.md', import.meta.url)), 'utf8');
const EXPORTS = C as unknown as Record<string, unknown>;
const MID = '-NtestMatch000000001';
/** The arguments the path table may name, and the values its placeholders stand for. */
const SAMPLE: Record<string, unknown> = {
  uid: 'p1', mid: MID, n: 7, x: 'p1', y: 'p2', key: 'wlllow', ekey: 'ann@gmail,com', season: 'S1', flag: 'ranked',
};

/** The rows of the markdown table between <!-- name:begin --> and <!-- name:end -->. */
function tableRows(name: string): string[][] {
  const begin = DOC.indexOf(`<!-- ${name}:begin -->`);
  const end = DOC.indexOf(`<!-- ${name}:end -->`);
  expect(begin, `${name}:begin marker`).toBeGreaterThanOrEqual(0);
  expect(end, `${name}:end marker`).toBeGreaterThan(begin);
  const lines = DOC.slice(begin, end)
    .split('\n')
    .filter((l) => l.startsWith('|'));
  expect(lines.length, `${name} table`).toBeGreaterThan(2);
  return lines.slice(2).map((l) => l.split('|').slice(1, -1).map((c) => c.trim()));
}

const unquote = (cell: string): string => cell.replace(/^`|`$/g, '');
const listOf = (cell: string): string[] => cell.split(',').map((v) => unquote(v.trim()));
const exported = <T>(is: (v: unknown) => v is T): Record<string, T> =>
  Object.fromEntries(Object.entries(EXPORTS).filter((e): e is [string, T] => is(e[1])));
const isWordList = (v: unknown): v is readonly string[] => Array.isArray(v) && v.every((w) => typeof w === 'string');

describe('CONTRACT.md stays in step with contract.ts', () => {
  it('constants table: every limit and every exported number, with its value and test value', () => {
    const fixed = exported((v): v is number => typeof v === 'number');
    const doc: Record<string, number> = {};
    const docTest: Record<string, number> = {};
    for (const [name, value, testValue] of tableRows('contract-constants')) {
      const key = unquote(name);
      expect(key in doc, `duplicate row ${key}`).toBe(false);
      expect(value, key).toMatch(/^[0-9]+$/);
      expect(testValue, key).toMatch(/^[0-9]+$/);
      doc[key] = Number(value);
      docTest[key] = Number(testValue);
    }
    expect(doc).toEqual({ ...C.LIMITS, ...fixed });
    expect(docTest).toEqual({ ...C.TEST_LIMITS, ...fixed });
  });

  it('vocabulary table: every exported list of words', () => {
    const doc: Record<string, string[]> = {};
    for (const [name, values] of tableRows('contract-vocab')) doc[unquote(name)] = listOf(values);
    expect(doc).toEqual(exported(isWordList));
  });

  it('path table: every builder gives the documented path, and every builder is listed', () => {
    const listed: string[] = [];
    for (const [pathCell, builderCell] of tableRows('contract-paths')) {
      const m = /^`([A-Za-z]+)\(([^)]*)\)`$/.exec(builderCell);
      expect(m, `builder cell ${builderCell}`).not.toBeNull();
      const [, name, argList] = m as RegExpExecArray;
      const fn = EXPORTS[name];
      expect(typeof fn, name).toBe('function');
      const args = argList.split(',').map((a) => a.trim()).filter(Boolean);
      for (const a of args) expect(a in SAMPLE, `${name}: unknown argument ${a}`).toBe(true);
      // A placeholder is the argument of that name. Only actions/{key} is made from another one, n.
      const want = unquote(pathCell).replace(/\{(\w+)\}/g, (_, p: string) => (args.includes(p) ? String(SAMPLE[p]) : p === 'key' ? C.actionKey(7) : `{${p}}`));
      expect((fn as (...a: unknown[]) => string)(...args.map((a) => SAMPLE[a])), name).toBe(want);
      listed.push(name);
    }
    const builders = Object.keys(EXPORTS).filter((k) => k.endsWith('Path') && typeof EXPORTS[k] === 'function');
    expect([...listed].sort()).toEqual(builders.sort());
  });

  it('every documented path starts with a top-level name', () => {
    for (const [pathCell] of tableRows('contract-paths')) {
      expect(C.TOP_LEVEL_NAMES, pathCell).toContain(unquote(pathCell).split('/')[0]);
    }
  });

  it('mentions every exported update builder and helper', () => {
    for (const name of ['pairUpdate', 'pickUpdate', 'startUpdate', 'moveUpdate', 'matchOutcome', 'actionEntries', 'actionKey', 'parseActionKey', 'onlineGameConfig', 'claimWhyFor']) {
      expect(DOC, name).toContain(`\`${name}`);
    }
  });
});
