// @vitest-environment happy-dom
// The wide board's line between the two sides (board/wideBoard.ts whatNow): the phase, whose turn it is, and one
// sentence of what goes on or what the player can do now. Ann's screen of a match against Bo. Nothing on that
// board says it a second time; the styles and the browser tests read it from the screen's data attributes. The
// small board and a phone's say the same sentence, beside the step of the fight by its name.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CardInstance, CombatStep, DamageMode, GamePhase, GameState } from '../../src/types';
import type { GameAction } from '../../src/game/actions/types';
import { createInitialGameState } from '../../src/game/engine';
import { applyAction } from '../../src/game/reducer';
import { GameScreen } from '../../src/screens/GameScreen';
import { seen } from '../ui/seen';
import { DESKTOP, FakeOnlineController, HOSTILE, PHONE, SEED, T, TABLET, mount, windowSize, withPlayer } from '../match/local/fakes';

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
/** `state` with every being of its turn player attacking, and their damage counted as `mode` says. */
const attack = (state: GameState, mode: DamageMode = 'additive'): GameState =>
  ({ ...withPlayer(state, state.currentTurn, (p) => ({ ...p, attackers: p.battlefield.map((c) => c.id) })), damageMode: mode });
/** The attacker still has to choose how the damage counts. */
const choosing = (state: GameState): GameState => ({ ...attack(state), damageMode: undefined, pendingDamageChoice: true });

