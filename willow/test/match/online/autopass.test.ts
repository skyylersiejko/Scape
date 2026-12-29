// Auto-pass (src/match/online/autopass.ts): when a window is passed for the player, and
// above all when it is not.
//
// The positions are hand-built (test/legal/positions.ts) and judged by the real reducer. The
// watcher runs on a fake session with the real one's members and a fake clock
// (test/match/resilience/fixtures.ts). The same over the network, with two real clients:
// autopass.emulator.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GameDeadline, GameState } from '../../../src/types';
import type { GameAction, Uid } from '../../../src/game/actions/types';
import { ANCIENTS } from '../../../src/game/constants';
import { responseReasons } from '../../../src/game/legal';
import { getPending, opponentOf } from '../../../src/game/pending';
import { applyAction } from '../../../src/game/reducer';
import { LIMITS, TEST_LIMITS, type Limits } from '../../../src/net/contract';
import { AUTO_PASS_DELAY_MS, QUIET_PASS_DELAY_MS } from '../../../src/match/autoPassSetting';
import { attachAutoPass, planAutoPass, type AutoPassInput, type AutoPassOptions } from '../../../src/match/online/autopass';
import { stateDigest, whyOf } from '../../../src/match/online/moves';
import { buildStartState } from '../../../src/match/online/replay';
import { attachResilience } from '../../../src/match/online/resilience';
import { NOW, isWindow, playGame } from '../../legal/games';
import { ONLINE, SEATS, changed, position, type Spec } from '../../legal/positions';
import { timed } from '../../lib/timed';
import { A, AutoSession, B, FAIL, FakeSession, MID, OK, T0, headOf, play, quietLog } from '../resilience/fixtures';
import { P1, P2, other } from '../../reducer/fixtures';
import { chooseAction, seededRandom } from './driver';

// ── Positions ─────────────────────────────────────────────────────────────────

/** The opponent's Ignite is aimed at me, and I have nothing at all. */
const IGNITE: Spec = { stack: [['opp', 'ignite']] };
const MERFOLK_ATTACKS: Spec = { opp: { field: ['merfolk*'] }, attackers: ['merfolk'] };
const I_ATTACK: Spec = { turn: 'me', me: { field: ['merfolk*'] }, attackers: ['merfolk'] };

/** Windows with nothing for me to do, but something to see: every kind of wait a pass answers, on either player's turn. */
const NOTHING_TO_DO: Record<string, Spec> = {
  'stack: their Ignite at me': IGNITE,
  'stack: their being': { stack: [['opp', 'merfolk']] },
  'stack: their Ignite, with a landscape and cards only my own turn can use': {
    me: { field: ['landscape'], hand: ['merfolk', 'landscape'] }, stack: [['opp', 'ignite']],
  },
  'respond: before their attackers': { at: 'pre', opp: { field: ['merfolk'] } },
  'respond: their turn ends': { at: 'end' },
  'blocks: no being of mine': { ...MERFOLK_ATTACKS, at: 'blocks' },
  'predamage: nothing to save': { ...MERFOLK_ATTACKS, at: 'pre-damage' },
  'predamage: a blocker that will die': { ...MERFOLK_ATTACKS, at: 'pre-damage', me: { field: ['wasp'] }, blocks: [['wasp', 'merfolk']] },
  'predamage: my own attack': { ...I_ATTACK, at: 'pre-damage' },
};

/** The same where there is nothing new to see: a window that goes by as a rule (legal.ts isQuiet), or one that my own card opened. */
const NOTHING_NEW: Record<string, Spec> = {
  'stack: my own being, on my turn': { turn: 'me', stack: [['me', 'merfolk']] },
  'respond: an empty stack in their play phase': {},
  'respond: their draw step': { at: 'draw' },
  'respond: my draw step': { turn: 'me', at: 'draw' },
  'respond: my turn, before the attackers': { turn: 'me', at: 'pre', me: { field: ['merfolk'] } },
  'respond: my attack is declared': { ...I_ATTACK, at: 'attacked' },
  'respond: theirs is, and I have no being': { ...MERFOLK_ATTACKS, at: 'attacked' },
  'respond: the damage is dealt': { ...I_ATTACK, at: 'after' },
  'respond: my turn ends': { turn: 'me', at: 'end', me: { field: ['landscape'] } },
};

