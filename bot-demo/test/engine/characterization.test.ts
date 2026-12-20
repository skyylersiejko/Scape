import { afterEach, expect, it, vi } from 'vitest';
import { digest } from '../../src/game/digest';
import { createInitialGameState } from '../../src/game/engine';
import { nextU32, seedFrom128, type RngState } from '../../src/game/rng';
import { runScript } from './script';

// The scripted game (script.ts), step by step, against its record in
// fixtures/characterization.json: the digest of every state, and how many random numbers had been
// drawn and ids made by then. When a move does something else than it did, the record shows the
// first step that differs. After a change of the rules, look at that step, then record again:
// npx vitest run test/engine/characterization.test.ts -u
//
// Math.random, crypto and Date.now throw here: the engine takes its random numbers and ids from the
// state, and its start time from whoever makes the game.

const RUNS = [
  { seed: '00000000000000000000000000000000', now: 1764745200000 }, // first draw < 2^31: p1 starts
  { seed: '0123456789abcdeffedcba9876543210', now: 1764748800000 }, // first draw >= 2^31: p2 starts
];

/** Counts how many numbers the generator has drawn since the seed, by stepping a copy forward. */
function drawCounter(seed: string): (rng: RngState) => number {
  let ref = seedFrom128(seed);
  let draws = 0;
  return rng => {
    for (let guard = 0; guard < 10000; guard++) {
      if (ref.every((w, i) => w === rng[i])) return draws;
      [, ref] = nextU32(ref);
      draws++;
    }
    throw new Error('state.rng is not on the seed\'s stream');
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

function recordRun(seed: string, now: number) {
  const forbid = (name: string) => () => {
    throw new Error(`the engine read ${name}`);
  };
  vi.spyOn(Math, 'random').mockImplementation(forbid('Math.random'));
  vi.spyOn(globalThis.crypto, 'randomUUID').mockImplementation(forbid('crypto.randomUUID'));
  vi.spyOn(globalThis.crypto, 'getRandomValues').mockImplementation(forbid('crypto.getRandomValues'));
  vi.spyOn(Date, 'now').mockImplementation(forbid('Date.now'));

  const drawsAt = drawCounter(seed);
  const steps: Array<{ label: string; digest: string; ids: number; draws: number }> = [];
  const genesis = runScript(
    () => createInitialGameState('char-room', 'p1', 'p2', 100, 100, { seed, now }),
    ({ label, state }) => steps.push({ label, digest: digest(state), ids: state.nextId, draws: drawsAt(state.rng) }),
  )[0].state;
  vi.restoreAllMocks();
  return { seed, now, firstPlayer: genesis.currentTurn, steps };
}

it('the scripted game reaches the same states as on record, with the same random numbers and ids', async () => {
  const runs = RUNS.map(({ seed, now }) => recordRun(seed, now));
  expect(runs.map(r => r.firstPlayer)).toEqual(['p1', 'p2']);
  await expect(`${JSON.stringify(runs, null, 2)}\n`).toMatchFileSnapshot('./fixtures/characterization.json');
});
