// @vitest-environment happy-dom
// The online game screen (BotGameScreen) when the match ends as no contest
// (MatchUpdate.noContest; CONTRACT.md §6.6 and §6.7 step 3):
//  - a no contest that arrives after the ending move (a dispute of the claim
//    before it is final, or the viewer's own client disputing a false claim)
//    overrides the winner the state shows: NO CONTEST, never VICTORY or DEFEAT;
//  - a no contest that arrives during the Ancient picks (a void noancient, a
//    dispute before the start) closes the picker, so the no-contest overlay and
//    its Return to Lobby show instead of an endless "Waiting for … to choose".
// Through the fake online controller, and through the real
// OnlineMatchController over a hand-driven session that notifies in the
// session's order (an applied move first, then the change carrying the
// outcome). A local game against Willow keeps its overlays as they were.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GameState } from '../../src/types';
import type { GameAction, Uid } from '../../src/game/actions/types';
import type { GameEvent } from '../../src/game/events';
import { createInitialGameState } from '../../src/game/engine';
import { applyAction } from '../../src/game/reducer';
import { TEST_LIMITS, matchOutcome, type Outcome, type ResultClaim } from '../../src/net/contract';
import type { MatchController } from '../../src/match/MatchController';
import { LocalBotController } from '../../src/match/LocalBotController';
import type { OnlineMatchSession } from '../../src/match/online/session';
import type { SessionPhase, SessionUpdate, SimpleResult, SubmitResult } from '../../src/match/online/types';
import { OnlineMatchController } from '../../src/match/online/OnlineMatchController';
import { buildGenesis } from '../../src/match/online/replay';
import { BotGameScreen } from '../../src/screens/BotGameScreen';
import { FakeOnlineController, HUMAN, genesis as localGenesis, mount, user } from '../match/local/fakes';
import { A, B, META, MID, SEED, start } from '../match/online/fixtures';

/**
 * The parts of OnlineMatchSession the controller reads, driven by hand in the
 * session's order: an applied log entry is notified first, then the change
 * (session.ts: pump() applies and notifies, settle() decides the outcome, then
 * emitChange()). The match is over in every test here, so it writes nothing.
 */
class StubSession {
  phase: SessionPhase;
  outcome: Outcome;
  private applied: number;
  private current: GameState;
  private readonly updates = new Set<(u: SessionUpdate) => void>();
  private readonly changes = new Set<() => void>();

  constructor(
    readonly viewerUid: Uid,
    state: GameState,
    opts: { phase?: SessionPhase; outcome?: Outcome; seq?: number } = {},
  ) {
    this.current = state;
    this.phase = opts.phase ?? 'playing';
    this.outcome = opts.outcome ?? { kind: 'open' };
    this.applied = opts.seq ?? (this.phase === 'picking' ? -1 : 0);
  }

  state(): GameState { return this.current; }
  seq(): number { return this.applied; }
  serverNow(): number { return Date.now(); }
  subscribe(l: (u: SessionUpdate) => void): () => void {
    this.updates.add(l);
    return () => void this.updates.delete(l);
  }
  onChange(l: () => void): () => void {
    this.changes.add(l);
    return () => void this.changes.delete(l);
  }
  async submit(): Promise<SubmitResult> { return { ok: false, code: 'not-playing', reason: 'the match is over' }; }
  async pick(): Promise<SimpleResult> { return { ok: false, reason: 'the Ancient pick is not open' }; }
  async dispose(): Promise<void> {}

  /** The session applied the next log entry: it is notified, then the change. */
  move(state: GameState, events: readonly GameEvent[], by: Uid, action: GameAction): void {
    this.applied += 1;
    this.current = state;
    const update: SessionUpdate = { state, events, move: { seq: this.applied, by, action, at: Date.now() } };
    for (const l of [...this.updates]) l(update);
    this.change();
  }

  /** The phase or the outcome changed (emitChange). */
  change(): void {
    for (const l of [...this.changes]) l();
  }
}

/** The real controller over the stub; `attach` makes it claim the timeouts (as the app's does), so the screen never does. */
function control(session: StubSession): OnlineMatchController {
  return new OnlineMatchController(session as unknown as OnlineMatchSession, { attach: () => ({ dispose() {} }) });
}

let screen: BotGameScreen | null = null;
const navs: string[] = [];

function open(ctl: MatchController, opponentName = 'Rival'): HTMLElement {
  screen = new BotGameScreen(user(ctl.viewerUid), (nav) => navs.push(nav), { controller: ctl, opponentName });
  return mount(screen.getElement());
}

