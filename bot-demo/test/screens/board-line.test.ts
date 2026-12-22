// @vitest-environment happy-dom
// The wide board's line between the two sides (board/wideBoard.ts whatNow): the phase, whose turn it is, and one
// sentence of what goes on or what the player can do now. Ann's screen of a match against Bo. Nothing on that
// board says it a second time; the styles and the browser tests read it from the screen's data attributes.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CardInstance, CombatStep, GamePhase, GameState } from '../../src/types';
import type { GameAction } from '../../src/game/actions/types';
import { createInitialGameState } from '../../src/game/engine';
import { applyAction } from '../../src/game/reducer';
import { GameScreen } from '../../src/screens/GameScreen';
import { seen } from '../ui/seen';
import { DESKTOP, FakeOnlineController, HOSTILE, PHONE, SEED, T, mount, windowSize, withPlayer } from '../match/local/fakes';

const ANN = 'uid-ann-7f3';
const BO = 'uid-bo-21c';

/** A match in `phase` of `turn`'s turn, the other things as a first main phase has them; each has an Ignite in hand and a Merfolk. */
function at(turn: string, phase: GamePhase, combatStep: CombatStep = 'none', priority = turn): GameState {
  let s = createInitialGameState('match1', ANN, BO, { seed: SEED, now: Date.now() });
  for (const [by, defId] of [[ANN, 'nest_of_swarm'], [BO, 'misty_isle']] as const) {
    const r = applyAction(s, by, { t: 'selectAncient', defId }, { now: Date.now(), online: true });
    if (!r.ok) throw new Error(r.reason);
    s = r.state;
  }
  for (const [uid, n] of [[ANN, 9100], [BO, 9200]] as const) {
    const card = (defId: string, id: number): CardInstance => ({ id: `c${id}`, defId, exhausted: false, counters: 0 });
    s = withPlayer(s, uid, (p) => ({ ...p, hand: [card('ignite', n + 1)], battlefield: [card('merfolk', n + 50)] }));
  }
  return { ...s, currentTurn: turn, phase, combatStep, priorityPlayer: priority, stack: [], p1TurnCount: 1, p2TurnCount: 1 };
}

/** `state` with these cards as all that Ann has there, and nothing else of hers in play. */
const having = (state: GameState, zones: Partial<Record<'battlefield' | 'ritualZone' | 'yard', string[]>>): GameState =>
  withPlayer(state, ANN, (p) => ({
    ...p, battlefield: [],
    ...Object.fromEntries(Object.entries(zones).map(([zone, defIds], z) => [zone, defIds.map((defId, i): CardInstance =>
      ({ id: `c${9300 + 100 * z + i}`, defId, exhausted: false, counters: 0 }))])),
  }));
const LANDS = (n: number) => Array<string>(n).fill('landscape');

let screen: GameScreen | null = null;
function open(state: GameState, opponentName = 'Bo'): { el: HTMLElement; bo(action: GameAction): void; ann(action: GameAction): void } {
  const ctl = new FakeOnlineController(state, ANN);
  screen = new GameScreen(() => {}, { controller: ctl, opponentName });
  const by = (uid: string) => (action: GameAction) => {
    const r = ctl.arrive(uid, action);
    if (!r.ok) throw new Error(`${uid}'s ${action.t}: ${r.reason}`);
  };
  return { el: mount(screen.getElement()), bo: by(BO), ann: by(ANN) };
}

