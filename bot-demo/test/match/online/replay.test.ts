// S0 construction (CONTRACT.md §7) and log replay with digest checks (§6.6).
import { describe, expect, it } from 'vitest';
import type { GameState } from '../../../src/types';
import { createInitialGameState } from '../../../src/game/engine';
import { applyAction } from '../../../src/game/reducer';
import { getPending } from '../../../src/game/pending';
import { encodeAction } from '../../../src/game/actions/parse';
import { LIMITS, TEST_LIMITS, actionEntries, actionKey, onlineGameConfig, type ActionEntry } from '../../../src/net/contract';
import {
  applyEntry, buildGenesis, buildStartState, checkClaim, checkStartMarker, checkTip, replay,
} from '../../../src/match/online/replay';
import { stateDigest, toActOf } from '../../../src/match/online/moves';
import { A, B, META, MID, PICK_A, PICK_B, SEED, playLog, start } from './fixtures';

describe('the start state S0', () => {
  it('is the genesis with a\'s pick applied first, then b\'s', () => {
    const s = start();
    const genesis = createInitialGameState(MID, A, B, 100, 100, { seed: SEED, now: META.at, cfg: onlineGameConfig(TEST_LIMITS) });
    expect(s.genesis).toEqual(genesis);
    const s1 = applyAction(genesis, A, { t: 'selectAncient', defId: PICK_A.d }, { now: PICK_A.at, online: true });
    if (!s1.ok) throw new Error(s1.reason);
    const s2 = applyAction(s1.state, B, { t: 'selectAncient', defId: PICK_B.d }, { now: PICK_B.at, online: true });
    if (!s2.ok) throw new Error(s2.reason);
    // a's Ancient takes the first id after the 128 deck cards, b's the next, whoever picked first.
    expect(s.state.p1State.ancient).toMatchObject({ id: 'c128', defId: PICK_A.d, owner: A });
    expect(s.state.p2State.ancient).toMatchObject({ id: 'c129', defId: PICK_B.d, owner: B });
    expect({ ...s.state, deadline: null }).toEqual({ ...s2.state, deadline: null });
    expect(s.state.started).toBe(true);
    expect(s.state.cfg).toEqual(onlineGameConfig(TEST_LIMITS));
    expect(s.state.startedAt).toBe(META.at);
  });

  it('carries the start marker\'s h and toAct: the timeless digest and the first pending actor', () => {
    const s = start();
    expect(s.digest).toBe(stateDigest(s.state));
    expect(s.digest).toMatch(/^[0-9a-f]{16}$/);
    expect(s.toAct).toBe(getPending(s.state)!.actors[0]);
    expect([A, B]).toContain(s.toAct);
  });

  it('its digest and toAct do not depend on the pick times (the second picker writes the marker before its time is known)', () => {
    const base = start();
    const other = start({ pickA: { ...PICK_A, at: PICK_A.at + 12_345 }, pickB: { ...PICK_B, at: PICK_B.at + 3 } });
    expect(other.digest).toBe(base.digest);
    expect(other.toAct).toBe(base.toAct);
  });

  it('runs the first deadline from the later pick, whoever picked last', () => {
    const later = Math.max(PICK_A.at, PICK_B.at);
    const s = start();
    expect(s.state.deadline?.at).toBe(later + TEST_LIMITS.earlyMs);
    const bFirst = start({ pickA: { ...PICK_A, at: META.at + 9_000 }, pickB: { ...PICK_B, at: META.at + 1_000 } });
    expect(bFirst.state.deadline?.at).toBe(META.at + 9_000 + TEST_LIMITS.earlyMs);
    expect(bFirst.state.deadline?.kind).toBe('early');
  });

  it('depends on the seed, the players, the picks and the limits', () => {
    const base = start();
    expect(start({ seed: 'ffeeddccbbaa99887766554433221100' }).digest).not.toBe(base.digest);
    expect(start({ pickA: { ...PICK_A, d: 'cavern_of_the_see' } }).digest).not.toBe(base.digest);
    const prod = buildStartState({ mid: MID, meta: META, seed: SEED, picks: { [A]: PICK_A, [B]: PICK_B } });
    expect(prod.ok && prod.state.cfg).toEqual(onlineGameConfig(LIMITS));
    expect(prod.ok && prod.digest).not.toBe(base.digest);
  });

  it('refuses missing, unknown or untimed picks and malformed seeds', () => {
    const g = { mid: MID, meta: META, seed: SEED, limits: TEST_LIMITS };
    expect(buildStartState({ ...g, picks: { [A]: PICK_A } }).ok).toBe(false);
    expect(buildStartState({ ...g, picks: { [A]: PICK_A, [B]: { d: 'landscape', at: 1 } } }).ok).toBe(false);
    expect(buildStartState({ ...g, picks: { [A]: PICK_A, [B]: { d: 'misty_isle', at: Number.NaN } } }).ok).toBe(false);
    expect(buildStartState({ ...g, seed: 'XYZ', picks: { [A]: PICK_A, [B]: PICK_B } }).ok).toBe(false);
    expect(() => buildGenesis({ ...g, seed: SEED.toUpperCase() })).toThrow();
  });

  it('checkStartMarker compares the marker with S0', () => {
    const s = start();
    expect(checkStartMarker(s, { seq: 0, toAct: s.toAct, h: s.digest })).toBeNull();
    expect(checkStartMarker(s, { seq: 0, toAct: s.toAct === A ? B : A, h: s.digest })).toMatchObject({ seq: 0, why: 'start' });
    expect(checkStartMarker(s, { seq: 0, toAct: s.toAct, h: '0000' })).toMatchObject({ seq: 0, why: 'start' });
    expect(checkStartMarker(s, { seq: 4, toAct: '', h: 'x' })).toBeNull();
  });
});