const q = (el: HTMLElement, sel: string) => el.querySelector<HTMLElement>(sel);
const text = (el: HTMLElement, sel: string) => q(el, sel)?.textContent?.trim() ?? null;

/** What the viewer sees: the picker, or which end-of-match overlay, with its title and reason. */
function shown(el: HTMLElement) {
  return {
    picker: q(el, '.ancient-selection-screen') !== null,
    win: text(el, '#win-overlay .modal-title'),
    noContest: text(el, '#no-contest-overlay .modal-title'),
    why: text(el, '#no-contest-overlay p'),
    lobbyButtons: el.querySelectorAll('#btn-back-lobby').length,
  };
}

/** Shown once the match ended as no contest for `why`. */
const NO_CONTEST = (why: string) => ({ picker: false, win: null, noContest: 'NO CONTEST', why, lobbyButtons: 1 });

/** Let the controller's microtasks and the screen's 250 ms ticks run. */
const settle = () => vi.advanceTimersByTimeAsync(1_000);

/** S0, and the state after B concedes, standing in for any move that ends the game: A is the winner. */
function ended(): { s0: GameState; end: GameState; events: readonly GameEvent[] } {
  const s0 = start().state;
  const r = applyAction(s0, B, { t: 'concede' }, { now: Date.now(), online: true });
  if (!r.ok) throw new Error(r.reason);
  return { s0, end: r.state, events: r.events };
}

/** The online genesis (no Ancient picked), as the session shows it while the picks are open. */
const pregame = () => buildGenesis({ mid: MID, meta: META, seed: SEED, limits: TEST_LIMITS });

function picked(s: GameState, uid: Uid, defId: string): GameState {
  const r = applyAction(s, uid, { t: 'selectAncient', defId }, { now: Date.now(), online: true });
  if (!r.ok) throw new Error(r.reason);
  return r.state;
}

const result = (viewer: Uid) => (viewer === A ? 'VICTORY' : 'DEFEAT');

beforeEach(() => {
  vi.useFakeTimers({ now: META.at + 60_000 });
  vi.stubGlobal('confirm', () => true);
  vi.stubGlobal('alert', () => {});
  localStorage.clear();
  navs.length = 0;
});

