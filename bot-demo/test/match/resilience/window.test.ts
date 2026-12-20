// The turn window in the watchers (CONTRACT.md §6.8): when each client claims,
// the deadline the player sees and why it is short, and what becomes of a slow
// and of an absent player. Tables and fake timers under the test limits, both
// seats; whole turns of two players under the production limits (window-table.ts).
// With two real clients and the real database: window.emulator.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GameState } from '../../../src/types';
import type { Uid } from '../../../src/game/actions/types';
import { computeDeadline } from '../../../src/game/pending';
import { LIMITS, TEST_LIMITS as L, type Limits, type MatchHead } from '../../../src/net/contract';
import { DEADLINE_MARGIN_MS as MARGIN } from '../../../src/match/online/session';
import {
  EARLY_AUTO_CLAIM_MS as EARLY, planTurnDeadline, turnWindowNotice, watchTurnDeadlines,
} from '../../../src/match/online/deadlines';
import { attachResilience } from '../../../src/match/online/resilience';
import { A, B, WindowMatch, seedFor } from '../online/window-db';
import { AutoSession, FakeSession, T0, headOf, play, quietLog, startState } from './fixtures';
import { Table, askingCards, quickPlayer } from './window-table';

const { s0, first, second } = startState();
const { turnShownMs: TURN, windowShownMs: SHOWN } = L;
const other = (uid: Uid): Uid => (uid === first ? second : first);

/** `me` is to act: in play1, or in the replenish step ('early'). */
function turnOf(me: Uid, kind: 'main' | 'early'): GameState {
  const turn = me === first ? s0 : play(s0, first, { t: 'endTurn' }, T0);
  return kind === 'early' ? turn : play(play(turn, me, { t: 'advancePhase' }, T0), me, { t: 'advancePhase' }, T0);
}

/**
 * The head and the state of a wait for `me` that began `since` ms into a window that started
 * at T0, with a move of `me`'s when the two differ.
 */
function inWindow(me: Uid, since: number, kind: 'main' | 'early' = 'main', seq = 5): { state: GameState; seq: number; head: MatchHead } {
  const base = turnOf(me, kind);
  const opened: GameState = { ...base, deadline: computeDeadline({ ...base, deadline: null }, { now: T0, online: true }) };
  const state: GameState = { ...opened, deadline: computeDeadline(opened, { now: T0 + since, online: true }) };
  return { state, seq, head: { ...headOf(state, seq, T0 + since, me), ws: T0 } };
}

