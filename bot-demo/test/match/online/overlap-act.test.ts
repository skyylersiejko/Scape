// @vitest-environment happy-dom
// Overlapping act() calls online (protocol review P7): quick clicks made within
// one round trip, through the real OnlineMatchController and BotGameScreen. The
// session below is OnlineMatchSession's submit path without the network: one
// queue, the ifSeq guard, the optimistic head, each move applied once its write
// came back (a timer). Moves that name their cards queue and apply in order;
// a step-advancing move made for an older state is dropped as stale. A write that
// meets a move of the opponent's page is refused, and the log brings that move.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GameState } from '../../../src/types';
import type { AncientId, GameAction, Uid } from '../../../src/game/actions/types';
import type { Outcome } from '../../../src/net/contract';
import { createInitialGameState, getPlayerState } from '../../../src/game/engine';
import { applyAction } from '../../../src/game/reducer';
import { toActOf } from '../../../src/match/online/moves';
import type { OnlineMatchSession } from '../../../src/match/online/session';
import type { SessionPhase, SessionUpdate, SimpleResult, SubmitOptions, SubmitResult } from '../../../src/match/online/types';
import { OnlineMatchController } from '../../../src/match/online/OnlineMatchController';
import { BotGameScreen } from '../../../src/screens/BotGameScreen';
import { FakeOnlineController, SEED, T, mount } from '../local/fakes';
import { NO_CLAIMS } from './fixtures';

const A = 'alice';
const B = 'bob';
const RTT = 200;

/** OnlineMatchSession's submit path without the network: queue, guard, optimistic head, apply on ack, refusal. */
class RoundTripSession {
  phase: SessionPhase = 'playing';
  outcome: Outcome = { kind: 'open' };
  rebuilding = false;
  applied = 0;
  /** What the head listener holds: bumped at once by the SDK's optimistic event for our own write. */
  headSeq = 0;
  readonly written: GameAction[] = [];
  readonly results: SubmitResult[] = [];
  /** Moves of the opponent's page, each of which reaches the server just before this page's next write. */
  readonly meets: GameAction[] = [];
  private readonly unread: GameAction[] = [];
  private reading: Promise<void> | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly updates = new Set<(u: SessionUpdate) => void>();
  private readonly changes = new Set<() => void>();
  constructor(public current: GameState, readonly viewerUid: Uid) {}

  state(): GameState | null { return this.current; }
  seq(): number { return this.applied; }
  serverNow(): number { return Date.now(); }
  subscribe(l: (u: SessionUpdate) => void): () => void { this.updates.add(l); return () => void this.updates.delete(l); }
  onChange(l: () => void): () => void { this.changes.add(l); return () => void this.changes.delete(l); }
  async pick(_d: AncientId): Promise<SimpleResult> { return { ok: false, reason: 'not picking' }; }
  async dispose(): Promise<void> {}

  submit(action: GameAction, opts: SubmitOptions = {}): Promise<SubmitResult> {
    const run = this.queue.then(() => this.submitNow(action, opts));
    this.queue = run.catch(() => undefined);
    void run.then((r) => this.results.push(r));
    return run;
  }

  // The guard, the turn check, the write, the wait for the server's value, apply, notify, resolve.
  private async submitNow(raw: GameAction, opts: SubmitOptions): Promise<SubmitResult> {
    if (opts.ifSeq !== undefined && (this.applied !== opts.ifSeq || this.headSeq !== opts.ifSeq)) {
      return { ok: false, code: 'stale', reason: `the match moved on from seq ${opts.ifSeq} (applied ${this.applied}, head ${this.headSeq})` };
    }
    const seq = this.applied + 1;
    const r = applyAction(this.current, this.viewerUid, raw, { now: Date.now(), online: true });
    if (!r.ok) return { ok: false, code: 'illegal', reason: r.reason };
    if (toActOf(this.current) !== this.viewerUid && raw.t !== 'concede') return { ok: false, code: 'not-your-turn', reason: 'it is not your turn' };
    this.written.push(raw);
    this.headSeq = seq; // the optimistic head event, raised inside db.update()
    const taken = this.meets.shift();
    await new Promise((res) => setTimeout(res, RTT)); // the server's answer
    if (taken) {
      this.headSeq = this.applied; // taken back with the refused write
      this.unread.push(taken);
      void this.catchUp();
      return { ok: false, code: 'refused', reason: 'the server refused the move (the head moved or a result exists); the state was re-read' };
    }
    this.apply(seq, this.viewerUid, raw, r.state, r.events);
    return { ok: true, seq, state: r.state, events: r.events };
  }

