// @vitest-environment happy-dom
// After an online match ends as no contest mid-game (MatchUpdate.noContest),
// its overlay is the only layer drawn over the board, so its Return to Lobby
// stays on top and works:
//  - no prompt the state still holds is drawn over it: the owed discard, a
//    ritual target, the damage choice, Grow's new Ancient. Not at once, not
//    400 ms later (when the discard modal would come back), not after another
//    render;
//  - no panel the player had open is drawn over it: the graveyard, the Rituals
//    menu, the settings;
//  - nothing the screen had scheduled runs on: the discard check, the turn
//    popup and its timer, the online tick.
// A local game against Willow keeps its prompts as before.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GameState } from '../../src/types';
import { createInitialGameState } from '../../src/game/engine';
import { applyAction } from '../../src/game/reducer';
import { LocalBotController } from '../../src/match/LocalBotController';
import type { MatchController } from '../../src/match/MatchController';
import { BotGameScreen } from '../../src/screens/BotGameScreen';
import { BOT, FakeOnlineController, HUMAN, SEED, T, genesis, mount, user, withPlayer } from '../match/local/fakes';

const A = 'alice';
const B = 'bob';

/** Both Ancients chosen through the reducer with online rules, then (test setup) A's play 1 with priority. */
function mainPhase(): GameState {
  let s = createInitialGameState('match1', A, B, 100, 100, { seed: SEED, now: Date.now() });
  for (const [by, defId] of [[A, 'nest_of_swarm'], [B, 'misty_isle']] as const) {
    const r = applyAction(s, by, { t: 'selectAncient', defId }, { now: Date.now(), online: true });
    if (!r.ok) throw new Error(r.reason);
    s = r.state;
  }
  return { ...s, currentTurn: A, priorityPlayer: A, phase: 'play1', combatStep: 'none' };
}

/** The same for a local game: the human's play 1 with priority against Willow. */
function localMainPhase(): GameState {
  const ctl = new LocalBotController(genesis(), HUMAN, { now: () => T });
  ctl.actNow({ t: 'selectAncient', defId: 'nest_of_swarm' });
  ctl.actNow({ t: 'selectAncient', defId: 'misty_isle' }, BOT);
  return { ...ctl.state, currentTurn: HUMAN, priorityPlayer: HUMAN, phase: 'play1', combatStep: 'none' };
}

/** Test setup: the prompts the state holds for `uid`, each with the overlay it draws. */
const PROMPTS = [
  { name: 'the owed discard', id: 'discard-overlay', add: (s: GameState, uid: string): GameState => ({ ...s, pendingDiscard: { uid, n: 1 } }) },
  { name: 'a ritual target', id: 'ritual-target-overlay', add: (s: GameState, uid: string): GameState => ({ ...s, pendingRitualTarget: { ritualName: 'Flock Control', uid } }) },
  { name: 'the damage choice', id: 'damage-choice-overlay', add: (s: GameState): GameState => ({ ...s, pendingDamageChoice: true }) },
  { name: 'Grow\'s new Ancient', id: 'ancient-choice-overlay', add: (s: GameState, uid: string): GameState => withPlayer(s, uid, (ps) => ({ ...ps, needsNewAncient: true })) },
];

/** The panels the player opens, each with its button and the overlay it draws. */
const PANELS = [
  { name: 'the graveyard', button: '#btn-my-yard', id: 'graveyard-overlay' },
  { name: 'the Rituals menu', button: '#btn-rituals', id: 'ritual-modal-overlay' },
  { name: 'the settings', button: '#btn-settings', id: 'settings-overlay' },
];

let screen: BotGameScreen | null = null;
const navs: string[] = [];

function open(ctl: MatchController): HTMLElement {
  screen = new BotGameScreen(user(ctl.viewerUid), (nav) => navs.push(nav), { controller: ctl, opponentName: 'Rival' });
  return mount(screen.getElement());
}

const openLocal = (state: GameState) => open(new LocalBotController(state, HUMAN, { now: () => Date.now() }));

const q = (el: HTMLElement, sel: string) => el.querySelector<HTMLElement>(sel);

/** Every full-screen layer on the screen, in drawing order (the last one is on top). */
const overlays = (el: HTMLElement) => [...el.querySelectorAll<HTMLElement>('.overlay, .turn-popup-overlay')].map((o) => o.id);

/** The match is over as no contest: its overlay alone, and Return to Lobby takes the player back. */
function expectOnlyNoContest(el: HTMLElement): void {
  expect(overlays(el)).toEqual(['no-contest-overlay']);
  expect(q(el, '#no-contest-overlay #btn-back-lobby')).not.toBeNull();
}

