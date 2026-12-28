// @vitest-environment happy-dom
// After an online match ends with a winner, however it ends (the opponent
// concedes, a player gives no answer for too long or uses up their game clock,
// an abandoned match is claimed, the game's own end) and from either seat, the
// win overlay is the only layer drawn over the board, so its Return to Lobby
// stays on top and works:
//  - no prompt the state still holds is drawn over it: a ritual target, the
//    damage choice, Grow's new Ancient, the owed discard. Not at once, not
//    400 ms later (when the discard modal would come back), not after another
//    render;
//  - no panel the player had open is drawn over it: the graveyard, the Rituals
//    menu, the settings;
//  - nothing the screen had scheduled runs on, and nothing new is scheduled:
//    the online tick, the turn popup and its timer, a discard check, the toasts
//    and their fades. Also for a screen opened on a match already won.
// A local game against Willow keeps its prompts and panels while it runs. The
// last block is the local half: it pinned what a local win left over its
// overlay, for the owner to decide, and the owner did (3 Dec, the 0 WP rules:
// "auto close the graveyard panel as the game ends"). Since then a local win
// draws nothing over its overlay either, and the screen's own timers stop.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GameState } from '../../src/types';
import type { GameAction } from '../../src/game/actions/types';
import { createInitialGameState, makeInstance } from '../../src/game/engine';
import { applyAction } from '../../src/game/reducer';
import { LocalController } from '../../src/match/LocalController';
import type { MatchController } from '../../src/match/MatchController';
import { GameScreen } from '../../src/screens/GameScreen';
import { waiting } from '../reducer/fixtures';
import { WILLOW, FakeOnlineController, HUMAN, SEED, T, genesis, mount, withPlayer } from '../match/local/fakes';

const A = 'alice';
const B = 'bob';
const opponentOf = (uid: string) => (uid === A ? B : A);

/** The viewer in either seat. */
const SEATS = [
  { name: 'as player 1', viewer: A },
  { name: 'as player 2', viewer: B },
];

/** Both Ancients chosen through the reducer with online rules, then (test setup) `turn`'s play 1 with priority and the clocks new. */
function mainPhase(turn: string): GameState {
  let s = createInitialGameState('match1', A, B, { seed: SEED, now: Date.now() });
  for (const [by, defId] of [[A, 'nest_of_swarm'], [B, 'misty_isle']] as const) {
    const r = applyAction(s, by, { t: 'selectAncient', defId }, { now: Date.now(), online: true });
    if (!r.ok) throw new Error(r.reason);
    s = r.state;
  }
  return waiting({ ...s, currentTurn: turn, priorityPlayer: turn, phase: 'play1', combatStep: 'none' }, Date.now());
}

/** The same for a local game: the human's play 1 with priority against Willow. */
function localMainPhase(): GameState {
  const ctl = new LocalController(genesis(), HUMAN, { now: () => T });
  ctl.actNow({ t: 'selectAncient', defId: 'nest_of_swarm' });
  ctl.actNow({ t: 'selectAncient', defId: 'misty_isle' }, WILLOW);
  return { ...ctl.state, currentTurn: HUMAN, priorityPlayer: HUMAN, phase: 'play1', combatStep: 'none' };
}

/** Test setup: `n` landscapes, ids from c<from> on (above every id the game deals). */
const landscapes = (n: number, from: number) =>
  Array.from({ length: n }, (_, i) => makeInstance('landscape', `c${from + i}`));

/** A move arrives from the match: the opponent's, or a claim the viewer's device sent. */
function move(ctl: FakeOnlineController, by: string, action: GameAction): void {
  const r = ctl.arrive(by, action);
  if (!r.ok) throw new Error(`${action.t} by ${by} was refused: ${r.reason}`);
}

/**
 * Each way an online match ends with a winner, seen by `viewer`: the state just
 * before it (test setup where the ending needs some), the move that ends it as
 * it arrives from the match, and the result (the reducer's endReason).
 */