describe('replay', () => {
  const S0 = start();
  const s0 = S0.state;
  const clock = { startAt: S0.at, limits: TEST_LIMITS } as const;
  const game = playLog(s0, 45, { seed: 3 });

  it('rebuilds every state and digest of a played log', () => {
    expect(Object.keys(game.actions).length).toBeGreaterThanOrEqual(30);
    const r = replay(s0, game.actions, { ...clock, head: game.head });
    expect(r.ok).toBe(true);
    expect(r.finding).toBeNull();
    expect(r.seq).toBe(game.head.seq);
    expect(r.state).toEqual(game.states[game.head.seq]);
    expect(r.digests.slice(1)).toEqual(game.digests.slice(1));
    expect(r.digests[0]).toBe(stateDigest(s0));
    expect(r.moves.map((m) => m.seq)).toEqual(Array.from({ length: r.seq }, (_, i) => i + 1));
    expect(r.moves[0]).toMatchObject({ by: toActOf(s0), at: game.actions[actionKey(1)].at });
  });

  it('accepts actionEntries() pairs as well as the raw node, and leaves its inputs alone', () => {
    const frozen = JSON.parse(JSON.stringify(game.actions));
    const r = replay(s0, actionEntries(game.actions), { ...clock, head: game.head });
    expect(r.ok).toBe(true);
    expect(game.actions).toEqual(frozen);
  });

  it('applies each entry with its server time: deadlines follow `at`, digests do not', () => {
    const r = replay(s0, game.actions, clock);
    const last = game.actions[actionKey(r.seq)];
    expect(r.state.deadline?.at).toBeGreaterThanOrEqual(last.at);
    const shifted: Record<string, ActionEntry> = {};
    for (const [k, e] of Object.entries(game.actions)) shifted[k] = { ...e, at: e.at + 999 };
    const r2 = replay(s0, shifted, clock);
    expect(r2.ok).toBe(true);
    expect(r2.digests).toEqual(r.digests);
    expect(r2.state.deadline?.at).toBe((r.state.deadline?.at ?? 0) + 999);
  });

  it('stops at a gap without a finding', () => {
    const partial = { ...game.actions };
    delete partial[actionKey(5)];
    const r = replay(s0, partial, clock);
    expect(r.ok).toBe(true);
    expect(r.seq).toBe(4);
  });

  it('stops after upTo', () => {
    expect(replay(s0, game.actions, { ...clock, upTo: 3 }).seq).toBe(3);
  });

  it('finds a wrong digest', () => {
    const bad = { ...game.actions, [actionKey(6)]: { ...game.actions[actionKey(6)], h: 'deadbeefdeadbeef' } };
    const r = replay(s0, bad, clock);
    expect(r.ok).toBe(false);
    expect(r.finding).toMatchObject({ seq: 6, why: 'digest' });
    expect(r.seq).toBe(5);
    expect(r.state).toEqual(game.states[5]);
  });

  it('finds a move by the player who is not to act (toAct) and an illegal one (a card the mover does not hold)', () => {
    const e1 = game.actions[actionKey(1)];
    const wrongPlayer = { ...game.actions, [actionKey(1)]: { ...e1, by: e1.by === A ? B : A } };
    expect(replay(s0, wrongPlayer, clock).finding).toMatchObject({ seq: 1, why: 'toAct' });
    const notInHand = encodeAction({ t: 'playCard', cardId: 'c999' });
    const forged = { ...game.actions, [actionKey(1)]: { ...e1, t: 'playCard' as const, a: notInHand } };
    expect(replay(s0, forged, clock).finding).toMatchObject({ seq: 1, why: 'illegal' });
  });

  it('finds unparsable entries: payload, type mismatch, non-canonical JSON, wrong n, bad by, at or h', () => {
    const e1 = game.actions[actionKey(1)];
    const variants: Array<[string, unknown]> = [
      ['payload', { ...e1, a: '{"t":"nope"}' }],
      ['t mismatch', { ...e1, t: 'endTurn' }],
      ['non-canonical', { ...e1, a: ` ${e1.a}` }],
      ['wrong n', { ...e1, n: 2 }],
      ['stranger', { ...e1, by: 'carol3' }],
      ['no at', { ...e1, at: 'soon' }],
      ['bad h', { ...e1, h: 'NOT-A-DIGEST' }],
      ['not an object', 'x'],
    ];
    for (const [label, entry] of variants) {
      const r = replay(s0, { ...game.actions, [actionKey(1)]: entry }, clock);
      expect(r.finding, label).toMatchObject({ seq: 1, why: 'parse' });
      expect(r.seq, label).toBe(0);
    }
  });

  it('checks the tip: head.toAct must name the next actor', () => {
    const r = replay(s0, game.actions, { ...clock, head: { ...game.head, toAct: game.head.toAct === A ? B : A } });
    expect(r.finding).toMatchObject({ seq: game.head.seq, why: 'toAct' });
    // A head that is ahead of the entries read so far is not checked yet.
    expect(replay(s0, game.actions, { ...clock, head: { ...game.head, seq: game.head.seq + 1 } }).ok).toBe(true);
    expect(checkTip(s0, 0, { seq: 0, toAct: 'anyone' })).toBeNull();
  });

  it('applyEntry returns the move, its events and the new digest', () => {
    const e1 = game.actions[actionKey(1)];
    const r = applyEntry(s0, 1, e1, { prevAt: S0.at, turnMs: TEST_LIMITS.turnMs });
    if (!r.ok) throw new Error(r.finding.detail);
    expect(r.applied.move).toMatchObject({ seq: 1, by: e1.by, at: e1.at });
    expect(r.applied.digest).toBe(e1.h);
    expect(Array.isArray(r.applied.events)).toBe(true);
  });
});

