// Shared helpers for the engine tests (not a test file itself).

/**
 * Freezes a value and everything reachable from it, so any write in strict-mode code
 * (all ES modules) throws a TypeError. Typed arrays are left alone: they cannot be frozen.
 */
export function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object' || ArrayBuffer.isView(value)) return value;
  Object.freeze(value);
  for (const key of Object.keys(value as object)) deepFreeze((value as Record<string, unknown>)[key]);
  return value;
}