const ENDINGS: {
  name: string;
  before: (viewer: string) => GameState;
  end: (ctl: FakeOnlineController, viewer: string) => void;
  viewerWins: boolean;
  why: string;
}[] = [
  {
    name: 'the opponent concedes',
    before: (v) => mainPhase(v),
    end: (ctl, v) => move(ctl, opponentOf(v), { t: 'concede' }),
    viewerWins: true,
    why: 'concede',
  },
  {
    name: 'the viewer is not there (their turn clock runs out after 150 s without an answer, and the opponent claims it)',
    // 89 s without an answer before this wait, whose 2 s and 61 s have just run out.
    before: (v) => waiting(mainPhase(v), Date.now() - 63_000, { [v]: { idle: 89_000 } }),
    end: (ctl, v) => move(ctl, opponentOf(v), { t: 'claimTimeout' }),
    viewerWins: false,
    why: 'afk',
  },
  {
    name: 'the opponent\'s game clock runs out (they claim it themselves)',
    // 10 s of their 15 minutes were left as this wait began.
    before: (v) => waiting(mainPhase(opponentOf(v)), Date.now() - 10_000, { [opponentOf(v)]: { game: 890_000 } }),
    end: (ctl, v) => move(ctl, opponentOf(v), { t: 'claimTimeout' }),
    viewerWins: true,
    why: 'time',
  },
  {
    name: 'the opponent left on their turn (the viewer claims the abandoned match)',
    before: (v) => mainPhase(opponentOf(v)),
    end: (ctl, v) => move(ctl, v, { t: 'claimAbandon' }),
    viewerWins: true,
    why: 'abandon',
  },
  {
    name: 'the game\'s own end: the opponent plays their tenth landscape',
    before: (v) => withPlayer({ ...mainPhase(opponentOf(v)), p1TurnCount: 1, p2TurnCount: 1 }, opponentOf(v), (ps) => ({
      ...ps,
      battlefield: [...ps.battlefield, ...landscapes(9, 9000)],
      hand: [...ps.hand, ...landscapes(1, 9100)],
    })),
    end: (ctl, v) => move(ctl, opponentOf(v), { t: 'playCard', cardId: 'c9100' }),
    viewerWins: false,
    why: 'landscapes',
  },
  {
    name: 'the game\'s own end: the opponent evolves with their last will power (a ritual popup comes with it)',
    before: (v) => withPlayer(mainPhase(opponentOf(v)), opponentOf(v), (ps) => ({
      ...ps,
      willPower: 1,
      battlefield: [...ps.battlefield, ...landscapes(1, 9000)],
    })),
    end: (ctl, v) => move(ctl, opponentOf(v), { t: 'evolve', wp: 1, landscapeId: 'c9000' }),
    viewerWins: true,
    why: 'life',
  },
];

/** Test setup: the prompts the state holds for `uid`, each with the overlay it draws. */
const PROMPTS = [
  { name: 'the owed discard', id: 'discard-overlay', add: (s: GameState, uid: string): GameState => ({ ...s, pendingDiscard: { uid, n: 1 } }) },
  { name: 'a ritual target', id: 'ritual-target-overlay', add: (s: GameState, uid: string): GameState => ({ ...s, pendingRitualTarget: { ritualName: 'Flock Control', uid } }) },
  { name: 'the damage choice', id: 'damage-choice-overlay', add: (s: GameState): GameState => ({ ...s, pendingDamageChoice: true }) },
  { name: 'Grow\'s new Ancient', id: 'ancient-choice-overlay', add: (s: GameState, uid: string): GameState => withPlayer(s, uid, (ps) => ({ ...ps, needsNewAncient: true })) },
];

/** The panels the player opens, each with its button, the overlay it draws and its Close. */
const PANELS = [
  { name: 'the graveyard', button: '#btn-my-yard', id: 'graveyard-overlay', close: '#btn-close-yard' },
  { name: 'the Rituals menu', button: '#btn-rituals', id: 'ritual-modal-overlay', close: '#btn-close-ritual-modal' },
  { name: 'the settings', button: '#btn-settings', id: 'settings-overlay', close: '#btn-settings-close' },
];

let screen: GameScreen | null = null;
const navs: string[] = [];

function open(ctl: MatchController): HTMLElement {
  screen = new GameScreen((nav) => navs.push(nav), { controller: ctl, opponentName: 'Rival' });
  return mount(screen.getElement());
}

function openLocal(state: GameState): { lc: LocalController; el: HTMLElement } {
  const lc = new LocalController(state, HUMAN, { now: () => Date.now() });
  return { lc, el: open(lc) };
}

const q = (el: HTMLElement, sel: string) => el.querySelector<HTMLElement>(sel);

/** Every full-screen layer on the screen, in drawing order (the last one is on top). */
const overlays = (el: HTMLElement) => [...el.querySelectorAll<HTMLElement>('.overlay, .turn-popup-overlay')].map((o) => o.id);

/** The match is over with a winner: its overlay alone, saying who won, with Return to Lobby; no toast either. */
function expectOnlyWin(el: HTMLElement, won: boolean): void {
  expect(overlays(el)).toEqual(['win-overlay']);
  expect(q(el, '#win-overlay .dialog-title')!.textContent).toContain(won ? 'VICTORY' : 'DEFEAT');
  expect(q(el, '#win-overlay #btn-back-lobby')).not.toBeNull();
  expect(el.querySelectorAll('.ritual-toast')).toHaveLength(0);
}

