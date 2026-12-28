// The turn window in the watchers (CONTRACT.md §6.8): when each client claims,
// the deadline the player sees and why it is short, and what becomes of a slow
// and of an absent player. Tables and fake timers under the test limits, both
// seats; whole turns of two players under the production limits (window-table.ts).
// With two real clients and the real database: window.emulator.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GameState } from '../../../src/types';
import type { GameAction, Uid } from '../../../src/game/actions/types';
import { getPlayerState } from '../../../src/game/engine';
import { computeDeadline } from '../../../src/game/pending';
import { LIMITS, TEST_LIMITS as L, type Limits, type MatchHead } from '../../../src/net/contract';
import { DEADLINE_MARGIN_MS as MARGIN } from '../../../src/match/online/times';
import { NO_ABANDON } from '../../../src/match/online/abandon';
import { planTurnDeadline, turnWindowNotice, watchTurnDeadlines } from '../../../src/match/online/deadlines';
import { attachResilience } from '../../../src/match/online/resilience';
import { A, B, WindowMatch, seedFor } from '../online/window-db';
import { AutoSession, FakeSession, T0, headOf, play, quietLog, startState } from './fixtures';
import { Table, askingCards, quickPlayer, type TableMove } from './window-table';

const { s0, first, second } = startState();
const { turnShownMs: TURN, windowShownMs: SHOWN } = L;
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

/**
 * The head and the state of a wait for `me` that began `since` ms into a window that started
 * at T0, with a move of `me`'s when the two differ.
 */
function inWindow(me: Uid, since: number, base = turnOf(me)): { state: GameState; head: MatchHead } {
  const opened: GameState = { ...base, deadline: computeDeadline({ ...base, deadline: null }, { now: T0, online: true }) };
  const state: GameState = { ...opened, deadline: computeDeadline(opened, { now: T0 + since, online: true }) };
  return { state, head: { ...headOf(state, SEQ, T0 + since, me), ws: T0 } };
}

describe.each([['the first player', first], ['the second player', second]] as const)('planTurnDeadline, %s to act', (_seat, me) => {
  const plan = (viewer: Uid, w: ReturnType<typeof inWindow>, abandonPending = false) =>
    planTurnDeadline({ viewer, limits: L, phase: 'playing', result: null, ...w, abandonPending })!;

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
      seq: SEQ, pending: me, kind: 'main', shownAt: T0 + shownAt, claimAt: T0 + claimAt, afkHeld: false, byWindow: cut, key: expect.any(String),
    };
    expect(plan(me, w)).toEqual({ ...view, mine: true, autoClaim: 'own', autoClaimAt: T0 + shownAt });
    expect(plan(other(me), w)).toEqual({ ...view, mine: false, autoClaim: 'waiting', autoClaimAt: T0 + claimAt + MARGIN });
    // The player is told why, and nobody else is.
    expect(turnWindowNotice(plan(me, w), LIMITS)).toBe(cut ? "The game has waited for you for almost 3 minutes." : null);
    expect(turnWindowNotice(plan(other(me), w), LIMITS)).toBeNull();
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

  it('the rules count from the start marker, which may come after the later pick: only the waiting player is later by that', () => {
    const w = inWindow(me, 0);
    const head = { ...w.head, at: T0 + 700, ws: T0 + 700 };
    const late = (viewer: Uid) => planTurnDeadline({ viewer, limits: L, phase: 'playing', result: null, ...w, head });
    expect(late(me)).toMatchObject({ shownAt: T0 + TURN, autoClaimAt: T0 + TURN });
    expect(late(other(me))).toMatchObject({ claimAt: T0 + 700 + L.turnMs, autoClaimAt: T0 + 700 + L.turnMs + MARGIN });
  });
});

describe('turnWindowNotice', () => {
  const mine = { mine: true, byWindow: true } as const;
  it.each([[180_000, '3 minutes'], [60_000, '1 minute'], [300_000, '5 minutes'], [15_000, '15 seconds'], [90_000, '90 seconds']])(
    'a window of %i ms: %s', (windowMs, length) => {
      expect(turnWindowNotice(mine, { windowMs })).toBe(`The game has waited for you for almost ${length}.`);
    },
  );
  it('says nothing to the waiting player, or while a step has its whole time', () => {
    expect(turnWindowNotice({ mine: false, byWindow: true }, LIMITS)).toBeNull();
    expect(turnWindowNotice({ mine: true, byWindow: false }, LIMITS)).toBeNull();
  });
});

