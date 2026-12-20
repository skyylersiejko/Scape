// Rows of the database as they are read: anything may stand there until it is checked.

/** A node with children: an object, and not a list. */
export function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
