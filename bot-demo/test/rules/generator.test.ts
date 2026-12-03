// The rules generator (tools/rules): freshness of the committed file, size
// caps, determinism, the KEY macro, and structural checks. No emulator needed.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { LIMITS, TEST_LIMITS } from '../../src/net/contract';
import { KEY, and, group, not, oneOf, or, re, tern } from '../../tools/rules/lib/expr.mjs';
import {
  MAX_EXPRESSION_BYTES,
  MAX_RULES_BYTES,
  buildRules,
  buildRulesText,
  checkLimits,
  expressions,
  renderRules,
} from '../../tools/rules/lib/rules.mjs';
import { key } from './helpers';

const COMMITTED = new URL('../../../database.rules.json', import.meta.url);

type Node = { [k: string]: unknown };

describe('rules generator', () => {
  it('the committed database.rules.json is the output for production LIMITS (npm run rules:check)', () => {
    expect(readFileSync(COMMITTED, 'utf8')).toBe(buildRulesText());
    expect(buildRulesText({ limits: LIMITS })).toBe(buildRulesText());
  });

  it('is deterministic and valid JSON with the denied-by-default root', () => {
    const a = buildRulesText({ limits: TEST_LIMITS });
    expect(buildRulesText({ limits: TEST_LIMITS })).toBe(a);
    const parsed = JSON.parse(a) as { rules: Node };
    expect(parsed.rules['.read']).toBe(false);
    expect(parsed.rules['.write']).toBe(false);
    expect(Object.keys(parsed.rules).sort()).toEqual(['.read', '.write', 'active', 'matches', 'mm', 'presence']);
  });

  it('stays under the size caps: file <= 256 KiB, every expression <= 16 KiB', () => {
    for (const limits of [LIMITS, TEST_LIMITS]) {
      const text = buildRulesText({ limits });
      const { total, largest } = checkLimits(text);
      expect(total).toBeLessThanOrEqual(MAX_RULES_BYTES);
      expect(largest.bytes).toBeLessThanOrEqual(MAX_EXPRESSION_BYTES);
      for (const [, , expr] of expressions(JSON.parse(text))) {
        expect(Buffer.byteLength(expr)).toBeLessThanOrEqual(MAX_EXPRESSION_BYTES);
      }
    }
    expect(MAX_RULES_BYTES).toBe(256 * 1024);
    expect(MAX_EXPRESSION_BYTES).toBe(16 * 1024);
  });

  it('rejects oversized output, an oversized expression, and email_verified !== false (checked offline)', () => {
    const big = { rules: { x: { '.read': `auth != null && ${'true && '.repeat(2100)}true` } } };
    expect(() => checkLimits(renderRules(big), big)).toThrow(/over the 16384-byte limit/);
    const many: Node = {};
    for (let i = 0; i < 40; i++) many[`p${i}`] = { '.read': `auth != null && ${'true && '.repeat(900)}true` };
    const huge = { rules: many };
    expect(() => checkLimits(renderRules(huge), huge)).toThrow(/over the 262144-byte limit/);
    const wrong = { rules: { x: { '.write': 'auth.token.email_verified !== false' } } };
    expect(() => checkLimits(renderRules(wrong), wrong)).toThrow(/email_verified === true/);
    const right = { rules: { x: { '.write': 'auth.token.email_verified === true' } } };
    expect(() => checkLimits(renderRules(right), right)).not.toThrow();
  });

  it('KEY(x) builds the same key as actionKey(n) (s + 6 zero-padded digits)', () => {
    // The macro is also a valid JavaScript expression, so evaluate it directly.
    const keyOf = new Function('x', `return ${KEY('x')};`) as (x: number) => string;
    const samples = [1, 2, 9, 10, 11, 99, 100, 101, 999, 1000, 1001, 2999, 3000, 9999, 10000, 99999, 100000, 123456, 999999];
    for (const n of samples) {
      expect(keyOf(n)).toBe(key(n));
      expect(keyOf(n)).toMatch(/^s[0-9]{6}$/);
    }
    for (let n = 1; n <= 3000; n++) expect(keyOf(n)).toBe(key(n));
  });

  it('test rules differ from production rules only in the limit numbers', () => {
    const strip = (s: string) => s.replace(/\b\d+\b/g, 'N');
    expect(strip(buildRulesText({ limits: TEST_LIMITS }))).toBe(strip(buildRulesText()));
    expect(buildRulesText({ limits: TEST_LIMITS })).not.toBe(buildRulesText());
    const prod = buildRulesText();
    expect(prod).toContain(`>= ${LIMITS.turnMs}`);
    expect(prod).toContain(`>= ${LIMITS.abandonMs}`);
    expect(prod).toContain(`<= ${LIMITS.maxSeq}`);
  });

  it('every object node that grants .write lists its fields and rejects the rest ($other: false)', () => {
    const missing: string[] = [];
    const walk = (node: Node, path: string) => {
      const fields = Object.keys(node).filter((k) => !k.startsWith('.') && !k.startsWith('$'));
      if (typeof node['.write'] === 'string' && fields.length > 0) {
        const other = node.$other as Node | undefined;
        if (!other || other['.validate'] !== false) missing.push(path);
      }
      for (const [k, v] of Object.entries(node)) {
        if (!k.startsWith('.') && v && typeof v === 'object' && !Array.isArray(v)) walk(v as Node, `${path}/${k}`);
      }
    };
    walk(buildRules().rules as Node, '');
    expect(missing).toEqual([]);
  });

  it('refuses bad limits, and a maxSeq that does not fit a 6-digit key', () => {
    expect(() => buildRules({ limits: { ...LIMITS, turnMs: 0 } })).toThrow(/turnMs/);
    expect(() => buildRules({ limits: { ...LIMITS, abandonMs: 1.5 } })).toThrow(/abandonMs/);
    expect(() => buildRules({ limits: { ...LIMITS, maxSeq: 1_000_000 } })).toThrow(/6-digit/);
  });

  it('expression helpers parenthesise by precedence', () => {
    expect(and('a', 'b')).toBe('a && b');
    expect(and('a', 'b || c')).toBe('a && (b || c)');
    expect(and('a', or('b', 'c'))).toBe('a && (b || c)');
    expect(or('a && b', 'c')).toBe('((a && b) || c)');
    expect(tern('a === 1', 'b', 'c && d')).toBe('((a === 1) ? b : (c && d))');
    expect(not('a && b')).toBe('!(a && b)');
    expect(group("root.child('x y').val()")).toBe("root.child('x y').val()");
    expect(re(/^[0-9a-f]{64}$/)).toBe('/^[0-9a-f]{64}$/');
    expect(() => re(/a/)).toThrow(/anchor/);
    expect(() => re(/^a$/i)).toThrow(/flags/);
    expect(oneOf(['a', 'b_c'])).toBe('/^(a|b_c)$/');
    expect(() => oneOf(['a|b'])).toThrow(/plain word/);
  });
});
