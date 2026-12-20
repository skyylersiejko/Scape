// Cross-module invariants of the Phase 0 integration: values that two modules, or a
// module and the generated rules, must agree on. A drift here would show up only in
// a two-player match: a digest or a query the rules reject, or peers that build
// different genesis states.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { digest } from '../../src/game/digest';
import { createInitialGameState } from '../../src/game/engine';
import { defaultGameConfig } from '../../src/game/pending';
import { DIGEST_RE, LOBBY_QUERY_MAX, QUEUE_QUERY_MAX, onlineGameConfig } from '../../src/net/contract';
import { QUEUE_QUERY_LIMIT } from '../../src/net/matchmaking';
import { ONLINE_QUERY_LIMIT } from '../../src/net/presence';

interface RulesFile {
  rules: { presence: { '.read': string }; mm: { q: { '.read': string } } };
}

/** The committed rules (`npm run rules:check` keeps them equal to the generator's output). */
const RULES = JSON.parse(
  readFileSync(fileURLToPath(new URL('../../../database.rules.json', import.meta.url)), 'utf8'),
) as RulesFile;

/** The limitToFirst caps in a query `.read` rule. */
function queryCaps(rule: string): number[] {
  return [...rule.matchAll(/query\.limitToFirst <= (\d+)/g)].map((m) => Number(m[1]));
}

describe('online game config', () => {
  it('onlineGameConfig() (contract.ts) equals defaultGameConfig(true) (game/pending.ts)', () => {
    expect(onlineGameConfig()).toEqual(defaultGameConfig(true));
  });
});

describe('query caps', () => {
  it('the lobby asks for at most what the rules allow', () => {
    expect(ONLINE_QUERY_LIMIT).toBe(LOBBY_QUERY_MAX);
    expect(queryCaps(RULES.rules.presence['.read'])).toEqual([LOBBY_QUERY_MAX]);
  });

  it('the matchmaker asks the queue for at most what the rules allow', () => {
    expect(QUEUE_QUERY_LIMIT).toBe(QUEUE_QUERY_MAX);
    expect(queryCaps(RULES.rules.mm.q['.read'])).toEqual([QUEUE_QUERY_MAX]);
  });
});

describe('digests', () => {
  it("the engine's digests have the format the rules accept for head/h and actions/h", () => {
    const genesis = createInitialGameState('-NtestMatch000000001', 'pA', 'pB', 100, 100, {
      seed: '00112233445566778899aabbccddeeff',
      now: 1_764_770_000_000,
      cfg: onlineGameConfig(),
    });
    expect(digest(genesis, { timeless: true })).toMatch(DIGEST_RE);
    expect(digest(genesis)).toMatch(DIGEST_RE);
  });
});
