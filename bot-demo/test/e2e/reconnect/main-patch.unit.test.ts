// The lines the browser suite adds to main.ts (main-patch.ts) still fit it: each one where it is
// meant to go, and nothing of the old connection hold is left.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { MAIN_PATCH, isPatched, patchMain } from './main-patch.ts';

const main = readFileSync(new URL('../../../src/main.ts', import.meta.url), 'utf8');

describe.skipIf(isPatched(main))('the main.ts patch of the reconnect suite', () => {
  it('fits today\'s main.ts, every line as often as it should', () => {
    for (const [before, , times] of MAIN_PATCH) expect(main.split(before).length - 1).toBe(times);
  });

  it('leaves no route that takes the connection by itself', () => {
    const patched = patchMain(main);
    expect(patched).not.toMatch(/retainOnline/);
    expect(patched.match(/online\.hold\(\)/g)).toHaveLength(2);
    expect(patched.match(/online\.admitted\(\)\.then\(openOnlineSession\)/g)).toHaveLength(2);
    expect(patched.match(/openOnlineSession\(\)\.then/g)).toBeNull();
    expect(patched).toContain('await online.opened({ client, uid: me.uid,');
    expect(patchMain(patched)).toBe(patched);
  });

  it('says so when main.ts has changed under it', () => {
    expect(() => patchMain(main.replace('let generation = 0;\n', 'let generation = 1;\n'))).toThrow(/the patch needs updating/);
  });
});
