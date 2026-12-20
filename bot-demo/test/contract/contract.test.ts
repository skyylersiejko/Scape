import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ANCIENTS } from '../../src/game/constants';
import { ACTION_FAMILIES } from '../../src/game/actions/types';
import { E2E_LIMITS } from '../../src/net/limits';
import {
  ACTION_KEY_MAX_SEQ,
  ACTION_TYPES,
  ANCIENT_IDS,
  BUDGET_FREE_ACTIONS,
  CLAIM_WHYS,
  END_REASONS,
  FINAL_AT_ONCE_WHYS,
  FORFEIT_WHYS,
  HISTORY_WHYS,
  LIMITS,
  PROTOCOL_VERSION,
  TEST_LIMITS,
  TOP_LEVEL_NAMES,
  actionEntries,
  actionKey,
  actionPath,
  actionsPath,
  activePath,
  claimPath,
  claimWhyFor,
  commitPath,
  disputePath,
  headAfter,
  headPath,
  isDigest,
  isDisputed,
  isGuestName,
  isHex64,
  isMatchId,
  isSettled,
  isUid,
  matchOutcome,
  matchPath,
  matchPresencePath,
  metaPath,
  moveUpdate,
  okPath,
  onlineGameConfig,
  otherPlayer,
  pairUpdate,
  parseActionKey,
  pickPath,
  pickUpdate,
  presencePath,
  queueClaimPath,
  queueEntryPath,
  resultPath,
  revealPath,
  setupPath,
  startUpdate,
  utcDay,
  voidPath,
  type ClaimWhy,
  type Limits,
  type MatchHead,
  type MatchResult,
  type MoveWrite,
} from '../../src/net/contract';

const MID = '-NtestMatch000000001';
const TS = { '.sv': 'timestamp' }; // what firebase's serverTimestamp() returns
const CONTRACT_TS = fileURLToPath(new URL('../../src/net/contract.ts', import.meta.url));
const TYPES_TS = fileURLToPath(new URL('../../src/game/actions/types.ts', import.meta.url));

function hasUndefined(v: unknown): boolean {
  if (v === undefined) return true;
  if (v === null || typeof v !== 'object') return false;
  return Object.values(v).some(hasUndefined);
}

describe('limits', () => {
  const keys = Object.keys(LIMITS).sort();

  it('production, test and two-browser limits have the same names and are frozen', () => {
    for (const l of [LIMITS, TEST_LIMITS, E2E_LIMITS]) {
      expect(Object.keys(l).sort()).toEqual(keys);
      expect(Object.isFrozen(l)).toBe(true);
    }
  });

  it.each([
    ['LIMITS', LIMITS],
    ['TEST_LIMITS', TEST_LIMITS],
    ['E2E_LIMITS', E2E_LIMITS],
  ] as const)('%s holds the invariants', (_name, l: Limits) => {
    for (const k of keys) {
      const v = l[k as keyof Limits];
      expect(Number.isSafeInteger(v) && v > 0, k).toBe(true);
    }
    expect(l.turnMs).toBe(l.turnShownMs + l.turnGraceMs);
    // The turn window: the same grace as a turn, and room for at least three full turns in it.
    expect(l.windowShownMs).toBe(l.windowMs - l.turnGraceMs);
    expect(l.windowMs).toBeGreaterThanOrEqual(3 * l.turnMs);
    // The budget: both players at theirs still leave the log room for a concede or a claim.
    expect(l.maxActsPerPlayer).toBe(l.maxSeq / 2 - 1);
    expect(l.maxSeq).toBeLessThanOrEqual(ACTION_KEY_MAX_SEQ);
    expect(l.actionMaxLen).toBe(512);
    const cfg = onlineGameConfig(l);
    for (const [kind, ms] of Object.entries(cfg.timers)) {
      if (kind !== 'pregame') expect(ms, kind).toBeLessThanOrEqual(l.turnShownMs);
    }
    expect(cfg.timers.pregame).toBe(l.ancientMs);
  });

  it('uses the approved defaults, and protocol version 3', () => {
    expect(LIMITS.turnShownMs).toBe(30_000);
    expect(LIMITS.earlyMs).toBe(10_000);
    expect(LIMITS.afkLimit).toBe(3);
    expect(LIMITS.abandonMs).toBe(90_000);
    expect(LIMITS.ancientMs).toBe(60_000);
    expect(LIMITS.disputeWindowMs).toBe(180_000);
    expect(LIMITS.windowMs).toBe(180_000);
    expect(LIMITS.maxActsPerPlayer).toBe(1_499);
    expect(PROTOCOL_VERSION).toBe(3);
  });

  it('in production, a staller cannot run a match into a stale void, and an offline opponent could have been abandoned first', () => {
    // Every action of the budget at the very end of its turn still ends before the match is stale.
    expect(LIMITS.maxActsPerPlayer * LIMITS.turnMs).toBe(67_455_000);
    expect(LIMITS.maxActsPerPlayer * LIMITS.turnMs).toBeLessThan(LIMITS.staleMatchMs);
    // A false claim against an offline player gains nothing over the abandon claim that was open before it is final.
    expect(LIMITS.disputeWindowMs).toBeGreaterThan(LIMITS.abandonMs);
  });

  it('builds one online GameState.cfg', () => {
    expect(onlineGameConfig()).toEqual({
      afkLimit: 3,
      timers: { priority: 30_000, blocks: 30_000, pregame: 60_000 },
      windowMs: 180_000,
      windowShownMs: 165_000,
    });
    expect(onlineGameConfig()).toEqual(onlineGameConfig(LIMITS));
    expect(onlineGameConfig()).not.toBe(onlineGameConfig());
  });
});

