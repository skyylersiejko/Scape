// A player whose time is up (CONTRACT.md §6.8), with the watchers of both
// clients. Once the turn clock is used up the game answers for them, whatever
// else it asks in that turn: through their own client at once, or, when that is
// silent, through the waiting player's, which gives the grace each time. And how a
// player loses who is away ('afk'), or whose game clock is over ('time'). Single
// waits under the test limits, both seats; whole matches of two players in fake
// time under the production limits (table.ts).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GameState } from '../../../src/types';
import type { GameAction, Uid } from '../../../src/game/actions/types';
import { ADDED, timeUp } from '../../../src/game/clock';
import { getPlayerState } from '../../../src/game/engine';
import { getPending } from '../../../src/game/pending';
import { LIMITS, TEST_LIMITS as L } from '../../../src/net/contract';
import { DEADLINE_MARGIN_MS as MARGIN } from '../../../src/match/online/times';
import { NO_ABANDON } from '../../../src/match/online/abandon';
import { watchTurnDeadlines } from '../../../src/match/online/deadlines';
import { attachResilience } from '../../../src/match/online/resilience';
import { timed, type Stand } from '../../lib/timed';
import { A, B, ClockMatch, seedFor } from '../online/clock-db';
import { AutoSession, FakeSession, T0, headOf, play, quietLog, startState } from './fixtures';
import { Table, askingCards, getsOn, keepsTheTurn, player, type TableMove } from './table';

const { s0, first, second } = startState();
/** The seq of the waits here. */
const SEQ = 5;
const other = (uid: Uid): Uid => (uid === first ? second : first);

const PASS: GameAction = { t: 'passPriority' };
/** `state` after `moves`. */
const after = (state: GameState, ...moves: ReadonlyArray<readonly [Uid, GameAction]>): GameState =>
  moves.reduce((s, [by, action]) => play(s, by, action, T0), state);

/** `me` is to act, in the first play phase of their turn. */
const turnOf = (me: Uid): GameState =>
  (me === first ? s0 : after(s0, [first, { t: 'endTurn' }], [second, PASS], [second, PASS], [first, PASS]));

/** `me` chooses the attackers and has an Insect for it. Nobody else acts in that step: without an attack, their play 2 follows. */
function attackersOf(me: Uid): GameState {
  const start = turnOf(me);
  const card = (defId: string): GameAction => ({ t: 'playCard', cardId: getPlayerState(start, me).hand.find((c) => c.defId === defId)!.id });
  return after(start, [me, card('landscape')], [me, card('insect')], ...Array.from({ length: 3 }, () => [[me, PASS], [other(me), PASS]] as const).flat());
}

/** `state` as it begins at T0 to wait for `me`, whose clocks stand as `stand` says, in seconds. What it doesn't say is whole, and so are the other player's. */
function waitFor(me: Uid, stand: Partial<Stand>, state = turnOf(me)): GameState {
  const whole = { turn: L.turnClockMs / 1_000, game: L.gameClockMs / 1_000 };
  const s = timed(state, T0, { [me]: { ...whole, ...stand }, [other(me)]: whole }, L);
  expect(getPending(s)).toEqual({ kind: 'main', actors: [me] });
  return s;
}

const watch = (session: FakeSession) => watchTurnDeadlines(session, { view: () => NO_ABANDON }, { visibility: null, clockChanges: null, logger: quietLog() });
const sent = (session: FakeSession) => session.calls.map((c) => [c.action.t, c.opts?.ifSeq, c.at - T0]);

