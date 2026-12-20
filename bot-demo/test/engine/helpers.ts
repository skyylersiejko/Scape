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