afterEach(() => {
  screen?.destroy();
  screen = null;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('a no contest after the ending move overrides the winner the state shows', () => {
  for (const viewer of [A, B]) {
    it(`fake controller: ${result(viewer)} turns into NO CONTEST, and Return to Lobby works (viewer ${viewer})`, async () => {
      const ctl = new FakeOnlineController(start().state, viewer, { claimsTimeouts: true });
      const el = open(ctl);
      expect(ctl.arrive(B, { t: 'concede' }).ok).toBe(true);
      expect(ctl.state.winner).toBe(A);
      expect(shown(el).win).toContain(result(viewer));

      // The result turns into a dispute before the claim is final; the controller says so on the same state.
      ctl.snapshot(ctl.state, { why: 'dispute' });
      await settle();
      expect(ctl.state.winner).toBe(A);
      expect(shown(el)).toEqual(NO_CONTEST('dispute'));
      q(el, '#btn-back-lobby')!.click();
      expect(navs).toEqual(['lobby']);
    });

    it(`OnlineMatchController: a dispute lands before the claim is final, ${result(viewer)} turns into NO CONTEST (viewer ${viewer})`, async () => {
      const { s0, end, events } = ended();
      const session = new StubSession(viewer, s0);
      const ctl = control(session);
      const el = open(ctl);
      expect(shown(el).win).toBeNull();

      // The ending move comes back with its claim: claimed, waiting for the opponent's ok.
      const at = Date.now();
      // 'game', because a concede is final at once (FINAL v2) and can't be disputed.
      const claim: ResultClaim = { w: A, why: 'game', by: B, at, seq: 1, h: 'h1' };
      const presence = { [A]: { on: true, at: at - 10_000 }, [B]: { on: true, at: at - 10_000 } };
      session.outcome = matchOutcome(META, { claim }, presence, at, TEST_LIMITS);
      expect(session.outcome.kind).toBe('claimed');
      session.move(end, events, B, { t: 'concede' });
      await settle();
      expect(shown(el).win).toContain(result(viewer));

      // A dispute before the claim is final (the rules let either player write one until then): no contest.
      const later = Date.now();
      session.outcome = matchOutcome(META, { claim, dispute: { [B]: { seq: 1, why: 'claim', at: later } } }, presence, later, TEST_LIMITS);
      expect(session.outcome).toEqual({ kind: 'nocontest', why: 'dispute' });
      session.change();
      await settle();
      expect(ctl.state.winner).toBe(A);
      expect(shown(el)).toEqual(NO_CONTEST('dispute'));
      q(el, '#btn-back-lobby')!.click();
      expect(navs).toEqual(['lobby']);
    });
  }

  it('OnlineMatchController: the viewer\'s own client disputes the ending move\'s false claim, right after applying it', async () => {
    const { s0, end, events } = ended();
    const session = new StubSession(A, s0);
    const ctl = control(session);
    const el = open(ctl);
    // The entry's claim names the wrong winner: settle() disputes it as soon as the entry is applied.
    session.outcome = { kind: 'nocontest', why: 'dispute' };
    session.move(end, events, B, { t: 'concede' });
    await settle();
    expect(ctl.state.winner).toBe(A);
    expect(shown(el)).toEqual(NO_CONTEST('dispute'));
  });

  it('OnlineMatchController: a match that ended this way before the screen subscribed shows NO CONTEST once delivered', async () => {
    const { end } = ended();
    const session = new StubSession(A, end, { phase: 'ended', outcome: { kind: 'nocontest', why: 'dispute' }, seq: 1 });
    const el = open(control(session));
    // The controller delivers an earlier no contest just after subscribe().
    await settle();
    expect(shown(el)).toEqual(NO_CONTEST('dispute'));
  });
});

describe('a no contest during the Ancient picks closes the picker', () => {
  const cases = [
    { name: 'the viewer picked, the opponent never did', state: () => picked(pregame(), A, 'misty_isle'), why: 'noancient' },
    { name: 'the opponent picked, the viewer never did', state: () => picked(pregame(), B, 'nest_of_swarm'), why: 'noancient' },
    { name: 'the start was disputed', state: () => picked(pregame(), A, 'misty_isle'), why: 'dispute' },
  ];
  for (const c of cases) {
    it(`fake controller: ${c.name} (${c.why}): NO CONTEST with Return to Lobby`, async () => {
      const s = c.state();
      const ctl = new FakeOnlineController(s, A, { claimsTimeouts: true });
      const el = open(ctl);
      expect(shown(el).picker).toBe(true);

      ctl.snapshot(s, { why: c.why });
      await settle();
      expect(shown(el)).toEqual(NO_CONTEST(c.why));
      expect(el.textContent).not.toContain('Waiting for Rival to choose');
      q(el, '#btn-back-lobby')!.click();
      expect(navs).toEqual(['lobby']);
    });
  }

  it('OnlineMatchController: the void noancient arrives while the viewer waits for the opponent\'s pick', async () => {
    const session = new StubSession(A, picked(pregame(), A, 'misty_isle'), { phase: 'picking' });
    const el = open(control(session));
    expect(text(el, '.ancient-selection-subtitle')).toBe('Waiting for Rival to choose…');

    // result/void arrives: the session settles, finishes and emits the change.
    session.phase = 'ended';
    session.outcome = { kind: 'nocontest', why: 'noancient' };
    session.change();
    await settle();
    expect(shown(el)).toEqual(NO_CONTEST('noancient'));
    q(el, '#btn-back-lobby')!.click();
    expect(navs).toEqual(['lobby']);
  });

  it('OnlineMatchController: a void decided before the screen subscribed closes the picker once delivered', async () => {
    const session = new StubSession(A, pregame(), { phase: 'ended', outcome: { kind: 'nocontest', why: 'noancient' } });
    const el = open(control(session));
    await settle();
    expect(shown(el)).toEqual(NO_CONTEST('noancient'));
  });
});

describe('a local game against Willow keeps its overlays', () => {
  const local = (state: GameState) => new LocalBotController(state, HUMAN);

  it('a winner shows the win overlay', () => {
    const el = open(local({ ...localGenesis(), winner: HUMAN }));
    expect(shown(el)).toMatchObject({ picker: false, noContest: null, lobbyButtons: 1 });
    expect(shown(el).win).toContain('VICTORY');
  });

  it('the engine\'s pregame abort shows the no-contest overlay with its own text', () => {
    const el = open(local({ ...localGenesis(), aborted: { why: 'noancient' } }));
    expect(shown(el)).toEqual(NO_CONTEST('The game ended before it started.'));
  });

  it('a new game opens on the picker', () => {
    const el = open(local(createInitialGameState('local_bot_game', HUMAN, 'bot_opponent')));
    expect(shown(el)).toMatchObject({ picker: true, win: null, noContest: null, lobbyButtons: 0 });
  });
});