describe('watchTurnDeadlines at the end of a window', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: T0 });
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  const watch = (session: FakeSession) => watchTurnDeadlines(session, { view: () => NO_ABANDON }, { visibility: null, clockChanges: null, logger: quietLog() });

  it.each([['the first player', first], ['the second player', second]])(
    '%s: the own client claims at the shown end, then every further step at once; the count stays, the game goes on', async (_seat, me) => {
      const w = inWindow(me, SHOWN - 900, attackersOf(me));
      const session = new AutoSession(me, 50);
      session.tip(w.state, SEQ, w.head);
      const deadlines = watch(session);
      expect(deadlines.view()).toEqual({ mine: true, byWindow: true });
      await vi.advanceTimersByTimeAsync(SHOWN - 1);
      expect(session.calls).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(session.calls.map((c) => [c.action.t, c.opts?.ifSeq, c.at])).toEqual([['claimTimeout', SEQ, T0 + SHOWN]]);
      await vi.advanceTimersByTimeAsync(1_000);
      // The attackers and play 2, 50 ms apart (the way to the server); no strike.
      expect(session.landed.map((x) => [x.t, x.at - T0, x.timeouts])).toEqual([['claimTimeout', SHOWN + 50, 0], ['claimTimeout', SHOWN + 100, 0]]);
      // In play 2 the other player may still act.
      expect([session.state()!.winner, session.state()!.phase, session.head()!.toAct]).toEqual([undefined, 'play2', other(me)]);
      expect(deadlines.view()).toEqual({ mine: false, byWindow: false });
      deadlines.dispose();
    },
  );

  it.each([['the first player', first], ['the second player', second]])(
    '%s: the waiting client claims once windowMs has passed, not at the turn time it would have to wait for', async (_seat, me) => {
      const w = inWindow(me, SHOWN - 100);
      const session = new FakeSession(other(me));
      session.tip(w.state, SEQ, w.head);
      const deadlines = watch(session);
      await vi.advanceTimersByTimeAsync(L.windowMs + MARGIN - 1);
      expect(session.calls).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(session.calls.map((c) => [c.action.t, c.opts?.ifSeq, c.at])).toEqual([['claimTimeout', SEQ, T0 + L.windowMs + MARGIN]]);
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

  /** The steps in which the slow player takes its time. */
  type Steps = (s: GameState) => boolean;
  const OWN_TURN: Steps = (s) => s.currentTurn === A;
  const OWN_END: Steps = (s) => s.currentTurn === A && s.phase === 'end';
  const OWN_ATTACKERS: Steps = (s) => s.currentTurn === A && s.combatStep === 'attackers';

  describe('a player who is away loses by AFK', () => {
    /** Ends the match by B's claims alone, and checks how: `strikes` is A's count after each timeout since their last move. */
    async function ends(t: Table, strikes: readonly number[]): Promise<number> {
      await vi.advanceTimersByTimeAsync(15 * 60_000);
      expect([t.match.state.winner, t.match.state.endReason]).toEqual([B, 'afk']);
      const left = t.moves.findLastIndex((x) => x.by === A);
      expect(t.moves.slice(left + 1).filter((x) => x.of === A).map((x) => [x.by, x.t, x.strikes])).toEqual(strikes.map((n) => [B, 'claimTimeout', n]));
      const end = t.moves.at(-1)!.at;
      if (t.limits !== ENDLESS) {
        // At the latest in the first own turn in which they did nothing at all, and before a window's time is over.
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

    // Three turn times, whatever they are asked, and the other player's thinking time in between.
    // The window ends none of them sooner.
    // [whose turn it is when the player goes away, cards a turn the other player asks them about, seconds until the end]
    it.each([
      ['their own turn', 2, 140],
      ['their own turn', 1, 140],
      ['their own turn', 0, 140],
      ["the opponent's turn", 2, 146],
      ["the opponent's turn", 1, 142],
      ["the opponent's turn", 0, 140],
    ] as const)('from the start of %s, asked about %i cards a turn: after %i s', async (from, cards, expected) => {
      for (const limits of [ENDLESS, LIMITS]) {
        const t = table(from === 'their own turn' ? A : B, limits, cards);
        watchers(t, B);
        open.push(quickPlayer(t, B, { cards }));
        expect(Math.abs(seconds(t, await ends(t, [1, 2, 3])) - expected)).toBeLessThan(2);
      }
    });

    // The move is an act in that window, so a step that the window's end cuts short takes no
    // strike. That costs the other player at most one turn time more, and their own answers.
    // [when, cards a turn the other player asks them about, seconds without the window, with it, the count after each
    // timeout with it, where they are slow, a move every ms, until]
    it.each([
      // The end of the window is far: three strikes, one for each step.
      ['at the start of their play phase', 0, 140, 140, [1, 2, 3], OWN_TURN, 500, 1_000],
      ['in the middle of it', 0, 140, 140, [1, 2, 3], OWN_TURN, 26_000, 53_000],
      // The window ends the step, and that is no strike. The other player's pass opens the next one.
      ['late in it', 0, 140, 188, [0, 1, 2, 3], OWN_TURN, 34_000, 137_000],
      ['late in their end step', 0, 142, 186, [0, 1, 2, 3], OWN_END, 34_000, 145_000],
      ['late in their end step', 1, 144, 190, [0, 1, 2, 3], OWN_END, 34_000, 145_000],
      ['late in their end step', 2, 144, 192, [0, 1, 2, 3], OWN_END, 34_000, 145_000],
      // A strike for that step, and none for play 2: it is in the same window.
      ['in the middle of choosing the attackers', 0, 138, 172, [1, 1, 2, 3], OWN_ATTACKERS, 26_000, 113_000],
    ] as const)('right after a move %s, asked about %i cards a turn: after %i s, with the window %i s', async (
      _when, cards, endless, withWindow, strikes, slow, every, until,
    ) => {
      for (const [limits, expected, counts] of [[ENDLESS, endless, [1, 2, 3]], [LIMITS, withWindow, strikes]] as const) {
        const t = table(A, limits, cards);
        watchers(t, B);
        open.push(quickPlayer(t, B, { cards }));
        if (slow === OWN_ATTACKERS) void t.seats[A].submit({ t: 'useAncient' }); // two Insects that could attack
        const leave = slowPlayer(t, A, every, slow);
        await vi.advanceTimersByTimeAsync(until);
        leave();
        const last = t.moves.at(-1)!;
        expect([last.by, last.strikes]).toEqual([A, 0]);
        expect(until - (last.at - t.match.start.at)).toBeLessThan(1_000);
        expect(Math.abs((await ends(t, counts) - last.at) / 1_000 - expected)).toBeLessThan(2);
      }
    });

    it('with their own client running, after 94 s: the shown turn times, and what the other player takes to answer', async () => {
      for (const limits of [ENDLESS, LIMITS]) {
        const t = table(A, limits);
        watchers(t, A, B);
        open.push(quickPlayer(t, B));
        await vi.advanceTimersByTimeAsync(5 * 60_000);
        expect([t.match.state.winner, t.match.state.endReason]).toEqual([B, 'afk']);
        expect(Math.round(seconds(t, t.moves.at(-1)!.at))).toBe(94);
        expect(t.moves.map((x) => [x.by, x.t, x.strikes])).toEqual([
          [A, 'claimTimeout', 1], [B, 'passPriority', 0], [A, 'claimTimeout', 2], [B, 'passPriority', 0], [A, 'claimTimeout', 3],
        ]);
        for (const stop of open.splice(0)) stop();
      }
    });

    it('when both are away and their clients run, the player whose turn it is loses, after 150 s', async () => {
      for (const limits of [ENDLESS, LIMITS]) {
        const t = table(A, limits);
        watchers(t, A, B);
        await vi.advanceTimersByTimeAsync(5 * 60_000);
        expect([t.match.state.winner, t.match.state.endReason]).toEqual([B, 'afk']);
        expect(Math.round(seconds(t, t.moves.at(-1)!.at))).toBe(150);
        // Each has their own count, and their own client claims for them.
        expect(t.moves.map((x) => [x.by, x.t, x.strikes])).toEqual([
          [A, 'claimTimeout', 1], [B, 'claimTimeout', 1], [A, 'claimTimeout', 2], [B, 'claimTimeout', 2], [A, 'claimTimeout', 3],
        ]);
        for (const stop of open.splice(0)) stop();
      }
    });
  });

  /**
   * The slow player: acts `ms` into each wait of the steps that `slow` names (all of its own
   * turns), and only with moves that keep the turn (a landscape, then that landscape into the
   * ritual zone and back, over and over). In every other step it passes after a second, once
   * the turn's landscape is in play. Returns the function that stops it.
   */
  function slowPlayer(t: Table, uid: Uid, ms: number, slow: Steps = OWN_TURN): () => void {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const act = async () => {
      const s = t.match.state;
      const me = getPlayerState(s, uid);
      const land = s.currentTurn === uid && me.hand.find((c) => c.defId === 'landscape');
      const here = me.battlefield.find((c) => c.defId === 'landscape');
      const [laid] = me.ritualZone;
      for (const action of [
        ...(land ? [{ t: 'playCard', cardId: land.id } as const] : []),
        ...(!slow(s) ? [PASS] : laid ? [{ t: 'ritualRemove', cardId: laid.id } as const] : here ? [{ t: 'ritualAdd', cardId: here.id } as const] : []),
      ]) {
        if ((await t.seats[uid].submit(action)).ok) return;
      }
    };
    const arm = () => {
      clearTimeout(timer);
      if (t.match.pending === uid) timer = setTimeout(() => void act(), slow(t.match.state) ? ms : 1_000);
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

  /** Each time the game waited for `uid` until the turn was handed over: when that began, the moves in it, and the last of them. */
  function windowsOf(t: Table, uid: Uid): Array<{ from: number; moves: TableMove[]; last: TableMove }> {
    const windows: Array<{ from: number; moves: TableMove[] }> = [];
    let before: Pick<TableMove, 'at' | 'of'> = { at: t.match.start.at, of: '' };
    for (const x of t.moves) {
      if (x.of === uid && before.of !== uid) windows.push({ from: before.at, moves: [] });
      if (x.of === uid) windows.at(-1)!.moves.push(x);
      before = x;
    }
    if (t.match.pending === uid && before.of === uid) windows.pop(); // it is not over yet
    return windows.map((w) => ({ ...w, last: w.moves.at(-1)! }));
  }

  it.each([
    // Their own client claims at the shown end of the window; without it the waiting player's does, 15 s later.
    ['whose own client runs', 29_000, true, 165, ['play1', 'play2', 'end']],
    ['whose client claims nothing', 44_000, false, 180, ['play1', 'play2', 'end']],
    ['who could attack', 44_000, false, 180, ['play1', 'combat/pre', 'play2', 'end']],
  ] as const)('a slow player %s: in their own turn each wait for them ends after the window, turn after turn, with no strike', async (
    _label, ms, ownClient, limit, steps,
  ) => {
    const t = table(A);
    watchers(t, B, ...(ownClient ? [A] : []));
    open.push(quickPlayer(t, B, { cards: 1 }));
    const attacks = steps.length === 4;
    if (attacks) void t.seats[A].submit({ t: 'useAncient' }); // two Insects
    slowPlayer(t, A, ms);
    await vi.advanceTimersByTimeAsync(48 * 60_000);
    expect(t.match.state.winner).toBeUndefined();
    expect(t.match.state.timeouts?.[A] ?? 0).toBe(0);
    expect(t.moves.every((x) => x.of !== A || x.strikes === 0)).toBe(true);

    // Their finished turns: the other player acts between the steps, so each is a window of its own.
    // Only the attackers and play 2 share one.
    const windows = windowsOf(t, A).filter((w) => w.last.turnOf === A);
    const turns = [...steps, 'draw', ...steps, 'draw', ...steps];
    expect(windows.map((w) => w.last.step).slice(0, turns.length)).toEqual(turns);
    for (const { from, moves, last } of windows) {
      // They hand nothing over before its end.
      const lasted = (last.at - from) / 1_000;
      expect(lasted).toBeGreaterThanOrEqual(limit);
      expect(lasted).toBeLessThan(limit + 2);
      // What ends it are claims of the steps that were left, in one run.
      const late = moves.filter((x) => x.at - from >= limit * 1_000);
      expect(late).toHaveLength(attacks && last.step === 'play2' ? 2 : 1);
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
    await vi.advanceTimersByTimeAsync(16 * 60_000);
    // The table throws when the other client would dispute a move the rules took.
    expect(t.match.state.winner).toBeUndefined();
    const last = windowsOf(t, A).map((w) => w.last).filter((x) => x.turnOf === A);
    expect(last.map((x) => [x.step, x.by, x.t])).toEqual(['play1', 'play2', 'end', 'draw', 'play1'].map((step) => [step, B, 'claimTimeout']));
    // A clock that is ahead tries early, is refused and tries again: no more than that.
    if (offset > 0) expect(t.refused).toBeGreaterThan(0);
    else expect(t.refused).toBe(0);
  });
});