describe.each([['the first player', first], ['the second player', second]] as const)('planTurnDeadline, %s to act', (_seat, me) => {
  const plan = (viewer: Uid, w: ReturnType<typeof inWindow>, abandonPending = false) =>
    planTurnDeadline({ viewer, limits: L, phase: 'playing', result: null, ...w, abandonPending }).view;

  // [how long into the window the wait began; then, from the window's start: the deadline shown, the waiting player's, cut short]
  it.each([
    [0, TURN, L.turnMs, false],
    [SHOWN - TURN - 1, SHOWN - 1, L.windowMs - 1, false],
    [SHOWN - TURN, SHOWN, L.windowMs, false],
    [SHOWN - TURN + 1, SHOWN, L.windowMs, true],
    [SHOWN - 1, SHOWN, L.windowMs, true],
    [SHOWN + 400, SHOWN, L.windowMs, true],
  ] as const)('a wait that began %i ms into the window', (since, shownAt, claimAt, cut) => {
    const w = inWindow(me, since);
    const view = {
      seq: 5, pending: me, kind: 'main', shownAt: T0 + shownAt, claimAt: T0 + claimAt, afkHeld: false, ...(cut ? { byWindow: true } : {}),
    };
    expect(plan(me, w)).toEqual({ ...view, mine: true, autoClaim: 'own', autoClaimAt: T0 + shownAt });
    expect(plan(other(me), w)).toEqual({ ...view, mine: false, autoClaim: 'waiting', autoClaimAt: T0 + claimAt + MARGIN });
    // The countdown on the screen runs to the engine's deadline: the same moment.
    expect(w.state.deadline!.at).toBe(T0 + shownAt);
    // The player is told why, and nobody else is.
    expect(turnWindowNotice(plan(me, w), LIMITS)).toBe(cut ? "You've had the turn for almost 3 minutes." : null);
    expect(turnWindowNotice(plan(other(me), w), LIMITS)).toBeNull();
  });

  it('the replenish and draw steps advance after 1 s, or with the window if that is sooner', () => {
    expect(plan(me, inWindow(me, 3_000, 'early'))).toMatchObject({ autoClaim: 'early', autoClaimAt: T0 + 3_000 + EARLY });
    expect(plan(me, inWindow(me, SHOWN - 300, 'early'))).toMatchObject({ autoClaim: 'early', autoClaimAt: T0 + SHOWN });
  });

  it('while the opponent is away, a claim is held back only if it takes a strike: no other can end the match', () => {
    const strikes = { [me]: L.afkLimit - 1 };
    const last = (since: number, acted = true) => {
      const w = inWindow(me, since);
      const { acted: _acted, ...deadline } = w.state.deadline!;
      return plan(me, { ...w, state: { ...w.state, deadline: { ...deadline, ...(acted ? { acted } : {}) }, timeouts: strikes } }, true);
    };
    expect(last(SHOWN - TURN)).toMatchObject({ afkHeld: true, autoClaimAt: null });
    expect(last(SHOWN - TURN + 1)).toMatchObject({ afkHeld: false, autoClaim: 'own', autoClaimAt: T0 + SHOWN });
    // A player who has done nothing since the window began takes the strike there too.
    expect(last(SHOWN - TURN + 1, false)).toMatchObject({ afkHeld: true, autoClaimAt: null });
  });

  it('a head without a window start has only the turn time', () => {
    const w = inWindow(me, SHOWN - 100);
    const head = { ...w.head, ws: undefined as unknown as number };
    expect(planTurnDeadline({ viewer: me, limits: L, phase: 'playing', result: null, ...w, head }).view)
      .toMatchObject({ autoClaimAt: w.head.at + TURN, claimAt: w.head.at + L.turnMs });
  });
});

describe('turnWindowNotice', () => {
  const mine = { mine: true, byWindow: true } as const;
  it.each([[180_000, '3 minutes'], [60_000, '1 minute'], [300_000, '5 minutes'], [15_000, '15 seconds'], [90_000, '90 seconds']])(
    'a window of %i ms: %s', (windowMs, length) => {
      expect(turnWindowNotice(mine, { windowMs })).toBe(`You've had the turn for almost ${length}.`);
    },
  );
  it('says nothing to the waiting player, or while a step has its whole time', () => {
    expect(turnWindowNotice({ mine: false, byWindow: true }, LIMITS)).toBeNull();
    expect(turnWindowNotice({ mine: true }, LIMITS)).toBeNull();
  });
});

