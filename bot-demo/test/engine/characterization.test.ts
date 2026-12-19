import { afterEach, describe, expect, it, vi } from 'vitest';
import { createInitialGameState } from '../../src/game/engine';
import { nextU32, seedFrom128, type RngState } from '../../src/game/rng';
import { canonicalJson } from '../../src/game/codec';
import { fnv1a64 } from '../../src/game/digest';
import type { GameState } from '../../src/types';
import { runScript } from './script';

// Characterization of the engine across the Phase 0 change (design D3 §2.10, S0).
//
// fixtures/characterization.json was recorded by commit 57eec662 ("test(engine): pin
// the pre-change engine's randomness with a fixture") on the engine as it was before
// Phase 0, with Math.random returning u / 2^32 for the sfc32 stream of each run's seed,
// crypto.randomUUID returning 0, 1, 2, ... (ids ci_0, ci_1, ...) and Date.now fixed.
// It pins, for every step of the scripted game, how many random numbers had been drawn
// and ids made, and a digest of the state with ci_N spelled cN.
//
// The engine now takes its randomness from state.rng, seeded by opts.seed, its ids from
// state.nextId (c0, c1, ...) and its start time from opts.now. Reproducing the fixture
// unchanged shows that only the random source changed: the same numbers are drawn in
// the same order at the same places, the same ids are made, and every state is the
// same. Math.random, crypto.randomUUID, crypto.getRandomValues and Date.now throw here,
// so the engine provably does not read them.
//
// Two rules changed on 19 Dec 2026, and the fixture stays as it was recorded: a Cancel on the
// stack names the card it takes (left out of the digest here; in the script it is the one the
// old engine took), and an Ancient's player keeps priority (the script hands it over).

const RUNS = [
  { seed: '00000000000000000000000000000000', now: 1764745200000 }, // first draw < 2^31: p1 starts
  { seed: '0123456789abcdeffedcba9876543210', now: 1764748800000 }, // first draw >= 2^31: p2 starts
];

/** Digest of a state with ci_N ids spelled cN, and the Phase 0 rng/nextId fields and what a Cancel takes left out. */
function normalizedDigest(state: GameState): string {
  const stack = state.stack.map(e => (e.cardDefId === 'cancel' ? { ...e, target: undefined } : e));
  const rest: Record<string, unknown> = { ...state, stack };
  delete rest.rng;
  delete rest.nextId;
  const text = canonicalJson(rest).replace(/\bci_(\d+)\b/g, 'c$1');
  return fnv1a64(canonicalJson(JSON.parse(text)));
}

function deckOrder(state: GameState, uid: string): string {
  const ps = state.player1 === uid ? state.p1State : state.p2State;
  return [...ps.hand, ...ps.deck].map(c => c.defId).join(' ');
}

/** Counts how many numbers the generator has drawn since the seed, by stepping a copy forward. */
function drawCounter(seed: string): (rng: RngState | undefined) => number {
  let ref = seedFrom128(seed);
  let draws = 0;
  return rng => {
    for (let guard = 0; guard < 10000; guard++) {
      if (rng && ref.every((w, i) => w === rng[i])) return draws;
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
  const all = runScript(
    () => createInitialGameState('char-room', 'p1', 'p2', 100, 100, { seed, now }),
    ({ label, state }) => steps.push({
      label, digest: normalizedDigest(state), ids: state.nextId!, draws: drawsAt(state.rng),
    }),
  );
  vi.restoreAllMocks();
  const genesis = all[0].state;
  return {
    seed,
    now,
    firstPlayer: genesis.currentTurn,
    startedAt: genesis.startedAt,
    p1Cards: deckOrder(genesis, 'p1'),
    p2Cards: deckOrder(genesis, 'p2'),
    steps,
  };
}

describe('engine characterization (seeded engine against the pre-change fixture)', () => {
  it('reproduces the fixture recorded on the pre-change engine', async () => {
    const fixture = {
      about: 'Scripted game (test/engine/script.ts) on the pre-Phase-0 engine with Math.random = u / 2^32 '
        + 'from sfc32(seed), crypto.randomUUID = 0, 1, 2, ... and Date.now = now. For each step, ids and draws '
        + 'count the ids made and random numbers drawn so far; digest is fnv1a64 of the canonical JSON with '
        + 'ci_N spelled cN and rng/nextId left out. p1Cards/p2Cards list hand then deck at the start.',
      runs: RUNS.map(({ seed, now }) => recordRun(seed, now)),
    };
    expect(fixture.runs[0].firstPlayer).toBe('p1');
    expect(fixture.runs[1].firstPlayer).toBe('p2');
    await expect(`${JSON.stringify(fixture, null, 2)}\n`).toMatchFileSnapshot('./fixtures/characterization.json');
  });
});
