// The values of /config, and what the database needs once before the launch.
// The shape is ScapeConfig in src/net/contract.ts; the meaning of every key is
// in docs/multiplayer/CONTRACT.md §4.14, whose table a test keeps equal to
// these values. Change a value here, then run tools/config/build.mjs.
//
// Plain Node 24 loads the two TypeScript files through type stripping.
import {
  PROTOCOL_VERSION,
  RANK_TITLES,
  RESERVED_USERNAMES,
  USERNAME_RESERVED,
  usernameKey,
  usernamePath,
} from '../../../src/net/contract.ts';
import { ELO_K, eloRows } from '../../../src/net/elo.ts';

/**
 * The production values, as approved in the Phase 1 plan (Appendix B).
 * @returns {import('../../../src/net/contract.ts').ScapeConfig}
 */
export function productionConfig() {
  return {
    version: { engine: PROTOCOL_VERSION },
    season: { k: 'S1', name: 'Season 1', start: 0 },
    flags: { ranked: true, chat: true, dm: true, chatRead: 'all', challenge: true },
    elo: { start: 1200, floor: 100, place: 10, K: ELO_K, rows: eloRows(ELO_K) },
    limits: {
      maxGap: 400,
      rankedPerDay: 20,
      pairPerDay: 3,
      pairingsPerDay: 6,
      maxOpenDisputes: 3,
      chatMs: 2_000,
      chatDay: 200,
      chatMaxLen: 280,
      chatMinAgeMs: 0,
      lobbyGapMs: 250,
      lobbySoftDay: 1_000,
      lobbySlowGapMs: 60_000,
      dmMs: 2_000,
      dmDay: 300,
      dmMaxLen: 280,
      dmnMs: 0,
      dmnDay: 20,
      mchatMs: 1_000,
      mchatDay: 500,
      mchatMaxLen: 140,
      mchatOpenMs: 21_600_000,
      frMs: 10_000,
      frDay: 20,
      repMs: 30_000,
      repDay: 20,
      blkMs: 1_000,
      blkDay: 30,
      dispMs: 600_000,
      dispDay: 20,
      chalMs: 5_000,
      chalDay: 100,
      chalAgainMs: 30_000,
    },
    titles: { ...RANK_TITLES },
    sp: { game: 10, firstWin: 30 },
    shop: { bone: 200, ink: 200 },
    cup: { win: 3, run: 4, loss: 1 },
  };
}

/**
 * The production values with caps a test reaches in a few writes and gaps it can
 * wait out. Seed it in every test namespace: a missing value closes its feature.
 * @returns {import('../../../src/net/contract.ts').ScapeConfig}
 */
export function testConfig() {
  const config = productionConfig();
  return {
    ...config,
    elo: { ...config.elo, place: 2 },
    limits: {
      ...config.limits,
      rankedPerDay: 4,
      pairPerDay: 2,
      pairingsPerDay: 3,
      chatMs: 300,
      chatDay: 4,
      lobbyGapMs: 100,
      lobbySoftDay: 6,
      lobbySlowGapMs: 1_000,
      dmMs: 300,
      dmDay: 4,
      dmnMs: 300,
      dmnDay: 3,
      mchatMs: 300,
      mchatDay: 4,
      mchatOpenMs: 5_000,
      frMs: 300,
      frDay: 3,
      repMs: 300,
      repDay: 3,
      blkMs: 300,
      blkDay: 3,
      dispMs: 300,
      dispDay: 3,
      chalMs: 300,
      chalDay: 5,
      chalAgainMs: 1_000,
    },
  };
}

/**
 * What the database needs once, besides /config, as one multi-path update from
 * the root: the reserved usernames, and the lobby chat's first head, without
 * which nobody can post. Apply it once, before the launch, and never again:
 * chat/g/h counts every message ever posted and must not go back.
 * @returns {Record<string, unknown>}
 */
export function launchSeed() {
  const seed = { 'chat/g/h': { s: 0, at: 0, d: 0, dn: 0 } };
  for (const name of RESERVED_USERNAMES) seed[usernamePath(usernameKey(name))] = USERNAME_RESERVED;
  return seed;
}
