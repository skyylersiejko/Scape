// Expression helpers and macros for the Realtime Database rules generator.
// Every helper returns a rules-language expression as a string. The rules
// language has no functions or variables, so these macros are how the rules
// stay readable: build.mjs expands them into database.rules.json.
//
// Null safety (spike T0-9): comparing null with <, <=, >, >= and doing
// arithmetic or string concatenation with null are ERRORS, and an error
// anywhere that is evaluated denies the whole rule, even under `!` or inside
// an `||` branch that a later branch would have granted. `===` and `!==`
// with null are fine. So every value that can be missing is guarded with
// exists(), isNumber() or isString() earlier in the same `&&` chain, and
// `&&`, `||` and `?:` short-circuit, so a guarded term is never evaluated.

/** True when `e` has no operator outside parentheses and string literals. */
function isAtomic(e) {
  let depth = 0;
  let quote = '';
  for (let i = 0; i < e.length; i++) {
    const c = e[i];
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = '';
      continue;
    }
    if (c === "'" || c === '"') quote = c;
    else if (c === '(') depth++;
    else if (c === ')') depth--;
    else if (depth === 0 && (c === ' ' || c === '?' || c === ':' || c === '&' || c === '|')) return false;
  }
  return true;
}

/** Wraps `e` in parentheses unless it is atomic. */
export function group(e) {
  return isAtomic(e) ? e : `(${e})`;
}

/** e1 && e2 && …; terms that contain a top-level || or ?: are parenthesised. */
export function and(...terms) {
  const ts = terms.flat().filter((t) => t !== '' && t !== undefined && t !== null);
  if (ts.length === 0) throw new Error('and(): no terms');
  if (ts.length === 1) return ts[0];
  return ts.map((t) => (needsGroupInAnd(t) ? `(${t})` : t)).join(' && ');
}

/** True when `e` has, outside parentheses and strings, `?`, `||` or (withAnd) `&&`. */
function hasTopLevel(e, withAnd) {
  let depth = 0;
  let quote = '';
  for (let i = 0; i < e.length; i++) {
    const c = e[i];
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = '';
      continue;
    }
    if (c === "'" || c === '"') quote = c;
    else if (c === '(') depth++;
    else if (c === ')') depth--;
    else if (depth === 0 && (c === '?' || (c === '|' && e[i + 1] === '|') || (withAnd && c === '&' && e[i + 1] === '&'))) {
      return true;
    }
  }
  return false;
}

const needsGroupInAnd = (e) => hasTopLevel(e, false);
/** Inside an || chain, && terms are parenthesised too, for readability only. */
const needsGroupInOr = (e) => hasTopLevel(e, true);

/** (e1 || e2 || …), always parenthesised so it can sit inside an && chain. */
export function or(...terms) {
  const ts = terms.flat().filter((t) => t !== '' && t !== undefined && t !== null);
  if (ts.length === 0) throw new Error('or(): no terms');
  if (ts.length === 1) return group(ts[0]);
  return `(${ts.map((t) => (needsGroupInOr(t) ? `(${t})` : t)).join(' || ')})`;
}

/** !(e) */
export function not(e) {
  return `!${group(e)}`;
}

/** (c ? a : b) */
export function tern(c, a, b) {
  return `(${group(c)} ? ${group(a)} : ${group(b)})`;
}

/** Signed in. */
export const AUTH = 'auth != null';

/**
 * NR: the database as it will be after the whole write (multi-path updates
 * included, spike T0-2), reached from a rule `depth` levels below the root.
 */
export function NR(depth) {
  if (!Number.isInteger(depth) || depth < 1) throw new Error(`NR(): bad depth ${depth}`);
  return `newData${'.parent()'.repeat(depth)}`;
}

/**
 * KEY(x): the action-log key for seq x, 's' + x as 6 zero-padded digits
 * (s000001). The same function as contract.ts actionKey(n) for 1 <= n <= 999999
 * (a test checks this). `x` must already be known to be a number: `x < 10` on
 * null is an error.
 */
export function KEY(x) {
  const v = group(x);
  return (
    `('s' + (${v} < 10 ? '00000' : ${v} < 100 ? '0000' : ${v} < 1000 ? '000' : ` +
    `${v} < 10000 ? '00' : ${v} < 100000 ? '0' : '') + ${v})`
  );
}

/** `now - at >= ms`; the caller guards `at` with isNumber() first. */
export function elapsed(at, ms) {
  return `now - ${at} >= ${ms}`;
}

/** The larger of two numbers (both already known to be numbers). */
export function max2(x, y) {
  return `(${x} > ${y} ? ${x} : ${y})`;
}

/** A rules regex literal from a JS RegExp (no flags, no '/' in the source). */
export function re(regexp) {
  if (!(regexp instanceof RegExp)) throw new Error('re(): not a RegExp');
  if (regexp.flags !== '') throw new Error(`re(): flags are not used here: /${regexp.source}/${regexp.flags}`);
  if (regexp.source.includes('/')) throw new Error(`re(): '/' in /${regexp.source}/`);
  if (!regexp.source.startsWith('^') || !regexp.source.endsWith('$')) {
    throw new Error(`re(): anchor the pattern: /${regexp.source}/`);
  }
  return `/${regexp.source}/`;
}

/** An anchored alternation regex literal for a vocabulary of plain words. */
export function oneOf(values) {
  if (!Array.isArray(values) || values.length === 0) throw new Error('oneOf(): empty vocabulary');
  for (const v of values) {
    if (typeof v !== 'string' || !/^[A-Za-z0-9_]+$/.test(v)) throw new Error(`oneOf(): not a plain word: ${v}`);
  }
  return `/^(${values.join('|')})$/`;
}

/** `.validate` text for a string from a fixed vocabulary. */
export function enumCheck(values) {
  if (values.length === 1) return `newData.val() === '${values[0]}'`;
  return `newData.isString() && newData.val().matches(${oneOf(values)})`;
}

/** `.validate` text for a string matching a contract regex. */
export function formatCheck(regexp) {
  return `newData.isString() && newData.val().matches(${re(regexp)})`;
}

/** Rejects every child not listed beside it. */
export const OTHER_FALSE = Object.freeze({ '.validate': false });
