// Replay's per-entry turn check (CONTRACT.md §6.6 step 3). The rules let a move
// through when the previous head names its writer as toAct, and the previous
// mover writes that head; a peer that was offline (a reload, a reconnect) never
// sees the heads in between. So replay checks every entry's writer against
// toActOf of the state before it, with the rules' exceptions (§4.7 rules 2-4):
// concede, claimAbandon, and the waiting player's claimTimeout at least
// turnGraceMs after the pending player's deadline (§6.8). Of that deadline the
// rules know the game clock alone (game-clock.test.ts runs them beside the replay).
// And it takes no move of the pending player once the same grace after the end of
// their game clock is over.
import { describe, expect, it } from 'vitest';
import type { GameState } from '../../../src/types';
import type { Uid } from '../../../src/game/actions/types';
import { ADDED } from '../../../src/game/clock';
import { applyAction } from '../../../src/game/reducer';
import { getPending } from '../../../src/game/pending';
import { getPlayerState } from '../../../src/game/engine';
import { LIMITS, actionKey, type MatchHead } from '../../../src/net/contract';
import { applyEntry, checkTip, checkTurn, replay } from '../../../src/match/online/replay';
import { prepareMove, stateDigest, toActOf } from '../../../src/match/online/moves';
import type { AppliedMove } from '../../../src/match/online/types';
import { seatOf } from '../../lib/log';
import { P1, P2, T0 as RT0, baseState, cid, waiting } from '../../reducer/fixtures';
import { Match, T0, honestStep } from './turn-driver';

const SEED = '00000000000000000000000000000000';
const GRACE = LIMITS.turnGraceMs;
const CLAIM = { t: 'claimTimeout' } as const;
const other = (s: GameState, uid: Uid): Uid => (uid === s.player1 ? s.player2 : s.player1);
/** Three cards of `uid`'s hand for a new one: a move that the reducer alone would take from either player at any time. */
const threeForOne = (s: GameState, uid: Uid) => ({ t: 'discardThree', cardIds: getPlayerState(s, uid).hand.slice(0, 3).map(c => c.id) });
const replayOf = (m: Match, extra: { head?: MatchHead; upTo?: number } = {}) =>
  replay(m.s0, m.log, { limits: LIMITS, head: m.head, ...extra });
/** What the turn check says of a claim that comes `late` ms after the deadline of `asked`. */
const tooEarly = (by: Uid, late: number, asked: Uid) =>
  `claimTimeout by ${by}, ${late} ms after ${asked}'s deadline; the waiting player needs ${GRACE} ms`;

