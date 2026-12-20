// Keeps docs/multiplayer/CONTRACT.md and src/net/contract.ts in step: the
// doc's machine-readable constants, vocabulary and path tables must equal the
// code's exports.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import * as C from '../../src/net/contract';

const DOC = readFileSync(fileURLToPath(new URL('../../../docs/multiplayer/CONTRACT.md', import.meta.url)), 'utf8');
const MID = '-NtestMatch000000001';
const SAMPLE: Record<string, unknown> = { uid: 'p1', mid: MID, n: 7 };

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

describe('CONTRACT.md stays in step with contract.ts', () => {
  it('constants table: names, values and test values', () => {
    const fixed = {
      ACTION_MAX_IDS: C.ACTION_MAX_IDS,
      EVOLVE_MAX_WP: C.EVOLVE_MAX_WP,
      DISPUTE_WHY_MAX_LEN: C.DISPUTE_WHY_MAX_LEN,
      ACTION_KEY_MAX_SEQ: C.ACTION_KEY_MAX_SEQ,
      LOBBY_QUERY_MAX: C.LOBBY_QUERY_MAX,
      QUEUE_QUERY_MAX: C.QUEUE_QUERY_MAX,
    };
    const expected = { PROTOCOL_VERSION: C.PROTOCOL_VERSION, ...C.LIMITS, ...fixed };
    const expectedTest = { PROTOCOL_VERSION: C.PROTOCOL_VERSION, ...C.TEST_LIMITS, ...fixed };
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
    expect(doc).toEqual(expected);
    expect(docTest).toEqual(expectedTest);
  });

  it('constants table: every limit names its /config path', () => {
    for (const [name, , , , configPath] of tableRows('contract-constants')) {
      const key = unquote(name);
      if (key in C.LIMITS) expect(configPath, key).toBe(`\`config/limits/${key}\``);
    }
  });

  it('vocabulary table', () => {
    const expected: Record<string, readonly string[]> = {
      ACTION_TYPES: C.ACTION_TYPES,
      ANCIENT_IDS: C.ANCIENT_IDS,
      MATCH_MODES: C.MATCH_MODES,
      PRESENCE_STATUSES: C.PRESENCE_STATUSES,
      CLAIM_WHYS: C.CLAIM_WHYS,
      FORFEIT_WHYS: C.FORFEIT_WHYS,
      VOID_WHYS: C.VOID_WHYS,
      DISPUTE_WHYS: C.DISPUTE_WHYS,
      END_REASONS: C.END_REASONS,
    };
    const doc: Record<string, string[]> = {};
    for (const [name, values] of tableRows('contract-vocab')) doc[unquote(name)] = listOf(values);
    expect(doc).toEqual(Object.fromEntries(Object.entries(expected).map(([k, v]) => [k, [...v]])));
  });

  it('path table: every builder gives the documented path, and every builder is listed', () => {
    const exports = C as unknown as Record<string, unknown>;
    const listed: string[] = [];
    for (const [pathCell, builderCell] of tableRows('contract-paths')) {
      const m = /^`([A-Za-z]+)\(([^)]*)\)`$/.exec(builderCell);
      expect(m, `builder cell ${builderCell}`).not.toBeNull();
      const [, name, argList] = m as RegExpExecArray;
      const fn = exports[name];
      expect(typeof fn, name).toBe('function');
      const args = argList
        .split(',')
        .map((a) => a.trim())
        .filter(Boolean)
        .map((a) => {
          expect(a in SAMPLE, `${name}: unknown argument ${a}`).toBe(true);
          return SAMPLE[a];
        });
      const want = unquote(pathCell)
        .replace('{uid}', 'p1')
        .replace('{mid}', MID)
        .replace('{key}', C.actionKey(7));
      expect((fn as (...a: unknown[]) => string)(...args), name).toBe(want);
      listed.push(name);
    }
    const builders = Object.keys(exports).filter((k) => k.endsWith('Path') && typeof exports[k] === 'function');
    expect([...listed].sort()).toEqual(builders.sort());
  });

  it('mentions every exported update builder and helper', () => {
    for (const name of ['pairUpdate', 'pickUpdate', 'startUpdate', 'moveUpdate', 'matchOutcome', 'actionEntries', 'actionKey', 'parseActionKey', 'onlineGameConfig', 'claimWhyFor']) {
      expect(DOC, name).toContain(`\`${name}`);
    }
  });
});
