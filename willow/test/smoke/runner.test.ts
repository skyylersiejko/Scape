import { describe, expect, it } from 'vitest';
import { createInitialGameState } from '../../src/game/engine';

// Proves that the test runner can load game code.
describe('test runner', () => {
  it('loads the engine', () => {
    const state = createInitialGameState('room', 'p1', 'p2');
    expect(state).toBeTruthy();
  });
});