describe('checkTurn', () => {
  // P1's main phase: P1 is to act since RT0, P2 waits.
  const s = waiting(baseState());
  const move = (by: Uid, t: string, at = RT0 + 1_000): AppliedMove =>
    ({ seq: 7, by, action: { t } as AppliedMove['action'], at });

  it('passes any action of the player who is to act, and concede and claimAbandon from either player', () => {
    for (const t of ['endTurn', 'useAncient', 'claimTimeout', 'concede', 'claimAbandon']) {
      expect(checkTurn(s, move(P1, t), LIMITS), t).toBeNull();
    }
    expect(checkTurn(s, move(P2, 'concede'), LIMITS)).toBeNull();
    expect(checkTurn(s, move(P2, 'claimAbandon'), LIMITS)).toBeNull();
  });

  it('finds any other action of the waiting player (toAct)', () => {
    for (const t of ['useAncient', 'sacrificeLandscape', 'discardThree', 'ritualAdd', 'ritualRemove', 'reselectAncient', 'passPriority', 'endTurn']) {
      for (const at of [RT0 + 1_000, s.deadline!.at + GRACE]) {
        expect(checkTurn(s, move(P2, t, at), LIMITS), t).toEqual({ seq: 7, why: 'toAct', detail: `${t} by ${P2}, but ${P1} is to act` });
      }
    }
  });

  it('passes the waiting player\'s claimTimeout from turnGraceMs after the deadline, not 1 ms before', () => {
    const { at } = s.deadline!;
    expect(at).toBe(RT0 + LIMITS.clockDelayMs + LIMITS.turnClockMs);
    for (const late of [GRACE, GRACE + 1, GRACE + 60_000]) {
      expect(checkTurn(s, move(P2, 'claimTimeout', at + late), LIMITS), `${late}`).toBeNull();
    }
    for (const late of [GRACE - 1, 1, 0, -1, RT0 + GRACE - at]) {
      expect(checkTurn(s, move(P2, 'claimTimeout', at + late), LIMITS)).toEqual({ seq: 7, why: 'toAct', detail: tooEarly(P2, late, P1) });
    }
  });

  it('passes the pending player\'s own claimTimeout at any time', () => {
    for (const at of [RT0, RT0 + 1, s.deadline!.at - 1, s.deadline!.at, s.deadline!.at + GRACE - 1, s.deadline!.at + 3_600_000]) {
      expect(checkTurn(s, move(P1, 'claimTimeout', at), LIMITS), `${at}`).toBeNull();
    }
  });

  it('measures a claim against somebody with nothing left from the moment they were asked', () => {
    const spent = waiting(baseState(), RT0, { [P1]: { used: LIMITS.turnClockMs } });
    expect(spent.deadline).toMatchObject({ at: RT0, since: RT0 });
    expect(checkTurn(spent, move(P2, 'claimTimeout', RT0 + GRACE - 1), LIMITS)?.detail).toBe(tooEarly(P2, GRACE - 1, P1));
    expect(checkTurn(spent, move(P2, 'claimTimeout', RT0 + GRACE), LIMITS)).toBeNull();
  });

  it('gives no new grace to a player whose game clock was over when they were asked', () => {
    const past = (ms: number) => waiting(baseState(), RT0, { [P1]: { game: LIMITS.gameClockMs + ms } });
    expect(checkTurn(past(5_000), move(P2, 'claimTimeout', RT0 + GRACE - 5_001), LIMITS)?.detail).toBe(tooEarly(P2, GRACE - 1, P1));
    expect(checkTurn(past(5_000), move(P2, 'claimTimeout', RT0 + GRACE - 5_000), LIMITS)).toBeNull();
    expect(checkTurn(past(GRACE - 1), move(P2, 'claimTimeout', RT0), LIMITS)?.detail).toBe(tooEarly(P2, GRACE - 1, P1));
    expect(checkTurn(past(GRACE), move(P2, 'claimTimeout', RT0), LIMITS)).toBeNull();
  });

  it('takes the pending player\'s moves until turnGraceMs after the end of their game clock, their own claimTimeout at any time', () => {
    const over = RT0 + LIMITS.gameClockMs;
    const low = waiting(baseState(), RT0, { [P1]: { game: LIMITS.gameClockMs - 5_000 } });
    for (const [state, end] of [[s, over], [low, RT0 + 5_000]] as const) {
      expect(checkTurn(state, move(P1, 'endTurn', end + GRACE - 1), LIMITS)).toBeNull();
      expect(checkTurn(state, move(P1, 'endTurn', end + GRACE), LIMITS))
        .toEqual({ seq: 7, why: 'toAct', detail: `endTurn by ${P1}, ${GRACE} ms after the end of their game clock` });
      for (const t of ['claimTimeout', 'concede']) expect(checkTurn(state, move(P1, t, end + GRACE), LIMITS), t).toBeNull();
      for (const [by, t] of [[P2, 'claimTimeout'], [P2, 'claimAbandon'], [P2, 'concede']] as const) {
        expect(checkTurn(state, move(by, t, end + GRACE), LIMITS), t).toBeNull();
      }
    }
    // A game without clocks has no end of one.
    const { clocks: _clocks, ...none } = s;
    expect(checkTurn(none as GameState, move(P1, 'endTurn', over + 3_600_000), LIMITS)).toBeNull();
  });

  it('finds every claim of the waiting player where no deadline runs', () => {
    expect(checkTurn({ ...s, deadline: null }, move(P2, 'claimTimeout', RT0 + 3_600_000), LIMITS)).toMatchObject({ seq: 7, why: 'toAct' });
  });

  it('leaves an entry after the end of the game to applyAction', () => {
    const ended = { ...s, winner: P1 };
    expect(checkTurn(ended, move(P2, 'endTurn'), LIMITS)).toBeNull();
    const entry = { by: 'b', a: '{"t":"endTurn"}', at: RT0 + 1_000, h: 'abc' };
    const r = applyEntry(ended, 1, entry, LIMITS);
    expect(r.ok ? null : r.finding).toMatchObject({ seq: 1, why: 'illegal' });
  });
});

