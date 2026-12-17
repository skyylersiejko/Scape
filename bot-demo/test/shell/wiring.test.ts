// @vitest-environment happy-dom
// What the features' lines in chrome-items.ts, panel-items.ts and tab-items.ts must keep true:
// every id in a list is its own, and the code behind the on-demand routes stays out of what the
// start page loads. (TypeScript checks the rest: main.ts and AdminScreen.ts pass the lists on
// as items.)
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import * as tabItems from '../../src/admin/tab-items';
import * as panelItems from '../../src/screens/lobby/panel-items';
import * as chromeItems from '../../src/screens/match/chrome-items';

const SRC = resolve(__dirname, '../../src');

/** The ids used more than once. */
function repeated(list: object): string[] {
  const ids = Object.values(list).map((item: { id: string }) => item.id);
  return ids.filter((id, i) => ids.indexOf(id) !== i);
}

describe('ids', () => {
  it('are unique in each list', () => {
    expect(repeated({ a: { id: 'chat' }, b: { id: 'ranked' }, c: { id: 'chat' } })).toEqual(['chat']);
    for (const list of [chromeItems, panelItems, tabItems]) expect(repeated(list)).toEqual([]);
  });
});

/** The modules of src that `code` in `file` loads as soon as it is loaded: no types, no import(). */
function staticImports(file: string, code = readFileSync(join(SRC, file), 'utf8')): string[] {
  return ts.createSourceFile(file, code, ts.ScriptTarget.Latest).statements.flatMap((statement) => {
    if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) return [];
    const typeOnly = ts.isImportDeclaration(statement) ? statement.importClause?.isTypeOnly : statement.isTypeOnly;
    const from = statement.moduleSpecifier;
    if (typeOnly || !from || !ts.isStringLiteral(from) || !from.text.startsWith('.')) return [];
    const path = resolve(SRC, dirname(file), from.text);
    return [`${path}.ts`, join(path, 'index.ts')].filter(existsSync).map((found) => relative(SRC, found));
  });
}

/** Every module that `entry` loads, directly or through others. */
function loadedBy(entry: string): Set<string> {
  const seen = new Set([entry]);
  for (const file of seen) for (const next of staticImports(file)) seen.add(next);
  return seen;
}

describe('imports', () => {
  it('are told apart: static ones count, types and import() do not', () => {
    const code = [
      "import { el } from './ui/dom';",
      "export { type Limits } from './net/limits';",
      "import type { Uid } from './net/contract';",
      "export type { Route } from './main';",
      "const later = () => import('./net/auth');",
    ].join('\n');
    expect(staticImports('x.ts', code)).toEqual(['ui/dom.ts', 'net/limits.ts']);
  });

  it('keep the on-demand screens and the admin tabs out of the start page', () => {
    const start = loadedBy('main.ts');
    expect([...start]).toEqual(expect.arrayContaining(['screens/LobbyScreen.ts', 'screens/lobby/panel-items.ts']));
    for (const screen of ['Account', 'Profile', 'Leaderboard', 'Friends', 'Admin']) {
      expect(existsSync(join(SRC, `screens/${screen}Screen.ts`))).toBe(true);
      expect(start.has(`screens/${screen}Screen.ts`), screen).toBe(false);
    }
    expect(start.has('admin/tab-items.ts')).toBe(false);
  });

  it('never load main.ts, which starts the app: everything else takes only its types', () => {
    const files = readdirSync(SRC, { recursive: true, encoding: 'utf8' }).filter((file) => file.endsWith('.ts'));
    expect(files.length).toBeGreaterThan(50);
    expect(files.filter((file) => staticImports(file).includes('main.ts'))).toEqual([]);
  });
});
