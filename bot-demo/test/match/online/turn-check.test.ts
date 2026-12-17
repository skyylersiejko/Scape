// Replay's per-entry turn check (CONTRACT.md §6.6 step 3). The rules let a move
// through when the previous head names its writer as toAct, and the previous
// mover writes that head; a peer that was offline (a reload, a reconnect) never
// sees the heads in between. So replay checks every entry's writer against
// toActOf of the state before it, with the rules' exceptions (§4.7 rules 2-4):
// concede, claimAbandon, and the waiting player's claimTimeout at least turnMs
// after the previous entry (for entry 1, after the later Ancient pick).
import { describe, expect, it } from 'vitest';
import type { GameState } from '../../../src/types';
import type { Uid } from '../../../src/game/actions/types';
import { applyAction } from '../../../src/game/reducer';
import { getPending } from '../../../src/game/pending';
import { getPlayerState } from '../../../src/game/engine';
import { LIMITS, actionKey, type MatchHead } from '../../../src/net/contract';
import { applyEntry, checkTip, checkTurn, replay } from '../../../src/match/online/replay';
import { prepareMove, stateDigest, toActOf } from '../../../src/match/online/moves';
import type { AppliedMove } from '../../../src/match/online/types';
import { P1, P2, T0 as RT0, baseState, cid } from '../../reducer/fixtures';
import { Match, beingsOnField, flyersOnField, honestStep } from './turn-driver';

const SEED = '00000000000000000000000000000000';
const TURN = LIMITS.turnMs;
const other = (s: GameState, uid: Uid): Uid => (uid === s.player1 ? s.player2 : s.player1);
const replayOf = (m: Match, extra: { head?: MatchHead; upTo?: number } = {}) =>
  replay(m.s0, m.log, { startAt: m.startAt, limits: LIMITS, head: m.head, ...extra });

describe('checkTurn', () => {
  // P1's main phase: P1 is to act, P2 waits.
  const s = baseState();
  const clock = { prevAt: 1_000, turnMs: TURN };
  const move = (by: Uid, t: string, at = 2_000): AppliedMove =>
    ({ seq: 7, by, action: { t } as AppliedMove['action'], at });

  it('passes any action of the player who is to act, and concede and claimAbandon from either player', () => {
    for (const t of ['endTurn', 'sacrificeAncient', 'claimTimeout', 'concede', 'claimAbandon']) {
      expect(checkTurn(s, move(P1, t), clock), t).toBeNull();
    }
    expect(checkTurn(s, move(P2, 'concede'), clock)).toBeNull();
    expect(checkTurn(s, move(P2, 'claimAbandon'), clock)).toBeNull();
  });

  it('finds any other action of the waiting player (toAct)', () => {
    for (const t of ['sacrificeAncient', 'sacrificeLandscape', 'ritualAdd', 'ritualRemove', 'reselectAncient', 'passPriority', 'endTurn']) {
      expect(checkTurn(s, move(P2, t), clock), t).toEqual({ seq: 7, why: 'toAct', detail: `${t} by ${P2}, but ${P1} is to act` });
    }
  });

  it('passes the waiting player\'s claimTimeout from turnMs after the previous entry, not 1 ms before', () => {
    expect(checkTurn(s, move(P2, 'claimTimeout', clock.prevAt + TURN), clock)).toBeNull();
    expect(checkTurn(s, move(P2, 'claimTimeout', clock.prevAt + TURN + 60_000), clock)).toBeNull();
    expect(checkTurn(s, move(P2, 'claimTimeout', clock.prevAt + TURN - 1), clock)).toMatchObject({ seq: 7, why: 'toAct' });
    expect(checkTurn(s, move(P2, 'claimTimeout', clock.prevAt + 30_000), clock)?.detail).toMatch(/30000 ms/);
  });

  it('leaves an entry after the end of the game to applyAction', () => {
    expect(checkTurn({ ...s, winner: P1 }, move(P2, 'endTurn'), clock)).toBeNull();
    const ended = { ...s, winner: P1 };
    const entry = { n: 1, by: P2, t: 'endTurn', a: '{"t":"endTurn"}', at: 2_000, h: 'abc' };
    const r = applyEntry(ended, 1, entry, clock);
    expect(r.ok ? null : r.finding).toMatchObject({ seq: 1, why: 'illegal' });
  });
});