/** Waits that are not a window to pass, or not mine. */
const NOT_A_WINDOW: Record<string, Spec> = {
  'my main phase': { turn: 'me' },
  'my attack to declare': { turn: 'me', at: 'attackers', me: { field: ['merfolk'] } },
  'my damage choice': { ...I_ATTACK, at: 'pre-damage', over: { pendingDamageChoice: true } },
  'my discard': { discard: 'me', me: { hand: ['insect'] } },
  'my Ancient to pick': { over: { started: false } },
  'a finished game': { ...IGNITE, over: { winner: 'p1' } },
  'the stack, when they hold priority': { ...IGNITE, holder: 'opp' },
  'my attack, when they choose blocks': { ...I_ATTACK, at: 'blocks', holder: 'opp' },
};

/** A state as the plan sees it when everything is in order: shown since T0, nothing tried. */
function inputFor(state: GameState, viewer: Uid, change: Partial<AutoPassInput> = {}): AutoPassInput {
  return {
    enabled: true, viewer, limits: TEST_LIMITS, phase: 'playing', connected: true, state, seq: 41,
    result: null, seenAt: T0, triedSeq: null, now: T0, ...change,
  };
}

// ── The plan ──────────────────────────────────────────────────────────────────

describe.each(SEATS)('the plan, as %s', (_seat, me) => {
  const opp = other(me);
  const state = position(IGNITE, me);
  const result = (r: NonNullable<AutoPassInput['result']>) => ({ result: r });
  const claim = { w: me, why: 'game', by: me, at: T0 } as const;

  it.each([
    ...Object.entries(NOTHING_TO_DO).map(([name, spec]) => [name, spec, false] as const),
    ...Object.entries(NOTHING_NEW).map(([name, spec]) => [name, spec, true] as const),
  ])('%s: passes once it has been on screen for its delay', (_name, spec, quiet) => {
    const s = position(spec, me);
    const at = T0 + 123 + (quiet ? QUIET_PASS_DELAY_MS : AUTO_PASS_DELAY_MS);
    expect(planAutoPass(inputFor(s, me, { seenAt: T0 + 123 }))).toEqual({ kind: 'pass', at, seq: 41, quiet });
    // The opponent's client has nothing to pass there.
    expect(planAutoPass(inputFor(s, opp))).toEqual({ kind: 'none', why: 'not my window' });
  });

  it('a spell in hand stops it where it counts, and not in the windows that go by as a rule', () => {
    const plan = (spec: Spec) => planAutoPass(inputFor(position(changed(spec, { me: { hand: ['ignite'] } }), me), me));
    for (const [name, spec] of Object.entries(NOTHING_NEW)) {
      if (!spec.stack) expect(plan(spec), name).toMatchObject({ kind: 'pass', quiet: true });
    }
    for (const at of ['pre', 'end'] as const) expect(plan({ at, opp: { field: ['merfolk'] } }), at).toMatchObject({ why: 'response', reasons: ['spell'] });
    expect(plan({ ...I_ATTACK, at: 'pre-damage' })).toMatchObject({ why: 'response', reasons: ['spell'] });
    expect(plan({ turn: 'me', stack: [['me', 'merfolk']] })).toMatchObject({ why: 'response', reasons: ['spell'] });
  });

  it('a block that is declared stops it until the player says that they are done: they could take it back', () => {
    const blocks = (over: Spec): Spec => ({ ...MERFOLK_ATTACKS, at: 'blocks', me: { field: ['wasp'] }, ...over });
    expect(planAutoPass(inputFor(position(blocks({ blocks: [['wasp', 'merfolk']] }), me), me))).toMatchObject({ why: 'response', reasons: ['block'] });
    expect(planAutoPass(inputFor(position(blocks({ me: { field: ['wasp*'] } }), me), me))).toMatchObject({ kind: 'pass', quiet: false });
  });

  // One gate shut at a time; after "but", the nearest case that still passes.
  const gates: Array<[what: string, change: Partial<AutoPassInput>, why: string, but?: Partial<AutoPassInput>]> = [
    ['switched off', { enabled: false }, 'off'],
    ['joining', { phase: 'joining' }, 'not playing'],
    ['the handshake', { phase: 'handshake' }, 'not playing'],
    ['the Ancient picks', { phase: 'picking' }, 'not playing'],
    ['the session has ended', { phase: 'ended' }, 'not playing'],
    ['no state yet', { state: null }, 'not playing'],
    ['a claimed result', result({ claim }), 'not playing', { result: {} }],
    ['a void', result({ void: { why: 'noshow', by: me, at: T0 } }), 'not playing'],
    ['a dispute', result({ dispute: { [opp]: { seq: 3, why: 'digest', at: T0 } } }), 'not playing'],
    ['no move can follow', { seq: TEST_LIMITS.maxSeq }, 'not playing', { seq: TEST_LIMITS.maxSeq - 1 }],
    ['no connection', { connected: false }, 'offline'],
    ['a pass was sent at this seq', { triedSeq: 41 }, 'tried', { triedSeq: 40 }],
  ];
  it.each(gates)('%s: nothing is passed', (_what, change, why, but) => {
    expect(planAutoPass(inputFor(state, me, change))).toEqual({ kind: 'none', why });
    if (but) expect(planAutoPass(inputFor(state, me, but))).toMatchObject({ kind: 'pass' });
  });

  it.each(Object.entries(NOT_A_WINDOW))('%s: not my window', (_name, spec) => {
    expect(planAutoPass(inputFor(position(spec, me), me))).toEqual({ kind: 'none', why: 'not my window' });
  });

  it('a final-blow window is never passed, not even under a stack', () => {
    const blow = (uid: Uid): Spec => ({ over: { finalBlow: { uid, both: false } } });
    // On its empty stack a pass declines the blow and loses; over a blow it lets the stack decide the game.
    for (const spec of [{ ...blow(me), me: { wp: 0 } }, { ...IGNITE, ...blow(opp), opp: { wp: 0 } }, { ...IGNITE, ...blow(me), me: { wp: 0 } }]) {
      expect(planAutoPass(inputFor(position(spec, me), me))).toEqual({ kind: 'none', why: 'not my window' });
    }
  });

  it('one missed deadline of mine stops it until I act; the opponent\'s count does not', () => {
    const counts = (timeouts: GameState['timeouts']) => planAutoPass(inputFor(position({ ...IGNITE, over: { timeouts } }, me), me));
    expect(counts({ [me]: 1 })).toEqual({ kind: 'none', why: 'away' });
    expect(counts({ [me]: 2, [opp]: 0 })).toEqual({ kind: 'none', why: 'away' });
    expect(counts({ [me]: 0, [opp]: 2 })).toMatchObject({ kind: 'pass' });
    expect(counts({ [opp]: 2 })).toMatchObject({ kind: 'pass' });

    // A move by hand, the pass included, sets the count back: the next window is passed again.
    const missed = position({ ...IGNITE, over: { timeouts: { [me]: 1 } } }, me);
    let s = play(missed, me, { t: 'passPriority' }, T0);
    s = play(s, opp, { t: 'passPriority' }, T0);
    s = { ...s, priorityPlayer: me };
    expect(getPending(s)).toEqual({ kind: 'respond', actors: [me] });
    expect(planAutoPass(inputFor(s, me))).toMatchObject({ kind: 'pass' });
  });

  it('whose time ran out while they were playing is only slow: it stops once they have let a whole answer clock go by', () => {
    const whole = LIMITS.answerClockMs / 1_000;
    const missed = (idle: number, timeouts = 1) => planAutoPass(inputFor(
      timed({ ...position(IGNITE, me), timeouts: { [me]: timeouts } }, T0, { [me]: { turn: 20, game: 600, idle }, [opp]: { turn: 20, game: 600 } }), me));
    for (const idle of [0, 12, whole - 0.001]) expect(missed(idle), `${idle} s`).toMatchObject({ kind: 'pass' });
    for (const idle of [whole, 149]) expect(missed(idle), `${idle} s`).toEqual({ kind: 'none', why: 'away' });
    // However long they think: without a missed deadline they are there.
    expect(missed(149, 0)).toMatchObject({ kind: 'pass' });
  });

  // Something to do, and the nearest position without it.
  const answers: Array<[what: string, spec: Spec, reasons: string[], but: Spec]> = [
    ['an Ignite to answer with', { ...IGNITE, me: { hand: ['ignite'] } }, ['spell'], { me: { hand: ['merfolk'] } }],
    ['a Cancel, on their card or for a new Ancient: a Volcano that wins at once', { ...IGNITE, me: { hand: ['cancel'], wp: 4, field: ['landscape'] }, opp: { wp: 3 } },
      ['spell', 'ability'], { me: { hand: ['landscape'] } }],
    ['a being that can block', { ...MERFOLK_ATTACKS, at: 'blocks', me: { field: ['insect'] } }, ['block'], { me: { field: ['insect*'] } }],
    ['Misty Isle against their damage', { ...IGNITE, me: { ancient: 'misty_isle' } }, ['ability'], { stack: [['opp', 'merfolk']] }],
    ['damage that would finish me', { ...IGNITE, me: { wp: 2 } }, ['danger'], { me: { wp: 3 } }],
  ];
  it.each(answers)('%s: the player decides', (_what, spec, reasons, but) => {
    expect(planAutoPass(inputFor(position(spec, me), me))).toEqual({ kind: 'none', why: 'response', reasons });
    expect(planAutoPass(inputFor(position(changed(spec, but), me), me))).toMatchObject({ kind: 'pass' });
  });

  it('all gates together: each one stops it alone, and the first that is shut is the reason given', () => {
    const answer = position({ ...IGNITE, me: { hand: ['ignite'] }, over: { timeouts: { [me]: 1 } } }, me);
    const present = { ...answer, timeouts: {} };
    let input: AutoPassInput = {
      ...inputFor(position({ turn: 'me' }, me), me), enabled: false, phase: 'ended', connected: false, triedSeq: 41,
      result: { claim },
    };
    const open: Array<[Partial<AutoPassInput>, object]> = [
      [{}, { kind: 'none', why: 'off' }],
      [{ enabled: true }, { kind: 'none', why: 'not playing' }],
      [{ phase: 'playing' }, { kind: 'none', why: 'not playing' }],
      [{ result: null }, { kind: 'none', why: 'offline' }],
      [{ connected: true }, { kind: 'none', why: 'not my window' }],
      [{ state: answer }, { kind: 'none', why: 'away' }],
      [{ state: present }, { kind: 'none', why: 'tried' }],
      [{ triedSeq: null }, { kind: 'none', why: 'response', reasons: ['spell'] }],
      [{ state }, { kind: 'pass', at: T0 + AUTO_PASS_DELAY_MS, seq: 41, quiet: false }],
    ];
    for (const [change, plan] of open) {
      input = { ...input, ...change };
      expect(planAutoPass(input)).toEqual(plan);
    }
  });
});

