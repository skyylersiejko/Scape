// Everything the Phase 0 rules hard-code, taken from the contract
// (bot-demo/src/net/contract.ts, prose in docs/multiplayer/CONTRACT.md).
// contract.ts has no runtime imports, so plain Node 24 loads it through type
// stripping; nothing is copied by hand, and a contract change shows up as a
// stale database.rules.json (`npm run rules:check`).
import * as C from '../../../src/net/contract.ts';

/** Query caps of the two list reads (CONTRACT.md §4.1 and §4.2). */
export const LOBBY_QUERY_MAX = 200;
export const QUEUE_QUERY_MAX = 100;

/** The claim reasons the result rules know how to check. */
const LOG_WHYS = ['game', 'concede', 'afk', 'abandon'];
const SETUP_WHYS = ['noreveal', 'noancient'];
/**
 * The match modes the meta rule accepts. The contract knows 'ranked' too, but no
 * rule checks a ranked meta yet, so it stays refused until lib/ranked.mjs does.
 */
const RULED_MODES = ['casual'];

function sameSet(a, b) {
  return a.length === b.length && [...a].sort().join() === [...b].sort().join();
}

/**
 * The parameters of one rules build. `limits` defaults to the production
 * LIMITS; tests pass TEST_LIMITS (or their own) so deadlines are seconds long.
 */
export function rulesParams(limits = C.LIMITS) {
  for (const k of [
    'turnMs',
    'abandonMs',
    'noShowMs',
    'revealMs',
    'ancientMs',
    'confirmMs',
    'queueStaleMs',
    'queueMaxAgeMs',
    'staleMatchMs',
    'maxSeq',
    'actionMaxLen',
  ]) {
    const v = limits[k];
    if (!Number.isSafeInteger(v) || v <= 0) throw new Error(`rules: limits.${k} must be a positive integer, got ${v}`);
  }
  if (limits.maxSeq > C.ACTION_KEY_MAX_SEQ) {
    throw new Error(`rules: maxSeq ${limits.maxSeq} does not fit a 6-digit action key`);
  }

  // The result rules are written for exactly these reasons; a new reason in
  // the contract needs a new rule branch, so fail loudly instead of guessing.
  if (!sameSet(C.CLAIM_WHYS, [...LOG_WHYS, ...SETUP_WHYS])) {
    throw new Error(`rules: CLAIM_WHYS changed (${C.CLAIM_WHYS.join(', ')}); update lib/matches.mjs`);
  }
  if (!sameSet(C.FORFEIT_WHYS, ['abandon', 'noreveal', 'noancient'])) {
    throw new Error(`rules: FORFEIT_WHYS changed (${C.FORFEIT_WHYS.join(', ')}); update lib/matches.mjs`);
  }
  if (!sameSet(C.VOID_WHYS, ['noshow', 'noancient', 'stale', 'maxseq'])) {
    throw new Error(`rules: VOID_WHYS changed (${C.VOID_WHYS.join(', ')}); update lib/matches.mjs`);
  }
  if (!sameSet(C.MATCH_MODES, [...RULED_MODES, 'ranked'])) {
    throw new Error(`rules: MATCH_MODES changed (${C.MATCH_MODES.join(', ')}); update lib/matches.mjs`);
  }
  for (const t of ['concede', 'claimTimeout', 'claimAbandon']) {
    if (!C.ACTION_TYPES.includes(t)) throw new Error(`rules: action type ${t} is missing from ACTION_TYPES`);
  }

  return Object.freeze({
    version: C.PROTOCOL_VERSION,
    limits: Object.freeze({ ...limits }),
    re: Object.freeze({
      uid: C.UID_RE,
      mid: C.MATCH_ID_RE,
      hex64: C.HEX64_RE,
      digest: C.DIGEST_RE,
      guestName: C.GUEST_NAME_RE,
    }),
    vocab: Object.freeze({
      ancients: [...C.ANCIENT_IDS],
      actionTypes: [...C.ACTION_TYPES],
      modes: RULED_MODES,
      presenceStatuses: [...C.PRESENCE_STATUSES],
      claimWhys: [...C.CLAIM_WHYS],
      logWhys: LOG_WHYS,
      forfeitWhys: [...C.FORFEIT_WHYS],
      voidWhys: [...C.VOID_WHYS],
      disputeWhys: [...C.DISPUTE_WHYS],
    }),
    disputeWhyMaxLen: C.DISPUTE_WHY_MAX_LEN,
    lobbyQueryMax: LOBBY_QUERY_MAX,
    queueQueryMax: QUEUE_QUERY_MAX,
  });
}

export const PRODUCTION_LIMITS = C.LIMITS;
export const TEST_LIMITS = C.TEST_LIMITS;
