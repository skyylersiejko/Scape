// S0 construction (CONTRACT.md §7) and log replay with digest checks (§6.6).
import { describe, expect, it } from 'vitest';
import type { GameState } from '../../../src/types';
import type { Uid } from '../../../src/game/actions/types';
import { createInitialGameState } from '../../../src/game/engine';
import { applyAction } from '../../../src/game/reducer';
import { getPending } from '../../../src/game/pending';
import { encodeAction } from '../../../src/game/actions/parse';
import { LIMITS, TEST_LIMITS, actionEntries, actionKey, onlineGameConfig, type ActionEntry, type MatchHead } from '../../../src/net/contract';
import {
  applyEntry, buildGenesis, buildStartState, checkClaim, checkStartMarker, checkTip, replay,
} from '../../../src/match/online/replay';
import { prepareMove, stateDigest, toActOf } from '../../../src/match/online/moves';
import { seatOf } from '../../lib/log';
import { A, B, META, MID, PICK_A, PICK_B, SEED, playLog, start } from './fixtures';

/** Every replay here goes by the test limits. */
const opts = { limits: TEST_LIMITS } as const;
const otherOf = (uid: Uid): Uid => (uid === A ? B : A);

describe('the start state S0', () => {
  it('is the genesis with a\'s pick applied first, then b\'s', () => {
    const s = start();
    const genesis = createInitialGameState(MID, A, B, { seed: SEED, now: META.at, cfg: onlineGameConfig(TEST_LIMITS) });
    expect(buildGenesis({ mid: MID, meta: META, seed: SEED, limits: TEST_LIMITS })).toEqual(genesis);
    const s1 = applyAction(genesis, A, { t: 'selectAncient', defId: PICK_A.d }, { now: PICK_A.at, online: true });
    if (!s1.ok) throw new Error(s1.reason);
    const s2 = applyAction(s1.state, B, { t: 'selectAncient', defId: PICK_B.d }, { now: PICK_B.at, online: true });
    if (!s2.ok) throw new Error(s2.reason);
    // a's Ancient takes the first id after the 128 deck cards, b's the next, whoever picked first.
    expect(s.state.p1State.ancient).toMatchObject({ id: 'c128', defId: PICK_A.d });
    expect(s.state.p2State.ancient).toMatchObject({ id: 'c129', defId: PICK_B.d });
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

  it('gives both players a full clock and begins the first wait with the later pick, whoever picked last', () => {
    const full = (length: number) => ({ used: 0, length, rope: false, quick: 0, extra: 0, game: 0, idle: 0 });
    for (const limits of [TEST_LIMITS, LIMITS]) {
      for (const [a, b] of [[5_000, 6_000], [9_000, 1_000]]) {
        const picks = { [A]: { ...PICK_A, at: META.at + a }, [B]: { ...PICK_B, at: META.at + b } };
        const s = buildStartState({ mid: MID, meta: META, seed: SEED, limits, picks });
        if (!s.ok) throw new Error(s.reason);
        const later = META.at + Math.max(a, b);
        const from = later + limits.clockDelayMs;
        expect(s.at).toBe(later);
        expect(s.state.deadline).toEqual({ actors: [s.toAct], kind: 'main', at: from + limits.turnClockMs, since: later, from });
        expect(s.state.clocks).toEqual({ [s.toAct]: full(limits.turnClockMs), [otherOf(s.toAct)]: full(limits.answerClockMs) });
      }
    }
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
  const s0 = start().state;
  const game = playLog(s0, 45, { seed: 3 });

  it('rebuilds every state and digest of a played log', () => {
    expect(Object.keys(game.actions).length).toBeGreaterThanOrEqual(30);
    const r = replay(s0, game.actions, { ...opts, head: game.head });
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
    const r = replay(s0, actionEntries(game.actions), { ...opts, head: game.head });
    expect(r.ok).toBe(true);
    expect(game.actions).toEqual(frozen);
  });

  it('applies each entry with its server time: the clocks and deadlines follow `at`, digests do not', () => {
    const r = replay(s0, game.actions, opts);
    const { at, since, from } = r.state.deadline as { at: number; since: number; from: number };
    expect(since).toBe(game.actions[actionKey(r.seq)].at);
    const shifted: Record<string, ActionEntry> = {};
    for (const [k, e] of Object.entries(game.actions)) shifted[k] = { ...e, at: e.at + 999 };
    // With the picks as much later it is the same match, 999 ms later.
    const later = start({ pickA: { ...PICK_A, at: PICK_A.at + 999 }, pickB: { ...PICK_B, at: PICK_B.at + 999 } });
    const moved = replay(later.state, shifted, opts);
    expect(moved.ok).toBe(true);
    expect(moved.digests).toEqual(r.digests);
    expect(moved.state.clocks).toEqual(r.state.clocks);
    expect(moved.state.deadline).toMatchObject({ at: at + 999, since: since + 999, from: from + 999 });
    // With the picks where they were, the first wait took 999 ms longer, on the first player's clock.
    const slow = replay(s0, shifted, opts);
    expect(slow.digests).toEqual(r.digests);
    const first = toActOf(s0) as Uid;
    expect(slow.state.clocks![first].game).toBe(r.state.clocks![first].game + 999);
    expect(slow.state.clocks![otherOf(first)]).toEqual(r.state.clocks![otherOf(first)]);
  });

  it('stops at a gap without a finding', () => {
    const partial = { ...game.actions };
    delete partial[actionKey(5)];
    const r = replay(s0, partial, opts);
    expect(r.ok).toBe(true);
    expect(r.seq).toBe(4);
  });

  it('stops after upTo', () => {
    expect(replay(s0, game.actions, { ...opts, upTo: 3 }).seq).toBe(3);
  });

  it('finds a wrong digest', () => {
    const bad = { ...game.actions, [actionKey(6)]: { ...game.actions[actionKey(6)], h: 'deadbeefdeadbeef' } };
    const r = replay(s0, bad, opts);
    expect(r.ok).toBe(false);
    expect(r.finding).toMatchObject({ seq: 6, why: 'digest' });
    expect(r.seq).toBe(5);
    expect(r.state).toEqual(game.states[5]);
  });

  it('finds a move by the player who is not to act (toAct) and an illegal one (a card the mover does not hold)', () => {
    const e1 = game.actions[actionKey(1)];
    const wrongPlayer = { ...game.actions, [actionKey(1)]: { ...e1, by: e1.by === 'a' ? 'b' : 'a' } };
    expect(replay(s0, wrongPlayer, opts).finding).toMatchObject({ seq: 1, why: 'toAct' });
    const notInHand = encodeAction({ t: 'playCard', cardId: 'c999' });
    const forged = { ...game.actions, [actionKey(1)]: { ...e1, a: notInHand } };
    expect(replay(s0, forged, opts).finding).toMatchObject({ seq: 1, why: 'illegal' });
  });

  it('finds unparsable entries: payload, non-canonical JSON, bad by, at or h', () => {
    const e1 = game.actions[actionKey(1)];
    const variants: Array<[string, unknown]> = [
      ['payload', { ...e1, a: '{"t":"nope"}' }],
      ['non-canonical', { ...e1, a: ` ${e1.a}` }],
      ['no seat', { ...e1, by: 'c' }],
      ['a player instead of a seat', { ...e1, by: A }],
      ['no at', { ...e1, at: 'soon' }],
      ['bad h', { ...e1, h: 'NOT-A-DIGEST' }],
      ['not an object', 'x'],
    ];
    for (const [label, entry] of variants) {
      const r = replay(s0, { ...game.actions, [actionKey(1)]: entry }, opts);
      expect(r.finding, label).toMatchObject({ seq: 1, why: 'parse' });
      expect(r.seq, label).toBe(0);
    }
  });

  it('checks the tip: head.toAct must name the next actor', () => {
    const r = replay(s0, game.actions, { ...opts, head: { ...game.head, toAct: game.head.toAct === A ? B : A } });
    expect(r.finding).toMatchObject({ seq: game.head.seq, why: 'toAct' });
    // A head that is ahead of the entries read so far is not checked yet.
    expect(replay(s0, game.actions, { ...opts, head: { ...game.head, seq: game.head.seq + 1 } }).ok).toBe(true);
    // The start marker's head is checkStartMarker()'s.
    expect(checkTip({ ...game.head, seq: 0 }, { ...game.head, seq: 0, toAct: 'anyone' })).toBeNull();
  });

  it('checks everything in the head that follows from the log: the rules count the players\' time by it', () => {
    expect(replay(s0, game.actions, { ...opts, head: game.head }).ok).toBe(true);
    // As a false toAct leaves them that was put right again: a waiting time counted on the other player's clock.
    const off: Array<[keyof MatchHead, MatchHead[keyof MatchHead]]> = [
      ['by', game.head.by === A ? B : A], ['at', game.head.at + 1], ['h', '0'.repeat(16)], ['na', game.head.na + 1], ['nb', game.head.nb + 1],
      ['ws', game.head.ws - 1], ['pw', game.head.pw - 1], ['ta', game.head.ta + 1], ['tb', game.head.tb + 1],
    ];
    for (const [field, value] of off) {
      const { finding } = replay(s0, game.actions, { ...opts, head: { ...game.head, [field]: value } });
      expect(finding, field).toMatchObject({ seq: game.head.seq, why: 'toAct', detail: `head ${field} ${value}, expected ${game.head[field]}` });
    }
  });

  it('applyEntry returns the move, its events and the new digest', () => {
    const e1 = game.actions[actionKey(1)];
    const r = applyEntry(s0, 1, e1, TEST_LIMITS);
    if (!r.ok) throw new Error(r.finding.detail);
    expect(r.applied.move).toMatchObject({ seq: 1, by: toActOf(s0), at: e1.at });
    expect(r.applied.digest).toBe(e1.h);
    expect(Array.isArray(r.applied.events)).toBe(true);
  });
});

describe('claimed timeouts in a log', () => {
  const { turnGraceMs } = TEST_LIMITS;

  /** A log written on from S0, each entry as its writer's client makes it, with the time that the server gives it. */
  class Log {
    readonly entries: Record<string, ActionEntry> = {};
    state: GameState = start().state;
    seq = 0;

    /** The entry with which `by` makes the next move, stamped `at`. Its client took the deadline for passed. */
    next(by: Uid, t: 'claimTimeout' | 'passPriority', at: number): ActionEntry {
      const p = prepareMove(this.state, by, { t }, { mid: MID, seq: this.seq + 1, now: Math.max(at, this.state.deadline!.at) });
      if (!p.ok) throw new Error(p.reason);
      return { by: seatOf(A, by), a: p.write.a, at, h: p.write.h };
    }
    write(by: Uid, t: 'claimTimeout' | 'passPriority', at: number): void {
      this.entries[actionKey(this.seq + 1)] = this.next(by, t, at);
      const r = replay(start().state, this.entries, opts);
      if (!r.ok) throw new Error(r.finding!.detail);
      this.state = r.state;
      this.seq = r.seq;
    }
    /** What a replay finds when the next entry is `by`'s claim, stamped `at`: null when it stands. */
    claimed(by: Uid, at: number) {
      const r = replay(start().state, { ...this.entries, [actionKey(this.seq + 1)]: this.next(by, 'claimTimeout', at) }, opts);
      expect(r.seq).toBe(this.seq + (r.ok ? 1 : 0));
      return r.finding;
    }
  }

  it('the waiting player\'s stands from turnGraceMs after the deadline, not a millisecond before; the pending player\'s own at any time', () => {
    const log = new Log();
    const { actors: [asked], at: deadline, since } = log.state.deadline!;
    const due = deadline + turnGraceMs;
    for (const at of [due, due + 1, due + 3_600_000]) expect(log.claimed(otherOf(asked), at), `${at - due}`).toBeNull();
    for (const at of [due - 1, deadline + 1, deadline, deadline - 1, since!]) {
      expect(log.claimed(otherOf(asked), at), `${at - due}`).toMatchObject({ seq: 1, why: 'toAct' });
    }
    for (const at of [since!, since! + 1, deadline - 1, deadline, due - 1, due]) expect(log.claimed(asked, at), `${at - due}`).toBeNull();
  });

  it('once the turn clock is used up, each further one stands turnGraceMs after the entry before', () => {
    const log = new Log();
    const { actors: [asked], at } = log.state.deadline!;
    const waiting = otherOf(asked);
    log.write(waiting, 'claimTimeout', at + turnGraceMs);
    let claims = 0;
    while (log.state.turnNumber === 1 && claims < 3) {
      const wait = log.state.deadline!;
      if (wait.actors[0] === waiting) {
        log.write(waiting, 'passPriority', wait.since! + 50);
        continue;
      }
      expect(wait).toMatchObject({ actors: [asked], at: wait.since });
      const due = wait.since! + turnGraceMs;
      expect(log.claimed(waiting, due - 1)).toMatchObject({ seq: log.seq + 1, why: 'toAct' });
      expect(log.claimed(asked, wait.since!)).toBeNull();
      log.write(waiting, 'claimTimeout', due);
      claims++;
    }
    expect(claims).toBeGreaterThan(0);
  });

  it('a player who never answers loses, and only the reason that the log gives makes a true claim', () => {
    const log = new Log();
    const asked = toActOf(log.state) as Uid;
    const waiting = otherOf(asked);
    while (!log.state.winner) {
      const wait = log.state.deadline!;
      if (wait.actors[0] === waiting) log.write(waiting, 'passPriority', wait.since! + 50);
      else log.write(waiting, 'claimTimeout', wait.at + turnGraceMs);
    }
    expect(log.state).toMatchObject({ winner: waiting, endReason: 'afk' });
    const last = log.entries[actionKey(log.seq)];
    const claim = { w: waiting, why: 'afk', by: waiting, at: last.at, seq: log.seq, h: last.h } as const;
    const judged = (why: typeof claim.why | 'time' | 'game') => checkClaim(log.state, { ...claim, why }, { seq: log.seq, h: last.h });
    expect(judged('afk')).toBeNull();
    for (const why of ['time', 'game'] as const) expect(judged(why), why).toMatchObject({ seq: log.seq, why: 'claim' });
  });
});

describe('a finished game and its claim', () => {
  const s0 = start().state;
  const game = playLog(s0, 400, { seed: 11 });

  it('the driver plays to the end and the ending move carries the claim', () => {
    const end: GameState = game.states[game.head.seq];
    expect(end.winner).toBeTruthy();
    expect(game.head.toAct).toBe('');
    expect(game.claim).toMatchObject({ w: end.winner, why: 'game', seq: game.head.seq, h: game.head.h });
  });

  it('replay accepts the true claim', () => {
    const r = replay(s0, game.actions, { ...opts, head: game.head, claim: game.claim });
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
      expect(replay(s0, game.actions, { ...opts, head: game.head, claim: c }).finding).toMatchObject({ why: 'claim', seq: claim.seq });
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
