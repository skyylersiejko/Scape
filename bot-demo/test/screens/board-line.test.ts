// @vitest-environment happy-dom
// The wide board's line between the two sides (GameScreen.buildNow): the phase, whose turn it is, and one
// sentence of what goes on or what the player can do now. Ann's screen of a match against Bo. Nothing on that
// board says it a second time; the styles and the browser tests read it from the screen's data attributes.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CardInstance, CombatStep, GamePhase, GameState } from '../../src/types';
import type { GameAction } from '../../src/game/actions/types';
import { createInitialGameState } from '../../src/game/engine';
import { applyAction } from '../../src/game/reducer';
import { BotGameScreen } from '../../src/screens/BotGameScreen';
import { DESKTOP, FakeOnlineController, HOSTILE, PHONE, SEED, T, mount, user, windowSize, withPlayer } from '../match/local/fakes';

const ANN = 'uid-ann-7f3';
const BO = 'uid-bo-21c';

/** A match in `phase` of `turn`'s turn, the other things as a first main phase has them; each has an Ignite in hand and a Merfolk. */
function at(turn: string, phase: GamePhase, combatStep: CombatStep = 'none', priority = turn): GameState {
  let s = createInitialGameState('match1', ANN, BO, 100, 100, { seed: SEED, now: Date.now() });
  for (const [by, defId] of [[ANN, 'nest_of_swarm'], [BO, 'misty_isle']] as const) {
    const r = applyAction(s, by, { t: 'selectAncient', defId }, { now: Date.now(), online: true });
    if (!r.ok) throw new Error(r.reason);
    s = r.state;
  }
  for (const [uid, n] of [[ANN, 9100], [BO, 9200]] as const) {
    const card = (defId: string, id: number): CardInstance => ({ id: `c${id}`, defId, exhausted: false, counters: 0, owner: uid });
    s = withPlayer(s, uid, (p) => ({ ...p, hand: [card('ignite', n + 1)], battlefield: [card('merfolk', n + 50)] }));
  }
  return { ...s, currentTurn: turn, phase, combatStep, priorityPlayer: priority, stack: [], p1TurnCount: 1, p2TurnCount: 1 };
}

let screen: BotGameScreen | null = null;
function open(state: GameState, opponentName = 'Bo'): { el: HTMLElement; bo(action: GameAction): void; ann(action: GameAction): void } {
  const ctl = new FakeOnlineController(state, ANN);
  screen = new BotGameScreen(user(ANN), () => {}, { controller: ctl, opponentName });
  const by = (uid: string) => (action: GameAction) => {
    const r = ctl.arrive(uid, action);
    if (!r.ok) throw new Error(`${uid}'s ${action.t}: ${r.reason}`);
  };
  return { el: mount(screen.getElement()), bo: by(BO), ann: by(ANN) };
}

const words = (el: HTMLElement, sel: string) => el.querySelector(sel)?.textContent?.trim();
/** The line as it reads. */
const line = (el: HTMLElement) => ['.center-phase-text', '.center-turn-label', '.center-phase-desc'].map((sel) => words(el, sel));

beforeEach(() => {
  vi.useFakeTimers({ now: T });
  windowSize(DESKTOP);
});
afterEach(() => {
  screen?.destroy();
  screen = null;
  document.body.innerHTML = '';
  vi.useRealTimers();
});

describe("the wide board's line between the two sides", () => {
  it.each([
    [at(ANN, 'play1'), ['PLAY 1', 'Your turn', 'Play cards, summon beings.']],
    [at(ANN, 'play1', 'none', BO), ['PLAY 1', 'Your turn', 'Bo has priority.']],
    [at(BO, 'play2'), ['PLAY 2', "Bo's turn", 'Bo plays cards.']],
    [at(BO, 'play2', 'none', ANN), ['PLAY 2', "Bo's turn", 'You can cast a spell now, or pass.']],
    [at(ANN, 'combat', 'attackers'), ['COMBAT', 'Your turn', 'Click the beings that attack.']],
    [at(BO, 'combat', 'attackers'), ['COMBAT', "Bo's turn", 'Bo picks the attackers.']],
    [at(ANN, 'combat', 'blocks', BO), ['COMBAT', 'Your turn', 'Bo picks the blockers.']],
    [at(BO, 'combat', 'blocks', ANN), ['COMBAT', "Bo's turn", 'Click your being, then the attacker it blocks.']],
    [at(ANN, 'combat', 'pre-damage'), ['COMBAT', 'Your turn', 'Last answers before the damage.']],
  ] as Array<[GameState, string[]]>)('%#: what goes on, or what Ann can do', (state, expected) => {
    expect(line(open(state).el)).toEqual(expected);
  });

  it('with cards on the stack: whose answer it waits for, and what a pass does', () => {
    const { el, ann, bo } = open(at(ANN, 'play1'));
    ann({ t: 'playCard', cardId: 'c9101', target: 'opponent' });
    expect(line(el)[2]).toBe('Bo may answer your Ignite.');
    bo({ t: 'playCard', cardId: 'c9201', target: 'opponent' });
    expect(line(el)[2]).toBe("Answer Bo's Ignite, or pass.");
    ann({ t: 'passPriority' });
    expect(line(el)[2]).toBe('You passed. If Bo passes too, the stack resolves.');
  });

  it('after the other player has passed, a pass resolves the stack', () => {
    const { el, ann, bo } = open(at(ANN, 'play1'));
    ann({ t: 'playCard', cardId: 'c9101', target: 'opponent' });
    bo({ t: 'passPriority' });
    expect(line(el)[2]).toBe('Bo passed. If you pass too, the stack resolves.');
  });

  it('cards in the ritual zone: what they can form, the whole of it in the tooltip', () => {
    const state = withPlayer(at(ANN, 'play1'), ANN, (p) => ({
      ...p, ritualZone: [{ id: 'c9190', defId: 'landscape', exhausted: false, counters: 0, owner: ANN }],
    }));
    const { el } = open(state);
    expect(line(el)[2]).toMatch(/^These cards can form: \S.*\.$/);
    expect(el.querySelector('.center-phase-desc')!.getAttribute('title')).toBe(line(el)[2]);
  });

  it('whose turn and whose priority it is stands there once, and as data for the styles and the tests', () => {
    const { el } = open(at(ANN, 'play1'));
    expect(el.textContent!.match(/your turn/gi)).toHaveLength(1);
    expect(el.textContent).not.toMatch(/your priority/i);
    expect(el.dataset).toMatchObject({ phase: 'play1', step: 'none', turn: 'you', priority: 'you', hand: '1', theirHand: '1', lands: '0', maxLands: '1' });
  });

  it("the other player's name is text, whatever it holds", () => {
    const { el } = open(at(BO, 'play1'), HOSTILE);
    expect(el.querySelector('img[src="x"]')).toBeNull();
    expect(line(el)).toEqual(['PLAY 1', `${HOSTILE}'s turn`, `${HOSTILE} plays cards.`]);
  });

  it("a phone's board keeps its own labels, with the same data", () => {
    windowSize(PHONE);
    const { el } = open(at(BO, 'play1', 'none', ANN));
    expect(el.classList.contains('wide')).toBe(false);
    expect(words(el, '.center-turn-label')).toBe("👤 Bo's turn");
    expect(el.dataset).toMatchObject({ phase: 'play1', turn: 'them', priority: 'you' });
  });
});
