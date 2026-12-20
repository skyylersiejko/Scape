// Rows of the database as they are read: anything may stand there until it is checked.

/** A node with children: an object, and not a list. */
export function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** A child of a row; undefined where there is none, or no row. */
export function field(row: unknown, key: string): unknown {
  return isObject(row) && Object.hasOwn(row, key) ? row[key] : undefined;
}

/** The children of a snapshot in the server's order, keys included (a val() of keys 0, 1, 2 is an array). */
export function childrenOf(snap: { forEach(action: (child: { key: string | null; val(): unknown }) => boolean | void): boolean }): Array<[string, unknown]> {
  const out: Array<[string, unknown]> = [];
  snap.forEach((child) => {
    if (child.key !== null) out.push([child.key, child.val()]);
  });
  return out;
}

/** The order of ids and keys, the same in every browser. */
export const byText = (x: string, y: string): number => (x < y ? -1 : x > y ? 1 : 0);
