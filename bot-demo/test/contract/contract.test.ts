import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ANCIENTS } from '../../src/game/constants';
import { ACTION_FAMILIES } from '../../src/game/actions/types';
import {
  ACTION_KEY_MAX_SEQ,
  ACTION_TYPES,
  ANCIENT_IDS,
  CLAIM_WHYS,
  END_REASONS,
  LIMITS,
  PROTOCOL_VERSION,
  TEST_LIMITS,
  actionEntries,
  actionKey,
  actionPath,
  actionsPath,
  activePath,
  claimPath,
  claimWhyFor,
  commitPath,
  disputePath,
  headPath,
  isDigest,
  isGuestName,
  isHex64,
  isMatchId,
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
  voidPath,
  type Limits,
  type MatchPresenceValue,
  type MatchResult,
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

  it('production and test limits have the same names and are frozen', () => {
    expect(Object.keys(TEST_LIMITS).sort()).toEqual(keys);
    expect(Object.isFrozen(LIMITS)).toBe(true);
    expect(Object.isFrozen(TEST_LIMITS)).toBe(true);
  });

  it.each([
    ['LIMITS', LIMITS],
    ['TEST_LIMITS', TEST_LIMITS],
  ] as const)('%s holds the invariants', (_name, l: Limits) => {
    for (const k of keys) {
      const v = l[k as keyof Limits];
      expect(Number.isSafeInteger(v) && v > 0, k).toBe(true);
    }
    expect(l.turnMs).toBe(l.turnShownMs + l.turnGraceMs);
    expect(l.maxSeq).toBeLessThanOrEqual(ACTION_KEY_MAX_SEQ);
    expect(l.actionMaxLen).toBe(512);
    const cfg = onlineGameConfig(l);
    for (const [kind, ms] of Object.entries(cfg.timers)) {
      if (kind !== 'pregame') expect(ms, kind).toBeLessThanOrEqual(l.turnShownMs);
    }
    expect(cfg.timers.pregame).toBe(l.ancientMs);
  });

  it('uses the approved Phase 0 defaults', () => {
    expect(LIMITS.turnShownMs).toBe(30_000);
    expect(LIMITS.earlyMs).toBe(10_000);
    expect(LIMITS.afkLimit).toBe(3);
    expect(LIMITS.abandonMs).toBe(90_000);
    expect(LIMITS.ancientMs).toBe(60_000);
    expect(PROTOCOL_VERSION).toBe(1);
  });

  it('builds one online GameState.cfg', () => {
    expect(onlineGameConfig()).toEqual({
      afkLimit: 3,
      strictWasp: true,
      timers: { priority: 30_000, blocks: 30_000, early: 10_000, pregame: 60_000 },
      abandonMs: 90_000,
    });
    expect(onlineGameConfig()).toEqual(onlineGameConfig(LIMITS));
    expect(onlineGameConfig()).not.toBe(onlineGameConfig());
  });
});