describe('replay: honest logs pass the turn check', () => {
  it('the waiting player\'s claimTimeout the grace after the deadline, and later; the pending player\'s own at once; then a concede by the waiting player', () => {
    const m = new Match(SEED);
    const x = toActOf(m.state) as Uid;
    const y = other(m.state, x);
    expect(m.untilClaim()).toBe(LIMITS.clockDelayMs + LIMITS.turnClockMs + GRACE); // entry 1: from the later pick
    m.write(y, CLAIM, undefined, m.untilClaim());
    expect(toActOf(m.state)).toBe(y); // the default is x's pass
    honestStep(m);
    expect(toActOf(m.state)).toBe(x);
    expect(m.untilClaim()).toBe(GRACE); // nothing is left of x's turn clock
    m.write(y, CLAIM, undefined, m.untilClaim() + 5_000);
    honestStep(m);
    expect(m.state.timeouts?.[x]).toBe(2);
    honestStep(m); // x is back
    expect(m.state.timeouts?.[x]).toBe(0);
    m.write(toActOf(m.state) as Uid, CLAIM, undefined, 1); // the pending player's own default, at any time
    honestStep(m);
    honestStep(m);
    const last = other(m.state, toActOf(m.state) as Uid);
    m.write(last, { t: 'concede' }, undefined, 1);
    expect(m.state.winner).toBe(other(m.state, last));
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
    for (let i = 0; i < 100; i++) honestStep(m);
    expect(m.heads.every((h, n) => n === 0 || h.toAct === toActOf(m.states[n]))).toBe(true);
    expect(replayOf(m)).toMatchObject({ ok: true, seq: 100 });
  });
});

describe('replay: claims that come too soon, which the rules can\'t tell', () => {
  it('one while the turn clock still runs: the rules know only that the last entry is the grace old', () => {
    const m = new Match(SEED);
    const x = toActOf(m.state) as Uid;
    const y = other(m.state, x);
    const { at } = m.state.deadline!;
    // For y's own client the time is over: it was changed, or its clock is wrong.
    expect(m.tryWrite(y, CLAIM, undefined, GRACE - 1, at)).toBe('rules: permission denied');
    expect(m.tryWrite(y, CLAIM, undefined, GRACE, at)).toBeNull();
    const r = replayOf(m);
    expect(r).toMatchObject({ ok: false, seq: 0, finding: { seq: 1, why: 'toAct' } });
    expect(r.finding?.detail).toBe(tooEarly(y, m.now - at, x));
  });

  it('one as soon as the time is up: until the grace is over it is the pending player\'s own', () => {
    const m = new Match(SEED);
    const x = toActOf(m.state) as Uid;
    m.write(x, { t: 'endTurn' });
    const y = toActOf(m.state) as Uid;
    const wait = m.state.deadline!.at - m.now;
    // The turn went past its second play phase, whose time y gets all the same.
    expect(wait).toBe(LIMITS.clockDelayMs + LIMITS.answerClockMs + ADDED.second * 1_000);
    m.write(x, CLAIM, undefined, wait); // the reducer takes it too: the deadline has passed
    expect(m.state.timeouts?.[y]).toBe(1);
    const r = replayOf(m);
    expect(r).toMatchObject({ ok: false, seq: 1, finding: { seq: 2, why: 'toAct' } });
    expect(r.finding?.detail).toBe(tooEarly(x, 0, y));
  });
});

