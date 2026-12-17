// Phase 1 spike: finds the three rule patterns that A10 and A12 showed to be
// holes, by walking a rules tree. p1-rules-base could turn these into generator
// checks. They are text searches: each hit needs a look, as VERDICT-P1.md did.

const isRule = (w) => typeof w === 'string' && w !== 'false';
const kids = (node) => Object.entries(node).filter(([k, v]) => !k.startsWith('.') && v && typeof v === 'object');

/** Every node, with the .write rules above it and at it. */
function* walk(node, path = '', above = []) {
  const grants = isRule(node['.write']) ? [...above, node['.write']] : above;
  yield { node, path, above, grants };
  for (const [k, v] of kids(node)) yield* walk(v, `${path}/${k}`, grants);
}

/**
 * A10: rows that can be overwritten while a check of identity, time or another
 * node sits only in a child's .validate, which a field-by-field write can skip.
 */
export function childOnlyChecks(rules) {
  const out = [];
  for (const { node, path, grants } of walk(rules)) {
    if (!grants.length || grants.every((w) => w.includes('!data.exists()'))) continue; // not writable, or create-only
    const row = `${grants.join(' ')} ${node['.validate'] ?? ''}`;
    const fields = kids(node)
      .filter(([k, v]) => k !== '$other' && kids(v).length === 0 && /auth\.uid|\bnow\b|root\.|parent\(\)/.test(v['.validate'] ?? ''))
      .map(([k]) => k)
      .filter((k) => !row.includes(`newData.child('${k}').val() ===`));
    if (fields.length) out.push(`${path}: ${fields.join(', ')}`);
  }
  return out;
}

/** A12: children with their own .write that a .write above grants too, without naming them. */
export function nestedWrites(rules) {
  const out = [];
  for (const { node, path, above } of walk(rules)) {
    const name = path.split('/').pop();
    if (isRule(node['.write']) && above.some((w) => !w.includes(`hasChild('${name}')`))) out.push(path);
  }
  return out;
}

/** A12: writable objects that never ask for children, so a bare string passes. */
export function shapeless(rules) {
  const out = [];
  for (const { node, path, grants } of walk(rules)) {
    if (grants.length && kids(node).some(([k]) => k !== '$other') && !/hasChildren\(/.test(node['.validate'] ?? '')) out.push(path);
  }
  return out;
}
