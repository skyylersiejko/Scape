// @vitest-environment happy-dom
// What the features' lines in chrome-items.ts, panel-items.ts and tab-items.ts must keep true:
// every id in a list is its own. And what belongs to which part of the app: the start page loads
// nothing of the game, Willow's part nothing of online play, and the online part neither the
// board nor the screens with files of their own. (TypeScript checks the rest: parts/ and
// AdminScreen.ts pass the lists on as items.)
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

  /** The modules of `entry` that match `pattern`. */
  const of = (entry: string, pattern: RegExp) => [...loadedBy(entry)].filter((file) => pattern.test(file));

  it('keep everything but the start screen out of the first file', () => {
    expect(of('main.ts', /^(screens|game|match|admin|parts)\//)).toEqual(['parts/part.ts', 'screens/StartScreen.ts']);
    expect(of('main.ts', /^ui\/Rul/)).toEqual(['ui/Rulebook.ts']); // its button; the book comes with the first press
  });

  it('keep online play out of Willow\'s part', () => {
    expect(of('parts/willow.ts', /^screens\//)).toContain('screens/GameScreen.ts');
    expect(of('parts/willow.ts', /^match\/online\/|^net\/(firebase|presence|matchmaking|social)|Lobby|Online/)).toEqual([]);
  });

  it('keep the board, the match screen and the screens with files of their own out of the online part', () => {
    expect(of('parts/online.ts', /^screens\//)).toEqual(expect.arrayContaining(['screens/LobbyScreen.ts', 'screens/lobby/panel-items.ts']));
    const apart = ['Game', 'OnlineMatch', 'Account', 'Profile', 'Leaderboard', 'Friends', 'Admin'].map((name) => `screens/${name}Screen.ts`);
    for (const file of [...apart, 'screens/match/chrome-items.ts', 'admin/tab-items.ts']) {
      expect(existsSync(join(SRC, file)), file).toBe(true);
      expect(loadedBy('parts/online.ts').has(file), file).toBe(false);
    }
  });

  it('never load main.ts, which starts the app: everything else takes only its types', () => {
    const files = readdirSync(SRC, { recursive: true, encoding: 'utf8' }).filter((file) => file.endsWith('.ts'));
    expect(files.length).toBeGreaterThan(50);
    expect(files.filter((file) => staticImports(file).includes('main.ts'))).toEqual([]);
  });
});