describe('vocabularies', () => {
  it('ANCIENT_IDS equals the game constants', () => {
    expect([...ANCIENT_IDS]).toEqual(ANCIENTS);
  });

  it('ACTION_TYPES lists the 27 GameAction types in the order of types.ts', () => {
    expect(new Set(ACTION_TYPES).size).toBe(27);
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
      finalBlow: 'game',
      win: 'game',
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
      [headPath(MID)]: { seq: 0, by: 'p2', at: TS, toAct: 'p1', h: 'abc' },
    });
    expect(() => startUpdate(MID, 'p2', '', 'abc', TS)).toThrow(/start marker/);
    const merged = { ...pickUpdate(MID, 'p2', 'misty_isle', TS), ...startUpdate(MID, 'p2', 'p1', 'abc', TS) };
    expect(Object.keys(merged)).toEqual([pickPath(MID, 'p2'), headPath(MID)]);
  });

  it('moveUpdate writes the action and head together, with one stamp', () => {
    const u = moveUpdate({ mid: MID, seq: 5, by: 'p1', t: 'passPriority', a: '{"t":"passPriority"}', h: 'd1', toAct: 'p2' }, TS);
    expect(u).toEqual({
      [actionPath(MID, 5)]: { n: 5, by: 'p1', t: 'passPriority', a: '{"t":"passPriority"}', at: TS, h: 'd1' },
      [headPath(MID)]: { seq: 5, by: 'p1', at: TS, toAct: 'p2', h: 'd1' },
    });
    expect(Object.keys(u)).toEqual([`matches/${MID}/actions/s000005`, `matches/${MID}/head`]);
    expect(hasUndefined(u)).toBe(false);
  });

  it('moveUpdate carries the claim exactly when the move ends the game', () => {
    const u = moveUpdate(
      { mid: MID, seq: 9, by: 'p2', t: 'concede', a: '{"t":"concede"}', h: 'd9', toAct: '', claim: { w: 'p1', why: 'concede' } },
      TS,
    );
    expect(u[claimPath(MID)]).toEqual({ w: 'p1', why: 'concede', by: 'p2', at: TS, seq: 9, h: 'd9' });
    expect((u[headPath(MID)] as { toAct: string }).toAct).toBe('');
    expect(hasUndefined(u)).toBe(false);
    expect(() =>
      moveUpdate({ mid: MID, seq: 9, by: 'p2', t: 'concede', a: '{"t":"concede"}', h: 'd9', toAct: '' }, TS),
    ).toThrow(/claim/);
    expect(() =>
      moveUpdate(
        { mid: MID, seq: 9, by: 'p2', t: 'endTurn', a: '{"t":"endTurn"}', h: 'd9', toAct: 'p1', claim: { w: 'p1', why: 'game' } },
        TS,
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

describe('matchOutcome mirrors FINAL', () => {
  const meta = { a: 'p1', b: 'p2' };
  const claim = { w: 'p1', why: 'game' as const, by: 'p1', at: 1_000_000, seq: 40, h: 'd' };
  const on = (at: number): Record<string, MatchPresenceValue> => ({ p2: { on: true, at } });
  const off = (at: number): Record<string, MatchPresenceValue> => ({ p2: { on: false, at } });
  const t = claim.at;

  it('open, no contest and claimed', () => {
    expect(matchOutcome(meta, undefined, undefined, t)).toEqual({ kind: 'open' });
    expect(matchOutcome(meta, {}, undefined, t)).toEqual({ kind: 'open' });
    expect(matchOutcome(meta, { void: { why: 'noshow', by: 'p1', at: t } }, undefined, t)).toEqual({ kind: 'nocontest', why: 'noshow' });
    const disputed: MatchResult = { claim, dispute: { p2: { seq: 40, why: 'digest', at: t } } };
    expect(matchOutcome(meta, disputed, undefined, t + 10 * LIMITS.confirmMs)).toEqual({ kind: 'nocontest', why: 'dispute' });
    expect(matchOutcome(meta, { claim }, undefined, t + 10 * LIMITS.confirmMs)).toEqual({ kind: 'claimed', w: 'p1', why: 'game' });
  });

  it('final with the opponent ok, or for forfeits', () => {
    expect(matchOutcome(meta, { claim, ok: { p2: t + 5 } }, on(0), t + 1)).toEqual({ kind: 'final', w: 'p1', why: 'game' });
    expect(matchOutcome(meta, { claim, ok: { p1: t + 5 } }, on(0), t + 1).kind).toBe('claimed');
    expect(matchOutcome(meta, { claim: { ...claim, why: 'abandon' } }, undefined, t).kind).toBe('final');
    expect(matchOutcome(meta, { claim: { ...claim, why: 'noreveal', seq: undefined, h: undefined } }, undefined, t).kind).toBe('final');
  });

  it('final after abandonMs offline, or confirmMs online for the whole window', () => {
    expect(matchOutcome(meta, { claim }, off(t), t + LIMITS.abandonMs - 1).kind).toBe('claimed');
    expect(matchOutcome(meta, { claim }, off(t), t + LIMITS.abandonMs).kind).toBe('final');
    expect(matchOutcome(meta, { claim }, on(t - 5_000), t + LIMITS.confirmMs - 1).kind).toBe('claimed');
    expect(matchOutcome(meta, { claim }, on(t - 5_000), t + LIMITS.confirmMs).kind).toBe('final');
    // Reconnected after the claim: the window restarts at the reconnect.
    expect(matchOutcome(meta, { claim }, on(t + 30_000), t + LIMITS.confirmMs).kind).toBe('claimed');
    expect(matchOutcome(meta, { claim }, on(t + 30_000), t + 30_000 + LIMITS.confirmMs).kind).toBe('final');
  });

  it('takes injected limits', () => {
    expect(matchOutcome(meta, { claim }, off(t), t + TEST_LIMITS.abandonMs, TEST_LIMITS).kind).toBe('final');
    expect(matchOutcome(meta, { claim }, off(t), t + TEST_LIMITS.abandonMs).kind).toBe('claimed');
  });
});

describe('plain Node', () => {
  it('imports contract.ts without a bundler (the rules generator relies on it)', () => {
    const script = `const m = await import(${JSON.stringify(CONTRACT_TS)}); console.log(JSON.stringify([m.PROTOCOL_VERSION, m.LIMITS.turnMs, m.actionPath(${JSON.stringify(MID)}, 7)]));`;
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
    expect(JSON.parse(out.trim().split('\n').pop() ?? '')).toEqual([1, 45_000, `matches/${MID}/actions/s000007`]);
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