describe('replay: entries the rules took only under a false head.toAct', () => {
  it('a forged log is found at its first out-of-turn entry (toAct), whatever the later heads say', () => {
    const m = new Match(SEED);
    const x = toActOf(m.state) as Uid;
    m.write(x, { t: 'endTurn' }, x); // a legal hand-over, but the head keeps naming x
    expect(toActOf(m.state)).toBe(other(m.state, x));
    expect(m.tryForge(x, threeForOne(m.state, x), x)).toBeNull(); // the rules take it: head.toAct is x
    expect(m.tryForge(x, { t: 'advancePhase' }, x)).not.toBeNull(); // only the moves of any time get through
    // A peer that reconnects now sees only the latest head.
    const r = replayOf(m);
    expect(r).toMatchObject({ ok: false, seq: 1, finding: { seq: 2, why: 'toAct' } });
    expect(r.finding?.detail).toBe(`discardThree by ${x}, but ${other(m.state, x)} is to act`);
    expect(r.state).toEqual(m.states[1]);
  });

  it('a claimTimeout right after the hand-over is found: under the lie the rules take the waiting player\'s claim at any time', () => {
    const m = new Match(SEED);
    const x = toActOf(m.state) as Uid;
    m.write(x, { t: 'endTurn' }, x);
    const y = toActOf(m.state) as Uid;
    const { at } = m.state.deadline!;
    expect(m.tryWrite(x, CLAIM, x, 1, at)).toBeNull();
    const r = replayOf(m);
    expect(r).toMatchObject({ ok: false, seq: 1, finding: { seq: 2, why: 'toAct' } });
    expect(r.finding?.detail).toBe(tooEarly(x, m.now - at, y));
  });

  it('entry 1 is measured from the later Ancient pick: a claim under a false start marker is found', () => {
    const m = new Match(SEED);
    const x = toActOf(m.state) as Uid;
    const y = other(m.state, x);
    m.head = { ...m.head, toAct: y }; // the start marker lies (a late joiner cannot see it once entry 1 overwrote it)
    m.write(y, CLAIM, undefined, m.state.deadline!.at - m.now);
    expect(replayOf(m).finding).toMatchObject({ seq: 1, why: 'toAct' });
    // The grace later the same claim is honest.
    const honest = new Match(SEED);
    honest.write(y, CLAIM, undefined, honest.untilClaim());
    expect(replayOf(honest).finding).toBeNull();
    // Had the later pick come a millisecond later, it would be a millisecond early.
    expect(replay(new Match(SEED, T0 + 6_001).s0, honest.log).finding).toMatchObject({ seq: 1, why: 'toAct', detail: tooEarly(y, GRACE - 1, x) });
  });

  it('applyEntry measures with the entry\'s own time and the grace it is given', () => {
    const m = new Match(SEED);
    const x = toActOf(m.state) as Uid;
    m.write(other(m.state, x), CLAIM, undefined, m.untilClaim());
    const e1 = m.log[actionKey(1)];
    expect(applyEntry(m.s0, 1, e1, LIMITS).ok).toBe(true);
    for (const early of [applyEntry(m.s0, 1, { ...e1, at: e1.at - 1 }, LIMITS), applyEntry(m.s0, 1, e1, { turnGraceMs: GRACE + 1 })]) {
      expect(early.ok ? null : early.finding).toMatchObject({ seq: 1, why: 'toAct' });
    }
  });
});