describe('watchTurnDeadlines at the end of a window', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: T0 });
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  const watch = (session: FakeSession) => watchTurnDeadlines(session, { visibility: null, clockChanges: null, logger: quietLog() });

  it.each([['the first player', first], ['the second player', second]])(
    '%s: the own client claims at the shown end, then every further step at once; the count stays, the game goes on', async (_seat, me) => {
      const w = inWindow(me, SHOWN - 900);
      const session = new AutoSession(me, 50);
      session.tip(w.state, w.seq, w.head);
      const deadlines = watch(session);
      expect(deadlines.view()).toMatchObject({ autoClaimAt: T0 + SHOWN, byWindow: true });
      await vi.advanceTimersByTimeAsync(SHOWN - 1);
      expect(session.calls).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(session.calls.map((c) => [c.action.t, c.opts?.ifSeq, c.at])).toEqual([['claimTimeout', 5, T0 + SHOWN]]);
      await vi.advanceTimersByTimeAsync(1_000);
      // play1, play2 and the end step, 50 ms apart (the way to the server); no strike.
      expect(session.landed.map((x) => [x.t, x.at - T0, x.timeouts])).toEqual([
        ['claimTimeout', SHOWN + 50, 0], ['claimTimeout', SHOWN + 100, 0], ['claimTimeout', SHOWN + 150, 0],
      ]);
      expect([session.state()!.winner, session.state()!.currentTurn]).toEqual([undefined, other(me)]);
      expect(deadlines.view()).toMatchObject({ pending: other(me), mine: false, autoClaim: 'waiting' });
      deadlines.dispose();
    },
  );

  it.each([['the first player', first], ['the second player', second]])(
    '%s: the waiting client claims once windowMs has passed, not at the turn time it would have to wait for', async (_seat, me) => {
      const w = inWindow(me, SHOWN - 100);
      const session = new FakeSession(other(me));
      session.tip(w.state, w.seq, w.head);
      const deadlines = watch(session);
      await vi.advanceTimersByTimeAsync(L.windowMs + MARGIN - 1);
      expect(session.calls).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(session.calls.map((c) => [c.action.t, c.opts?.ifSeq, c.at])).toEqual([['claimTimeout', 5, T0 + L.windowMs + MARGIN]]);
      expect(session.calls[0].at).toBeLessThan(w.head.at + L.turnMs);
      deadlines.dispose();
    },
  );
});

/**
 * Two players under the production limits in fake time. `absent` sends nothing and its
 * client claims nothing either, though it stays connected (a page the browser has put to
 * sleep, or a modified client): only the other client's claims move the game on.
 */
