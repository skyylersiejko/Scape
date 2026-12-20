// Assembles the Phase 0 Realtime Database rules from the path modules and
// checks the size limits. Pure: no file or network access here.
import { activeRules, presenceRules, queueRules } from './lobby.mjs';
import { matchesRules } from './matches.mjs';
import { PRODUCTION_LIMITS, rulesParams } from './params.mjs';

/** Firebase's documented cap on a serialized rules file (UTF-8). */
export const MAX_RULES_BYTES = 256 * 1024;
/**
 * Cap on any single rule expression. 16 KiB compiled in 40 ms on the
 * emulator; about 256 KiB crashed its parser (spike, 3 Dec 2026).
 */
export const MAX_EXPRESSION_BYTES = 16 * 1024;

/**
 * The rules object for the given limits: everything not listed is denied.
 * `limits` defaults to production LIMITS; tests pass TEST_LIMITS.
 */
export function buildRules({ limits = PRODUCTION_LIMITS } = {}) {
  const p = rulesParams(limits);
  return {
    rules: {
      '.read': false,
      '.write': false,
      presence: presenceRules(p),
      mm: queueRules(p),
      active: activeRules(p),
      matches: matchesRules(p),
    },
  };
}

/** Every rule expression: [path, kind, text]. */
export function expressions(rulesObject) {
  const out = [];
  const walk = (node, path) => {
    for (const [k, v] of Object.entries(node)) {
      if (k === '.read' || k === '.write' || k === '.validate') {
        if (typeof v === 'string') out.push([path || '/', k, v]);
      } else if (v && typeof v === 'object' && !Array.isArray(v)) {
        walk(v, `${path}/${k}`);
      }
    }
  };
  walk(rulesObject.rules ?? rulesObject, '');
  return out;
}

/**
 * Throws unless the serialized rules are at most MAX_RULES_BYTES and every
 * expression at most MAX_EXPRESSION_BYTES. Returns the sizes for reporting.
 */
export function checkLimits(text, rulesObject = JSON.parse(text)) {
  const total = Buffer.byteLength(text, 'utf8');
  if (total > MAX_RULES_BYTES) {
    throw new Error(`rules: ${total} bytes is over the ${MAX_RULES_BYTES}-byte limit`);
  }
  let largest = { path: '', kind: '', bytes: 0 };
  for (const [path, kind, expr] of expressions(rulesObject)) {
    const bytes = Buffer.byteLength(expr, 'utf8');
    if (bytes > MAX_EXPRESSION_BYTES) {
      throw new Error(`rules: ${path} ${kind} is ${bytes} bytes, over the ${MAX_EXPRESSION_BYTES}-byte limit`);
    }
    if (/email_verified\s*!==?\s*false/.test(expr)) {
      throw new Error(`rules: ${path} ${kind}: write email_verified === true, never !== false`);
    }
    if (bytes > largest.bytes) largest = { path, kind, bytes };
  }
  return { total, largest };
}

/** Deterministic serialization: insertion order, 2-space indent, final newline. */
export function renderRules(rulesObject) {
  return `${JSON.stringify(rulesObject, null, 2)}\n`;
}

/** Builds, renders and checks: the text of database.rules.json for these limits. */
export function buildRulesText(options = {}) {
  const obj = buildRules(options);
  const text = renderRules(obj);
  checkLimits(text, obj);
  return text;
}
