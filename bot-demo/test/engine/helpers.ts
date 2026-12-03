// Shared helpers for the engine tests (not a test file itself).
import { createInitialGameState } from '../../src/game/engine';
import type { GameState } from '../../src/types';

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

export const SEED = '5eed5eed5eed5eed5eed5eed5eed5eed';
export const NOW = 1764770000000;

/** A genesis function for runScript: a seeded game between alice and bob. */
export const seeded = (seed = SEED, now = NOW) => (): GameState =>
  createInitialGameState('room-det', 'alice', 'bob', 100, 100, { seed, now });

// ─── A model of what Firebase RTDB does to a value ──────────────────────────
// Mirrors @firebase/database (node_modules/@firebase/database/dist/index.esm.js):
// writes with undefined, NaN or Infinity anywhere, or with a key containing . # $ / [ ]
// or a control character, are rejected (validateFirebaseData, INVALID_KEY_REGEX_);
// null, empty objects and empty arrays are not stored; and val() returns an object
// whose keys are all integers ("0", "1", …, no leading zeros) as an array when
// maxKey < 2 * numKeys, leaving holes where keys are missing (ChildrenNode.val).

const INVALID_KEY = /[[\].#$/\u0000-\u001F\u007F]/;
const INTEGER_KEY = /^(0|[1-9]\d*)$/;

function store(v: unknown, path: string): unknown {
  if (v === undefined) throw new Error(`RTDB write rejected: undefined at ${path}`);
  if (typeof v === 'number' && !Number.isFinite(v)) throw new Error(`RTDB write rejected: ${v} at ${path}`);
  if (v === null) return undefined;
  if (typeof v !== 'object') return v;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(v as object)) {
    if (key === '' || INVALID_KEY.test(key)) throw new Error(`RTDB write rejected: key ${JSON.stringify(key)} at ${path}`);
    const stored = store(item, `${path}/${key}`);
    if (stored !== undefined) out[key] = stored;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function read(v: unknown): unknown {
  if (v === null || typeof v !== 'object') return v;
  const obj: Record<string, unknown> = {};
  let numKeys = 0;
  let maxKey = 0;
  let allIntegerKeys = true;
  for (const [key, item] of Object.entries(v as object)) {
    obj[key] = read(item);
    numKeys++;
    if (allIntegerKeys && INTEGER_KEY.test(key)) maxKey = Math.max(maxKey, Number(key));
    else allIntegerKeys = false;
  }
  if (allIntegerKeys && maxKey < 2 * numKeys) {
    const array: unknown[] = [];
    for (const key of Object.keys(obj)) array[Number(key)] = obj[key];
    return array;
  }
  return obj;
}

/** `value` written to RTDB with set() and read back with val(). Throws where RTDB would. */
export function rtdbRoundTrip(value: unknown): unknown {
  const stored = store(value, '');
  return stored === undefined ? null : read(stored);
}

// ─── States as they were before Phase 0 ─────────────────────────────────────

let legacyCounter = 0;

/**
 * The same state as the pre-Phase-0 engine would hold it: every `c<n>` id replaced by a
 * fresh `ci_<uuid>` (unique across calls), and no rng or nextId. Goes through JSON, so
 * undefined fields are gone and nulls stay.
 */
export function toLegacy(state: GameState): GameState {
  const renamed = new Map<string, string>();
  const text = JSON.stringify(state).replace(/\bc(\d+)\b/g, id => {
    if (!renamed.has(id)) {
      const n = legacyCounter++;
      renamed.set(id, `ci_${(0x10000000 + n).toString(16)}-7e57-4a11-8000-${n.toString(16).padStart(12, '0')}`);
    }
    return renamed.get(id)!;
  });
  const legacy = JSON.parse(text) as Record<string, unknown>;
  delete legacy.rng;
  delete legacy.nextId;
  return legacy as unknown as GameState;
}
