// The claims of VERDICT-P1.md that only these rows have the holes of A10 and
// A12: every row of the Phase 1 stubs, by pattern. The generator checks the real
// rules for the same holes on every build (checkRules() in tools/rules/lib/checks.mjs).
import { describe, expect, it } from 'vitest';
import { FIXED, buildP1 } from '../../tools/rules/spike-p1/lib/index.mjs';
import { childOnlyChecks, nestedWrites, shapeless } from '../../tools/rules/spike-p1/lib/sweep.mjs';

const planned = buildP1().rules;
const fixed = buildP1(FIXED).rules;

/** Rows where keeping an old value gains nothing: the player's own, or staff's. */
const HARMLESS = [
  '/profiles/$uid: n, k, at', // each may only keep its value once set
  '/presence/$uid: at', // n is on the row since phase 1's rules, while it is online
  '/rate/$uid/$kind: at', // a stamp without its new time doesn't count (a10)
  '/blocks/$u/$b: at',
  '/mod/s/$uid: at',
  '/mod/rb/$uid: until, at', // until is compared with its log entry
];

describe('rule patterns behind A10 and A12', () => {
  it('checks that sit only on a child of an overwritable row: the three rings and their heads, and nothing else that matters', () => {
    const rings = ['/chat/g/h: at', '/chat/g/m/$slot: by, n, t, at, st', '/mchat/$mid/h: by, at', '/mchat/$mid/m/$slot: by, at, t', '/dm/$lo/$hi/h: by, at', '/dm/$lo/$hi/m/$slot: by, t, at'];
    expect(childOnlyChecks(planned).sort()).toEqual([...HARMLESS, ...rings].sort());
    // With the row checks: `t`, where both authors passed the same check, and
    // `st`, which the row checks in another form (!hasChild('st') || STAFF).
    expect(childOnlyChecks(fixed).sort()).toEqual([...HARMLESS, '/chat/g/m/$slot: t, st', '/dm/$lo/$hi/m/$slot: t'].sort());
  });

  it("children with their own .write that the parent's covers: rv, and x, whose writer is the same player", () => {
    expect(nestedWrites(planned)).toEqual(['/mod/disputes/$k/x', '/mod/disputes/$k/rv']);
    expect(nestedWrites(fixed)).toEqual(['/mod/disputes/$k/x']);
  });

  it('writable objects that take a bare string: prefs and the diagnostics', () => {
    expect(shapeless(planned).sort()).toEqual(['/mod/disputes/$k/x', '/prefs/$u']);
    expect(shapeless(fixed)).toEqual([]);
  });
});
