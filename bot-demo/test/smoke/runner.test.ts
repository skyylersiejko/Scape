import { describe, expect, it } from 'vitest';
import { createInitialGameState } from '../../src/game/engine';

// Proves the test runner can load game code. Replaced by real suites in Phase 0.
describe('test runner', () => {
  it('loads the engine', () => {
    const state = createInitialGameState('room', 'p1', 'p2');
    expect(state).toBeTruthy();
  });
});
