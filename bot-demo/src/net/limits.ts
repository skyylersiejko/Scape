// Which limits the online client runs on.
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
 * TEST_LIMITS with more room where two real browsers race a deadline, for the
 * two-browser suites (test/e2e/mp), which run on loaded machines:
 * - 6 s setup windows (noShowMs, revealMs, ancientMs; TEST_LIMITS: 2 s): the
 *   players reach each handshake step through the real UI, and the lobby alone
 *   shows "Opponent found" for 1.5 s before the match opens;
 * - turnGraceMs 3 s, so turnMs 5 s (TEST_LIMITS: 1 s and 3 s): an idle player's
 *   own client claims its timeout at turnShownMs (2 s), and the waiting player's
 *   claim of the same turn now comes 3 s later instead of 1 s;
 * - disputeWindowMs 6 s (TEST_LIMITS: 2 s): a browser must notice a false claim,
 *   replay the game and dispute it inside this window;
 * - windowMs 15 s, shown 12 s (TEST_LIMITS: 9 s and 8 s): three turnMs, less the
 *   same grace.
 * Everything else is TEST_LIMITS: turnShownMs, earlyMs, afkLimit, abandonMs, …
 */
export const E2E_LIMITS: Limits = Object.freeze({
  ...TEST_LIMITS,
  turnGraceMs: 3_000,
  turnMs: 5_000,
  noShowMs: 6_000,
  revealMs: 6_000,
  ancientMs: 6_000,
  disputeWindowMs: 6_000,
  windowMs: 15_000,
  windowShownMs: 12_000,
});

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