describe('a finished game and its claim', () => {
  const S0 = start();
  const s0 = S0.state;
  const clock = { startAt: S0.at, limits: TEST_LIMITS } as const;
  const game = playLog(s0, 400, { seed: 11 });

  it('the driver plays to the end and the ending move carries the claim', () => {
    const end: GameState = game.states[game.head.seq];
    expect(end.winner).toBeTruthy();
    expect(game.head.toAct).toBe('');
    expect(game.claim).toMatchObject({ w: end.winner, why: 'game', seq: game.head.seq, h: game.head.h });
  });

  it('replay accepts the true claim', () => {
    const r = replay(s0, game.actions, { ...clock, head: game.head, claim: game.claim });
    expect(r.ok).toBe(true);
    expect(r.seq).toBe(game.head.seq);
  });

  it('replay and checkClaim refuse a claim naming the wrong winner, reason, seq or digest', () => {
    const claim = game.claim!;
    const end = game.states[game.head.seq];
    const loser = claim.w === A ? B : A;
    const wrong = [
      { ...claim, w: loser },
      { ...claim, why: 'concede' as const },
      { ...claim, h: '0123456789abcdef' },
    ];
    for (const c of wrong) {
      expect(replay(s0, game.actions, { ...clock, head: game.head, claim: c }).finding).toMatchObject({ why: 'claim', seq: claim.seq });
      expect(checkClaim(end, c, game.head)).toMatchObject({ why: 'claim' });
    }
    expect(checkClaim(end, { ...claim, seq: claim.seq! - 1 }, game.head)).toMatchObject({ why: 'claim' });
    expect(checkClaim(end, { ...claim, seq: undefined }, game.head)).toMatchObject({ why: 'claim' });
    expect(checkClaim(end, claim, null)).toMatchObject({ why: 'claim' });
    expect(checkClaim(end, claim, game.head)).toBeNull();
    // A claim on a state without a winner is wrong whatever it says.
    expect(checkClaim(game.states[1], { ...claim }, { ...game.head })).toMatchObject({ why: 'claim' });
  });
});