function backToLobby(el: HTMLElement): void {
  q(el, '#no-contest-overlay #btn-back-lobby')!.click();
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

describe('a no contest mid-game: nothing is drawn over its overlay', () => {
  it('the owed discard: no modal at once, 400 ms later, or after the render of a move refused meanwhile', async () => {
    const s = PROMPTS[0].add(mainPhase(), A);
    const ctl = new FakeOnlineController(s, A, { claimsTimeouts: true });
    const el = open(ctl);
    await vi.advanceTimersByTimeAsync(400);
    expect(overlays(el)).toEqual(['discard-overlay']);

    // A move in flight when the match ends; it comes back refused, and the screen renders again.
    ctl.mode = { refuse: 'the match is over' };
    q(el, '#btn-next-phase')!.click();
    ctl.snapshot(s, { why: 'dispute' });
    expectOnlyNoContest(el);
    await vi.advanceTimersByTimeAsync(400);
    expect(ctl.acts).toEqual([{ t: 'advancePhase' }]);
    expectOnlyNoContest(el);
    await vi.advanceTimersByTimeAsync(2_000);
    expectOnlyNoContest(el);
    backToLobby(el);
  });

  for (const p of PROMPTS) {
    it(`${p.name}: not drawn over NO CONTEST, at once, 400 ms later or after another render`, async () => {
      const s = p.add(mainPhase(), A);
      const ctl = new FakeOnlineController(s, A, { claimsTimeouts: true });
      const el = open(ctl);
      await vi.advanceTimersByTimeAsync(400);
      expect(overlays(el)).toEqual([p.id]);

      ctl.snapshot(s, { why: 'dispute' });
      expectOnlyNoContest(el);
      await vi.advanceTimersByTimeAsync(400);
      expectOnlyNoContest(el);
      // Another render (a catch-up snapshot of the same state).
      ctl.snapshot(s);
      expectOnlyNoContest(el);
      await vi.advanceTimersByTimeAsync(1_000);
      expectOnlyNoContest(el);
      backToLobby(el);
    });
  }

  for (const p of PANELS) {
    it(`${p.name}, open when the match ends: closed under NO CONTEST`, async () => {
      const s = mainPhase();
      const ctl = new FakeOnlineController(s, A, { claimsTimeouts: true });
      const el = open(ctl);
      q(el, p.button)!.click();
      expect(overlays(el)).toEqual([p.id]);

      ctl.snapshot(s, { why: 'dispute' });
      expectOnlyNoContest(el);
      await vi.advanceTimersByTimeAsync(1_000);
      expectOnlyNoContest(el);
      backToLobby(el);
    });
  }

  it('nothing the screen scheduled runs on: the discard check, the turn popup and its timer, the online tick', async () => {
    const s = PROMPTS[0].add(mainPhase(), A);
    const ctl = new FakeOnlineController(s, A, { claimsTimeouts: true });
    const el = open(ctl);
    // The turn passes: the turn popup shows for 3 s. The owed discard schedules its check at every render.
    ctl.snapshot({ ...s, currentTurn: B, priorityPlayer: B });
    expect(q(el, '#turn-popup-overlay')).not.toBeNull();
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    ctl.snapshot(ctl.state, { why: 'dispute' });
    expectOnlyNoContest(el);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(5_000);
    expectOnlyNoContest(el);
    expect(ctl.acts).toEqual([]);
    backToLobby(el);
  });
});

describe('a local game against Willow keeps its prompts', () => {
  it('the owed discard shows 400 ms after a render, and again after the next render', () => {
    const el = openLocal(PROMPTS[0].add(localMainPhase(), HUMAN));
    vi.advanceTimersByTime(399);
    expect(overlays(el)).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(overlays(el)).toEqual(['discard-overlay']);

    // A render destroys it; the discard is still owed, so it comes back.
    q(el, '#btn-my-yard')!.click();
    expect(overlays(el)).toEqual(['graveyard-overlay']);
    vi.advanceTimersByTime(400);
    expect(overlays(el)).toEqual(['graveyard-overlay', 'discard-overlay']);
  });

  for (const p of PROMPTS.slice(1)) {
    it(`${p.name} shows as before`, () => {
      const el = openLocal(p.add(localMainPhase(), HUMAN));
      expect(overlays(el)).toEqual([p.id]);
    });
  }

  for (const p of PANELS) {
    it(`${p.name} opens as before`, () => {
      const el = openLocal(localMainPhase());
      q(el, p.button)!.click();
      expect(overlays(el)).toEqual([p.id]);
    });
  }
});
