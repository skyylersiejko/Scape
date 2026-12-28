import { describe, expect, it } from 'vitest';
import { LIMITS, TEST_LIMITS, type Limits } from '../../src/net/contract';
import { E2E_LIMITS, onlineLimits, resolveLimits } from '../../src/net/limits';

// The client's limits switch (src/net/limits.ts): TEST_LIMITS or E2E_LIMITS only for an
// emulator build asked for them, so no other build can run on rules windows it was not built for.
describe('resolveLimits', () => {
  it('gives TEST_LIMITS for VITE_FB_LIMITS=test in emulator mode', () => {
    expect(resolveLimits({ VITE_FB_MODE: 'emulator', VITE_FB_LIMITS: 'test' })).toBe(TEST_LIMITS);
    expect(resolveLimits({ VITE_FB_MODE: ' emulator ', VITE_FB_LIMITS: 'test\n' })).toBe(TEST_LIMITS);
  });

  it('gives E2E_LIMITS for VITE_FB_LIMITS=e2e in emulator mode', () => {
    expect(resolveLimits({ VITE_FB_MODE: 'emulator', VITE_FB_LIMITS: 'e2e' })).toBe(E2E_LIMITS);
    expect(resolveLimits({ VITE_FB_MODE: ' emulator ', VITE_FB_LIMITS: 'e2e\n' })).toBe(E2E_LIMITS);
  });

  it('gives LIMITS for any other VITE_FB_LIMITS', () => {
    expect(resolveLimits({ VITE_FB_MODE: 'emulator' })).toBe(LIMITS);
    expect(resolveLimits({ VITE_FB_MODE: 'emulator', VITE_FB_LIMITS: '' })).toBe(LIMITS);
    for (const other of ['TEST', 'tests', 'E2E', 'e2e-short', 'production', 'true', '1']) {
      expect(resolveLimits({ VITE_FB_MODE: 'emulator', VITE_FB_LIMITS: other }), other).toBe(LIMITS);
    }
    expect(resolveLimits({ VITE_FB_MODE: 'emulator', VITE_FB_LIMITS: true })).toBe(LIMITS);
  });

  it('gives LIMITS outside emulator mode, whatever VITE_FB_LIMITS says', () => {
    for (const kind of ['test', 'e2e']) {
      expect(resolveLimits({ VITE_FB_LIMITS: kind }), kind).toBe(LIMITS);
      for (const mode of ['', 'production', 'Emulator', 'emulators']) {
        expect(resolveLimits({ VITE_FB_MODE: mode, VITE_FB_LIMITS: kind }), `${mode} ${kind}`).toBe(LIMITS);
      }
    }
    expect(resolveLimits({})).toBe(LIMITS);
  });

  it('onlineLimits() applies the same choice to this build’s env', () => {
    expect(onlineLimits()).toBe(resolveLimits(import.meta.env));
    expect([LIMITS, TEST_LIMITS, E2E_LIMITS]).toContain(onlineLimits());
  });
});

describe('E2E_LIMITS', () => {
  it('is TEST_LIMITS with longer setup windows, clocks and grace, and nothing else changed', () => {
    const keys = Object.keys(TEST_LIMITS) as Array<keyof Limits>;
    expect(Object.keys(E2E_LIMITS).sort()).toEqual([...keys].sort());
    const changed = keys.filter((k) => E2E_LIMITS[k] !== TEST_LIMITS[k]);
    expect(changed.sort()).toEqual([
      'ancientMs', 'answerClockMs', 'disputeWindowMs', 'gameClockMs', 'idleMs', 'noShowMs', 'revealMs', 'ropeMs', 'turnClockMs', 'turnGraceMs',
    ]);
    expect(E2E_LIMITS).toMatchObject({
      noShowMs: 6_000, revealMs: 6_000, ancientMs: 6_000, disputeWindowMs: 6_000,
      turnClockMs: 4_000, answerClockMs: 4_000, ropeMs: 2_000, idleMs: 10_000, gameClockMs: 120_000, turnGraceMs: 3_000,
    });
    // Longer than the tests' windows, still far shorter than production's.
    for (const k of changed) {
      expect(E2E_LIMITS[k], k).toBeGreaterThan(TEST_LIMITS[k]);
      expect(E2E_LIMITS[k], k).toBeLessThan(LIMITS[k]);
    }
    expect(Object.isFrozen(E2E_LIMITS)).toBe(true);
  });

  it('keeps the two claims of a timeout 3 s apart, and has the game answer for an idle player twice before they lose, long before their game clock ends', () => {
    // The player's own client claims at the deadline, the waiting player's turnGraceMs after it.
    expect(E2E_LIMITS.turnGraceMs).toBeGreaterThanOrEqual(3_000);
    expect(E2E_LIMITS.idleMs).toBeGreaterThan(2 * E2E_LIMITS.turnClockMs);
    expect(E2E_LIMITS.idleMs).toBeLessThan(E2E_LIMITS.gameClockMs / 5);
  });
});