describe('vocabularies', () => {
  it('ANCIENT_IDS equals the game constants', () => {
    expect([...ANCIENT_IDS]).toEqual(ANCIENTS);
  });

  it('ACTION_TYPES lists the 30 GameAction types in the order of types.ts', () => {
    expect(new Set(ACTION_TYPES).size).toBe(30);
    expect([...ACTION_TYPES].sort()).toEqual(Object.values(ACTION_FAMILIES).flat().slice().sort());
    const src = readFileSync(TYPES_TS, 'utf8');
    const union = src.slice(src.indexOf('export type GameAction ='), src.indexOf('export type ActionType'));
    const order = [...union.matchAll(/\{ t: '([A-Za-z]+)'/g)].map((m) => m[1]);
    expect(order).toEqual([...ACTION_TYPES]);
  });

  it('claimWhyFor maps every end reason to a claim reason, and the pregame abort to none', () => {
    const want: Record<string, string | null> = {
      life: 'game',
      landscapes: 'game',
      imagination: 'game',
      everyKind: 'game',
      deck: 'game',
      noLandscapes: 'game',
      finalBlow: 'game',
      concede: 'concede',
      afk: 'afk',
      abandon: 'abandon',
      noancient: null,
    };
    expect([...END_REASONS].sort()).toEqual(Object.keys(want).sort());
    for (const r of END_REASONS) {
      expect(claimWhyFor(r), r).toBe(want[r]);
      const why = claimWhyFor(r);
      if (why !== null) expect(CLAIM_WHYS, r).toContain(why);
    }
    expect(claimWhyFor(undefined)).toBe('game');
    expect(claimWhyFor('somethingNew')).toBe('game');
  });
});

describe('the vocabularies of claims, forfeits and free moves', () => {
  it('a missed Ancient pick is a forfeit, and a concede is final without one', () => {
    expect(CLAIM_WHYS).toEqual(['game', 'concede', 'afk', 'abandon', 'noreveal', 'noancient']);
    expect([...FORFEIT_WHYS].sort()).toEqual(['abandon', 'noancient', 'noreveal']);
    expect([...FINAL_AT_ONCE_WHYS].sort()).toEqual([...FORFEIT_WHYS, 'concede'].sort());
    for (const why of FINAL_AT_ONCE_WHYS) expect(CLAIM_WHYS, why).toContain(why);
    // The two whose truth only a replay can show wait for the opponent or the window.
    expect(CLAIM_WHYS.filter((w) => !(FINAL_AT_ONCE_WHYS as readonly string[]).includes(w))).toEqual(['game', 'afk']);
  });

  it('a history row says why its game ended, or that an admin ruled it', () => {
    expect(HISTORY_WHYS).toEqual([...CLAIM_WHYS, 'ruled']);
  });

  it('the action budget never stops a player from leaving or claiming a deadline', () => {
    expect([...BUDGET_FREE_ACTIONS].sort()).toEqual(['claimAbandon', 'claimTimeout', 'concede']);
    for (const t of BUDGET_FREE_ACTIONS) expect(ACTION_TYPES, t).toContain(t);
  });

  it('top-level names: unique, none of the old Scape\'s, none that reads back as an array', () => {
    expect(new Set(TOP_LEVEL_NAMES).size).toBe(TOP_LEVEL_NAMES.length);
    for (const name of TOP_LEVEL_NAMES) expect(name, name).toMatch(/^[a-z]+$/);
    // CONTRACT.md §1: the names the old Scape used in the same database.
    const legacy = ['users', 'challenges', 'gameRooms', 'chats', 'friendRequests', 'tournaments', 'globalChat', 'announcements', 'matchmakingQueue'];
    expect(TOP_LEVEL_NAMES.filter((n) => legacy.includes(n))).toEqual([]);
  });
});

describe('formats', () => {
  it('uids', () => {
    for (const v of ['p1', 'alice', 'aB3dE6gH9jK2mN5pQ8sT1vW4yZ7b', 'a'.repeat(128)]) expect(isUid(v), v).toBe(true);
    for (const v of ['', 'a'.repeat(129), 'bot_opponent', 'a-b', 'a/b', 'a.b', 'a b', 'ü', 1, null]) expect(isUid(v), String(v)).toBe(false);
  });

  it('match ids are 20-character push ids', () => {
    for (const v of [MID, '-NkZ3x9_aB-cD4eF5gH6', 'abcdefghijklmnopqrst']) expect(isMatchId(v), v).toBe(true);
    for (const v of ['m1', `${MID}x`, MID.slice(1), '-NtestMatch00000000/', '-NtestMatch00000000.', 7]) {
      expect(isMatchId(v), String(v)).toBe(false);
    }
  });

  it('hex, digests and guest names', () => {
    expect(isHex64('0'.repeat(64))).toBe(true);
    expect(isHex64('A'.repeat(64))).toBe(false);
    expect(isHex64('0'.repeat(63))).toBe(false);
    expect(isDigest('0123456789abcdef')).toBe(true);
    expect(isDigest('0123456789abcdef0')).toBe(false);
    expect(isDigest('')).toBe(false);
    expect(isDigest('ABC')).toBe(false);
    for (const v of ['Guest-1', 'Guest-0042', 'Guest-123456']) expect(isGuestName(v), v).toBe(true);
    for (const v of ['Guest-', 'guest-1', 'Guest-1234567', 'Guest-12a', 'Willow', 'Guest 1']) expect(isGuestName(v), v).toBe(false);
  });
});

describe('action keys', () => {
  it('are s + 6 zero-padded digits and round-trip', () => {
    expect(actionKey(1)).toBe('s000001');
    expect(actionKey(42)).toBe('s000042');
    expect(actionKey(LIMITS.maxSeq)).toBe('s003000');
    expect(actionKey(ACTION_KEY_MAX_SEQ)).toBe('s999999');
    for (const n of [1, 9, 10, 99, 100, 999, 1000, 9999, 10000, 99999, 100000, 999999]) {
      expect(parseActionKey(actionKey(n))).toBe(n);
      expect(actionKey(n)).toHaveLength(7);
    }
  });

  it('match the rules ternary KEY(x)', () => {
    const KEY = (x: number) =>
      's' + (x < 10 ? '00000' : x < 100 ? '0000' : x < 1000 ? '000' : x < 10000 ? '00' : x < 100000 ? '0' : '') + x;
    for (let n = 1; n <= 3000; n++) expect(actionKey(n)).toBe(KEY(n));
    for (const n of [9999, 10000, 99999, 100000, 999999]) expect(actionKey(n)).toBe(KEY(n));
  });

  it('sort as strings in seq order', () => {
    const ns = [1, 2, 10, 9, 100, 99, 3000, 1000];
    expect(ns.map(actionKey).sort()).toEqual([...ns].sort((a, b) => a - b).map(actionKey));
  });

  it('reject anything else', () => {
    for (const n of [0, -1, 1.5, ACTION_KEY_MAX_SEQ + 1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => actionKey(n), String(n)).toThrow(/bad action seq/);
    }
    for (const k of ['s1', 's0000001', 's000000', 'S000001', 'x000001', '000001', 's00000a', '', 1, null, undefined]) {
      expect(parseActionKey(k), String(k)).toBeNull();
    }
  });
});

describe('paths', () => {
  it('builds every path from the root', () => {
    expect(presencePath('p1')).toBe('presence/p1');
    expect(queueEntryPath('p1')).toBe('mm/q/p1');
    expect(queueClaimPath('p1')).toBe('mm/q/p1/claim');
    expect(activePath('p1')).toBe('active/p1');
    expect(matchPath(MID)).toBe(`matches/${MID}`);
    expect(metaPath(MID)).toBe(`matches/${MID}/meta`);
    expect(setupPath(MID)).toBe(`matches/${MID}/setup`);
    expect(commitPath(MID, 'p1')).toBe(`matches/${MID}/setup/c/p1`);
    expect(revealPath(MID, 'p1')).toBe(`matches/${MID}/setup/r/p1`);
    expect(pickPath(MID, 'p2')).toBe(`matches/${MID}/setup/anc/p2`);
    expect(headPath(MID)).toBe(`matches/${MID}/head`);
    expect(actionsPath(MID)).toBe(`matches/${MID}/actions`);
    expect(actionPath(MID, 1)).toBe(`matches/${MID}/actions/s000001`);
    expect(actionPath(MID, 3000)).toBe(`matches/${MID}/actions/s003000`);
    expect(matchPresencePath(MID, 'p2')).toBe(`matches/${MID}/presence/p2`);
    expect(resultPath(MID)).toBe(`matches/${MID}/result`);
    expect(claimPath(MID)).toBe(`matches/${MID}/result/claim`);
    expect(okPath(MID, 'p1')).toBe(`matches/${MID}/result/ok/p1`);
    expect(disputePath(MID, 'p2')).toBe(`matches/${MID}/result/dispute/p2`);
    expect(voidPath(MID)).toBe(`matches/${MID}/result/void`);
  });

  it('throws on malformed segments instead of addressing another node', () => {
    for (const uid of ['', 'a/b', '../x', 'a.b', 'a#b', 'a$b', 'a[b]', 'bot_opponent', 'a'.repeat(129)]) {
      expect(() => presencePath(uid), uid).toThrow(/bad uid/);
      expect(() => commitPath(MID, uid), uid).toThrow(/bad uid/);
      expect(() => activePath(uid), uid).toThrow(/bad uid/);
    }
    for (const mid of ['m1', '', `${MID}/x`, MID.slice(0, 19), `${MID}0`]) {
      expect(() => headPath(mid), mid).toThrow(/bad match id/);
      expect(() => actionPath(mid, 1), mid).toThrow(/bad match id/);
    }
    for (const n of [0, -1, 2.5, 1_000_000]) expect(() => actionPath(MID, n), String(n)).toThrow(/bad action seq/);
    expect(() => presencePath(undefined as unknown as string)).toThrow(/bad uid/);
  });
});

describe('update builders', () => {
  it('pairUpdate writes meta, both claims and both locks', () => {
    const u = pairUpdate(MID, 'p1', 'p2', TS);
    expect(u).toEqual({
      [metaPath(MID)]: { a: 'p1', b: 'p2', mode: 'casual', v: PROTOCOL_VERSION, at: TS },
      'mm/q/p1/claim': { by: 'p1', m: MID },
      'mm/q/p2/claim': { by: 'p1', m: MID },
      'active/p1': MID,
      'active/p2': MID,
    });
    expect(u['mm/q/p1/claim']).not.toBe(u['mm/q/p2/claim']);
    expect(hasUndefined(u)).toBe(false);
    expect(() => pairUpdate(MID, 'p1', 'p1', TS)).toThrow(/themselves/);
    expect(() => pairUpdate('m1', 'p1', 'p2', TS)).toThrow(/bad match id/);
  });

  it('pickUpdate and startUpdate', () => {
    expect(pickUpdate(MID, 'p2', 'misty_isle', TS)).toEqual({ [pickPath(MID, 'p2')]: { d: 'misty_isle', at: TS } });
    expect(startUpdate(MID, 'p2', 'p1', 'abc', TS)).toEqual({
      [headPath(MID)]: { seq: 0, by: 'p2', at: TS, toAct: 'p1', h: 'abc', na: 0, nb: 0, ws: TS },
    });
    expect(() => startUpdate(MID, 'p2', '', 'abc', TS)).toThrow(/start marker/);
    const merged = { ...pickUpdate(MID, 'p2', 'misty_isle', TS), ...startUpdate(MID, 'p2', 'p1', 'abc', TS) };
    expect(Object.keys(merged)).toEqual([pickPath(MID, 'p2'), headPath(MID)]);
  });

  describe('head counters', () => {
    const meta = { a: 'p1', b: 'p2' };
    /** The head after move 11: p1 has the turn since 1,000. */
    const head = { seq: 11, toAct: 'p1', na: 4, nb: 7, ws: 1_000 };
    const move = { mid: MID, seq: 12, by: 'p1', a: '{"t":"passPriority"}', h: 'd1', toAct: 'p1' } as const;
    const counters = (over: Partial<MoveWrite>, before = head) => {
      const { na, nb, ws } = moveUpdate({ ...move, ...over }, TS, { meta, head: before })[headPath(MID)] as MatchHead;
      return { na, nb, ws };
    };

    it('count the mover, and keep the stored window exactly while the turn stays', () => {
      expect(counters({})).toEqual({ na: 5, nb: 7, ws: 1_000 });
      // p2 times p1 out, and p1 still has the turn: p2's move is counted, p1's window goes on.
      expect(counters({ by: 'p2', a: '{"t":"claimTimeout"}' })).toEqual({ na: 4, nb: 8, ws: 1_000 });
      // The first move after the start marker.
      expect(counters({ seq: 1, by: 'p2', toAct: 'p2' }, { seq: 0, toAct: 'p2', na: 0, nb: 0, ws: 900 })).toEqual({ na: 0, nb: 1, ws: 900 });
    });

    it('start a new window, at the server\'s time, when the turn changes hands or the game ends', () => {
      expect(counters({ toAct: 'p2' })).toEqual({ na: 5, nb: 7, ws: TS });
      expect(counters({ toAct: '', claim: { w: 'p1', why: 'game' } })).toEqual({ na: 5, nb: 7, ws: TS });
    });

    it('can\'t be built on the wrong head, by a stranger, or from a head without them', () => {
      expect(() => counters({}, { ...head, seq: 12 })).toThrow(/does not follow/);
      expect(() => counters({}, { ...head, seq: 10 })).toThrow(/does not follow/);
      expect(() => counters({ by: 'p3' })).toThrow(/not in this match/);
      // What a head of version 1 looks like, read past the types.
      expect(() => moveUpdate(move, TS, { meta, head: { seq: 11, toAct: 'p1' } as MatchHead })).toThrow(/no counters/);
    });
  });

  it('headAfter: what the writer stores with the server\'s stamp is what a reader works out with the entry\'s own time', () => {
    const before = { meta: { a: 'p1', b: 'p2' }, head: { seq: 4, toAct: 'p1', na: 2, nb: 2, ws: 1_000 } };
    const move = { seq: 5, by: 'p1', toAct: 'p2', h: 'd1' } as const;
    const counted = { seq: 5, by: 'p1', toAct: 'p2', h: 'd1', na: 3, nb: 2 };
    expect(headAfter(before, move, TS)).toEqual({ ...counted, at: TS, ws: TS });
    expect(headAfter(before, move, 2_000)).toEqual({ ...counted, at: 2_000, ws: 2_000 });
    // The turn stays: its window goes on from the stored time.
    expect(headAfter(before, { ...move, toAct: 'p1' }, 2_000)).toEqual({ ...counted, toAct: 'p1', at: 2_000, ws: 1_000 });
  });

  it('moveUpdate writes the action and head together, with one stamp', () => {
    const before = { meta: { a: 'p1', b: 'p2' }, head: { seq: 4, toAct: 'p1', na: 2, nb: 2, ws: 1_000 } };
    const move = { mid: MID, seq: 5, a: '{"t":"passPriority"}', h: 'd1', toAct: 'p2' } as const;
    const u = moveUpdate({ ...move, by: 'p1' }, TS, before);
    expect(u).toEqual({
      // The writer as a seat: the head names the player.
      [actionPath(MID, 5)]: { by: 'a', a: '{"t":"passPriority"}', at: TS, h: 'd1' },
      [headPath(MID)]: { seq: 5, by: 'p1', at: TS, toAct: 'p2', h: 'd1', na: 3, nb: 2, ws: TS },
    });
    expect(moveUpdate({ ...move, by: 'p2' }, TS, before)[actionPath(MID, 5)]).toMatchObject({ by: 'b' });
    expect(Object.keys(u)).toEqual([`matches/${MID}/actions/s000005`, `matches/${MID}/head`]);
    expect(hasUndefined(u)).toBe(false);
  });

  it('moveUpdate carries the claim exactly when the move ends the game', () => {
    const before = { meta: { a: 'p1', b: 'p2' }, head: { seq: 8, toAct: 'p1', na: 4, nb: 4, ws: 1_000 } };
    const u = moveUpdate(
      { mid: MID, seq: 9, by: 'p2', a: '{"t":"concede"}', h: 'd9', toAct: '', claim: { w: 'p1', why: 'concede' } },
      TS,
      before,
    );
    expect(u[claimPath(MID)]).toEqual({ w: 'p1', why: 'concede', by: 'p2', at: TS, seq: 9, h: 'd9' });
    expect((u[headPath(MID)] as { toAct: string }).toAct).toBe('');
    expect(hasUndefined(u)).toBe(false);
    expect(() =>
      moveUpdate({ mid: MID, seq: 9, by: 'p2', a: '{"t":"concede"}', h: 'd9', toAct: '' }, TS, before),
    ).toThrow(/claim/);
    expect(() =>
      moveUpdate(
        { mid: MID, seq: 9, by: 'p2', a: '{"t":"endTurn"}', h: 'd9', toAct: 'p1', claim: { w: 'p1', why: 'game' } },
        TS,
        before,
      ),
    ).toThrow(/claim/);
  });
});

describe('helpers', () => {
  it('otherPlayer', () => {
    const meta = { a: 'p1', b: 'p2' };
    expect(otherPlayer(meta, 'p1')).toBe('p2');
    expect(otherPlayer(meta, 'p2')).toBe('p1');
    expect(otherPlayer(meta, 'p3')).toBe('');
  });

  it('utcDay is the rules\' (now - now % 86400000) / 86400000', () => {
    const DAY = (now: number) => (now - (now % 86400000)) / 86400000;
    const midnight = Date.UTC(2026, 11, 17);
    for (const t of [0, 1, midnight - 1, midnight, midnight + 1, midnight + 86_399_999, midnight + 86_400_000, Date.UTC(2026, 11, 17, 23, 59, 59, 999)]) {
      expect(utcDay(t), String(t)).toBe(DAY(t));
    }
    expect(utcDay(midnight)).toBe(utcDay(midnight - 1) + 1);
    expect(utcDay(Date.UTC(1970, 0, 2))).toBe(1);
  });

  it('actionEntries sorts action keys and drops everything else', () => {
    const raw = { s000010: 'ten', s000002: 'two', s000001: 'one', '1': 'int', s1: 'short', s000000: 'zero', x: 1, s000003: null };
    expect(actionEntries(raw)).toEqual([
      [1, 'one'],
      [2, 'two'],
      [10, 'ten'],
    ]);
    expect(actionEntries(null)).toEqual([]);
    expect(actionEntries(undefined)).toEqual([]);
    expect(actionEntries('s000001')).toEqual([]);
    expect(actionEntries([null, 'a', 'b'])).toEqual([]);
  });
});

describe('matchOutcome mirrors FINAL v2', () => {
  const meta = { a: 'p1', b: 'p2' };
  const t = 1_000_000;
  const claimOf = (why: ClaimWhy) => ({ w: 'p1', why, by: 'p1', at: t, seq: 40, h: 'd' });
  const claim = claimOf('game');
  const W = LIMITS.disputeWindowMs;

  it('open, and no contest', () => {
    expect(matchOutcome(meta, undefined, t)).toEqual({ kind: 'open' });
    expect(matchOutcome(meta, {}, t)).toEqual({ kind: 'open' });
    expect(matchOutcome(meta, { void: { why: 'noshow', by: 'p1', at: t } }, t)).toEqual({ kind: 'nocontest', why: 'noshow' });
    const disputed: MatchResult = { claim, dispute: { p2: { seq: 40, why: 'digest', at: t } } };
    expect(matchOutcome(meta, disputed, t + 10 * W)).toEqual({ kind: 'nocontest', why: 'dispute' });
  });

  it('a forfeit or a concede is final as soon as it is written', () => {
    for (const why of ['abandon', 'noreveal', 'noancient', 'concede'] as const) {
      expect(matchOutcome(meta, { claim: claimOf(why) }, t), why).toEqual({ kind: 'final', w: 'p1', why });
    }
    for (const why of ['game', 'afk'] as const) {
      expect(matchOutcome(meta, { claim: claimOf(why) }, t), why).toEqual({ kind: 'claimed', w: 'p1', why });
    }
  });

  it('the ok of the claimer\'s opponent makes it final, the claimer\'s own does not', () => {
    expect(matchOutcome(meta, { claim, ok: { p2: t + 5 } }, t + 6)).toEqual({ kind: 'final', w: 'p1', why: 'game' });
    expect(matchOutcome(meta, { claim, ok: { p1: t + 5 } }, t + 6).kind).toBe('claimed');
  });

  it('otherwise it is final exactly disputeWindowMs after the claim', () => {
    expect(matchOutcome(meta, { claim }, t + W - 1).kind).toBe('claimed');
    expect(matchOutcome(meta, { claim }, t + W).kind).toBe('final');
    // Injected limits: the same claim under the test rules.
    expect(matchOutcome(meta, { claim }, t + TEST_LIMITS.disputeWindowMs - 1, TEST_LIMITS).kind).toBe('claimed');
    expect(matchOutcome(meta, { claim }, t + TEST_LIMITS.disputeWindowMs, TEST_LIMITS).kind).toBe('final');
  });

  it('never goes back: once final, final at every later time', () => {
    const results: MatchResult[] = [{ claim }, { claim, ok: { p2: t + 5 } }, { claim: claimOf('abandon') }];
    for (const result of results) {
      let final = false;
      for (let now = t; now <= t + 3 * W; now += W / 8) {
        const kind = matchOutcome(meta, result, now).kind;
        if (final) expect(kind, String(now - t)).toBe('final');
        final ||= kind === 'final';
      }
      expect(final).toBe(true);
    }
  });

  it('isSettled: applied, void or disputed lets the players go; a claim alone, even a final one, does not', () => {
    const dispute = { p2: { seq: 40, why: 'digest' as const, at: t } };
    const open: Array<MatchResult | null | undefined> = [undefined, null, {}, { claim }, { claim, ok: { p2: t } }];
    expect(open.map(isSettled)).toEqual([false, false, false, false, false]);
    expect(isSettled({ claim, applied: { w: 'p1', da: 13, db: -13, at: t + 1 } as MatchResult['applied'] })).toBe(true);
    expect(isSettled({ void: { why: 'maxseq', by: 'p1', at: t } })).toBe(true);
    const disputed: MatchResult = { claim, dispute };
    expect([isDisputed(disputed), isSettled(disputed), isDisputed({ claim } as MatchResult)]).toEqual([true, true, false]);
  });
});

describe('plain Node', () => {
  it('imports contract.ts without a bundler (the rules generator relies on it)', () => {
    const script = `const m = await import(${JSON.stringify(CONTRACT_TS)}); console.log(JSON.stringify([m.PROTOCOL_VERSION, m.LIMITS.turnMs, m.actionPath(${JSON.stringify(MID)}, 7)]));`;
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
    expect(JSON.parse(out.trim().split('\n').pop() ?? '')).toEqual([3, 45_000, `matches/${MID}/actions/s000007`]);
  });

  it('has no runtime imports', () => {
    const code = readFileSync(CONTRACT_TS, 'utf8')
      .split('\n')
      .filter((l) => !/^\s*(\/\/|\/\*|\*)/.test(l));
    const imports = code.filter((l) => /^import\s/.test(l));
    expect(imports.length).toBeGreaterThan(0);
    for (const line of imports) expect(line, line).toMatch(/^import type /);
    for (const line of code) expect(line, line).not.toMatch(/import\.meta\.env|\benum\s|\bnamespace\s|\brequire\(/);
  });
});
