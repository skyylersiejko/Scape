// Keeps docs/multiplayer/CONTRACT.md in step with src/net/contract.ts, src/game/clock.ts
// and tools/config: the doc's machine-readable tables must equal the code. What
// must be listed is read from the code, so nothing can be added to contract.ts
// or to /config without documenting it.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ADDED } from '../../src/game/clock';
import * as C from '../../src/net/contract';
import { SKIN_COLORS, SKIN_EMBLEMS, SKIN_PATTERNS } from '../../src/ui/skin';
import { productionConfig, testConfig } from '../../tools/config/lib/config.mjs';

const DOC = readFileSync(fileURLToPath(new URL('../../../docs/multiplayer/CONTRACT.md', import.meta.url)), 'utf8');
const EXPORTS = C as unknown as Record<string, unknown>;
const MID = '-NtestMatch000000001';
/** The arguments the path table may name, and the values its placeholders stand for. */
const SAMPLE: Record<string, unknown> = {
  uid: 'p1', mid: MID, n: 7, x: 'p1', y: 'p2', key: 'wlllow', ekey: 'ann@gmail,com', season: 'S1', flag: 'ranked', slot: 'n0', id: 'win1', item: 'bone', k: '2026-12-26',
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

/** Every leaf of /config as 'a/b': value, but for the two parts the doc describes in words: the Elo rows and the titles. */
function configLeaves(value: unknown, path = ''): Record<string, string> {
  if (path === 'elo/rows' || path === 'titles') return {};
  if (value === null || typeof value !== 'object') return { [path]: String(value) };
  return Object.assign({}, ...Object.entries(value).map(([k, v]) => configLeaves(v, path ? `${path}/${k}` : k)));
}

describe('CONTRACT.md stays in step with contract.ts, clock.ts and tools/config', () => {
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
      // A placeholder is the argument of that name. Two are made from another one, n: actions/{key} and past/{uid}/{slot}.
      const made = (p: string) => (p === 'key' ? C.actionKey(7) : p === 'slot' ? C.pastSlot(7) : `{${p}}`);
      const want = unquote(pathCell).replace(/\{(\w+)\}/g, (_, p: string) => (args.includes(p) ? String(SAMPLE[p]) : made(p)));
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

  it('config table: every value of /config, with its test value, and the titles', () => {
    const doc: Record<string, string> = {};
    const docTest: Record<string, string> = {};
    for (const [key, value, testValue] of tableRows('contract-config')) {
      expect(unquote(key) in doc, `duplicate row ${key}`).toBe(false);
      doc[unquote(key)] = value;
      docTest[unquote(key)] = testValue;
    }
    expect(doc).toEqual(configLeaves(productionConfig()));
    expect(docTest).toEqual(configLeaves(testConfig()));
    const titles = Object.values(productionConfig().titles).sort((x, y) => x.min - y.min);
    expect(DOC).toContain(`: ${titles.map((t) => `${t.name} ${t.min}`).join(', ')}.`);
  });

  it('card back table: every part that is not free, with its name in the game and what opens it', () => {
    const names = { pattern: SKIN_PATTERNS, color: SKIN_COLORS, emblem: SKIN_EMBLEMS };
    const opens = (lock: C.SkinLock) => ('item' in lock ? `\`shop/{uid}/${lock.item}\`` : lock.rows.map((row) => `\`${row}\``).join(', '));
    expect(tableRows('contract-skins')).toEqual(
      C.SKIN_LOCKS.map((lock) => [`${lock.part} \`${lock.code}\``, names[lock.part].find(([code]) => code === lock.code)?.[1], opens(lock)]),
    );
  });

  it('added time table: what each move and step adds to the turn clocks, and all of it', () => {
    const seconds = (cell: string) => [...cell.matchAll(/\+(\d+)( `\*`)?/g)].map(([, n, capped]) => (capped ? `${n}*` : Number(n)));
    const { act, attack, attacker, blocks, damage, theirAct, theirCombat, theirDamage, block, blocker, second, blow, ancient } = ADDED;
    const table = [
      [[act], []],
      [[], [`${theirAct}*`]],
      [[], [`${theirCombat}*`]],
      [[attack, attacker], []],
      [[act], []],
      [[blocks], [block, blocker]],
      [[damage], [`${theirDamage}*`]],
      [[], [second]],
      [[blow], [blow]],
      [[ancient], [ancient]],
    ];
    expect(tableRows('contract-added-time').map(([, turn, other]) => [seconds(turn), seconds(other)])).toEqual(table);
    expect(Object.keys(ADDED).sort()).toEqual(['act', 'ancient', 'attack', 'attacker', 'block', 'blocker', 'blocks', 'blow', 'damage', 'second', 'theirAct', 'theirCombat', 'theirDamage']);
  });

  it('mentions every exported function but the path builders and format checks', () => {
    const names = Object.keys(EXPORTS).filter((k) => typeof EXPORTS[k] === 'function' && !k.endsWith('Path') && !/^is[A-Z]/.test(k));
    expect(names.length).toBeGreaterThan(20);
    for (const name of names) expect(DOC, name).toContain(`\`${name}(`);
  });

  it('names every format, and spells out the username folds', () => {
    for (const name of Object.keys(exported((v): v is RegExp => v instanceof RegExp))) expect(DOC, name).toContain(`\`${name}\``);
    expect(DOC).toContain(C.USERNAME_FOLDS.map(([from, to]) => `\`${from}→${to}\``).join(', '));
  });
});
