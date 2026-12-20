// OnlineMatchController over a fake session: seam's MatchController contract
// (act with the ifSeq guard, the selectAncient pick, a concede that is sent again,
// update mapping, noContest once, attach and claimsTimeouts, dispose). The emulator
// suite drives two controllers over real sessions.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GameState } from '../../../src/types';
import type { AncientId, GameAction } from '../../../src/game/actions/types';
import type { GameEvent } from '../../../src/game/events';
import type { Outcome } from '../../../src/net/contract';
import type { OnlineMatchSession } from '../../../src/match/online/session';
import type {
  SessionPhase, SessionUpdate, SimpleResult, SubmitOptions, SubmitResult,
} from '../../../src/match/online/types';
import {
  CONCEDE_TRIES, MATCH_MOVED_ON, OnlineMatchController, STEP_ACTIONS, type OnlineMatchUpdate,
} from '../../../src/match/online/OnlineMatchController';
import { OPPONENT_NAME_WAIT_MS } from '../../../src/match/online/session';
import { buildGenesis } from '../../../src/match/online/replay';
import { toActOf } from '../../../src/match/online/moves';
import { A, B, META, MID, SEED, playLog, start } from './fixtures';

const genesis = buildGenesis({ mid: MID, meta: META, seed: SEED });
const s0 = start().state;
const game = playLog(s0, 4, { seed: 3 });
const EVENTS: readonly GameEvent[] = [];

/** The parts of OnlineMatchSession the controller uses, driven by hand. */
class FakeSession {
  readonly viewerUid = A;
  phase: SessionPhase = 'picking';
  outcome: Outcome = { kind: 'open' };
  /** A started match with no state yet (a resume, also with a result). */
  rebuilding = false;
  current: GameState | null = genesis;
  applied = -1;
  readonly submits: Array<{ action: GameAction; opts: SubmitOptions }> = [];
  readonly picks: AncientId[] = [];
  /** Every move sent (its name) and every reading of the log ('catchUp'), in order. */
  readonly calls: string[] = [];
  disposed = 0;
  /** What submit() does; the default applies the move (notifying first) unless ifSeq is stale, like the session. */
  onSubmit: (action: GameAction, opts: SubmitOptions) => Promise<SubmitResult> = async (action, opts) => {
    await Promise.resolve();
    if (opts.ifSeq !== undefined && opts.ifSeq !== this.applied) return { ok: false, code: 'stale', reason: 'stale' };
    const seq = this.applied + 1;
    const state = game.states[seq] ?? game.states[game.states.length - 1];
    this.emit({ state, events: EVENTS, move: { seq, by: A, action, at: 5 } }, seq);
    return { ok: true, seq, state, events: EVENTS };
  };
  onPick: (defId: AncientId) => Promise<SimpleResult> = async () => ({ ok: true });
  /** What the log brings when it is read again. */
  onCatchUp: () => void = () => {};
  /** What opponentNameRead() resolves with; the default has the name already read. */
  nameRead: Promise<string | null> = Promise.resolve('Fern');
  readonly nameWaits: number[] = [];
  private queue: Promise<unknown> = Promise.resolve();
  private readonly updates = new Set<(u: SessionUpdate) => void>();
  private readonly changes = new Set<() => void>();

  state(): GameState | null {
    return this.current;
  }
  seq(): number {
    return this.applied;
  }
  serverNow(): number {
    return 1_234_567;
  }
  subscribe(l: (u: SessionUpdate) => void): () => void {
    this.updates.add(l);
    return () => void this.updates.delete(l);
  }
  onChange(l: () => void): () => void {
    this.changes.add(l);
    return () => void this.changes.delete(l);
  }
  /** One at a time, in order, like the session's queue. */
  submit(action: GameAction, opts: SubmitOptions = {}): Promise<SubmitResult> {
    this.submits.push({ action, opts });
    this.calls.push(action.t);
    const run = this.queue.then(() => this.onSubmit(action, opts));
    this.queue = run.catch(() => undefined);
    return run;
  }
  async catchUp(): Promise<void> {
    this.calls.push('catchUp');
    await Promise.resolve();
    this.onCatchUp();
  }
  pick(defId: AncientId): Promise<SimpleResult> {
    this.picks.push(defId);
    return this.onPick(defId);
  }
  opponentNameRead(timeoutMs?: number): Promise<string | null> {
    this.nameWaits.push(timeoutMs ?? -1);
    return this.nameRead;
  }
  async dispose(): Promise<void> {
    this.disposed += 1;
  }

