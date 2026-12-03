import { describe, expect, it } from 'vitest';
import { LIMITS, TEST_LIMITS } from '../../src/net/contract';
import { onlineLimits, resolveLimits } from '../../src/net/limits';

// The client's limits switch (src/net/limits.ts): TEST_LIMITS only for an emulator
// build asked for them, so no other build can run on rules windows it was not built for.
describe('resolveLimits', () => {
  it('gives TEST_LIMITS for VITE_FB_LIMITS=test in emulator mode', () => {
    expect(resolveLimits({ VITE_FB_MODE: 'emulator', VITE_FB_LIMITS: 'test' })).toBe(TEST_LIMITS);
    expect(resolveLimits({ VITE_FB_MODE: ' emulator ', VITE_FB_LIMITS: 'test\n' })).toBe(TEST_LIMITS);
  });

  it('gives LIMITS without VITE_FB_LIMITS=test', () => {
    expect(resolveLimits({ VITE_FB_MODE: 'emulator' })).toBe(LIMITS);
    expect(resolveLimits({ VITE_FB_MODE: 'emulator', VITE_FB_LIMITS: '' })).toBe(LIMITS);
    for (const other of ['TEST', 'tests', 'production', 'true', '1']) {
      expect(resolveLimits({ VITE_FB_MODE: 'emulator', VITE_FB_LIMITS: other }), other).toBe(LIMITS);
    }
    expect(resolveLimits({ VITE_FB_MODE: 'emulator', VITE_FB_LIMITS: true })).toBe(LIMITS);
  });

  it('gives LIMITS outside emulator mode, whatever VITE_FB_LIMITS says', () => {
    expect(resolveLimits({ VITE_FB_LIMITS: 'test' })).toBe(LIMITS);
    for (const mode of ['', 'production', 'Emulator', 'emulators']) {
      expect(resolveLimits({ VITE_FB_MODE: mode, VITE_FB_LIMITS: 'test' }), mode).toBe(LIMITS);
    }
    expect(resolveLimits({})).toBe(LIMITS);
  });

  it('onlineLimits() applies the same choice to this build’s env', () => {
    expect(onlineLimits()).toBe(resolveLimits(import.meta.env));
    expect([LIMITS, TEST_LIMITS]).toContain(onlineLimits());
  });
});
