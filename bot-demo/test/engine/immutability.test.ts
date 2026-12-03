import { describe, expect, it } from 'vitest';
import {
  createInitialGameState, makeInstance, sanitizeGameState, stripUndefined, takeIds, takeInt, takeShuffle,
} from '../../src/game/engine';
import { canonicalJson, decodeState, encodeState, validateGameState } from '../../src/game/codec';
import { digest } from '../../src/game/digest';
import { isRngState, nextInt, nextU32, seedFrom128, shuffleWith } from '../../src/game/rng';
import type { GameConfig, GameState } from '../../src/types';
import { NOW, SEED, deepFreeze, rtdbRoundTrip, seeded, toLegacy } from './helpers';
import { runScript } from './script';

// Every function this module changed or added gets deep-frozen input: a write to it
// would throw in strict mode, and the input must read the same afterwards.

/** A deep snapshot that also records which properties exist (undefined ones included). */
function snapshot(v: unknown): string {
  return JSON.stringify(v, (_k, x) => (x === undefined ? '__undefined__' : x));
}

function unchanged<T>(input: T, use: (frozen: T) => unknown): void {
  const before = snapshot(input);
  const frozen = deepFreeze(input);
  expect(() => use(frozen)).not.toThrow();
  expect(snapshot(frozen)).toBe(before);
}

describe('immutability', () => {
  const steps = runScript(seeded());

  it('engine operations in the scripted game never write to their input', () => {
    // runScript hands each step the previous state frozen, so a write would throw.
    const frozenRun = runScript(seeded(), undefined, s => deepFreeze(s));
    expect(frozenRun.map(s => digest(s.state))).toEqual(steps.map(s => digest(s.state)));
    const legacyRun = runScript(() => toLegacy(seeded()()), undefined, s => deepFreeze(s));
    expect(legacyRun.length).toBe(steps.length);
  });

  it('createInitialGameState does not write to its options', () => {
    const cfg: GameConfig = { afkLimit: 0, strictWasp: false, timers: { priority: 30000, blocks: 30000, early: 10000, pregame: 60000 }, abandonMs: 60000 };
    unchanged({ seed: SEED, now: NOW, cfg }, opts => createInitialGameState('r', 'a', 'b', 100, 100, opts));
  });

  it('take helpers, sanitize, stripUndefined, the codec and the digest leave every state as it was', () => {
    for (const { state } of steps) {
      unchanged(state, s => {
        takeIds(s, 2);
        takeInt(s, 6);
        takeShuffle(s, s.p1State.deck);
        sanitizeGameState(s);
        stripUndefined(s);
        canonicalJson(s);
        encodeState(s);
        decodeState(s);
        validateGameState(s);
        digest(s);
        digest(s, { timeless: true });
      });
    }
  });

  it('sanitize and decode leave RTDB-shaped and legacy input as it was', () => {
    for (const { state } of steps.filter((_, i) => i % 5 === 0)) {
      unchanged(rtdbRoundTrip(stripUndefined(state)) as GameState, raw => {
        sanitizeGameState(raw);
        decodeState(raw);
      });
      unchanged(toLegacy(state), legacy => {
        sanitizeGameState(legacy);
        decodeState(legacy);
        takeIds(legacy, 1);
        takeShuffle(legacy, [1, 2, 3]);
      });
    }
  });

  it('the generator functions leave their state and items as they were', () => {
    const rng = seedFrom128(SEED);
    unchanged(rng, r => {
      nextU32(r);
      nextInt(r, 52);
      isRngState(r);
    });
    unchanged({ rng, items: ['a', 'b', 'c', 'd'] }, ({ rng: r, items }) => shuffleWith(r, items));
  });

  it('makeInstance returns a fresh object', () => {
    const a = makeInstance('insect', 'alice', 'c1');
    const b = makeInstance('insect', 'alice', 'c1');
    expect(a).toEqual(b);
    expect(a).not.toBe(b);
  });
});