  /** Reads the log again: the opponent's moves come in. Whoever asks while it runs waits for the same reading. */
  catchUp(): Promise<void> {
    this.reading ??= (async () => {
      await new Promise((res) => setTimeout(res, RTT));
      const opponent = this.viewerUid === A ? B : A;
      for (const raw of this.unread.splice(0)) {
        const r = applyAction(this.current, opponent, raw, { now: Date.now(), online: true });
        if (!r.ok) throw new Error(r.reason);
        this.headSeq = this.applied + 1;
        this.apply(this.applied + 1, opponent, raw, r.state, r.events);
      }
      this.reading = null;
    })();
    return this.reading;
  }

  private apply(seq: number, by: Uid, action: GameAction, state: GameState, events: SessionUpdate['events']): void {
    this.applied = seq;
    this.current = state;
    const u: SessionUpdate = { state, events, move: { seq, by, action, at: Date.now() } };
    for (const l of [...this.updates]) l(u);
    for (const l of [...this.changes]) l();
  }
}

/** Both Ancients chosen online, then (test setup) the turn player's attackers step with two ready beings. */
function attackersStep(): { state: GameState; me: Uid } {
  let s = createInitialGameState('match1', A, B, 100, 100, { seed: SEED, now: Date.now() });
  for (const [by, defId] of [[A, 'nest_of_swarm'], [B, 'misty_isle']] as const) {
    const r = applyAction(s, by, { t: 'selectAncient', defId }, { now: Date.now(), online: true });
    if (!r.ok) throw new Error(r.reason);
    s = r.state;
  }
  const me = s.currentTurn;
  const beings = [
    { id: 'c12', defId: 'merfolk', exhausted: false, counters: 0, owner: me },
    { id: 'c15', defId: 'pondus', exhausted: false, counters: 0, owner: me },
  ];
  const edit = (ps: GameState['p1State']) => ({ ...ps, battlefield: [...ps.battlefield, ...beings], attackers: [] });
  s = s.player1 === me ? { ...s, p1State: edit(s.p1State) } : { ...s, p2State: edit(s.p2State) };
  s = { ...s, phase: 'combat', combatStep: 'attackers', priorityPlayer: me, stack: [] };
  return { state: s, me };
}

let screen: BotGameScreen | null = null;
const q = (el: HTMLElement, sel: string) => el.querySelector<HTMLElement>(sel);
const clickBeing = (el: HTMLElement, id: string) => {
  const card = q(el, `#my-being-zone .card[data-id="${id}"]`);
  if (!card) throw new Error(`no being ${id} in #my-being-zone`);
  card.click();
};
const codes = (s: RoundTripSession) => s.results.map((r) => (r.ok ? 'ok' : r.code));

function online(state: GameState, me: Uid) {
  const session = new RoundTripSession(state, me);
  const ctl = new OnlineMatchController(session as unknown as OnlineMatchSession, NO_CLAIMS);
  screen = new BotGameScreen(() => {}, { controller: ctl, opponentName: 'Rival' });
  return { session, ctl, el: mount(screen.getElement()) };
}