// Adapted from the engine review of 3 Dec 2026: verify-determinism-1 (and
// find-determinism's replay-toact-gap), built on the reducer fixtures, whose
// start state is P1's play1.
describe('engine review: a false intermediate toAct (verify-determinism-1)', () => {
  const MID = '-Nabcdefghijklmnopqr';
  const start = waiting(baseState({ seq: 2 }), RT0 - 1);
  const ignite = { t: 'playCard', cardId: cid(P1, 'ign1'), target: 'opponent' };
  const pass = { t: 'passPriority' };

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
        log[actionKey(n)] = { by: seatOf(P1, by), a: JSON.stringify(raw), at, h: stateDigest(r.state) };
        s = r.state;
      } else {
        const p = prepareMove(s, by, raw, { mid: MID, seq: n, now: at });
        if (!p.ok) throw new Error(`move ${n} refused locally: ${p.reason}`);
        log[actionKey(n)] = { by: seatOf(P1, by), a: p.write.a, at, h: p.write.h };
        s = p.next;
      }
      states.push(s);
    });
    return { log, states };
  }

  it('after P1\'s Ignite P1 still holds priority, and after its pass only P2 may act: prepareMove refuses P1\'s ritualAdd', () => {
    const { states } = build([[P1, ignite, RT0], [P1, pass, RT0 + 1]]);
    expect(states.slice(1).map(getPending)).toEqual([{ kind: 'stack', actors: [P1] }, { kind: 'stack', actors: [P2] }]);
    expect(prepareMove(states[2], P1, { t: 'ritualAdd', cardId: cid(P1, 'l1') }, { mid: MID, seq: 3, now: RT0 + 2 }))
      .toEqual({ ok: false, reason: 'it is not your turn' });
  });

  it('a modified client\'s two landscapes for a card in P2\'s window are found at move 3', () => {
    const cheat = build([
      [P1, ignite, RT0],
      [P1, pass, RT0 + 200],
      [P1, { t: 'ritualAdd', cardId: cid(P1, 'l1') }, RT0 + 400, 'forged'],
      [P1, { t: 'ritualAdd', cardId: cid(P1, 'l2') }, RT0 + 600, 'forged'],
      [P1, { t: 'ritualDraw' }, RT0 + 800, 'forged'],
    ]);
    expect(cheat.states[5].log.some(l => l.includes('TWO FOR A CARD'))).toBe(true);
    // The rejoining peer sees only the tip head, which tells the truth.
    const head: MatchHead = {
      seq: 5, by: P1, at: RT0 + 800, toAct: toActOf(cheat.states[5]), h: stateDigest(cheat.states[5]), na: 5, nb: 0, ws: RT0 + 200, pw: RT0 - 1, ta: 0, tb: 0,
    };
    expect(replay(start, cheat.log, { head })).toMatchObject({ ok: false, seq: 2, finding: { seq: 3, why: 'toAct' } });
  });

  // P2 has its whole turn clock for the answer to P1's Ignite.
  const passed = RT0 + 1_000;
  const deadline = passed + LIMITS.clockDelayMs + LIMITS.answerClockMs;

  it('P1\'s claimTimeout at P2\'s deadline, after its pass over its own Ignite, is found: the waiting player needs the grace', () => {
    const t = build([[P1, ignite, RT0], [P1, pass, passed], [P1, CLAIM, deadline]]);
    expect(t.states[3].timeouts?.[P2]).toBe(1); // the reducer took it: the deadline had passed
    expect(replay(start, t.log).finding).toMatchObject({ seq: 3, why: 'toAct', detail: tooEarly(P1, 0, P2) });
  });

  it('the same claim the grace later replays clean', () => {
    const honest = build([[P1, ignite, RT0], [P1, pass, passed], [P1, CLAIM, deadline + GRACE]]);
    expect(honest.states[3].timeouts?.[P2]).toBe(1);
    expect(replay(start, honest.log)).toMatchObject({ ok: true, seq: 3, finding: null });
  });
});

