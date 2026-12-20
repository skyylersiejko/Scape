// Rows of the database as they are read: anything may stand there until it is checked.

/** A node with children: an object, and not a list. */
export function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export const isNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** A whole number from 0 on. */
export const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

/** A child of a row; undefined where there is none, or no row. */
export function field(row: unknown, key: string): unknown {
  return isObject(row) && Object.hasOwn(row, key) ? row[key] : undefined;
}

/** A row's field when it is a text, else null. */
export function textAt(row: unknown, key: string): string | null {
  const v = field(row, key);
  return typeof v === 'string' ? v : null;
}

/** A row's field when it is a number, else null. */
export function numberAt(row: unknown, key: string): number | null {
  const v = field(row, key);
  return isNumber(v) ? v : null;
}

/** These fields of a row when every one of them is a number, else null. */
export function numbersAt<const K extends string>(row: unknown, keys: readonly K[]): Record<K, number> | null {
  const numbers = {} as Record<K, number>;
  for (const key of keys) {
    const v = field(row, key);
    if (!isNumber(v)) return null;
    numbers[key] = v;
  }
  return numbers;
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