describe('replay: honest logs pass the turn check', () => {
  it('the waiting player\'s claimTimeout at turnMs, and later; the pending player\'s own at once; then a concede by the waiting player', () => {
    const m = new Match(SEED);
    const x = toActOf(m.state) as Uid;
    const y = other(m.state, x);
    m.write(y, { t: 'claimTimeout' }, undefined, TURN); // entry 1: measured from the later pick
    expect(toActOf(m.state)).toBe(x);
    m.write(y, { t: 'claimTimeout' }, undefined, TURN + 5_000);
    m.write(x, { t: 'claimTimeout' }, undefined, 1); // the pending player's own default, at any time
    honestStep(m);
    honestStep(m);
    const waiting = other(m.state, toActOf(m.state) as Uid);
    m.write(waiting, { t: 'concede' }, undefined, 1);
    expect(m.state.winner).toBe(other(m.state, waiting));
    const r = replayOf(m);
    expect(r.finding).toBeNull();
    expect(r.seq).toBe(m.seq);
    expect(r.state).toEqual(m.state);
  });

  it('a claimAbandon by the waiting player, and a concede by the pending player', () => {
    const m = new Match(SEED);
    for (let i = 0; i < 6; i++) honestStep(m);
    const x = toActOf(m.state) as Uid;
    m.away = x;
    m.write(other(m.state, x), { t: 'claimAbandon' }, undefined, 1);
    expect(m.state).toMatchObject({ winner: other(m.state, x), endReason: 'abandon' });
    expect(replayOf(m).finding).toBeNull();

    const c = new Match(SEED);
    for (let i = 0; i < 6; i++) honestStep(c);
    c.write(toActOf(c.state) as Uid, { t: 'concede' }, undefined, 1);
    expect(replayOf(c).finding).toBeNull();
  });

  it('every entry of a long honest game', () => {
    const m = new Match(SEED);
    for (let i = 0; i < 60; i++) honestStep(m);
    expect(m.heads.every((h, n) => n === 0 || h.toAct === toActOf(m.states[n]))).toBe(true);
    expect(replayOf(m)).toMatchObject({ ok: true, seq: 60 });
  });
});

