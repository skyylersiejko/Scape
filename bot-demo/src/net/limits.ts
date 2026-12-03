// Which limits the online client runs on (Phase 0).
//
// The rules hard-code the production LIMITS (contract.ts). Emulator tests that
// must wait out a deadline (abandon, AFK) load rules built from TEST_LIMITS, and
// the client must then use the same values: the session's deadlines must match
// the rules' windows, and turnShownMs is part of the genesis digest. So
// `VITE_FB_LIMITS=test` selects TEST_LIMITS, only in emulator mode
// (`VITE_FB_MODE=emulator`); anything else gives LIMITS.
import { LIMITS, TEST_LIMITS, type Limits } from './contract';

/** The limits for a Vite env. Pure: reads only `env`. */
export function resolveLimits(env: Readonly<Record<string, unknown>>): Limits {
  const value = (key: string) => (typeof env[key] === 'string' ? (env[key] as string).trim() : '');
  return value('VITE_FB_MODE') === 'emulator' && value('VITE_FB_LIMITS') === 'test' ? TEST_LIMITS : LIMITS;
}

/** The limits of this build, for the match session and the matchmaker. */
export function onlineLimits(): Limits {
  return resolveLimits(import.meta.env);
}