describe.each([['the first player', first], ['the second player', second]] as const)('%s is asked, test limits', (_seat, me) => {
  beforeEach(() => {
    vi.useFakeTimers({ now: T0 });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  // [what they have left; what comes of the wait; when their own client claims, and the waiting player's, in ms from its beginning]
  it.each([
    ['0.9 s of the turn clock', { turn: 0.9 }, 'answer', 1_100, 2_250],
    ['0.3 s of it and an extra time', { turn: 0.3, extra: 1 }, 'answer', 1_500, 2_650],
    ['nothing of the turn clock', { turn: 0 }, 'answer', 0, 1_150],
    ['0.5 s of the game clock', { game: 0.5 }, 'time', 500, 1_650],
    ['nothing of the game clock', { game: 0 }, 'time', 0, 1_150],
    ['nothing of the game clock since 0.4 s', { game: -0.4 }, 'time', 0, 750],
    ['nothing of the game clock since 2 s', { game: -2 }, 'time', 0, 0],
    ['a whole turn clock, asked for 3 s before', { idle: 3 }, 'afk', 2_200, 3_350],
  ] as const)('with %s', async (_left, stand, up, ownAt, waitingAt) => {
    expect([L.clockDelayMs, L.turnGraceMs + MARGIN]).toEqual([200, 1_150]);
    for (const [viewer, at] of [[me, ownAt], [other(me), waitingAt]] as const) {
      vi.setSystemTime(T0);
      const state = waitFor(me, stand);
      expect(timeUp(state, true)).toBe(up);
      const session = new AutoSession(viewer, 50);
      session.tip(state, SEQ, headOf(state, SEQ, T0));
      const deadlines = watch(session);
      if (at > 0) {
        await vi.advanceTimersByTimeAsync(at - 1);
        expect(session.calls).toEqual([]);
        await vi.advanceTimersByTimeAsync(1);
      }
      expect(sent(session)).toEqual([['claimTimeout', SEQ, at]]);
      await vi.advanceTimersByTimeAsync(50);
      // The same comes of it, whoever claims it.
      expect(session.result()?.claim ?? null).toEqual(up === 'answer' ? null : { w: other(me), why: up, by: viewer, at: T0 + at + 50, seq: SEQ + 1 });
      deadlines.dispose();
    }
  });

  it('with a used-up turn clock: their own client claims each further request at once, and the match goes on', async () => {
    const session = new AutoSession(me, 50);
    // They choose the attackers, and play 2 is theirs too: two waits in a row.
    const state = waitFor(me, { turn: 0.9 }, attackersOf(me));
    session.tip(state, SEQ, headOf(state, SEQ, T0));
    const deadlines = watch(session);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(session.landed.map((x) => [x.t, x.at - T0, x.timeouts])).toEqual([['claimTimeout', 1_150, 1], ['claimTimeout', 1_200, 2]]);
    // In play 2 the other player may still act.
    expect([session.state()!.winner, session.state()!.phase, session.head()!.toAct]).toEqual([undefined, 'play2', other(me)]);
    deadlines.dispose();
  });

  it('with a used-up turn clock and a silent client: the waiting client claims each further request the grace after the last entry', async () => {
    const session = new AutoSession(other(me), 50);
    const state = waitFor(me, { turn: 0.9 }, attackersOf(me));
    session.tip(state, SEQ, headOf(state, SEQ, T0));
    const deadlines = watch(session);
    await vi.advanceTimersByTimeAsync(4_000);
    const [one, two] = session.landed.map((x) => x.at - T0);
    expect([one, two]).toEqual([1_100 + 1_150 + 50, one + 1_150 + 50]);
    expect(session.landed.map((x) => x.t)).toEqual(['claimTimeout', 'claimTimeout']);
    expect(session.state()!.timeouts).toEqual({ [me]: 2 });
    expect([session.state()!.winner, session.state()!.phase, session.head()!.toAct]).toEqual([undefined, 'play2', other(me)]);
    deadlines.dispose();
  });
});

/**
 * Two players under the production limits in fake time. B's client runs, and B answers after 2 s. A's client may be silent,
 * though it stays connected (a page the browser has put to sleep, or a modified client). A move takes 80 ms to the server.
 */
describe('two players, production limits', () => {
  const open: Array<() => void> = [];
  beforeEach(() => {
    vi.useFakeTimers({ now: T0 });
  });
  afterEach(() => {
    for (const stop of open.splice(0)) stop();
    vi.useRealTimers();
  });

  interface Setting {
    /** Whose turn is the first. */
    readonly turn?: Uid;
    /** How many cards a turn B plays that A has to answer. */
    readonly cards?: number;
    /** A's own client runs too. */
    readonly own?: boolean;
    /** B is away as well: only their client runs. */
    readonly alone?: boolean;
    /** How far B's clock is ahead of the server's. */
    readonly ahead?: number;
  }
  function table({ turn = A, cards = 0, own = false, alone = false, ahead = 0 }: Setting): Table {
    const match = new ClockMatch({ limits: LIMITS, seed: seedFor(turn, LIMITS, (s) => askingCards(s, B).length >= cards) });
    vi.setSystemTime(match.start.at);
    const t = new Table(match);
    t.seats[B].offset = ahead;
    for (const uid of own ? [A, B] : [B]) {
      const r = attachResilience(t.seats[uid], { visibility: null, clockChanges: null, logger: quietLog() });
      open.push(() => r.dispose());
    }
    if (!alone) open.push(player(t, B, 2_000, getsOn(B, cards)));
    return t;
  }
  const minutes = (n: number) => vi.advanceTimersByTimeAsync(n * 60_000);
  /** Seconds from the beginning of the match. */
  const at = (t: Table, x: Pick<TableMove, 'at'>) => (x.at - t.match.start.at) / 1_000;
  const waitsOf = (t: Table, uid: Uid) => t.moves.filter((x) => x.of === uid);
  /** How long the turn clock of a wait had run at its deadline, and when the wait was over. */
  const ran = ({ wait: { since, from, at: deadline }, at: over }: TableMove) => [deadline, over].map((to) => (to - Math.max(since!, from!)) / 1_000);

  /** `uid` has lost by 'afk': when their turn clock ran out for the first time after 150 s in which they were asked and gave no answer of their own. */
  function lostByAfk(t: Table, uid: Uid): void {
    expect([t.match.state.winner, t.match.state.endReason, t.disputed]).toEqual([uid === A ? B : A, 'afk', []]);
    const waits = waitsOf(t, uid);
    const idle = waits.slice(waits.findLastIndex((x) => x.by === uid && x.t !== 'claimTimeout') + 1);
    expect(idle.every((x) => x.t === 'claimTimeout')).toBe(true);
    let asked = 0;
    const atDeadlines = idle.map((x) => {
      const [until, all] = ran(x);
      asked += all;
      return asked - all + until;
    });
    expect(atDeadlines.pop()).toBeGreaterThanOrEqual(150);
    for (const before of atDeadlines) expect(before).toBeLessThan(150);
    // Every timeout before the last one was a missed deadline, and the match went on.
    expect(idle.slice(0, -1).map((x) => x.missed)).toEqual(idle.slice(0, -1).map((_, i) => i + 1));
  }

  describe('a player who is away loses by afk', () => {
    // With their own client: 61 s in their turn, nothing more for the rest of it, 45 s in the other's and 15 more as that
    // one ends (B goes past the second play phase), and then the first clock at whose end that makes 150 s. When the
    // other client has to claim, its 15 s each time count too.
    it.each([
      ['their own turn', 0, 'running', 201],
      ['their own turn', 2, 'running', 209],
      ['their own turn', 0, 'silent', 179],
      ['their own turn', 2, 'silent', 179],
      ["the other player's turn", 0, 'running', 185],
      ["the other player's turn", 2, 'running', 195],
      ["the other player's turn", 0, 'silent', 175],
      ["the other player's turn", 2, 'silent', 198],
    ] as const)('from the start of %s, asked about %i cards a turn, their own client %s: after %i s', async (from, cards, client, seconds) => {
      const own = client === 'running';
      const t = table({ turn: from === 'their own turn' ? A : B, cards, own });
      await minutes(15);
      lostByAfk(t, A);
      expect(waitsOf(t, A).every((x) => x.by === (own ? A : B))).toBe(true);
      expect(Math.round(at(t, t.moves.at(-1)!))).toBe(seconds);
      expect(t.refused).toBe(0);
    });

    it('once their turn clock is used up, their own client answers whatever else the turn asks at once, and the other one after the grace each time', async () => {
      for (const [own, takes] of [[true, 80], [false, LIMITS.turnGraceMs + MARGIN + 80]] as const) {
        const t = table({ own });
        await minutes(2);
        const turn = waitsOf(t, A).filter((x) => x.turn === 1);
        expect(turn.map((x) => [x.step, x.at - x.wait.since!])).toEqual([
          ['play1', LIMITS.clockDelayMs + LIMITS.turnClockMs + takes], ['play2', takes], ['end', takes],
        ]);
      }
    });

    it.each([5, 40, 64, 75, 90, 130, 200, 260])('when they were there for %i s, it counts from their last answer', async (until) => {
      for (const own of [true, false]) {
        const t = table({ own, cards: 1 });
        const leave = player(t, A, (s) => (getPending(s)!.kind === 'main' ? 20_000 : 3_000), getsOn(A));
        await vi.advanceTimersByTimeAsync(until * 1_000);
        leave();
        const last = t.moves.findLast((x) => x.by === A);
        await minutes(15);
        lostByAfk(t, A);
        // They have been asked for 150 s and not for much more, and the other player is quick.
        const lasted = at(t, t.moves.at(-1)!) - (last ? at(t, last) : 0);
        expect(lasted).toBeGreaterThan(150);
        expect(lasted).toBeLessThan(150 + 61 + 45);
      }
    });

    it('not when they come back in time: one answer of their own, and it counts anew', async () => {
      for (const own of [true, false]) {
        const t = table({ own });
        await vi.advanceTimersByTimeAsync(140_000);
        expect(waitsOf(t, A).at(-1)!.missed).toBeGreaterThan(2);
        const leave = player(t, A, 3_000, getsOn(A));
        await vi.advanceTimersByTimeAsync(30_000);
        leave();
        expect(waitsOf(t, A).at(-1)).toMatchObject({ by: A, missed: 0 });
        const back = t.moves.findLast((x) => x.by === A && x.t !== 'claimTimeout')!;
        await minutes(2);
        expect(t.match.state.winner).toBeUndefined();
        await minutes(13);
        lostByAfk(t, A);
        expect(at(t, t.moves.at(-1)!) - at(t, back)).toBeGreaterThan(150);
      }
    });

    it('when both are away and their clients run, the player with whose turn the match began loses, in their second turn', async () => {
      for (const turn of [A, B]) {
        const t = table({ turn, own: true, alone: true });
        await minutes(15);
        lostByAfk(t, turn);
        expect(Math.round(at(t, t.moves.at(-1)!))).toBe(318);
        expect(t.moves.every((x) => x.t === 'claimTimeout' && x.by === x.of)).toBe(true);
        expect(t.moves.at(-1)).toMatchObject({ turn: 3, turnOf: turn });
      }
    });
  });

  describe('a player who is there loses on time', () => {
    /** How long the game has waited for `uid` in all, in seconds. */
    const askedInAll = (t: Table, uid: Uid) => waitsOf(t, uid).reduce((sum, x) => sum + x.at - x.wait.since!, 0) / 1_000;

    it('when they are slow: after 15 minutes of being asked, over many turns, without one missed deadline', async () => {
      for (const [own, grace] of [[true, 0], [false, 15.15]] as const) {
        const t = table({ own, cards: 1 });
        open.push(player(t, A, (s) => (getPending(s)!.kind === 'main' ? 45_000 : 6_000), getsOn(A)));
        await minutes(45);
        expect([t.match.state.winner, t.match.state.endReason, t.refused, t.disputed]).toEqual([B, 'time', 0, []]);
        const last = t.moves.at(-1)!;
        expect(last).toMatchObject({ t: 'claimTimeout', by: own ? A : B, of: A });
        expect(last.turn).toBeGreaterThan(12);
        expect(askedInAll(t, A)).toBeCloseTo(LIMITS.gameClockMs / 1_000 + grace + 0.08, 6);
        // They answered everything before that themselves, and B, who is quick, has most of their time left.
        expect(t.moves.slice(0, -1).every((x) => x.t !== 'claimTimeout' && x.missed === 0)).toBe(true);
        expect(askedInAll(t, B)).toBeLessThan(300);
      }
    });

    it('when they go on acting without end and their client claims nothing: in their first turn, when the game clock and the grace are over', async () => {
      const t = table({});
      open.push(player(t, A, 14_000, keepsTheTurn(A)));
      await minutes(30);
      expect([t.match.state.winner, t.match.state.endReason, t.refused, t.disputed]).toEqual([B, 'time', 0, []]);
      expect(t.moves.at(-1)).toMatchObject({ t: 'claimTimeout', by: B, of: A, turn: 1 });
      expect(at(t, t.moves.at(-1)!)).toBeCloseTo((LIMITS.gameClockMs + LIMITS.turnGraceMs + MARGIN + 80) / 1_000, 6);
    });

    it('not in one turn when their own client runs: it ends each turn once the turn clock is used up', async () => {
      const t = table({ own: true });
      open.push(player(t, A, 10_000, keepsTheTurn(A)));
      await minutes(10);
      expect([t.match.state.winner, t.disputed]).toEqual([undefined, []]);
      const turns = [1, 3, 5].map((turn) => waitsOf(t, A).filter((x) => x.turn === turn));
      for (const turn of turns) {
        // The turn clock, with what the turn's landscapes added, and nothing after it but the way of each claim.
        const used = turn.reduce((sum, x) => sum + ran(x)[1], 0);
        const [cards, claims] = ['playCard', 'claimTimeout'].map((kind) => turn.filter((x) => x.t === kind).length);
        expect(claims).toBeGreaterThan(0);
        expect(used).toBeCloseTo((LIMITS.turnClockMs + cards * ADDED.act * LIMITS.addedSecondMs + claims * 80) / 1_000, 6);
      }
    });
  });

  describe("the waiting player's clock is wrong by 2 s", () => {
    it('behind: they claim later, and nothing else changes', async () => {
      const t = table({ ahead: -2_000 });
      await minutes(15);
      lostByAfk(t, A);
      expect(t.refused).toBe(0);
    });

    it('ahead: what the rules know to be too soon they refuse, and the client sends it again', async () => {
      const t = table({ ahead: 2_000 });
      open.push(player(t, A, 14_000, keepsTheTurn(A)));
      await minutes(30);
      expect([t.match.state.winner, t.match.state.endReason, t.disputed]).toEqual([B, 'time', []]);
      expect(t.refused).toBeGreaterThan(0);
      const end = (LIMITS.gameClockMs + LIMITS.turnGraceMs) / 1_000;
      expect(at(t, t.moves.at(-1)!)).toBeGreaterThanOrEqual(end);
      expect(at(t, t.moves.at(-1)!)).toBeLessThan(end + 1);
    });

    it('ahead: no claim of a turn clock is disputed', async () => {
      const t = table({ ahead: 2_000 });
      await minutes(15);
      expect(t.disputed).toEqual([]);
      lostByAfk(t, A);
    });
  });
});
