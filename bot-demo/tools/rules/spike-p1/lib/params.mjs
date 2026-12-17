// Phase 1 spike: protocol v2 constants that contract.ts does not have yet
// (PLAN §3.2), next to the Phase 0 params they extend.
import * as C from '../../../../src/net/contract.ts';
import { rulesParams } from '../../lib/params.mjs';

export const PROD = Object.freeze({
  limits: Object.freeze({ ...C.LIMITS, disputeWindowMs: 180_000, maxActsPerPlayer: 1_499, windowMs: 180_000 }),
  rings: Object.freeze({ lobby: 500, dm: 100, mchat: 32 }),
});
export const TEST = Object.freeze({
  limits: Object.freeze({ ...C.TEST_LIMITS, disputeWindowMs: 2_000, maxActsPerPlayer: 29, windowMs: 9_000 }),
  rings: Object.freeze({ lobby: 8, dm: 4, mchat: 4 }),
});

export const VERSION = 2;
export const IMMEDIATE_WHYS = ['abandon', 'noreveal', 'noancient', 'concede'];
export const CLAIM_WHYS = ['game', 'concede', 'afk', 'abandon', 'noreveal', 'noancient'];
export const RATE_KINDS = ['chat', 'mchat', 'dm', 'fr', 'rep', 'blk', 'disp'];
export const EMOTES = ['gg', 'gl', 'hf', 'wp', 'hi', 'ty', 'sorry', 'oops', 'nice', 'wow', 'hmm', 'ouch'];
export const REPORT_WHYS = ['spam', 'abuse', 'cheat', 'name', 'other'];
export const MOD_ACTS = ['mute', 'unmute', 'del', 'ruling', 'review', 'dz', 'rban', 'flag'];
export const DISPUTE_REVIEWS = ['upheld', 'rejected', 'engine', 'unclear'];
export const CAPS = Object.freeze({
  rankedQueue: 100, lb: 100, history: 50, lobbyWindow: 50, dmWindow: 50, freq: 50, reports: 100, modlog: 200, disputes: 100,
});

/** The Phase 0 parameters with v2's version and constants. */
export function p1Params(which) {
  return Object.freeze({ ...rulesParams(which.limits), version: VERSION, rings: which.rings });
}
