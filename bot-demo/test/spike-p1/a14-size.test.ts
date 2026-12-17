// A14 (PLAN §4.4, §5.1): all Phase 1 modules, as stubs from the plan's
// sketches, built in one generator run with the production limits. Is every
// expression under 16 KiB and the file under 256 KiB?
import { afterAll, describe, expect, it } from 'vitest';
import { FIXED, buildP1, p1RulesText, renderAscii } from '../../tools/rules/spike-p1/lib/index.mjs';
import { PROD as PRODUCTION, TEST } from '../../tools/rules/spike-p1/lib/params.mjs';
import { MAX_EXPRESSION_BYTES, MAX_RULES_BYTES, buildRulesText } from '../../tools/rules/lib/rules.mjs';
import { DB_EMU, TS, closeAll, nsFor, openSpace, putRules } from './helpers';
import { CONFIG } from './world';

/** Same shape, other numbers: the .mjs types are inferred as literals. */
const PROD = PRODUCTION as unknown as typeof TEST;
type Node = { [k: string]: Node | string | boolean | string[] };
const size = (v: string) => Buffer.byteLength(v, 'utf8');
/** [path, kind, bytes] of every expression, largest first. */
function expressions(node: Node, path = ''): Array<[string, string, number]> {
  const out: Array<[string, string, number]> = [];
  for (const [k, v] of Object.entries(node)) {
    if (typeof v === 'string') out.push([path.slice(1), k, size(v)]);
    else if (v && typeof v === 'object' && !Array.isArray(v)) out.push(...expressions(v, `${path}/${k}`));
  }
  return out.sort((x, y) => y[2] - x[2]);
}
const rulesOf = (text: string) => (JSON.parse(text) as { rules: Node }).rules;

describe('A14 size of the whole rules file', () => {
  afterAll(closeAll);
  const prod = p1RulesText({ which: PROD, ...FIXED });

  it('every expression is under 16 KiB and the file under 256 KiB, with production limits and every recommended fix', () => {
    const all = expressions(rulesOf(prod));
    const total = size(prod);
    expect(total).toBeLessThan(MAX_RULES_BYTES);
    expect(all[0][2]).toBeLessThan(MAX_EXPRESSION_BYTES);
    // The plan expected about 95-100 KB and 6.7 KB for the largest one.
    expect(total).toBeLessThan(MAX_RULES_BYTES / 2);
    expect(all[0][2]).toBeLessThan(MAX_EXPRESSION_BYTES / 2);
    const planned = size(p1RulesText({ which: PROD }));
    const phase0 = size(buildRulesText());
    const bare = size(JSON.stringify(JSON.parse(prod)));
    const perTop = Object.entries(rulesOf(prod)).filter(([, v]) => typeof v === 'object').map(([k, v]) => [k, size(renderAscii({ [k]: v }))] as [string, number]).sort((x, y) => y[1] - x[1]);
    console.log(`[A14] file ${total} B, ${((100 * total) / MAX_RULES_BYTES).toFixed(1)}% of 256 KiB (without the fixes ${planned} B; Phase 0 ${phase0} B; without indentation ${bare} B)
[A14] ${all.length} expressions; largest:\n${all.slice(0, 16).map(([p, k, b]) => `  ${String(b).padStart(5)} B  ${p} ${k}`).join('\n')}
[A14] by top-level node: ${perTop.map(([k, b]) => `${k} ${b}`).join(', ')}`);
  });

  it('the text is plain ASCII and says the same as the objects it was built from', () => {
    expect(/^[\x09\x0a\x20-\x7e]*$/.test(prod)).toBe(true);
    expect(JSON.parse(prod)).toEqual(JSON.parse(JSON.stringify(buildP1({ which: PROD, ...FIXED }))));
    expect(p1RulesText({ which: TEST, ...FIXED }).length).toBeLessThan(prod.length + 200);
  });

  it.skipIf(!DB_EMU)('the production build loads into the emulator and answers', async () => {
    const t = performance.now();
    const r = await putRules(nsFor('a14'), prod);
    const ms = performance.now() - t;
    expect([r.status, r.body.slice(0, 200)]).toEqual([200, '{"status":"ok"}']);
    const s = await openSpace('a14', prod);
    await s.put('config', CONFIG);
    const c = s.guest('sizesp1');
    expect(await c.set('presence/sizesp1', { on: true, at: TS, n: 'Guest-0001', st: 'lobby' })).toBe('ok');
    expect(await c.set('presence/sizesp1', { on: true, at: TS, n: 'Alice_1', st: 'lobby' })).toBe('denied');
    console.log(`[A14] loading the production build took ${ms.toFixed(0)} ms`);
  });
});