// Adapted from the engine review of 3 Dec 2026 (verify-authz-1): real play from
// a real online start, written move by move as clients write it.
describe('engine review: out-of-turn actions under a lying head.toAct (verify-authz-1)', () => {
  interface Scenario { m: Match; C: Uid; H: Uid; lands: string[] }

  /** Honest play until the player to act (C), in its own play1 with priority and an empty stack, has two landscapes; H is the opponent. */
  function reachScenario(): Scenario {
    const m = new Match(SEED);
    for (let k = 0; k < 400; k++) {
      const s = m.state;
      const p = getPending(s)!;
      const x = p.actors[0];
      const lands = getPlayerState(s, x).battlefield.filter(c => c.defId === 'landscape').map(c => c.id);
      if (p.kind === 'main' && s.phase === 'play1' && s.currentTurn === x && s.stack.length === 0 && lands.length >= 2) {
        return { m, C: x, H: other(s, x), lands: lands.slice(0, 2) };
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

  it('CONTRACT §7/§8.1: once H is pending, the online reducer refuses C\'s ritual and sacrifice actions', () => {
    const sc = reachScenario();
    handOverLying(sc);
    const s = sc.m.state;
    expect(getPending(s)).toEqual({ kind: 'respond', actors: [sc.H] });
    const ctx = { now: sc.m.now + 1_000, online: true };
    const tries: unknown[] = [
      { t: 'ritualAdd', cardId: sc.lands[0] },
      threeForOne(s, sc.C),
      { t: 'sacrificeLandscape', cardId: sc.lands[0] },
    ];
    expect(tries.filter(a => applyAction(s, sc.C, a, ctx).ok)).toEqual([]);
    // An honest client therefore cannot write them, whatever the head says.
    expect(sc.m.tryWrite(sc.C, tries[0], sc.C)).toBe('reducer: it is not your turn');
  });

  it('CONTRACT §6.6: replay finds C\'s first out-of-turn entry, which the rules took only under the lying head', () => {
    const sc = reachScenario();
    const lyingSeq = handOverLying(sc);
    const { m, C, H, lands } = sc;
    const held = getPlayerState(m.state, C).hand.length;
    // A modified client gives up two landscapes for a card while H is pending.
    const steps: Array<[unknown, Uid]> = [
      [{ t: 'ritualAdd', cardId: lands[0] }, C],
      [{ t: 'ritualAdd', cardId: lands[1] }, C],
      [{ t: 'ritualDraw' }, H], // the last head tells the truth
    ];
    for (const [a, toAct] of steps) {
      expect(toActOf(m.state)).toBe(H);
      expect(m.tryForge(C, a, toAct)).toBeNull();
    }
    expect(getPlayerState(m.state, C).hand).toHaveLength(held + 1);
    expect(m.head.toAct).toBe(toActOf(m.state));
    // A peer that reloads or reconnects (resume and catch-up read the latest head only):
    expect(replayOf(m)).toMatchObject({ ok: false, seq: lyingSeq, finding: { seq: lyingSeq + 1, why: 'toAct' } });
    // Every honest entry before it, the lying hand-over included, passes.
    expect(replayOf(m, { upTo: lyingSeq }).ok).toBe(true);
  });

  it('a connected peer still catches the lying head at once (the live session checks each head at its seq)', () => {
    const sc = reachScenario();
    const lyingSeq = handOverLying(sc);
    const stored = sc.m.heads[lyingSeq];
    const own = { ...stored, toAct: toActOf(sc.m.states[lyingSeq]) };
    expect(checkTip(own, stored)).toMatchObject({ seq: lyingSeq, why: 'toAct' });
    expect(checkTip(own, own)).toBeNull();
  });

  it('CONTRACT §6.6: C\'s claim of H\'s timeout as soon as H\'s time is up, before the grace is over, is found', () => {
    const sc = reachScenario();
    const lyingSeq = handOverLying(sc);
    const { m, C, H } = sc;
    m.write(C, CLAIM, C, m.state.deadline!.at - m.now);
    expect(getPending(m.state)?.actors).toEqual([H]);
    expect(replayOf(m).finding).toMatchObject({ seq: lyingSeq + 1, why: 'toAct', detail: tooEarly(C, 0, H) });
  });
});