function backToLobby(el: HTMLElement): void {
  q(el, '#win-overlay #btn-back-lobby')!.click();
  expect(navs).toEqual(['lobby']);
}

beforeEach(() => {
  vi.useFakeTimers({ now: T });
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

describe('an online win: its overlay alone, nothing running on', () => {
  it('a ritual target pending when the opponent concedes: not drawn over the win, whose Return to Lobby is on top and works', async () => {
    const s: GameState = { ...mainPhase(A), pendingRitualTarget: { ritualName: 'Flock Control', uid: A } };
    const ctl = new FakeOnlineController(s, A);
    const el = open(ctl);
    expect(overlays(el)).toEqual(['ritual-target-overlay']);

    move(ctl, B, { t: 'concede' });
    // The state still holds the target; the screen no longer asks for it.
    expect([ctl.state.winner, ctl.state.pendingRitualTarget?.uid]).toEqual([A, A]);
    expectOnlyWin(el, true);
    expect(q(el, '#btn-cancel-ritual-target')).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(1_000);
    expectOnlyWin(el, true);
    expect(ctl.acts).toEqual([]);
    backToLobby(el);
  });

  for (const seat of SEATS) {
    describe(seat.name, () => {
      for (const ending of ENDINGS) {
        it(`${ending.name}, the graveyard open: the win overlay alone, no timer left`, async () => {
          const v = seat.viewer;
          const ctl = new FakeOnlineController(ending.before(v), v);
          const el = open(ctl);
          q(el, '#btn-my-yard')!.click();
          expect(overlays(el)).toEqual(['graveyard-overlay']);

          ending.end(ctl, v);
          expect([ctl.state.winner, ctl.state.endReason]).toEqual([ending.viewerWins ? v : opponentOf(v), ending.why]);
          expectOnlyWin(el, ending.viewerWins);
          expect(vi.getTimerCount()).toBe(0);
          await vi.advanceTimersByTimeAsync(5_000);
          expectOnlyWin(el, ending.viewerWins);
          expect(ctl.acts).toEqual([]);
          backToLobby(el);
        });
      }

      for (const p of PROMPTS) {
        it(`${p.name}: not drawn over the win when the opponent concedes, at once, 400 ms later or after another render`, async () => {
          const v = seat.viewer;
          const ctl = new FakeOnlineController(p.add(mainPhase(v), v), v);
          const el = open(ctl);
          await vi.advanceTimersByTimeAsync(400);
          expect(overlays(el)).toEqual([p.id]);

          move(ctl, opponentOf(v), { t: 'concede' });
          expectOnlyWin(el, true);
          expect(vi.getTimerCount()).toBe(0);
          await vi.advanceTimersByTimeAsync(400);
          expectOnlyWin(el, true);
          // Another render (a catch-up snapshot of the same state).
          ctl.snapshot(ctl.state);
          expectOnlyWin(el, true);
          expect(vi.getTimerCount()).toBe(0);
          await vi.advanceTimersByTimeAsync(1_000);
          expectOnlyWin(el, true);
          expect(ctl.acts).toEqual([]);
          backToLobby(el);
        });
      }

      for (const p of PANELS) {
        it(`${p.name}, open when the opponent concedes: closed under the win`, async () => {
          const v = seat.viewer;
          const ctl = new FakeOnlineController(mainPhase(v), v);
          const el = open(ctl);
          q(el, p.button)!.click();
          expect(overlays(el)).toEqual([p.id]);

          move(ctl, opponentOf(v), { t: 'concede' });
          expectOnlyWin(el, true);
          expect(vi.getTimerCount()).toBe(0);
          await vi.advanceTimersByTimeAsync(1_000);
          expectOnlyWin(el, true);
          backToLobby(el);
        });
      }

      it('a screen opened on a match already won (a reload), a ritual target still in the state: the win overlay alone, no timer', async () => {
        const v = seat.viewer;
        const s: GameState = { ...mainPhase(v), pendingRitualTarget: { ritualName: 'Flock Control', uid: v } };
        const r = applyAction(s, opponentOf(v), { t: 'concede' }, { now: Date.now(), online: true });
        if (!r.ok) throw new Error(r.reason);
        const ctl = new FakeOnlineController(r.state, v);
        const el = open(ctl);
        expectOnlyWin(el, true);
        expect(vi.getTimerCount()).toBe(0);
        await vi.advanceTimersByTimeAsync(1_000);
        expectOnlyWin(el, true);
        expect(ctl.acts).toEqual([]);
        backToLobby(el);
      });
    });
  }

  it('nothing the screen scheduled runs on: the online tick, the turn popup and its timer, a discard check, a toast\'s fade', async () => {
    // A owes a discard: every render schedules its check.
    const s = PROMPTS[0].add(mainPhase(A), A);
    const ctl = new FakeOnlineController(s, A);
    const el = open(ctl);
    await vi.advanceTimersByTimeAsync(400);
    // A move refused: its toast shows, to fade 2.5 s later.
    ctl.mode = { refuse: 'the match moved on' };
    q(el, '.discard-card-btn')!.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(q(el, '#notice-toast')).not.toBeNull();
    // The turn passes: the turn popup shows for 3 s.
    ctl.snapshot({ ...s, currentTurn: B, priorityPlayer: B });
    expect(q(el, '#turn-popup-overlay')).not.toBeNull();
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    move(ctl, B, { t: 'concede' });
    expectOnlyWin(el, true);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(5_000);
    expectOnlyWin(el, true);
    expect(ctl.acts.map((action) => action.t)).toEqual(['discard']);
    backToLobby(el);
  });

  it('a move in flight when the opponent concedes comes back refused: no toast, nothing scheduled', async () => {
    const ctl = new FakeOnlineController(mainPhase(A), A);
    const el = open(ctl);
    ctl.mode = { refuse: 'the game is over' };
    q(el, '#btn-next-phase')!.click();
    move(ctl, B, { t: 'concede' });
    await vi.advanceTimersByTimeAsync(0);
    expect(ctl.acts).toEqual([{ t: 'advancePhase' }]);
    expectOnlyWin(el, true);
    expect(vi.getTimerCount()).toBe(0);
    backToLobby(el);
  });
});

describe('a local game against Willow is unchanged', () => {
  it('the owed discard shows 400 ms after a render, and again after the next render', () => {
    const { el } = openLocal(PROMPTS[0].add(localMainPhase(), HUMAN));
    vi.advanceTimersByTime(399);
    expect(overlays(el)).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(overlays(el)).toEqual(['discard-overlay']);
    q(el, '#btn-my-yard')!.click();
    expect(overlays(el)).toEqual(['graveyard-overlay']);
    vi.advanceTimersByTime(400);
    expect(overlays(el)).toEqual(['graveyard-overlay', 'discard-overlay']);
  });

  for (const p of PROMPTS.slice(1)) {
    it(`${p.name} shows as before`, () => {
      const { el } = openLocal(p.add(localMainPhase(), HUMAN));
      expect(overlays(el)).toEqual([p.id]);
    });
  }

  for (const p of PANELS) {
    it(`${p.name} opens and closes as before`, () => {
      const { el } = openLocal(localMainPhase());
      q(el, p.button)!.click();
      expect(overlays(el)).toEqual([p.id]);
      q(el, p.close)!.click();
      expect(overlays(el)).toEqual([]);
    });
  }
});

describe('a local win against Willow: its overlay alone too (the owner\'s rule, 3 Dec)', () => {
  // Until the owner's 0 WP rules a local win drew its overlay and then, over it,
  // whatever was open or pending, with every button but Return to Lobby unwired
  // (these tests pinned that, for the owner to decide). The owner asked for the
  // panels to close as the game ends, so a local win now does what an online
  // one does: nothing over the overlay, whose Return to Lobby works.
  for (const p of PANELS) {
    it(`${p.name}, open when Willow wins: closed under the win overlay, whose Return to Lobby works`, () => {
      const { lc, el } = openLocal(localMainPhase());
      q(el, p.button)!.click();
      expect(overlays(el)).toEqual([p.id]);
      lc.actNow({ t: 'concede' }); // stands in for Willow's winning move: the human concedes, Willow wins
      expect(lc.state.winner).toBe(WILLOW);
      expectOnlyWin(el, false);
      backToLobby(el);
    });
  }

  for (const p of PROMPTS.slice(1)) {
    it(`${p.name}, pending when Willow wins: not drawn over the win overlay`, () => {
      const { lc, el } = openLocal(p.add(localMainPhase(), HUMAN));
      expect(overlays(el)).toEqual([p.id]);
      lc.actNow({ t: 'concede' });
      expectOnlyWin(el, false);
      backToLobby(el);
    });
  }

  it('the owed discard, when Willow wins: never shown, and the screen\'s own timers stop', () => {
    const { lc, el } = openLocal(PROMPTS[0].add(localMainPhase(), HUMAN));
    lc.actNow({ t: 'concede' });
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(1_000);
    expectOnlyWin(el, false);
    backToLobby(el);
  });
});