describe('replay: entries the rules took only under a false head.toAct', () => {
  it('a forged log is found at its first out-of-turn entry (toAct), whatever the later heads say', () => {
    const m = new Match(SEED);
    const x = toActOf(m.state) as Uid;
    m.write(x, { t: 'endTurn' }, x); // a legal hand-over, but the head keeps naming x
    expect(toActOf(m.state)).toBe(other(m.state, x));
    expect(m.tryForge(x, { t: 'sacrificeAncient' }, x)).toBeNull(); // the rules take it: head.toAct is x
    expect(m.tryForge(x, { t: 'advancePhase' }, x)).not.toBeNull(); // only master's any-time actions get through
    // A peer that reconnects now sees only the latest head.
    const r = replayOf(m);
    expect(r).toMatchObject({ ok: false, seq: 1, finding: { seq: 2, why: 'toAct' } });
    expect(r.finding?.detail).toBe(`sacrificeAncient by ${x}, but ${other(m.state, x)} is to act`);
    expect(r.state).toEqual(m.states[1]);
  });

  it('the waiting player\'s claimTimeout before turnMs is found, also once the engine deadline has passed', () => {
    const m = new Match(SEED);
    const x = toActOf(m.state) as Uid;
    m.write(x, { t: 'endTurn' }, x);
    const y = toActOf(m.state) as Uid;
    const engineWait = m.state.deadline!.at - m.now; // the replenish step: earlyMs
    expect(engineWait).toBe(LIMITS.earlyMs);
    // The reducer accepts it (the engine deadline passed); the rules took it under the lie.
    m.write(x, { t: 'claimTimeout' }, x, engineWait);
    expect(m.state.timeouts?.[y]).toBeUndefined(); // early timeouts do not count toward AFK
    const r = replayOf(m);
    expect(r).toMatchObject({ ok: false, seq: 1, finding: { seq: 2, why: 'toAct' } });
    expect(r.finding?.detail).toMatch(new RegExp(`${engineWait} ms after the previous entry`));
  });

  it('entry 1 is measured from the later Ancient pick: a claim under a false start marker is found', () => {
    const m = new Match(SEED);
    const x = toActOf(m.state) as Uid;
    const y = other(m.state, x);
    m.head = { ...m.head, toAct: y }; // the start marker lies (a late joiner cannot see it once entry 1 overwrote it)
    m.write(y, { t: 'claimTimeout' }, undefined, LIMITS.earlyMs);
    expect(replayOf(m).finding).toMatchObject({ seq: 1, why: 'toAct' });
    // A turnMs later the same claim is honest.
    const honest = new Match(SEED);
    honest.write(y, { t: 'claimTimeout' }, undefined, TURN);
    expect(replayOf(honest).finding).toBeNull();
    expect(replay(honest.s0, honest.log, { startAt: honest.startAt + 1 }).finding).toMatchObject({ seq: 1, why: 'toAct' });
  });

  it('applyEntry measures from the clock it is given', () => {
    const m = new Match(SEED);
    const x = toActOf(m.state) as Uid;
    m.write(other(m.state, x), { t: 'claimTimeout' }, undefined, TURN);
    const e1 = m.log[actionKey(1)];
    expect(applyEntry(m.s0, 1, e1, { prevAt: m.startAt, turnMs: TURN }).ok).toBe(true);
    const early = applyEntry(m.s0, 1, e1, { prevAt: m.startAt + 1, turnMs: TURN });
    expect(early.ok ? null : early.finding).toMatchObject({ seq: 1, why: 'toAct' });
  });
});

