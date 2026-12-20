// An online match for the player's list of past games (screens/match/past.ts): written once its result
// is settled, a ranked one after the apply with its rating change, and one the player leaves earlier
// all the same. On the fake database of test/net/chat-fakes.ts; the row itself: test/net/pastGames.test.ts.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { LIMITS, type MatchMeta, type MatchResult } from '../../src/net/contract';
import * as chromeItems from '../../src/screens/match/chrome-items';
import type { MatchChromeContext } from '../../src/screens/match/chrome';
import { PAST_SETTLE_MS, matchPast } from '../../src/screens/match/past';
import { FakeServer, guest, settle } from '../net/chat-fakes';

const NOON = Date.UTC(2026, 11, 20, 12);
const MID = '-Nmatch0000000000001';
let server: FakeServer;

function mounted(mode: MatchMeta['mode'] = 'casual', me = 'ann') {
  const page = guest(server, me);
  const session = {
    mid: MID,
    limits: LIMITS,
    opponent: { uid: 'bob', name: 'Bob_1' },
    result: null as MatchResult | null,
    meta: (): MatchMeta => ({ a: 'ann', b: 'bob', mode, v: 1, at: NOON - 600_000 }),
    setup: () => ({ anc: { ann: { d: 'misty_isle', at: 1 }, bob: { d: 'nest_of_swarm', at: 1 } } }),
    state: () => ({ turnNumber: 11 }),
  };
  const item = matchPast.mount({ ...page.ctx, session: { ...session, result: () => session.result }, viewerUid: me } as unknown as MatchChromeContext);
  return {
    item, page,
    async now(result: MatchResult | null) {
      session.result = result;
      item.update!();
      await settle();
      return server.value(`past/${me}`);
    },
  };
}

const claim = (w: string, at = NOON - 60_000) => ({ w, why: 'game' as const, by: w, at, seq: 9, h: 'x' });

beforeEach(() => {
  vi.useFakeTimers({ now: NOON });
  vi.spyOn(console, 'warn');
  server = new FakeServer();
});
afterEach(() => {
  expect(console.warn).not.toHaveBeenCalled();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it('is one of the match screen\'s items, and draws nothing', () => {
  expect(Object.values(chromeItems)).toContain(matchPast);
  const { item } = mounted();
  expect(item.el).toBeUndefined();
  item.dispose();
});

it('a quick game: once it is final, and once only', async () => {
  const { now, page } = mounted();
  expect(await now(null)).toBeNull();
  expect(await now({ claim: claim('ann', server.now()) })).toBeNull(); // the opponent may still dispute it
  const final = { claim: claim('ann'), ok: { bob: NOON } };
  expect(await now(final)).toEqual({ k1: expect.objectContaining({ s: 1, m: MID, k: 'casual', o: 'bob', n: 'Bob_1', r: 'won', t: 11, l: 540 }) });
  await now(final);
  expect(page.log.filter((entry) => entry.startsWith('update'))).toHaveLength(1);
});

it('a ranked game waits for the apply, and takes its rating change from the history', async () => {
  const { now } = mounted('ranked');
  const final = { claim: claim('bob'), ok: { ann: NOON } };
  expect(await now(final)).toBeNull();
  server.put({ [`history/ann/${MID}`]: { o: 'bob', n: 'Bob_1', w: false, d: -11, r: 1189, why: 'game', at: NOON } });
  expect(await now({ ...final, applied: { w: 'bob', da: -11, db: 11, by: 'bob', at: NOON } }))
    .toEqual({ k1: expect.objectContaining({ k: 'ranked', r: 'lost', d: -11 }) });
});

it('a no contest at once, ranked too', async () => {
  const { now } = mounted('ranked');
  expect(await now({ void: { why: 'noshow', by: 'bob', at: NOON - 1_000 } })).toEqual({ k1: expect.objectContaining({ r: 'none' }) });
});

it('a player who leaves first: a final ranked game without its change, a claim once nobody can dispute it', async () => {
  const left = mounted('ranked');
  await left.now({ claim: claim('ann'), ok: { bob: NOON } });
  left.item.dispose();
  await settle();
  expect(server.value('past/ann/k1')).toMatchObject({ k: 'ranked', r: 'won' });
  expect(server.value('past/ann/k1')).not.toHaveProperty('d');

  server = new FakeServer();
  const early = mounted('casual', 'ann');
  const at = server.now();
  await early.now({ claim: claim('ann', at) });
  early.item.dispose();
  server.put({ [`matches/${MID}/result`]: { claim: claim('ann', at) } }); // the opponent never answered
  await settle(LIMITS.disputeWindowMs - 1_000);
  expect(server.value('past/ann')).toBeNull();
  await settle(PAST_SETTLE_MS + 1_000);
  expect(server.value('past/ann/k1')).toMatchObject({ m: MID, r: 'won' });
});

it('an admin who watches has no games to keep', async () => {
  const { now, item } = mounted('casual', 'adm');
  expect(await now({ claim: claim('ann'), ok: { bob: NOON } })).toBeNull();
  item.dispose();
  await settle(LIMITS.disputeWindowMs + PAST_SETTLE_MS);
  expect(server.value('past/adm')).toBeNull();
});
