import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

// The Firebase SDK must stay out of the start bundle: a Willow game may neither
// download it nor connect. Only src/net/firebase.ts loads it, with dynamic import();
// everything else uses `import type` and calls the SDK through `client.sdk.*`.
// (`import { type X }` is not enough: with verbatimModuleSyntax it still emits a
// side-effect import of the module.)

const SRC = resolve(__dirname, '../../src');
const LOADER = 'net/firebase.ts';
const SDK = String.raw`(?:@firebase|firebase)(?:\/[^'"]*)?`;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.(ts|tsx|js|mjs)$/.test(entry.name) ? [path] : [];
  });
}

/** Static imports and re-exports of the SDK that are not type-only. */
function valueImports(code: string): string[] {
  const found: string[] = [];
  const fromClause = new RegExp(String.raw`(^|[;\n])\s*(import|export)\s+([^;]*?)\s+from\s+['"](${SDK})['"]`, 'g');
  for (const m of code.matchAll(fromClause)) {
    if (!/^type\s/.test(m[3].trim())) found.push(`${m[2]} ${m[3].trim()} from '${m[4]}'`);
  }
  const bare = new RegExp(String.raw`(^|[;\n])\s*import\s+['"](${SDK})['"]`, 'g');
  for (const m of code.matchAll(bare)) found.push(`import '${m[2]}'`);
  return found;
}

/** Runtime import('firebase...') calls (type positions such as `typeof import(...)` excluded). */
function dynamicImports(code: string): string[] {
  const re = new RegExp(String.raw`(?<!typeof\s*)\bimport\(\s*['"](${SDK})['"]\s*\)`, 'g');
  return [...code.matchAll(re)].map((m) => m[1]);
}

describe('Firebase SDK imports', () => {
  it('the scanners catch what they should', () => {
    expect(valueImports(`import { ref } from 'firebase/database';`)).toHaveLength(1);
    expect(valueImports(`import {\n  type Auth,\n} from 'firebase/auth';`)).toHaveLength(1);
    expect(valueImports(`import * as fb from 'firebase/app';`)).toHaveLength(1);
    expect(valueImports(`export { ref } from 'firebase/database';`)).toHaveLength(1);
    expect(valueImports(`import 'firebase/auth';`)).toHaveLength(1);
    expect(valueImports(`import x from '@firebase/util';`)).toHaveLength(1);
    expect(valueImports(`import type { Auth } from 'firebase/auth';`)).toEqual([]);
    expect(valueImports(`export type { Auth } from 'firebase/auth';`)).toEqual([]);
    expect(valueImports(`import { x } from './firebase';`)).toEqual([]);
    expect(dynamicImports(`await import('firebase/app')`)).toEqual(['firebase/app']);
    expect(dynamicImports(`type A = typeof import('firebase/app');`)).toEqual([]);
  });

  it('no module imports SDK values statically', () => {
    const offenders = sourceFiles(SRC).flatMap((file) =>
      valueImports(readFileSync(file, 'utf8')).map((imp) => `${relative(SRC, file)}: ${imp}`));
    expect(offenders).toEqual([]);
  });

  it(`only ${LOADER} loads the SDK`, () => {
    const loaders = sourceFiles(SRC).filter((file) => dynamicImports(readFileSync(file, 'utf8')).length > 0);
    expect(loaders.map((file) => relative(SRC, file))).toEqual([LOADER]);
  });
});