// Adapted from the engine review of 3 Dec 2026: verify-determinism-1 (and
// find-determinism's replay-toact-gap), built on the reducer fixtures, whose
// start state is P1's play1.
describe('engine review: a false intermediate toAct (verify-determinism-1)', () => {
  const MID = '-Nabcdefghijklmnopqr';
  const start = baseState({ seq: 2 });
  const ignite = { t: 'playCard', cardId: cid(P1, 'ign1'), target: 'opponent' };
  const startAt = RT0 - 1;

  /** Entries as clients write them (prepareMove); `forged` ones as a modified client, past the reducer. */
  function build(moves: Array<[Uid, unknown, number, 'forged'?]>): { log: Record<string, unknown>; states: GameState[] } {
    const log: Record<string, unknown> = {};
    const states: GameState[] = [start];
    let s = start;
    moves.forEach(([by, raw, at, forged], i) => {
      const n = i + 1;
      if (forged) {
        const r = applyAction(s, by, raw, { now: at, online: false });
        if (!r.ok) throw new Error(`move ${n}: ${r.reason}`);
        const e = { n, by, t: (raw as { t: string }).t, a: JSON.stringify(raw), at, h: stateDigest(r.state) };
        log[actionKey(n)] = e;
        s = r.state;
      } else {
        const p = prepareMove(s, by, raw, { mid: MID, seq: n, now: at });
        if (!p.ok) throw new Error(`move ${n} refused locally: ${p.reason}`);
        log[actionKey(n)] = { n, by, t: p.write.t, a: p.write.a, at, h: p.write.h };
        s = p.next;
      }
      states.push(s);
    });
    return { log, states };
  }

  it('after P1\'s Ignite only P2 may act, and prepareMove refuses P1\'s ritualAdd', () => {
    const r1 = applyAction(start, P1, ignite, { now: RT0, online: true });
    if (!r1.ok) throw new Error(r1.reason);
    expect(getPending(r1.state)).toEqual({ kind: 'stack', actors: [P2] });
    expect(prepareMove(r1.state, P1, { t: 'ritualAdd', cardId: cid(P1, 'l1') }, { mid: MID, seq: 2, now: RT0 + 1 }))
      .toEqual({ ok: false, reason: 'it is not your turn' });
  });

  it('a modified client\'s ritualAdds in P2\'s window (Landscape Draw) are found at move 2', () => {
    const cheat = build([
      [P1, ignite, RT0],
      [P1, { t: 'ritualAdd', cardId: cid(P1, 'l1') }, RT0 + 200, 'forged'],
      [P1, { t: 'ritualAdd', cardId: cid(P1, 'l2') }, RT0 + 400, 'forged'],
    ]);
    expect(cheat.states[3].log.some(l => l.includes('completed Landscape Draw'))).toBe(true);
    // The rejoining peer sees only the tip head, which tells the truth.
    const head = { seq: 3, by: P1, at: RT0 + 400, toAct: toActOf(cheat.states[3]), h: stateDigest(cheat.states[3]), na: 3, nb: 0, ws: RT0 };
    const r = replay(start, cheat.log, { startAt, head });
    expect(r).toMatchObject({ ok: false, seq: 1, finding: { seq: 2, why: 'toAct' } });
  });

  it('P1\'s claimTimeout 30 s after its own Ignite is found: the rules need turnMs (45 s) from the waiting player', () => {
    const t = build([[P1, ignite, RT0], [P1, { t: 'claimTimeout' }, RT0 + 30_000]]);
    expect(t.states[2].timeouts?.[P2]).toBe(1); // the reducer took it: the engine deadline had passed
    expect(replay(start, t.log, { startAt }).finding).toMatchObject({ seq: 2, why: 'toAct' });
  });

  it('the same claim at turnMs replays clean', () => {
    const honest = build([[P1, ignite, RT0], [P1, { t: 'claimTimeout' }, RT0 + LIMITS.turnMs]]);
    const r = replay(start, honest.log, { startAt });
    expect(r).toMatchObject({ ok: true, seq: 2, finding: null });
  });
});