beforeEach(() => {
  vi.useFakeTimers({ now: T });
  vi.stubGlobal('confirm', () => true);
  vi.stubGlobal('alert', () => {});
  localStorage.clear();
});
afterEach(() => {
  screen?.destroy();
  screen = null;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('overlapping act() online', () => {
  it('two attackers clicked within one round trip are both declared, in order', async () => {
    const { state, me } = attackersStep();
    const { session, ctl, el } = online(state, me);
    clickBeing(el, 'c12');
    await vi.advanceTimersByTimeAsync(50); // the second click comes before the first came back
    clickBeing(el, 'c15');
    await vi.advanceTimersByTimeAsync(RTT * 3);
    expect(session.written).toEqual([
      { t: 'declareAttackers', cardIds: ['c12'], on: true },
      { t: 'declareAttackers', cardIds: ['c15'], on: true },
    ]);
    expect(codes(session)).toEqual(['ok', 'ok']);
    expect(getPlayerState(ctl.state, me).attackers).toEqual(['c12', 'c15']);
    expect(q(el, '#notice-toast')).toBeNull();
  });

  it('Done clicked inside the same round trip was made for the older step and is dropped; pressed again, it goes through', async () => {
    const { state, me } = attackersStep();
    const { session, ctl, el } = online(state, me);
    clickBeing(el, 'c12');
    await vi.advanceTimersByTimeAsync(40);
    clickBeing(el, 'c15');
    await vi.advanceTimersByTimeAsync(40);
    q(el, '#btn-done-attackers')!.click();
    await vi.advanceTimersByTimeAsync(RTT * 3);
    expect(session.written.map((a) => a.t)).toEqual(['declareAttackers', 'declareAttackers']);
    expect(codes(session)).toEqual(['ok', 'ok', 'stale']);
    expect(ctl.state.combatStep).toBe('attackers');
    expect(q(el, '#notice-toast')?.textContent).toBe('⚠Too late: the game had already moved on.');
    // With both attackers on the board, Done goes through.
    q(el, '#btn-done-attackers')!.click();
    await vi.advanceTimersByTimeAsync(RTT * 2);
    expect(codes(session)).toEqual(['ok', 'ok', 'stale', 'ok']);
    expect(getPlayerState(ctl.state, me).attackers).toEqual(['c12', 'c15']);
    expect(ctl.state.combatStep).not.toBe('attackers');
  });

  it('a concede confirmed while the previous move is in flight applies after it', async () => {
    const { state, me } = attackersStep();
    const session = new RoundTripSession(state, me);
    const ctl = new OnlineMatchController(session as unknown as OnlineMatchSession, NO_CLAIMS);
    const [first, second] = await Promise.all([
      (async () => ctl.act({ t: 'declareAttackers', cardIds: ['c12'], on: true }))(),
      (async () => { await vi.advanceTimersByTimeAsync(10); return ctl.act({ t: 'concede' }); })(),
      vi.advanceTimersByTimeAsync(RTT * 3),
    ]);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(session.written.map((a) => a.t)).toEqual(['declareAttackers', 'concede']);
    expect(ctl.state.winner).toBe(me === A ? B : A);
  });

  it('a concede that meets the opponent\'s moves gets in by itself: the game ends, and nobody reads that it was too late', async () => {
    const { state, me: opponent } = attackersStep();
    const { session, ctl, el } = online(state, opponent === A ? B : A);
    session.meets.push({ t: 'declareAttackers', cardIds: ['c12'], on: true }, { t: 'declareAttackers', cardIds: ['c15'], on: true });
    q(el, '#btn-settings')!.click();
    q(el, '#btn-settings-concede')!.click();
    q(el, '#btn-question-confirm')!.click();
    // Looked at after each answer: a redraw for the opponent's move takes a toast away.
    for (let answers = 0; answers < 6; answers += 1) {
      await vi.advanceTimersByTimeAsync(RTT);
      expect(q(el, '#notice-toast')?.textContent ?? null).toBeNull();
    }
    expect(ctl.state.winner).toBe(opponent);
    expect(q(el, '#win-overlay')).not.toBeNull();
    // Both of the opponent's moves stand before it in the log.
    expect(getPlayerState(ctl.state, opponent).attackers).toEqual(['c12', 'c15']);
    expect(codes(session)).toEqual(['refused', 'refused', 'ok']);
  });

  it('a double click on one being sends the same toggle twice: the second changes nothing and is refused', async () => {
    const { state, me } = attackersStep();
    const { session, ctl, el } = online(state, me);
    clickBeing(el, 'c12');
    await vi.advanceTimersByTimeAsync(30);
    clickBeing(el, 'c12');
    await vi.advanceTimersByTimeAsync(RTT * 3);
    expect(session.written).toEqual([{ t: 'declareAttackers', cardIds: ['c12'], on: true }]);
    expect(codes(session)).toEqual(['ok', 'illegal']);
    expect(getPlayerState(ctl.state, me).attackers).toEqual(['c12']);
  });

  it('the same two clicks give what seam\'s fake online controller gives', async () => {
    const { state, me } = attackersStep();
    const ctl = new FakeOnlineController(state, me);
    screen = new BotGameScreen(() => {}, { controller: ctl, opponentName: 'Rival' });
    const el = mount(screen.getElement());
    clickBeing(el, 'c12');
    clickBeing(el, 'c15');
    await vi.advanceTimersByTimeAsync(0);
    expect(getPlayerState(ctl.state, me).attackers).toEqual(['c12', 'c15']);
    expect(q(el, '#notice-toast')).toBeNull();
  });
});