  /** The session applied something: notify it (seq order), then the change. */
  emit(u: SessionUpdate, seq?: number): void {
    if (seq !== undefined) this.applied = seq;
    this.current = u.state;
    for (const l of [...this.updates]) l(u);
    this.change();
  }
  change(): void {
    for (const l of [...this.changes]) l();
  }
  listeners(): number {
    return this.updates.size + this.changes.size;
  }
  playing(): this {
    this.phase = 'playing';
    this.current = s0;
    this.applied = 0;
    return this;
  }
}

const asSession = (f: FakeSession) => f as unknown as OnlineMatchSession;
const control = (f: FakeSession, options = {}) => new OnlineMatchController(asSession(f), options);
function recorder(c: OnlineMatchController): OnlineMatchUpdate[] {
  const seen: OnlineMatchUpdate[] = [];
  c.subscribe((u) => seen.push(u));
  return seen;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('construction', () => {
  it('needs a state to show: the constructor throws before one; whenReady waits for it, or resolves null if the session ends first', async () => {
    const f = new FakeSession();
    f.current = null;
    f.phase = 'handshake';
    expect(() => control(f)).toThrow(/whenReady/);

    const ready = OnlineMatchController.whenReady(asSession(f));
    f.change();
    f.current = genesis;
    f.phase = 'picking';
    f.change();
    const c = await ready;
    expect(c).toBeInstanceOf(OnlineMatchController);
    expect(c!.state).toBe(genesis);
    // whenReady's own listener is gone: only the controller's two remain.
    expect(f.listeners()).toBe(2);

    const g = new FakeSession();
    g.current = null;
    g.phase = 'handshake';
    const never = OnlineMatchController.whenReady(asSession(g));
    g.phase = 'ended';
    g.change();
    expect(await never).toBeNull();
    expect(g.listeners()).toBe(0);
  });

  it('a resume of a match that started and already has a result: whenReady waits for the rebuilt state, then shows it', async () => {
    const f = new FakeSession();
    f.current = null;
    f.phase = 'ended';
    f.outcome = { kind: 'final', w: B, why: 'abandon' };
    f.rebuilding = true;
    let settled = false;
    const ready = OnlineMatchController.whenReady(asSession(f));
    void ready.then(() => void (settled = true));
    f.change();
    await new Promise((r) => setTimeout(r, 10));
    expect(settled).toBe(false);
    // The replay is done: the state carries the result.
    const end = game.states[game.states.length - 1];
    f.current = end;
    f.applied = game.states.length - 1;
    f.rebuilding = false;
    f.change();
    const c = await ready;
    expect(c).toBeInstanceOf(OnlineMatchController);
    expect(c!.state).toBe(end);
    // One that cannot be rebuilt (a finding before the state) resolves null.
    const g = new FakeSession();
    g.current = null;
    g.phase = 'ended';
    g.rebuilding = true;
    const never = OnlineMatchController.whenReady(asSession(g));
    g.rebuilding = false;
    g.change();
    expect(await never).toBeNull();
  });

  it('is an online controller for the session\'s viewer, on the server clock', () => {
    const c = control(new FakeSession());
    expect(c.kind).toBe('online');
    expect(c.viewerUid).toBe(A);
    expect(c.now()).toBe(1_234_567);
    expect(c.claimsTimeouts).toBe(false);
  });
});

describe('whenReady() and the opponent\'s name', () => {
  it('resolves once the state is there and the name has been read (bounded by nameWaitMs, 2 s by default)', async () => {
    const f = new FakeSession();
    f.current = null;
    f.phase = 'handshake';
    let named: (name: string | null) => void = () => {};
    f.nameRead = new Promise((resolve) => {
      named = resolve;
    });
    let ready: OnlineMatchController | null | undefined;
    void OnlineMatchController.whenReady(asSession(f)).then((c) => {
      ready = c;
    });
    expect(f.nameWaits).toEqual([OPPONENT_NAME_WAIT_MS]);
    f.current = genesis;
    f.phase = 'picking';
    f.change();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(ready).toBeUndefined();
    named('Fern');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(ready).toBeInstanceOf(OnlineMatchController);

    const g = new FakeSession();
    await OnlineMatchController.whenReady(asSession(g), { nameWaitMs: 250 });
    expect(g.nameWaits).toEqual([250]);
  });

  it('a session that ends before it has a state: null at once, without waiting for the name', async () => {
    const f = new FakeSession();
    f.current = null;
    f.phase = 'handshake';
    f.nameRead = new Promise(() => {});
    const ready = OnlineMatchController.whenReady(asSession(f));
    f.phase = 'ended';
    f.change();
    expect(await ready).toBeNull();
  });
});

describe('act()', () => {
  it('submits a step-advancing move with ifSeq = the seq of the state it shows, any other move unguarded; resolves after the update was notified', async () => {
    const f = new FakeSession().playing();
    const c = control(f);
    const seen = recorder(c);
    const actor = toActOf(s0) as string;
    expect(actor).toBeTruthy();
    expect([...STEP_ACTIONS].sort()).toEqual(['advancePhase', 'chooseDamageMode', 'claimTimeout', 'endTurn', 'finishBlocks', 'passPriority']);
    // The fake plays these through the four moves of its log.
    const moves: GameAction[] = [
      { t: 'advancePhase' }, { t: 'claimTimeout' }, { t: 'declareAttackers', cardIds: ['c1'], on: true }, { t: 'concede' },
    ];
    for (const action of moves) {
      const seq = f.seq();
      const r = await c.act(action);
      expect(f.submits[f.submits.length - 1]).toEqual({ action, opts: STEP_ACTIONS.has(action.t) ? { ifSeq: seq } : {} });
      expect(r).toEqual({ ok: true, state: game.states[seq + 1], events: EVENTS });
      expect(c.state).toBe(game.states[seq + 1]);
      expect(seen[seen.length - 1].state).toBe(r.ok ? r.state : null);
    }
  });

  it('a double press of a step-advancing move: the second was made for the same state, so it is dropped as "the match moved on"', async () => {
    const f = new FakeSession().playing();
    const c = control(f);
    const seen = recorder(c);
    const [first, second] = await Promise.all([c.act({ t: 'passPriority' }), c.act({ t: 'passPriority' })]);
    expect(first.ok).toBe(true);
    expect(second).toEqual({ ok: false, reason: MATCH_MOVED_ON });
    expect(f.submits.map((s) => s.opts)).toEqual([{ ifSeq: 0 }, { ifSeq: 0 }]);
    expect(seen).toHaveLength(1);
  });

  it('overlapping card moves apply in order; a step move made behind them, for the older state, is dropped', async () => {
    const f = new FakeSession().playing();
    const c = control(f);
    const seen = recorder(c);
    const results = await Promise.all([
      c.act({ t: 'declareAttackers', cardIds: ['c12'], on: true }),
      c.act({ t: 'declareAttackers', cardIds: ['c15'], on: true }),
      c.act({ t: 'advancePhase' }),
    ]);
    expect(results.map((r) => (r.ok ? 'ok' : r.reason))).toEqual(['ok', 'ok', MATCH_MOVED_ON]);
    expect(f.submits.map((s) => s.opts)).toEqual([{}, {}, { ifSeq: 0 }]);
    expect(seen.map((u) => u.move?.action.t)).toEqual(['declareAttackers', 'declareAttackers']);
  });

  it('maps refusals to {ok: false, reason} and never rejects', async () => {
    const f = new FakeSession().playing();
    const c = control(f);
    f.onSubmit = async () => ({ ok: false, code: 'illegal', reason: 'you cannot do that now' });
    expect(await c.act({ t: 'endTurn' })).toEqual({ ok: false, reason: 'you cannot do that now' });
    f.onSubmit = async () => ({ ok: false, code: 'stale', reason: 'the match moved on from seq 0' });
    expect(await c.act({ t: 'endTurn' })).toEqual({ ok: false, reason: MATCH_MOVED_ON });
    f.onSubmit = async () => {
      throw new Error('network down');
    };
    expect(await c.act({ t: 'endTurn' })).toEqual({ ok: false, reason: 'network down' });
    expect(c.state).toBe(s0);
  });

  it('selectAncient while the picks are open is the handshake pick, not a move; once playing it is a move', async () => {
    const f = new FakeSession();
    const c = control(f);
    expect(await c.act({ t: 'selectAncient', defId: 'misty_isle' })).toEqual({ ok: true, state: genesis, events: [] });
    expect(f.picks).toEqual(['misty_isle']);
    expect(f.submits).toHaveLength(0);
    f.onPick = async () => ({ ok: false, reason: 'you have already picked' });
    expect(await c.act({ t: 'selectAncient', defId: 'misty_isle' })).toEqual({ ok: false, reason: 'you have already picked' });

    f.playing();
    f.onSubmit = async () => ({ ok: false, code: 'illegal', reason: 'both Ancients are chosen' });
    expect(await c.act({ t: 'selectAncient', defId: 'misty_isle' })).toEqual({ ok: false, reason: 'both Ancients are chosen' });
    expect(f.submits).toEqual([{ action: { t: 'selectAncient', defId: 'misty_isle' }, opts: {} }]);
    expect(f.picks).toHaveLength(2);
  });
});

describe('a concede that meets a move of the opponent\'s page', () => {
  const REFUSED: SubmitResult = { ok: false, code: 'refused', reason: 'the server refused the move' };
  /** The session gives these answers first, and after them does what it does by default. */
  const answersFirst = (f: FakeSession, answers: readonly SubmitResult[]): void => {
    const left = [...answers];
    const byDefault = f.onSubmit;
    f.onSubmit = async (action, opts) => left.shift() ?? byDefault(action, opts);
  };

  it('is sent again, each time after the log was read, until it is in', async () => {
    const f = new FakeSession().playing();
    const c = control(f);
    answersFirst(f, [REFUSED, { ok: false, code: 'behind', reason: 'the log is still arriving; try again' }, { ok: false, code: 'error', reason: 'network down' }]);
    expect(await c.act({ t: 'concede' })).toEqual({ ok: true, state: game.states[1], events: EVENTS });
    expect(f.calls).toEqual(['concede', 'catchUp', 'concede', 'catchUp', 'concede', 'catchUp', 'concede']);
    expect(c.state).toBe(game.states[1]);
  });

  it('is not sent again once the match is over', async () => {
    const f = new FakeSession().playing();
    const c = control(f);
    answersFirst(f, [REFUSED, { ok: false, code: 'not-playing', reason: 'the match is over' }]);
    expect(await c.act({ t: 'concede' })).toEqual({ ok: false, reason: 'the match is over' });
    expect(f.calls).toEqual(['concede', 'catchUp', 'concede']);
  });

  it('that never gets in ends after a few tries, with the reason', async () => {
    const f = new FakeSession().playing();
    const c = control(f);
    f.onSubmit = async () => REFUSED;
    expect(await c.act({ t: 'concede' })).toEqual({ ok: false, reason: REFUSED.reason });
    expect(f.submits).toHaveLength(CONCEDE_TRIES);
    expect(CONCEDE_TRIES).toBeGreaterThan(1);
    expect(CONCEDE_TRIES).toBeLessThanOrEqual(10);
    // The last word came from the server: nothing is read for a try that doesn't follow.
    expect(f.calls[f.calls.length - 1]).toBe('concede');
  });

  it('is not sent again once the player has left the match', async () => {
    const f = new FakeSession().playing();
    const c = control(f);
    answersFirst(f, [REFUSED]);
    f.onCatchUp = () => c.dispose();
    expect((await c.act({ t: 'concede' })).ok).toBe(false);
    expect(f.calls).toEqual(['concede', 'catchUp']);
  });

  it('any other move is sent once: it was meant for the state that the player saw', async () => {
    const moves: GameAction[] = [
      { t: 'endTurn' }, { t: 'claimTimeout' }, { t: 'declareAttackers', cardIds: ['c12'], on: true }, { t: 'sacrificeAncient' },
    ];
    for (const action of moves) {
      const f = new FakeSession().playing();
      const c = control(f);
      answersFirst(f, [REFUSED]);
      expect(await c.act(action), action.t).toEqual({ ok: false, reason: REFUSED.reason });
      expect(f.calls, action.t).toEqual([action.t]);
    }
  });
});

describe('subscribe()', () => {
  it('one MatchUpdate per session update: move {by, action}, or null for a snapshot; no replay of the current state', () => {
    const f = new FakeSession();
    const c = control(f);
    const seen = recorder(c);
    expect(seen).toHaveLength(0);
    f.emit({ state: s0, events: [], move: null }, 0);
    expect(seen).toEqual([{ state: s0, events: [], move: null }]);
    expect(c.state).toBe(s0);
    const action: GameAction = { t: 'advancePhase' };
    f.emit({ state: game.states[1], events: EVENTS, move: { seq: 1, by: A, action, at: 99 } }, 1);
    expect(seen[1]).toEqual({ state: game.states[1], events: EVENTS, move: { by: A, action } });
    expect(Object.keys(seen[1].move!)).toEqual(['by', 'action']);
    expect(c.state).toBe(game.states[1]);
  });

  it('unsubscribe stops one listener; a listener that throws does not stop the others', () => {
    const f = new FakeSession();
    const c = control(f);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const a: OnlineMatchUpdate[] = [];
    const b: OnlineMatchUpdate[] = [];
    c.subscribe(() => {
      throw new Error('boom');
    });
    const offA = c.subscribe((u) => a.push(u));
    c.subscribe((u) => b.push(u));
    f.emit({ state: s0, events: [], move: null }, 0);
    expect([a.length, b.length]).toEqual([1, 1]);
    expect(warn).toHaveBeenCalled();
    offA();
    f.emit({ state: game.states[1], events: [], move: null }, 1);
    expect([a.length, b.length]).toEqual([1, 2]);
  });

  it('noContest: one update when the outcome turns no contest, with no new seq, on the last state', () => {
    const f = new FakeSession().playing();
    const c = control(f);
    const seen = recorder(c);
    f.change();
    expect(seen).toHaveLength(0);
    f.outcome = { kind: 'nocontest', why: 'maxseq' };
    f.change();
    f.change();
    expect(seen).toEqual([{ state: s0, events: [], move: null, noContest: { why: 'maxseq' } }]);
  });

  it('a no contest decided before the first subscribe is delivered once, just after it', async () => {
    const f = new FakeSession().playing();
    f.outcome = { kind: 'nocontest', why: 'dispute' };
    const c = control(f);
    const seen = recorder(c);
    expect(seen).toHaveLength(0);
    await Promise.resolve();
    expect(seen).toEqual([{ state: s0, events: [], move: null, noContest: { why: 'dispute' } }]);
    const later = recorder(c);
    f.change();
    await Promise.resolve();
    expect(seen).toHaveLength(1);
    expect(later).toHaveLength(0);
  });
});

describe('attach and claimsTimeouts', () => {
  it('starts the attachment once, when the session is playing, and stops it with the controller', () => {
    const f = new FakeSession();
    const stop = vi.fn();
    const attach = vi.fn(() => ({ dispose: stop }));
    const c = control(f, { attach });
    expect(c.claimsTimeouts).toBe(true);
    f.change();
    expect(attach).not.toHaveBeenCalled();
    f.playing();
    f.change();
    f.change();
    expect(attach).toHaveBeenCalledTimes(1);
    expect(attach).toHaveBeenCalledWith(f);
    expect(stop).not.toHaveBeenCalled();
    c.dispose();
    c.dispose();
    expect(stop).toHaveBeenCalledTimes(1);
    expect(f.disposed).toBe(1);
  });

  it('starts at once on a session already playing (a rejoin); never on one that ended first or after dispose', () => {
    const playing = new FakeSession().playing();
    const attach = vi.fn(() => ({ dispose: () => {} }));
    control(playing, { attach });
    expect(attach).toHaveBeenCalledTimes(1);

    const ended = new FakeSession();
    const late = vi.fn(() => ({ dispose: () => {} }));
    control(ended, { attach: late });
    ended.phase = 'ended';
    ended.change();
    expect(late).not.toHaveBeenCalled();

    const left = new FakeSession();
    const gone = vi.fn(() => ({ dispose: () => {} }));
    control(left, { attach: gone }).dispose();
    left.playing();
    left.change();
    expect(gone).not.toHaveBeenCalled();
  });

  it('an attachment that throws is reported and the controller keeps working', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const f = new FakeSession().playing();
    const c = control(f, { attach: () => { throw new Error('no watcher'); } });
    expect(warn).toHaveBeenCalled();
    expect((await c.act({ t: 'advancePhase' })).ok).toBe(true);
    expect(() => c.dispose()).not.toThrow();
  });
});

describe('dispose()', () => {
  it('stops notifications, refuses later act() calls without touching the session, and leaves the match once', async () => {
    const f = new FakeSession().playing();
    const c = control(f);
    const seen = recorder(c);
    c.dispose();
    expect(f.listeners()).toBe(0);
    expect(f.disposed).toBe(1);
    expect(await c.act({ t: 'advancePhase' })).toMatchObject({ ok: false });
    expect(f.submits).toHaveLength(0);
    f.emit({ state: game.states[1], events: [], move: null }, 1);
    expect(seen).toHaveLength(0);
    const off = c.subscribe(() => {
      throw new Error('never called');
    });
    expect(off).toBeTypeOf('function');
    f.outcome = { kind: 'nocontest', why: 'stale' };
    f.change();
    await Promise.resolve();
    expect(seen).toHaveLength(0);
  });
});