// Adapted from the engine review of 3 Dec 2026 (verify-authz-1): real play from
// a real online start, written move by move as clients write it.
describe('engine review: out-of-turn actions under a lying head.toAct (verify-authz-1)', () => {
  interface Scenario { m: Match; C: Uid; H: Uid; flyers: string[]; victim: string; atSeq: number }

  /**
   * Honest play until the player to act (C), in its own play1 with priority and
   * an empty stack, has two flyers and the opponent (H) a being. With SEED this
   * is seq 42: C = b with Wasps c72 and c74, H = a with being c10.
   */
  function reachScenario(): Scenario {
    const m = new Match(SEED);
    for (let k = 0; k < 400; k++) {
      const s = m.state;
      const p = getPending(s)!;
      const x = p.actors[0];
      const o = other(s, x);
      if (p.kind === 'main' && s.phase === 'play1' && s.currentTurn === x && s.stack.length === 0
        && flyersOnField(s, x).length >= 2 && beingsOnField(s, o).length >= 1) {
        return { m, C: x, H: o, flyers: flyersOnField(s, x).slice(0, 2), victim: beingsOnField(s, o)[0], atSeq: m.seq };
      }
      honestStep(m);
    }
    throw new Error('scenario not reached');
  }

  /** C ends its turn, which makes H the pending player, but writes head.toAct = C. Returns that seq. */
  function handOverLying(sc: Scenario): number {
    sc.m.write(sc.C, { t: 'endTurn' }, sc.C);
    expect(toActOf(sc.m.state)).toBe(sc.H);
    expect(sc.m.head.toAct).toBe(sc.C);
    return sc.m.seq;
  }

  it('the scenario is real play: seq 42, C = b in its play1 with two Wasps, H = a with a being', () => {
    const sc = reachScenario();
    expect(sc.atSeq).toBe(42);
    expect(toActOf(sc.m.state)).toBe(sc.C);
    expect(sc.m.state.cfg?.strictWasp).toBe(true);
    expect(sc.flyers.map(id => getPlayerState(sc.m.state, sc.C).battlefield.find(c => c.id === id)?.defId)).toEqual(['wasp', 'wasp']);
  });

  it('CONTRACT §7/§8.1: once H is pending, the online reducer refuses C\'s ritual and sacrifice actions', () => {
    const sc = reachScenario();
    handOverLying(sc);
    const s = sc.m.state;
    expect(getPending(s)).toMatchObject({ kind: 'early', actors: [sc.H] });
    const ctx = { now: sc.m.now + 1_000, online: true };
    const tries: unknown[] = [
      { t: 'ritualAdd', cardId: sc.flyers[0] },
      { t: 'sacrificeAncient' },
      ...getPlayerState(s, sc.C).battlefield.filter(c => c.defId === 'landscape').slice(0, 1)
        .map(c => ({ t: 'sacrificeLandscape', cardId: c.id })),
    ];
    expect(tries).toHaveLength(3);
    expect(tries.filter(a => applyAction(s, sc.C, a, ctx).ok)).toEqual([]);
    // An honest client therefore cannot write them, whatever the head says.
    expect(sc.m.tryWrite(sc.C, tries[0], sc.C)).toBe('reducer: it is not your turn');
  });

  it('CONTRACT §6.6: replay finds C\'s first out-of-turn entry, which the rules took only under the lying head', () => {
    const sc = reachScenario();
    const lyingSeq = handOverLying(sc);
    const { m, C, H, flyers, victim } = sc;
    // A modified client steals H's being with Flock Control while H is pending.
    const steps: Array<[unknown, Uid]> = [
      [{ t: 'ritualAdd', cardId: flyers[0] }, C],
      [{ t: 'ritualAdd', cardId: flyers[1] }, C],
      [{ t: 'resolveRitualTarget', target: victim }, H], // the last head tells the truth
    ];
    for (const [a, toAct] of steps) {
      expect(toActOf(m.state)).toBe(H);
      expect(m.tryForge(C, a, toAct)).toBeNull();
    }
    expect(getPlayerState(m.state, C).battlefield.some(c => c.id === victim)).toBe(true);
    expect(m.head.toAct).toBe(toActOf(m.state));
    // A peer that reloads or reconnects (resume and catch-up read the latest head only):
    expect(replayOf(m)).toMatchObject({ ok: false, seq: lyingSeq, finding: { seq: lyingSeq + 1, why: 'toAct' } });
    // Every honest entry before it, the lying hand-over included, passes.
    expect(replayOf(m, { upTo: lyingSeq }).ok).toBe(true);
  });

  it('a connected peer still catches the lying head at once (the live session checks each head at its seq)', () => {
    const sc = reachScenario();
    const lyingSeq = handOverLying(sc);
    expect(checkTip(sc.m.states[lyingSeq], lyingSeq, sc.m.heads[lyingSeq])).toMatchObject({ seq: lyingSeq, why: 'toAct' });
  });

  it('CONTRACT §6.6: C\'s claims of H\'s timeouts at the engine deadline, before the rules\' turnMs, are found', () => {
    const sc = reachScenario();
    const lyingSeq = handOverLying(sc);
    const { m, C, H } = sc;
    const wait = m.state.deadline!.at - m.now; // H's replenish step: earlyMs
    expect(wait).toBeLessThan(LIMITS.turnMs);
    m.write(C, { t: 'claimTimeout' }, C, wait); // the reducer takes it; the rules take it under the lie
    expect(getPending(m.state)?.actors).toEqual([H]);
    expect(replayOf(m).finding).toMatchObject({ seq: lyingSeq + 1, why: 'toAct' });
  });
});