let screen: GameScreen | null = null;
function open(state: GameState, opponentName = 'Bo'): { el: HTMLElement; bo(action: GameAction): void; ann(action: GameAction): void } {
  screen?.destroy(); // a test that opens a second screen closes the first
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
  // The board stops wherever Ann has priority. With auto-pass on some of these windows go by (their own test).
  localStorage.setItem('scape.autopass.v1', '{"on":false,"explained":true}');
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
    [at(ANN, 'play1', 'none', BO), ['PLAY 1', 'Your turn', 'Bo may answer before the next step.']],
    [at(ANN, 'end', 'none', BO), ['END', 'Your turn', 'Bo may answer before your turn ends.']],
    [at(BO, 'play2'), ['PLAY 2', "Bo's turn", 'Bo plays cards.']],
    [at(BO, 'play2', 'none', ANN), ['PLAY 2', "Bo's turn", 'You can cast a spell now, or pass.']],
    [at(BO, 'draw', 'none', ANN), ['DRAW', "Bo's turn", 'You can cast a spell now, or pass.']],
    [at(ANN, 'combat', 'pre'), ['COMBAT', 'Your turn', 'Your beings can attack now.']],
    [at(ANN, 'combat', 'pre', BO), ['COMBAT', 'Your turn', 'Bo may answer before your attack.']],
    [having(at(ANN, 'combat', 'pre'), { battlefield: ['landscape'] }), ['COMBAT', 'Your turn', 'None of your beings can attack: pass to go on.']],
    [having(at(ANN, 'combat', 'pre', BO), {}), ['COMBAT', 'Your turn', 'Bo may answer before the next step.']],
    [at(BO, 'combat', 'pre', ANN), ['COMBAT', "Bo's turn", 'Bo goes into combat: answer now, or pass.']],
    [at(ANN, 'combat', 'attackers'), ['COMBAT', 'Your turn', 'Click the beings that attack.']],
    [at(BO, 'combat', 'attackers'), ['COMBAT', "Bo's turn", 'Bo picks the attackers.']],
    [attack(at(ANN, 'combat', 'attacked')), ['COMBAT', 'Your turn', 'The attackers are chosen: answer now, or pass.']],
    [attack(at(ANN, 'combat', 'attacked', BO)), ['COMBAT', 'Your turn', 'Bo may answer the attack.']],
    [attack(at(BO, 'combat', 'attacked', ANN)), ['COMBAT', "Bo's turn", 'The attackers are chosen: answer now, or pass.']],
    [attack(at(BO, 'combat', 'attacked')), ['COMBAT', "Bo's turn", 'Bo attacks.']],
    [at(ANN, 'combat', 'blocks', BO), ['COMBAT', 'Your turn', 'Bo picks the blockers.']],
    [at(BO, 'combat', 'blocks', ANN), ['COMBAT', "Bo's turn", 'Click your being, then the attacker it blocks.']],
    [choosing(at(ANN, 'combat', 'pre-damage')), ['COMBAT', 'Your turn', 'Choose how the damage counts.']],
    [choosing(at(BO, 'combat', 'pre-damage')), ['COMBAT', "Bo's turn", 'Bo chooses how the damage counts.']],
    [at(ANN, 'combat', 'pre-damage'), ['COMBAT', 'Your turn', 'Before the damage: answer now, or pass.']],
    [attack(at(ANN, 'combat', 'pre-damage')), ['COMBAT', 'Your turn', '2 damage is coming to Bo: answer now, or pass.']],
    [attack(at(ANN, 'combat', 'pre-damage', BO)), ['COMBAT', 'Your turn', '2 damage is coming to Bo. Bo may answer.']],
    [attack(at(BO, 'combat', 'pre-damage', ANN)), ['COMBAT', "Bo's turn", '2 damage is coming to you: answer now, or pass.']],
    [at(ANN, 'combat', 'after'), ['COMBAT', 'Your turn', 'The damage is dealt: answer now, or pass.']],
    [at(ANN, 'combat', 'after', BO), ['COMBAT', 'Your turn', 'The damage is dealt. Bo may answer.']],
  ] as Array<[GameState, string[]]>)('%#: what goes on, or what Ann can do', (state, expected) => {
    expect(line(open(state).el)).toEqual(expected);
  });

  it('before the damage: as much as the attacker has made of it', () => {
    const two = having(at(ANN, 'combat', 'pre-damage'), { battlefield: ['merfolk', 'pondus'] });
    expect(line(open(attack(two)).el)[2]).toBe('5 damage is coming to Bo: answer now, or pass.');
    expect(line(open(attack(two, 'multiplicative')).el)[2]).toBe('6 damage is coming to Bo: answer now, or pass.');
  });

  it('with cards on the stack: whose answer it waits for, and what a pass does', () => {
    const { el, ann, bo } = open(at(ANN, 'play1'));
    ann({ t: 'playCard', cardId: 'c9101', target: 'opponent' });
    expect(line(el)[2]).toBe('Your Ignite is on the stack. Add a card, or pass, and Bo may answer.');
    ann({ t: 'passPriority' });
    expect(line(el)[2]).toBe('You passed. If Bo passes too, the top card resolves.');
    bo({ t: 'playCard', cardId: 'c9201', target: 'opponent' });
    expect(line(el)[2]).toBe("Bo's Ignite is on the stack. You can answer when Bo passes.");
  });

  it('after the other player has passed, she can answer still, or a pass resolves the top card', () => {
    const { el, ann, bo } = open(at(BO, 'play1'));
    bo({ t: 'playCard', cardId: 'c9201', target: 'opponent' });
    bo({ t: 'passPriority' });
    expect(line(el)[2]).toBe("Answer Bo's Ignite with a spell, or pass too and it resolves.");
    ann({ t: 'passPriority' });
    expect(line(el)[2]).toBe('Bo plays cards.');

    // Over her own card it says that she may add one.
    const own = open(at(ANN, 'play1'));
    own.ann({ t: 'playCard', cardId: 'c9101', target: 'opponent' });
    own.ann({ t: 'passPriority' });
    expect(line(own.el)[2]).toBe('You passed. If Bo passes too, the top card resolves.');
    const theirs = open(at(BO, 'play1'));
    theirs.bo({ t: 'playCard', cardId: 'c9201', target: 'opponent' });
    theirs.bo({ t: 'passPriority' });
    theirs.ann({ t: 'playCard', cardId: 'c9101', target: 'opponent' });
    theirs.ann({ t: 'passPriority' });
    theirs.bo({ t: 'passPriority' });
    // Hers has resolved: his Ignite is on top again, with a round of passes of its own.
    expect(line(theirs.el)[2]).toBe("Bo's Ignite is on the stack. You can answer when Bo passes.");
  });

  it.each([
    ["in Ann's turn she has it first", ANN, 'c9201', "Answer Bo's Ignite, or pass."],
    ["in Bo's he has", BO, 'c9101', 'Bo may answer your Ignite.'],
  ] as const)('once the top card has resolved, the card under it has its own round of passes: %s', (_who, turn, under, expected) => {
    const { el, ann, bo } = open(at(turn, 'play1'));
    const [first, second, over] = turn === ANN ? [ann, bo, 'c9101'] as const : [bo, ann, 'c9201'] as const;
    const pass: GameAction = { t: 'passPriority' };
    // The turn player passes, the other one casts the lower card, and the turn player the one on it.
    first(pass);
    second({ t: 'playCard', cardId: under, target: 'opponent' });
    second(pass);
    first({ t: 'playCard', cardId: over, target: 'opponent' });
    first(pass);
    second(pass);
    expect(line(el)[2]).toBe(expected);
  });

  it.each([
    ["the end of Bo's play phase", at(BO, 'play2', 'none', ANN), 'Bo plays cards.'],
    ["Bo's draw step", at(BO, 'draw', 'none', ANN), 'Each player draws a card.'],
    ['her own draw step', at(ANN, 'draw'), 'Each player draws a card.'],
    ['her attackers, once they are chosen', attack(at(ANN, 'combat', 'attacked')), 'Bo may answer the attack.'],
    ['after the damage', at(ANN, 'combat', 'after'), 'The damage is dealt. Bo may answer.'],
  ])('with auto-pass on, a window that goes by is drawn as one that is not hers: %s', (_when, state, expected) => {
    localStorage.removeItem('scape.autopass.v1');
    const { el } = open(state);
    expect(line(el)[2]).toBe(expected);
    expect(el.dataset.priority).toBe('them');
    expect(el.querySelectorAll('.foot-right > button, .action-bar button')).toHaveLength(0);

    // After a deadline that she missed nothing passes for her: the window is hers.
    const { el: held } = open({ ...state, timeouts: { [ANN]: 1 } });
    expect(held.dataset.priority).toBe('you');
    expect(held.querySelector('.foot-right > #btn-pass-priority')).not.toBeNull();
  });

  it('cards in the ritual zone: the ritual mark, how many rituals they have begun, and each one\'s name, all of them', () => {
    const state = withPlayer(at(ANN, 'play1'), ANN, (p) => ({
      ...p, ritualZone: [{ id: 'c9190', defId: 'landscape', exhausted: false, counters: 0 }],
    }));
    const { el } = open(state);
    const tags = [...el.querySelectorAll('.center-phase-desc .forms-tag')].map((t) => t.textContent);
    expect(tags.length).toBeGreaterThan(0);
    // Read out, one sentence: the words between the tags are there, hidden.
    expect(line(el)[2]).toBe(`[ritual]${tags.length} ritual${tags.length === 1 ? '' : 's'} begun: ${tags.join(', ')}.`);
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
    ['her start of combat', at(ANN, 'combat', 'pre'), [], ['btn-next-phase [attack] Choose Attackers']],
    ['her start of combat, and a spell to study', having(at(ANN, 'combat', 'pre'), { yard: ['ignite'], battlefield: ['landscape', 'merfolk'] }), ['[ritual] Rituals'], ['btn-next-phase [attack] Choose Attackers']],
    ['the same, nobody to attack', having(at(ANN, 'combat', 'pre'), { yard: ['ignite'], battlefield: ['landscape'] }), ['[ritual] Rituals'], PASS],
    ['her attackers', at(ANN, 'combat', 'attackers'), [], ['btn-attack-all [attack] Attack with All (1)', 'btn-done-attackers [check] Done Attacking']],
    ['her attackers, and a spell that nobody studies while they are chosen', having(at(ANN, 'combat', 'attackers'), { yard: ['ignite'], battlefield: ['landscape'] }), [], ['btn-done-attackers [check] Done Attacking']],
    ['her attackers are chosen', attack(at(ANN, 'combat', 'attacked')), [], PASS],
    ['her blocks in Bo\'s turn', at(BO, 'combat', 'blocks', ANN), [], ['btn-done-blocks [block] Done Blocking']],
    ['her blocks, and a spell that nobody studies while they are chosen', having(at(BO, 'combat', 'blocks', ANN), { yard: ['ignite'], battlefield: ['landscape'] }), [], ['btn-done-blocks [block] Done Blocking']],
    ['before the damage', at(ANN, 'combat', 'pre-damage'), [], PASS],
    ['before the damage, and a spell to study', having(at(ANN, 'combat', 'pre-damage'), { yard: ['ignite'], battlefield: ['landscape'] }), ['[ritual] Rituals'], PASS],
    ['after the damage', at(ANN, 'combat', 'after'), [], PASS],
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

  it('her only being dies before it can attack: the button is a pass, which is all that is left, and leads out of the combat', async () => {
    const { el, ann, bo } = open(at(ANN, 'combat', 'pre'));
    const pass: GameAction = { t: 'passPriority' };
    expect(line(el)[2]).toBe('Your beings can attack now.');
    ann(pass);
    bo({ t: 'playCard', cardId: 'c9201', target: 'c9150' });
    bo(pass);
    ann(pass);
    expect(el.dataset).toMatchObject({ phase: 'combat', step: 'pre', priority: 'you' });
    expect([line(el)[2], words(el, '.foot-right > button')]).toEqual(['None of your beings can attack: pass to go on.', '[bolt] Pass Priority']);
    el.querySelector<HTMLElement>('#btn-pass-priority')!.click();
    await vi.advanceTimersByTimeAsync(0);
    bo(pass);
    expect(el.dataset).toMatchObject({ phase: 'play2', step: 'none' });

    // The boards that have it in their bar say which step it answers.
    for (const size of [TABLET, PHONE]) {
      windowSize(size);
      const bar = open(having(at(ANN, 'combat', 'pre'), {})).el;
      expect([words(bar, '#btn-pass-priority'), words(bar, '#btn-next-phase')]).toEqual(['[bolt] Pass Priority (before attackers)', undefined]);
    }
  });

  it.each([
    ['with a landscape in play', LANDS(1), 'Play cards, summon beings.'],
    ['without one, once they have had one', [], 'You have no landscape in play: you lose the game when your turn ends.'],
  ])('%s in her own turn', (_when, battlefield, expected) => {
    const state = withPlayer(having(at(ANN, 'play1'), { battlefield }), ANN, (p) => ({ ...p, hadLandscape: true }));
    expect(line(open(state).el)[2]).toBe(expected);
    for (const size of [PHONE, TABLET]) {
      windowSize(size);
      expect(words(open(state).el, '.center-phase-desc')).toBe(expected);
    }
  });

  it('whose turn and whose priority it is stands there once, and as data for the styles and the tests', () => {
    const { el } = open(at(ANN, 'play1'));
    expect(el.textContent!.match(/your turn/gi)).toHaveLength(1);
    expect(el.textContent).not.toMatch(/your priority/i);
    expect(el.dataset).toMatchObject({ phase: 'play1', step: 'none', turn: 'you', priority: 'you', hand: '1', theirHand: '1', lands: '0', maxLands: '1' });
  });

  it.each([['the wide board', DESKTOP], ['the small board', TABLET]])('a tablet, %s: to a finger it says "tap", and to block once only', (_board, size) => {
    windowSize(size);
    const real = matchMedia;
    vi.stubGlobal('matchMedia', (query: string) => (query === '(pointer: coarse)' ? { matches: true, media: query, addEventListener() {}, removeEventListener() {} } : real.call(window, query)));
    try {
      expect(line(open(at(ANN, 'combat', 'attackers')).el)[2]).toBe('Tap the beings that attack.');
      const { el } = open(at(BO, 'combat', 'blocks', ANN));
      expect(line(el)[2]).toBe('Tap your being, then the attacker it blocks.');
      expect(el.textContent!.match(/\battacker\b/gi)).toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("the small board: the player's WP stands at the start of the row of buttons, under the field that scrolls, and stays there without them", () => {
    windowSize(TABLET);
    const foot = (state: GameState) => [...open(state).el.querySelector('.game-area + .foot-row')!.children].map((c) => c.className);
    expect(foot(at(ANN, 'play1'))).toEqual(['my-wp-circle', 'action-bar']);
    expect(foot(at(BO, 'play1'))).toEqual(['my-wp-circle']);
  });

  it('the small board says how the Ancient is used, and how many cards the ritual zone holds, never of how many', () => {
    windowSize(TABLET);
    const el = (zone: readonly string[]) => open(withPlayer(at(ANN, 'play1'), ANN, (p) => ({ ...p, ritualZone: zone.map((defId, i) => ({ id: `c96${i}`, defId, exhausted: false, counters: 0 })) }))).el;
    expect([[], ['landscape'], ['landscape', 'landscape', 'ignite', 'merfolk']].map((zone) => el(zone).querySelector('.ritual-count')!.textContent)).toEqual(['0 cards', '1 card', '4 cards']);
    expect(el([]).querySelector('.player-area .ancient-col .mouse-tip')!.textContent).toBe('(click: use it)');
  });

  it("the other player's name is text, whatever it holds", () => {
    const { el } = open(at(BO, 'play1'), HOSTILE);
    expect(el.querySelector('img[src="x"]')).toBeNull();
    expect(line(el)).toEqual(['PLAY 1', `${HOSTILE}'s turn`, `${HOSTILE} plays cards.`]);
  });

  it.each([['the wide board', DESKTOP], ['the small board', TABLET], ["a phone's board", PHONE]])("%s: the other player's ritual zone has no place of its own, so its cards stand in their rows with a mark", (_board, size) => {
    windowSize(size);
    const card = (defId: string, n: number): CardInstance => ({ id: `c${9600 + n}`, defId, exhausted: false, counters: 0 });
    const { el } = open(withPlayer(at(ANN, 'play1'), BO, (p) => ({
      ...p, battlefield: [card('landscape', 1), card('merfolk', 2)], ritualZone: [card('landscape', 3), card('insect', 4), card('ignite', 5)],
    })));
    const row = (sel: string) => [...el.querySelectorAll<HTMLElement>(`${sel} .card`)].map((c) => [c.dataset.def, c.querySelector('.stack-badge-small')?.textContent ?? '']);
    expect(row('#opp-landscapes')).toEqual([['landscape', ''], ['landscape', 'RITUAL']]);
    expect(row('#opp-being-zone')).toEqual([['merfolk', ''], ['insect', 'RITUAL'], ['ignite', 'RITUAL']]);
  });

  describe.each([['the small board', TABLET], ["a phone's board", PHONE]])('%s', (_board, size) => {
    beforeEach(() => windowSize(size));

    it('before the damage: how much is coming, and what the player can do', () => {
      const his = having(at(BO, 'combat', 'pre-damage', ANN), {});
      const three = withPlayer(his, BO, (p) => ({ ...p, battlefield: [1, 2, 3].map((n): CardInstance => ({ id: `c${9250 + n}`, defId: 'merfolk', exhausted: false, counters: 0 })) }));
      expect(words(open(attack(three)).el, '.center-phase-desc')).toBe('6 damage is coming to you: answer now, or pass.');
      expect(words(open(attack(three, 'multiplicative')).el, '.center-phase-desc')).toBe('8 damage is coming to you: answer now, or pass.');
      expect(words(open(attack(at(ANN, 'combat', 'pre-damage', BO))).el, '.center-phase-desc')).toBe('2 damage is coming to Bo. Bo may answer.');
    });

    it.each<[CombatStep, string]>([
      ['pre', 'BEFORE ATTACKERS'], ['attackers', 'ATTACKERS'], ['attacked', 'AFTER ATTACKERS'], ['blocks', 'BLOCKERS'], ['pre-damage', 'BEFORE DAMAGE'], ['after', 'AFTER DAMAGE'],
    ])('the step of the fight by its name: %s', (step, name) => {
      const { el } = open(attack(at(BO, 'combat', step, step === 'attackers' ? BO : ANN)));
      expect(words(el, '.center-phase-text')!.replace('[attack]', '')).toBe(name);
      expect(el.textContent).not.toMatch(/pre-damage|\bPRE\b|\[attacked\]|· attacked/i);
      if (size === TABLET) expect(words(el, '.combat-step')).toBe(`[${name}]`);
    });

    it('with cards on the stack its own box says what goes on, and the line does not say it again', () => {
      const { el, bo } = open(at(BO, 'play1'));
      bo({ t: 'playCard', cardId: 'c9201', target: 'opponent' });
      expect(words(el, '.stack-popup .priority-banner-theirs')).toBe('[bolt] You can answer when they pass.');
      expect(words(el, '.center-phase-desc')).toBeUndefined();
    });

    it("the other player's final blow is said once", () => {
      const s = withPlayer(at(BO, 'play1'), BO, (p) => ({ ...p, willPower: 0 }));
      const { el } = open({ ...s, finalBlow: { uid: BO, both: false } });
      expect([...el.querySelectorAll('[id="final-blow-info"]')].map((e) => e.textContent)).toEqual(['Bo is at 0 WP: final blow?']);
    });
  });

  it.each([['the small board', TABLET], ["a phone's board", PHONE]])("%s keeps its own labels, with the same data", (_board, size) => {
    windowSize(size);
    const { el } = open(at(BO, 'play1', 'none', ANN));
    expect(el.classList.contains('wide')).toBe(false);
    expect(words(el, '.center-turn-label')).toBe("[player] Bo's turn");
    expect(el.dataset).toMatchObject({ phase: 'play1', turn: 'them', priority: 'you' });
  });

  it.each([
    ['before attackers', at(BO, 'combat', 'pre', ANN)],
    ['after attackers', attack(at(BO, 'combat', 'attacked', ANN))],
    ['before damage', attack(at(BO, 'combat', 'pre-damage', ANN))],
    ['after damage', at(BO, 'combat', 'after', ANN)],
  ])("a phone's Pass Priority says which window of a fight it answers: %s", (when, state) => {
    windowSize(PHONE);
    expect(words(open(state).el, '#btn-pass-priority')).toBe(`[bolt] Pass Priority (${when})`);
  });
});
