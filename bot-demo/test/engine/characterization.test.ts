import { afterEach, describe, expect, it, vi } from 'vitest';
import { createInitialGameState } from '../../src/game/engine';
import { nextU32, seedFrom128 } from '../../src/game/rng';
import { canonicalJson } from '../../src/game/codec';
import { fnv1a64 } from '../../src/game/digest';
import type { GameState } from '../../src/types';
import { runScript } from './script';

// Characterization of the engine before Phase 0 (design D3 §2.10, S0).
//
// This version runs the pre-change engine, which reads Math.random,
// crypto.randomUUID and Date.now, with all three stubbed: Math.random returns u / 2^32
// for the sfc32 stream of a fixed seed, randomUUID returns 0, 1, 2, ... (so ids are
// ci_0, ci_1, ...), and Date.now a fixed time. The scripted game is pinned in
// fixtures/characterization.json: how many random numbers were drawn and ids made up
// to each step, the decks at the start, and every intermediate state as a digest
// (with ci_N spelled cN).

const RUNS = [
  { seed: '00000000000000000000000000000000', now: 1764745200000 }, // first draw < 2^31: p1 starts
  { seed: '0123456789abcdeffedcba9876543210', now: 1764748800000 }, // first draw >= 2^31: p2 starts
];

/** Digest of a state with ci_N ids spelled cN and the Phase 0 rng/nextId fields left out. */
function normalizedDigest(state: GameState): string {
  const rest: Record<string, unknown> = { ...state };
  delete rest.rng;
  delete rest.nextId;
  const text = canonicalJson(rest).replace(/\bci_(\d+)\b/g, 'c$1');
  return fnv1a64(canonicalJson(JSON.parse(text)));
}

function deckOrder(state: GameState, uid: string): string {
  const ps = state.player1 === uid ? state.p1State : state.p2State;
  return [...ps.hand, ...ps.deck].map(c => c.defId).join(' ');
}

afterEach(() => {
  vi.restoreAllMocks();
});

function recordRun(seed: string, now: number) {
  let rng = seedFrom128(seed);
  let draws = 0;
  let ids = 0;
  vi.spyOn(Math, 'random').mockImplementation(() => {
    const [u, next] = nextU32(rng);
    rng = next;
    draws++;
    return u / 4294967296;
  });
  vi.spyOn(globalThis.crypto, 'randomUUID').mockImplementation(
    () => String(ids++) as ReturnType<Crypto['randomUUID']>,
  );
  vi.spyOn(Date, 'now').mockReturnValue(now);

  const steps: Array<{ label: string; digest: string; ids: number; draws: number }> = [];
  const all = runScript(
    () => createInitialGameState('char-room', 'p1', 'p2'),
    ({ label, state }) => steps.push({ label, digest: normalizedDigest(state), ids, draws }),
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

describe('engine characterization (pre-change engine, stubbed randomness)', () => {
  it('matches the recorded fixture', async () => {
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