const words = (el: HTMLElement, sel: string) => { const node = el.querySelector(sel); return node ? seen(node).trim() : undefined; };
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

  it('cards in the ritual zone: the ritual mark, how many rituals are ready, and each one\'s name, all of them', () => {
    const state = withPlayer(at(ANN, 'play1'), ANN, (p) => ({
      ...p, ritualZone: [{ id: 'c9190', defId: 'landscape', exhausted: false, counters: 0 }],
    }));
    const { el } = open(state);
    const tags = [...el.querySelectorAll('.center-phase-desc .forms-tag')].map((t) => t.textContent);
    expect(tags.length).toBeGreaterThan(0);
    // Read out, one sentence: the words between the tags are there, hidden.
    expect(line(el)[2]).toBe(`[ritual]${tags.length} ritual${tags.length === 1 ? '' : 's'} ready: ${tags.join(', ')}.`);
  });

  it('two landscapes in the ritual zone: the card for both, or what else they can form', () => {
    const { el } = open(having(at(ANN, 'play1'), { ritualZone: LANDS(2) }));
    expect(line(el)[2]).toBe('[ritual]Draw a card for both, or go on: Ignite Surge, Primal Ignite.');
    expect([...el.querySelectorAll('.center-phase-desc .forms-tag')].map((t) => t.textContent)).toEqual(['Ignite Surge', 'Primal Ignite']);
  });

  // Pass Priority is not among them, nor the next step of a fight: they stand at the right of the hand (popups.ts
  // passButton), so that the mouse can stay there through it. In the first play phase Pass Priority goes into combat
  // when a being can attack (Ann's Merfolk), and says so.
  const PASS = ['btn-pass-priority [bolt] Pass Priority'];
  it.each<[string, GameState, string[], string[]]>([
    ['Ann\'s play phase', at(ANN, 'play1'), ['[end-turn] End Turn', '[ritual] Rituals', '[play] Next Phase'], ['btn-pass-priority [attack] Enter Combat']],
    ['her play phase, nobody to attack', having(at(ANN, 'play1'), { battlefield: ['landscape'] }), ['[end-turn] End Turn', '[ritual] Rituals', '[play] Next Phase'], PASS],
    ['her second play phase', at(ANN, 'play2'), ['[end-turn] End Turn', '[ritual] Rituals', '[play] Next Phase'], PASS],
    ['ten cards in her yard', having(at(ANN, 'play1'), { yard: LANDS(10) }), ['[end-turn] End Turn', '[ritual] Rituals', '[skull] Last Breath', '[play] Next Phase'], PASS],
    ['two landscapes in her ritual zone', having(at(ANN, 'play1'), { ritualZone: LANDS(2) }), ['[end-turn] End Turn', '[ritual] Rituals', '[draw] Draw a card', '[play] Next Phase'], PASS],
    ['her start of combat', at(ANN, 'combat'), [], ['btn-next-phase [attack] Choose Attackers']],
    ['her attackers', at(ANN, 'combat', 'attackers'), [], ['btn-attack-all [attack] Attack with All (1)', 'btn-done-attackers [check] Done Attacking']],
    ['her attackers, and a spell to study', having(at(ANN, 'combat', 'attackers'), { yard: ['ignite'], battlefield: ['landscape'] }), ['[ritual] Rituals'], ['btn-done-attackers [check] Done Attacking']],
    ['her blocks in Bo\'s turn', at(BO, 'combat', 'blocks', ANN), [], ['btn-done-blocks [block] Done Blocking']],
    ['before the damage', at(ANN, 'combat', 'pre-damage'), [], PASS],
    ['her answer in Bo\'s turn', at(BO, 'play2', 'none', ANN), [], PASS],
    ['the same, and a spell to study', having(at(BO, 'play2', 'none', ANN), { yard: ['ignite'], battlefield: ['landscape'] }), ['[ritual] Rituals'], PASS],
    ['the same, and a spell that she can\'t pay for', having(at(BO, 'play2', 'none', ANN), { yard: ['spike'], battlefield: ['landscape'] }), [], PASS],
    ['the same, and ten cards in her yard', having(at(BO, 'play2', 'none', ANN), { yard: LANDS(10) }), ['[skull] Last Breath'], PASS],
    ['the same, and two landscapes in her ritual zone', having(at(BO, 'play2', 'none', ANN), { ritualZone: LANDS(2) }), ['[draw] Draw a card'], PASS],
    ['Bo has priority', having(at(BO, 'play2'), { yard: [...LANDS(10), 'ignite'], battlefield: ['landscape'], ritualZone: LANDS(2) }), [], []],
  ])('the buttons beside it are what the rules allow now: %s', (_when, state, expected, foot) => {
    const { el } = open(state);
    expect([...el.querySelectorAll('.action-bar button')].map((b) => seen(b).trim())).toEqual(expected);
    expect([...el.querySelectorAll('.foot-right > button')].map((b) => `${b.id} ${seen(b).trim()}`)).toEqual(foot);
  });

  it.each([
    ['with a landscape in play', LANDS(1), 'Play cards, summon beings.'],
    ['without one, once they have had one', [], 'You have no landscape in play: you lose the game when your turn ends.'],
  ])('%s in her own turn', (_when, battlefield, expected) => {
    const state = withPlayer(having(at(ANN, 'play1'), { battlefield }), ANN, (p) => ({ ...p, hadLandscape: true }));
    expect(line(open(state).el)[2]).toBe(expected);
    windowSize(PHONE);
    expect(words(open(state).el, '.center-phase-desc')).toBe(battlefield.length > 0 ? 'play cards · summon beings' : 'no landscape in play: you lose when your turn ends');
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

  it.each([['the wide board', DESKTOP], ["a phone's board", PHONE]])("%s: the other player's ritual zone has no place of its own, so its cards stand in their rows with a mark", (_board, size) => {
    windowSize(size);
    const card = (defId: string, n: number): CardInstance => ({ id: `c${9600 + n}`, defId, exhausted: false, counters: 0 });
    const { el } = open(withPlayer(at(ANN, 'play1'), BO, (p) => ({
      ...p, battlefield: [card('landscape', 1), card('merfolk', 2)], ritualZone: [card('landscape', 3), card('insect', 4), card('ignite', 5)],
    })));
    const row = (sel: string) => [...el.querySelectorAll<HTMLElement>(`${sel} .card`)].map((c) => [c.dataset.def, c.querySelector('.stack-badge-small')?.textContent ?? '']);
    expect(row('#opp-landscapes')).toEqual([['landscape', ''], ['landscape', 'RITUAL']]);
    expect(row('#opp-being-zone')).toEqual([['merfolk', ''], ['insect', 'RITUAL'], ['ignite', 'RITUAL']]);
  });

  it("a phone's board keeps its own labels, with the same data", () => {
    windowSize(PHONE);
    const { el } = open(at(BO, 'play1', 'none', ANN));
    expect(el.classList.contains('wide')).toBe(false);
    expect(words(el, '.center-turn-label')).toBe("[player] Bo's turn");
    expect(el.dataset).toMatchObject({ phase: 'play1', turn: 'them', priority: 'you' });
  });
});
