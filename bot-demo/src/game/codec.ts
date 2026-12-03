// Serialising game state (Phase 0, design D3 §2.8).
//
// canonicalJson is the one byte-exact text form of a value. The digest hashes it, so
// two clients holding equal states compute equal digests.

/**
 * Stable JSON text for plain data (objects, arrays, strings, numbers, booleans, null):
 *
 * - object keys are sorted by UTF-16 code unit (the default `Array.prototype.sort`);
 * - object properties whose value is `undefined` or `null` are left out. RTDB stores
 *   neither, and the engine treats a null field like a missing one, so a state and its
 *   RTDB round trip give the same text. Empty arrays and objects are kept: they can
 *   carry meaning (an open priority window over an empty stack);
 * - inside arrays, `undefined`, `null` and holes are written as `null`, as JSON.stringify does;
 * - strings and numbers are written by JSON.stringify, so non-finite numbers become `null`;
 * - functions and symbols count as `undefined`; there is no whitespace.
 *
 * Throws TypeError for a bigint, as JSON.stringify does.
 */
export function canonicalJson(value: unknown): string {
  return write(value) ?? 'null';
}

function write(v: unknown): string | undefined {
  if (v === null) return 'null';
  switch (typeof v) {
    case 'string':
      return JSON.stringify(v);
    case 'number':
      return Number.isFinite(v) ? JSON.stringify(v) : 'null';
    case 'boolean':
      return v ? 'true' : 'false';
    case 'bigint':
      throw new TypeError('canonicalJson: a bigint has no JSON form');
    case 'object':
      break;
    default:
      return undefined; // undefined, function, symbol
  }
  if (Array.isArray(v)) {
    const items: string[] = [];
    for (let i = 0; i < v.length; i++) items.push(write(v[i]) ?? 'null');
    return `[${items.join(',')}]`;
  }
  const obj = v as Record<string, unknown>;
  const parts: string[] = [];
  for (const key of Object.keys(obj).sort()) {
    const item = obj[key];
    if (item === null) continue;
    const text = write(item);
    if (text !== undefined) parts.push(`${JSON.stringify(key)}:${text}`);
  }
  return `{${parts.join(',')}}`;
}
