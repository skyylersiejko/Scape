// Which limits the online client runs on (Phase 0).
//
// The rules hard-code the production LIMITS (contract.ts). Emulator tests that
// must wait out a deadline (abandon, AFK) load rules built from shorter limits,
// and the client must then use the same values: the session's deadlines must
// match the rules' windows, and the timers are part of the genesis digest. So,
// only in emulator mode (`VITE_FB_MODE=emulator`), `VITE_FB_LIMITS=test`
// selects TEST_LIMITS and `VITE_FB_LIMITS=e2e` selects E2E_LIMITS; anything
// else gives LIMITS.
import { LIMITS, TEST_LIMITS, type Limits } from './contract';

/**
 * TEST_LIMITS with 6 s setup windows, for the two-browser suites (test/e2e/mp).
 * Their players reach each handshake step through the real UI, and the lobby
 * alone shows "Opponent found" for 1.5 s before the match opens: TEST_LIMITS'
 * 2 s windows (noShowMs, revealMs, ancientMs) leave too little room on a loaded
 * machine. Everything else, the turn timers included, is TEST_LIMITS.
 */
export const E2E_LIMITS: Limits = Object.freeze({ ...TEST_LIMITS, noShowMs: 6_000, revealMs: 6_000, ancientMs: 6_000 });

/** The limits for a Vite env. Pure: reads only `env`. */
export function resolveLimits(env: Readonly<Record<string, unknown>>): Limits {
  const value = (key: string) => (typeof env[key] === 'string' ? (env[key] as string).trim() : '');
  if (value('VITE_FB_MODE') !== 'emulator') return LIMITS;
  const kind = value('VITE_FB_LIMITS');
  return kind === 'test' ? TEST_LIMITS : kind === 'e2e' ? E2E_LIMITS : LIMITS;
}

/** The limits of this build, for the match session and the matchmaker. */
export function onlineLimits(): Limits {
  return resolveLimits(import.meta.env);
}