describe('two players, production limits', () => {
  /** As before the window: one that never ends. */
  const ENDLESS: Limits = { ...LIMITS, windowMs: 36_000_000, windowShownMs: 36_000_000 - LIMITS.turnGraceMs };
  const open: Array<() => void> = [];
  beforeEach(() => {
    vi.useFakeTimers({ now: T0 });
  });
  afterEach(() => {
    for (const stop of open.splice(0)) stop();
    vi.useRealTimers();
  });

  /** A table where `turn` begins, and where B's first hand has the cards it asks about, `cards` a turn. */
  function table(turn: Uid, limits: Limits = LIMITS, cards = 0): Table {
    const match = new WindowMatch({ limits, seed: seedFor(turn, limits, (s) => askingCards(s, B).length >= cards) });
    vi.setSystemTime(match.start.at);
    return new Table(match, limits);
  }
  const watchers = (t: Table, ...seats: Uid[]) => {
    for (const uid of seats) {
      const r = attachResilience(t.seats[uid], { visibility: null, clockChanges: null, logger: quietLog() });
      open.push(() => r.dispose());
    }
  };
  const seconds = (t: Table, at: number) => (at - t.match.start.at) / 1_000;

  describe('a player who is away loses by AFK', () => {
    /** Ends the match by B's claims alone, and checks how: A's strikes only go up, to the third. */
    async function ends(t: Table): Promise<number> {
      await vi.advanceTimersByTimeAsync(15 * 60_000);
      expect([t.match.state.winner, t.match.state.endReason]).toEqual([B, 'afk']);
      const left = t.moves.findLastIndex((x) => x.by === A);
      const strikes = t.moves.slice(left + 1).filter((x) => x.of === A).map((x) => x.strikes);
      expect(strikes).toEqual([...strikes].sort());
      expect(strikes.at(-1)).toBe(LIMITS.afkLimit);
      const end = t.moves.at(-1)!.at;
      if (t.limits !== ENDLESS) {
        // At the latest when the window of the first own turn ends in which they did nothing at all.
        const turns = [...new Set(t.moves.map((x) => x.turn))].map((turn) => t.moves.filter((x) => x.turn === turn));
        const idle = turns.findIndex((of) => of[0].turnOf === A && !of.some((x) => x.by === A));
        if (idle >= 0) {
          const began = idle === 0 ? t.match.start.at : turns[idle - 1].at(-1)!.at;
          expect(end - began).toBeLessThan(LIMITS.windowMs + 1_000);
        }
      }
      for (const stop of open.splice(0)) stop();
      return end;
    }

    // [whose turn it is when the player goes away, cards a turn the other player asks them about, seconds before, now]
    it.each([
      ['their own turn', 2, 226, 180],
      ['their own turn', 1, 226, 180],
      ['their own turn', 0, 226, 180],
      ["the opponent's turn", 2, 237, 237],
      ["the opponent's turn", 1, 235, 234],
      ["the opponent's turn", 0, 230, 185],
    ] as const)('from the start of %s, asked about %i cards a turn: after %i s before, %i s now', async (from, cards, before, now) => {
      for (const [limits, expected] of [[ENDLESS, before], [LIMITS, now]] as const) {
        const t = table(from === 'their own turn' ? A : B, limits, cards);
        watchers(t, B);
        open.push(quickPlayer(t, B, { cards }));
        expect(Math.abs(seconds(t, await ends(t)) - expected)).toBeLessThan(2);
      }
    });

    // The move is an act in that window, so the window's end takes no strike. It costs the other
    // player the rest of that window, their own turn, and at most one whole window after it.
    // [when, cards a turn the other player asks them about, seconds before, now, a move every ms, until]
    it.each([
      ['late in their own turn', 0, 135, 229, 34_000, 137_000],
      ['late in their own turn', 1, 135, 278, 34_000, 137_000],
      ['late in their own turn', 2, 135, 283, 34_000, 137_000],
      // The longest of all, and only where their client does not leave the replenish step by
      // itself: almost the whole window is left, and only one step of it is worth a strike.
      ['in their replenish step', 0, 226, 364, 500, 1_000],
      ['in their replenish step', 1, 226, 369, 500, 1_000],
      ['in their replenish step', 2, 226, 279, 500, 1_000],
    ] as const)('right after a move %s, asked about %i cards a turn: after %i s before, %i s now', async (
      _when, cards, before, now, every, until,
    ) => {
      for (const [limits, expected] of [[ENDLESS, before], [LIMITS, now]] as const) {
        const t = table(A, limits, cards);
        watchers(t, B);
        open.push(quickPlayer(t, B, { cards }));
        const leave = slowPlayer(t, A, every);
        await vi.advanceTimersByTimeAsync(until);
        leave();
        const last = t.moves.at(-1)!;
        expect([last.by, last.strikes]).toEqual([A, 0]);
        expect(until - (last.at - t.match.start.at)).toBeLessThan(1_000);
        expect(Math.abs((await ends(t) - last.at) / 1_000 - expected)).toBeLessThan(2);
      }
    });

    it('with their own client running, after 92 s, as before', async () => {
      for (const limits of [ENDLESS, LIMITS]) {
        const t = table(A, limits);
        watchers(t, A, B);
        await vi.advanceTimersByTimeAsync(5 * 60_000);
        expect([t.match.state.winner, t.match.state.endReason]).toEqual([B, 'afk']);
        expect(Math.round(seconds(t, t.moves.at(-1)!.at))).toBe(92);
        expect(t.moves.every((x) => x.by === A)).toBe(true);
        for (const stop of open.splice(0)) stop();
      }
    });
  });

  /**
   * The slow player: acts `after` ms into each wait of its own turns while it has a move that
   * keeps the turn (its Ancient, a landscape, then the phases up to the end step), passes when
   * asked in the other's turn, and never ends its turn itself. Returns the function that stops it.
   */
  function slowPlayer(t: Table, uid: Uid, after: number): () => void {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const act = async () => {
      const s = t.match.state;
      const me = s.player1 === uid ? s.p1State : s.p2State;
      const land = me.hand.find((c) => c.defId === 'landscape');
      const here = me.battlefield.find((c) => c.defId === 'landscape');
      for (const action of s.currentTurn !== uid ? [{ t: 'passPriority' } as const] : [
        ...(me.ancient ? [{ t: 'sacrificeAncient' } as const] : []),
        ...(land ? [{ t: 'playCard', cardId: land.id } as const] : []),
        ...(here ? [{ t: 'sacrificeLandscape', cardId: here.id } as const] : []),
        ...(s.phase === 'end' ? [] : [{ t: 'advancePhase' } as const]),
      ]) {
        if ((await t.seats[uid].submit(action)).ok) return;
      }
    };
    const arm = () => {
      clearTimeout(timer);
      if (t.match.pending === uid) timer = setTimeout(() => void act(), t.match.state.currentTurn === uid ? after : 1_000);
    };
    const off = t.seats[uid].onChange(arm);
    const stop = () => {
      off();
      clearTimeout(timer);
    };
    open.push(stop);
    arm();
    return stop;
  }

  it.each([
    // Their own client claims at the shown end of the window; without it the waiting player's does, 15 s later.
    ['whose own client runs', 29_000, true, 165],
    ['whose client claims nothing', 44_000, false, 180],
  ] as const)('a slow player %s: each turn ends after the window, turn after turn, with no strike', async (_label, after, ownClient, limit) => {
    const t = table(A);
    watchers(t, B, ...(ownClient ? [A] : []));
    open.push(quickPlayer(t, B, { cards: 1 }));
    slowPlayer(t, A, after);
    await vi.advanceTimersByTimeAsync(12 * 60_000);
    expect(t.match.state.winner).toBeUndefined();
    expect(t.match.state.timeouts?.[A] ?? 0).toBe(0);
    expect(t.moves.every((x) => x.of !== A || x.strikes === 0)).toBe(true);

    // Their finished turns, each one window long: it hands nothing over before its end.
    const turns = [...new Set(t.moves.filter((x) => x.turnOf === A).map((x) => x.turn))].slice(0, -1);
    expect(turns.length).toBeGreaterThanOrEqual(3);
    for (const turn of turns) {
      const played = t.moves.filter((x) => x.turn === turn);
      const start = t.moves.filter((x) => x.turn < turn).at(-1)?.at ?? t.match.start.at;
      const lasted = (played.at(-1)!.at - start) / 1_000;
      expect(lasted).toBeGreaterThanOrEqual(limit);
      expect(lasted).toBeLessThan(limit + 2);
      // What ends it are claims of the steps that were left, in one run.
      const late = played.filter((x) => x.at - start >= limit * 1_000);
      expect(late.length).toBeGreaterThanOrEqual(1);
      expect(late.map((x) => [x.by, x.t])).toEqual(late.map(() => [ownClient ? A : B, 'claimTimeout']));
    }
    expect(t.refused).toBe(0);
  });

  it.each([-2_000, 2_000])('clocks %i ms off: no claim is lost and none is disputed', async (offset) => {
    const t = table(A);
    t.seats[A].offset = -offset;
    t.seats[B].offset = offset;
    watchers(t, B);
    open.push(quickPlayer(t, B, { cards: 1 }));
    slowPlayer(t, A, 40_000);
    await vi.advanceTimersByTimeAsync(8 * 60_000);
    // The table throws when the other client would dispute a move the rules took.
    expect(t.match.state.winner).toBeUndefined();
    expect(t.moves.some((x) => x.t === 'claimTimeout' && x.by === B)).toBe(true);
    // A clock that is ahead tries early, is refused and tries again: no more than that.
    if (offset > 0) expect(t.refused).toBeGreaterThan(0);
    else expect(t.refused).toBe(0);
  });
});