it('in whole games the pass is always legal, and at blocks it is exactly what Done Blocking does', () => {
  let windows = 0;
  let blocks = 0;
  for (let seed = 1; seed <= 80; seed++) {
    for (const s of playGame(seed, 'natural')) {
      if (!isWindow(s)) continue;
      const me = getPending(s)!.actors[0];
      const pass = applyAction(s, me, { t: 'passPriority' }, NOW);
      if (getPending(s)!.kind === 'blocks') {
        const done = applyAction(s, me, { t: 'finishBlocks' }, NOW);
        expect(pass.ok && done.ok && [stateDigest(pass.state), pass.events]).toEqual(done.ok && [stateDigest(done.state), done.events]);
        blocks++;
      }
      if (planAutoPass(inputFor(s, me, { seq: 1 })).kind !== 'pass') continue;
      windows++;
      expect(pass.ok).toBe(true);
    }
  }
  expect(windows).toBeGreaterThan(500);
  expect(blocks).toBeGreaterThan(50);
}, 60_000);

// ── The watcher ───────────────────────────────────────────────────────────────

describe('the watcher', () => {
  const me = P2;
  const opp = P1;
  const ignite = position(IGNITE, me);
  const being = position({ stack: [['opp', 'merfolk']] }, me);
  const canAnswer = position({ ...IGNITE, me: { hand: ['ignite'] } }, me);
  const theirTurn = position({ holder: 'opp' }, me);

  beforeEach(() => {
    vi.useFakeTimers({ now: T0 });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** `state` arrives as seq `seq`, the latest there is. */
  const show = (session: FakeSession, state: GameState, seq: number, at = session.serverNow()) => session.tip(state, seq, headOf(state, seq, at, opp));

  function attach(session = new FakeSession(me), options: Partial<AutoPassOptions> = {}) {
    const log = quietLog();
    const sent: number[] = [];
    const results: Array<[number, string]> = [];
    let on = true;
    const auto = attachAutoPass(session, {
      enabled: () => on,
      onSend: (seq) => sent.push(seq),
      onResult: (seq, r) => results.push([seq, r.ok ? 'ok' : r.code]),
      logger: log,
      ...options,
    });
    return {
      session, auto, sent, results, log,
      calls: () => session.calls.map((c) => [c.action, c.opts, c.at - T0]),
      turn(value: boolean) {
        on = value;
        auto.refresh();
      },
    };
  }
  const pass = (seq: number, at: number) => [{ t: 'passPriority' }, { ifSeq: seq }, at];
  const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);

  it('passes a window once, 800 ms after it came on screen, as a move decided on that seq', async () => {
    expect(AUTO_PASS_DELAY_MS).toBe(800);
    const { session, sent, results, calls } = attach();
    show(session, ignite, 7);
    await wait(799);
    expect(calls()).toEqual([]);
    expect(sent).toEqual([]);
    await wait(1);
    expect(calls()).toEqual([pass(7, 800)]);
    expect(sent).toEqual([7]);
    expect(results).toEqual([]);

    session.calls[0].reply.resolve(OK(8, theirTurn));
    show(session, theirTurn, 8);
    await wait(5_000);
    expect(results).toEqual([[7, 'ok']]);
    expect(calls()).toHaveLength(1);
  });

  it('changes that leave the window as it is neither restart the delay nor send a second pass', async () => {
    const { session, calls } = attach();
    show(session, ignite, 7);
    for (let i = 0; i < 4; i++) {
      await wait(190);
      session.setPresence({ on: i % 2 === 0, at: session.serverNow() });
    }
    expect(vi.getTimerCount()).toBe(1);
    await wait(40);
    expect(calls()).toEqual([pass(7, 800)]);
    session.emit();
    await wait(5_000);
    expect(calls()).toHaveLength(1);
  });

  it('a pass that was refused is not sent again at the same seq; the next window has its own', async () => {
    const { session, calls, results, log } = attach();
    show(session, ignite, 7);
    await wait(800);
    session.calls[0].reply.resolve(FAIL('refused'));
    await wait(10_000);
    session.emit();
    await wait(10_000);
    expect(results).toEqual([[7, 'refused']]);
    expect(calls()).toHaveLength(1);
    show(session, being, 8);
    await wait(800);
    expect(calls().slice(1)).toEqual([pass(8, 20_800 + 800)]);
    expect(log.lines).toEqual([]);
  });

  it('each window has the full delay, also when one follows the other at once', async () => {
    const { session, calls } = attach();
    show(session, ignite, 7);
    await wait(500);
    show(session, being, 8); // the match moved on before the delay was over
    await wait(799);
    expect(calls()).toEqual([]);
    await wait(1);
    expect(calls()).toEqual([pass(8, 1_300)]);
  });

  it('nothing is sent for a player with an answer, however long they think', async () => {
    const { session, calls } = attach();
    show(session, canAnswer, 7);
    await wait(29_000);
    expect(calls()).toEqual([]);
  });

  it('counts from when this client saw the window, on its own clock', async () => {
    const { session, calls } = attach();
    session.offset = -3_600_000; // the server's clock is an hour behind this computer's
    show(session, ignite, 7, T0 - 3_600_000 - 5_000); // and the move took five seconds to get here
    await wait(799);
    expect(calls()).toEqual([]);
    await wait(1);
    expect(session.calls).toHaveLength(1);
  });

  it('does nothing without a connection, and gives the window its delay again once it is back', async () => {
    const { session, calls } = attach();
    show(session, ignite, 7);
    await wait(700);
    session.setConnected(false);
    await wait(60_000);
    expect(calls()).toEqual([]);
    session.setConnected(true);
    await wait(799);
    expect(calls()).toEqual([]);
    await wait(1);
    expect(calls()).toEqual([pass(7, 61_500)]);
  });

  it('a result or the end of the session during the delay stops it', async () => {
    for (const end of [
      (s: FakeSession) => s.setResult({ claim: { w: opp, why: 'concede', by: opp, at: T0 } }),
      (s: FakeSession) => s.setPhase('ended'),
    ]) {
      const { session, calls } = attach();
      show(session, ignite, 7);
      await wait(700);
      end(session);
      await wait(5_000);
      expect(calls()).toEqual([]);
    }
  });

  it('switched off it sends nothing; switched on it passes a window that has been on screen long enough at once', async () => {
    const { session, calls, turn } = attach();
    turn(false);
    show(session, ignite, 7);
    await wait(10_000);
    expect(calls()).toEqual([]);
    turn(true);
    expect(calls()).toEqual([pass(7, 10_000)]);

    show(session, being, 8);
    await wait(700);
    turn(false); // in the middle of the delay
    await wait(10_000);
    expect(calls()).toHaveLength(1);
  });

  it('attached in the middle of a window, it passes it after the full delay', async () => {
    const session = new FakeSession(me);
    show(session, ignite, 7);
    await wait(20_000);
    const { calls } = attach(session);
    await wait(799);
    expect(calls()).toEqual([]);
    await wait(1);
    expect(calls()).toEqual([pass(7, 20_800)]);
  });

  it('dispose() stops it for good: during the delay, and after a pass went out', async () => {
    const first = attach();
    show(first.session, ignite, 7);
    await wait(700);
    first.auto.dispose();
    expect(vi.getTimerCount()).toBe(0);
    first.auto.dispose();
    first.auto.refresh();
    show(first.session, being, 8);
    await wait(5_000);
    expect(first.calls()).toEqual([]);
    expect(first.session.listeners()).toBe(0);

    const second = attach();
    show(second.session, ignite, 7);
    await wait(800);
    second.auto.dispose();
    second.session.calls[0].reply.resolve(OK(8, theirTurn));
    await wait(0);
    expect(second.sent).toEqual([7]);
    expect(second.results).toEqual([]);
  });

  it('a submit that throws is logged, and reported like any other pass that was not taken', async () => {
    const session = new FakeSession(me);
    session.submit = () => Promise.reject(new Error('no such session'));
    const { sent, results, log } = attach(session);
    show(session, ignite, 7);
    await wait(5_000);
    expect(sent).toEqual([7]);
    expect(results).toEqual([[7, 'error']]);
    expect(log.lines).toEqual(['warn [scape] auto-pass: no such session']);
  });

  it('a press just before it, and one just after: one pass lands, and the next window is the player\'s', async () => {
    for (const pressAt of [790, 810]) {
      const session = new AutoSession(me, 120);
      const { sent } = attach(session);
      show(session, ignite, 7);
      await wait(Math.min(pressAt, 800));
      const press = () => session.submit({ t: 'passPriority' }, { ifSeq: 7 });
      const pressed = pressAt < 800 ? press() : wait(10).then(press);
      await wait(1_000);
      expect(session.landed.map((l) => [l.t, l.seq])).toEqual([['passPriority', 8]]);
      expect(sent).toEqual([7]);
      expect(await pressed).toMatchObject(pressAt < 800 ? { ok: true } : { ok: false, code: 'stale' });
      expect(session.seq()).toBe(8);
      vi.setSystemTime(T0);
    }
  });
});

// ── A player who has left ─────────────────────────────────────────────────────

describe('a player who has left, with auto-pass on', () => {
  /** The short clocks, with room for whole matches. */
  const limits: Limits = { ...TEST_LIMITS, maxSeq: LIMITS.maxSeq };
  const LATENCY = 50;

  beforeEach(() => {
    vi.useFakeTimers({ now: T0 });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** The viewer's client with both resilience watchers and auto-pass, as the match screen runs them; nobody plays. */
  function leftAlone(state: GameState, viewer: Uid) {
    const session = new AutoSession(viewer, LATENCY);
    session.limits = limits;
    session.setPresence({ on: true, at: T0 });
    /** The wait that began with each seq. */
    const waits: GameDeadline[] = [];
    session.onChange(() => {
      const wait = session.state()?.deadline;
      if (wait) waits[session.seq()] = wait;
    });
    session.tip(state, 0, headOf(state, 0, T0));
    const resilience = attachResilience(session, { visibility: null, clockChanges: null, logger: quietLog() });
    const auto = attachAutoPass(session, { enabled: () => true, logger: quietLog() });
    return {
      session,
      waits,
      /** The opponent's move. */
      theirs(action: GameAction) {
        const now = session.serverNow();
        const uid = opponentOf(session.state()!, viewer);
        const next = play(session.state()!, uid, action, now);
        session.tip(next, session.seq() + 1, headOf(next, session.seq() + 1, now, uid));
        if (next.winner) session.setResult({ claim: { w: next.winner, why: whyOf(next)!, by: uid, at: now } });
      },
      moves: () => session.landed.map((l) => `${l.t} ${l.timeouts}`),
      stop() {
        auto.dispose();
        resilience.dispose();
      },
    };
  }

  /**
   * The opponent's main phase with two Ignites in hand, cast one after the other: two windows for me, with nothing to do in
   * either. Since my last move I have missed `missed` deadlines, and the game has asked me for `idle` seconds. Returns what
   * my client did, how long each window waited, and how the match ended, if it did.
   */
  async function twoIgnites(missed: number, idle: number) {
    const me = P2;
    const full = { turn: limits.turnClockMs / 1000, game: limits.gameClockMs / 1000 };
    const before = { ...position({ holder: 'opp', opp: { hand: ['ignite', 'ignite'] } }, me), timeouts: { [me]: missed } };
    const state = timed(before, T0, { [P1]: full, [me]: { ...full, idle } }, limits);
    const m = leftAlone(state, me);
    const { session } = m;
    const waited: number[] = [];
    for (const { id } of state.p1State.hand) {
      if (session.result()) break;
      m.theirs({ t: 'playCard', cardId: id, target: 'opponent' });
      m.theirs({ t: 'passPriority' });
      expect(getPending(session.state()!)).toEqual({ kind: 'stack', actors: [me] });
      expect(responseReasons(session.state()!, me, ONLINE)).toEqual([]);
      const from = Date.now();
      const moves = session.landed.length;
      for (let i = 0; i < 100 && session.landed.length === moves; i++) await vi.advanceTimersByTimeAsync(LATENCY);
      waited.push(session.landed.at(-1)!.at - from);
    }
    m.stop();
    return { moves: m.moves(), waited, claim: session.result()?.claim };
  }

  it('after a missed deadline its windows run out like any other wait, and count until it loses by AFK', async () => {
    const clock = limits.clockDelayMs + limits.answerClockMs + LATENCY;
    // The first window takes the whole turn clock. Nothing is left for the second, so that one is answered at once.
    const idle = (limits.idleMs - limits.answerClockMs) / 1000;
    expect(await twoIgnites(1, idle - 0.1)).toEqual({ moves: ['claimTimeout 2', 'claimTimeout 3'], waited: [clock, LATENCY], claim: undefined });
    // Asked for a tenth of a second longer, it loses at the end of the first.
    expect(await twoIgnites(1, idle)).toEqual({
      moves: ['claimTimeout 1'], waited: [clock], claim: expect.objectContaining({ w: P1, why: 'afk' }),
    });

    // The same windows, for a player who has missed none: a pass is an answer, whoever sends it.
    const pass = AUTO_PASS_DELAY_MS + LATENCY;
    expect(await twoIgnites(0, idle)).toEqual({ moves: ['passPriority 0', 'passPriority 0'], waited: [pass, pass], claim: undefined });
  });

  it('in whole matches: whoever leaves on the way is passed for until they have let a whole answer clock go by, and loses at the first turn clock that runs out after idleMs, never later', async () => {
    let passes = 0;
    let afk = 0;
    let passedAgain = 0;
    let longest = 0;
    for (let seed = 1; seed <= 40; seed++) {
      vi.setSystemTime(T0); // each match begins at T0, whatever the one before took
      const rand = seededRandom(seed);
      const pick = (at: number) => ({ d: ANCIENTS[Math.floor(rand() * ANCIENTS.length)], at });
      const start = buildStartState({
        mid: MID, meta: { a: A, b: B, at: T0 - 60_000 }, seed: seed.toString(16).padStart(32, '0'),
        // The clocks start with the later pick: 1 s before T0, as in a match that has just begun.
        picks: { [A]: pick(T0 - 2_000), [B]: pick(T0 - 1_000) }, limits,
      });
      if (!start.ok) throw new Error(start.reason);
      const leaves = seed % 2 === 0 ? A : B;
      const stays = opponentOf(start.state, leaves);
      const m = leftAlone(start.state, leaves);
      const { session, waits } = m;
      // Both play a turn or two, then one of them does nothing any more, from the other's turn on.
      let left: number | null = null;
      let leftAt = 0;
      for (let i = 0; i < 1_500 && !session.result(); i++) {
        const state = session.state()!;
        if (left === null && state.turnNumber >= 2 && state.currentTurn === stays) [left, leftAt] = [session.landed.length, Date.now()];
        const uid = getPending(state)!.actors[0];
        const move = () => chooseAction(state, uid, session.serverNow(), rand, 'rush')!;
        if (uid === stays) m.theirs(move());
        else if (left === null) void session.submit(move(), { ifSeq: session.seq() });
        await vi.advanceTimersByTimeAsync(100);
      }
      m.stop();
      if (left === null) continue; // the match was over before that
      expect(session.result()?.claim, `seed ${seed}`).toMatchObject({ w: stays });

      // How long the turn clock had run since the last pass, at the end of each wait that nobody answered.
      const alone = session.landed.slice(left);
      expect(alone.every((l) => l.t === 'claimTimeout' || l.t === 'passPriority'), `seed ${seed}`).toBe(true);
      let asked = 0;
      let ends: number[] = [];
      for (const [i, l] of alone.entries()) {
        const wait = waits[l.seq - 1];
        const runs = Math.max(wait.since!, wait.from!);
        if (l.t === 'passPriority') {
          // Passed only while they may still be there: a player who is slow has not let a whole answer clock go by.
          expect(asked, `seed ${seed}`).toBeLessThan(limits.answerClockMs);
          passes++;
          if (i > 0 && alone[i - 1].timeouts > 0) passedAgain++;
          asked = 0;
          ends = [];
          continue;
        }
        ends.push(asked + wait.at - runs);
        asked += Math.max(0, l.at - runs);
      }
      if (whyOf(session.state()!) !== 'afk') continue;
      afk++;
      expect(ends.pop(), `seed ${seed}`).toBeGreaterThanOrEqual(limits.idleMs);
      expect(Math.max(0, ...ends), `seed ${seed}`).toBeLessThan(limits.idleMs);
      longest = Math.max(longest, Date.now() - leftAt);
    }
    expect(passes).toBeGreaterThan(5);
    expect(passedAgain).toBeGreaterThan(0);
    expect(afk).toBeGreaterThan(20);
    // The passes don't put it off without end: their next turn of their own waits for them.
    expect(longest).toBeLessThan(2 * limits.idleMs + 3 * limits.turnClockMs);
  }, 60_000);
});
