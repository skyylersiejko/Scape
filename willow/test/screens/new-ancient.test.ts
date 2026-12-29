// @vitest-environment happy-dom
// The new Ancient of a Grow, as both players see it (the owner, 29 Dec 2026: "grow didnt resolve when on top of the stack
// until the entire stack resolved"). It is chosen as soon as the Grow has resolved, in either player's turn. While cards
// wait on the stack the window names the one that comes next. Nobody has a Pass before the choice, the board says whom the
// game waits for, and a message with OK comes after the choice. The game itself is the reducer's: this is Ann's screen of a
// match against Bo, and at the end a game against Willow.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CardInstance, GameState } from '../../src/types';
import type { GameAction, Uid } from '../../src/game/actions/types';
import { createInitialGameState, getPlayerState } from '../../src/game/engine';
import { getPending } from '../../src/game/pending';
import { applyAction } from '../../src/game/reducer';
import { LocalController } from '../../src/match/LocalController';
import { GameScreen } from '../../src/screens/GameScreen';
import { seen } from '../ui/seen';
import { DESKTOP, FakeOnlineController, HUMAN, PASS_BUTTON, PHONE, SEED, T, TABLET, WILLOW, genesis, mount, windowSize, withPlayer } from '../match/local/fakes';

const ANN = 'uid-ann-7f3';
const BO = 'uid-bo-21c';
const PASS: GameAction = { t: 'passPriority' };
const CHOICE = '#ancient-choice-overlay';
/** So long the window takes no press after it has come. */
const LATE_PRESS_MS = 500;
const BOARDS = [['the wide board', DESKTOP], ['the small board', TABLET], ['a phone', PHONE]] as const;

/** `turn`'s first play phase: each has an Ignite and a Grow in hand (c9101, c9102 Ann's, c9201, c9202 Bo's), three landscapes, and landscapes to search for. */
function table(turn: Uid): GameState {
  let s = createInitialGameState('match1', ANN, BO, { seed: SEED, now: Date.now() });
  for (const [by, defId] of [[ANN, 'nest_of_swarm'], [BO, 'misty_isle']] as const) {
    const r = applyAction(s, by, { t: 'selectAncient', defId }, { now: Date.now(), online: true });
    if (!r.ok) throw new Error(r.reason);
    s = r.state;
  }
  for (const [uid, from] of [[ANN, 9100], [BO, 9200]] as const) {
    const cards = (defs: string[], at: number): CardInstance[] => defs.map((defId, i) => ({ id: `c${from + at + i}`, defId, exhausted: false, counters: 0 }));
    s = withPlayer(s, uid, p => ({
      ...p, hand: cards(['ignite', 'grow'], 1), battlefield: cards(['landscape', 'landscape', 'landscape', 'merfolk'], 10), deck: cards(['landscape', 'insect', 'landscape'], 30), hadLandscape: true,
    }));
  }
  return { ...s, currentTurn: turn, priorityPlayer: turn, phase: 'play1', combatStep: 'none', stack: [], turnNumber: 5, p1TurnCount: 3, p2TurnCount: 2 };
}

let screen: GameScreen | null = null;
/** Ann's screen. `make`: the moves of both, as they come from the database. */
function open(state: GameState) {
  const ctl = new FakeOnlineController(state, ANN);
  screen = new GameScreen(() => {}, { controller: ctl, opponentName: 'Bo' });
  const el = mount(screen.getElement());
  return {
    ctl, el,
    make(...moves: ReadonlyArray<readonly [Uid, GameAction]>) {
      for (const [by, action] of moves) {
        const r = ctl.arrive(by, action);
        if (!r.ok) throw new Error(`${by}'s ${action.t}: ${r.reason}`);
      }
    },
  };
}
const q = (el: HTMLElement, sel: string) => el.querySelector<HTMLElement>(sel);
const ignite = (uid: Uid): GameAction => ({ t: 'playCard', cardId: uid === ANN ? 'c9101' : 'c9201', target: 'opponent' });
const grow = (uid: Uid): GameAction => ({ t: 'playCard', cardId: uid === ANN ? 'c9102' : 'c9202' });
/** `turn`'s Ignite with a Grow of `who` over it, and then both pass: the Grow has resolved. */
const grown = (turn: Uid, who: Uid): Array<readonly [Uid, GameAction]> => {
  const rest = turn === ANN ? BO : ANN;
  return [[turn, ignite(turn)], ...(who === turn ? [] : [[turn, PASS] as const]), [who, grow(who)], [who, PASS], [who === turn ? rest : turn, PASS]];
};
/** What the board says goes on: the line between the two sides, or on a phone the one over the stack. */
const says = (el: HTMLElement) => seen(q(el, '.priority-banner-player') ?? q(el, '.priority-banner-theirs') ?? q(el, '.center-phase-desc')).trim();
async function click(el: HTMLElement, sel: string): Promise<void> {
  const target = q(el, sel);
  expect(target, sel).not.toBeNull();
  target!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1, clientX: 10, clientY: 10 }));
  await vi.advanceTimersByTimeAsync(0);
}

beforeEach(() => {
  vi.useFakeTimers({ now: T });
  localStorage.setItem('scape.autopass.v1', '{"on":false,"explained":true}');
});
afterEach(() => {
  screen?.destroy();
  screen = null;
  document.body.innerHTML = '';
  vi.useRealTimers();
});

describe.each(BOARDS)('the new Ancient of a Grow on %s', (_board, size) => {
  beforeEach(() => windowSize(size));

  it.each([['my', ANN], ["Bo's", BO]])('mine, in %s turn, with an Ignite under it: I choose at once, and then the game goes on', async (_whose, turn) => {
    const { ctl, el, make } = open(table(turn));
    make(...grown(turn, ANN));
    expect([ctl.state.stack.length, getPending(ctl.state)]).toEqual([1, { kind: 'newAncient', actors: [ANN] }]);
    expect(seen(q(el, CHOICE))).toContain(turn === ANN ? 'Next on the stack: your Ignite → Bo' : "Next on the stack: Bo's Ignite → You");
    expect(q(el, PASS_BUTTON)).toBeNull();
    expect(says(el)).toMatch(/Choose your new Ancient/);

    const misty = `${CHOICE} .btn-ancient-choice[data-defid="misty_isle"]`;
    await vi.advanceTimersByTimeAsync(LATE_PRESS_MS - 1);
    await click(el, misty); // it was meant for what lay there before
    expect([ctl.acts, q(el, CHOICE) !== null]).toEqual([[], true]);
    await vi.advanceTimersByTimeAsync(1);
    await click(el, misty);
    expect(ctl.acts).toEqual([{ t: 'reselectAncient', defId: 'misty_isle' }]);
    expect([getPlayerState(ctl.state, ANN).ancient!.defId, ctl.state.stack.length]).toEqual(['misty_isle', 1]);
    expect(q(el, CHOICE)).toBeNull();
    expect(q(el, PASS_BUTTON) !== null).toBe(turn === ANN);
  });

  it.each([['my', ANN], ["Bo's", BO]])("Bo's, in %s turn: the board says that Bo chooses, and there is nothing to press until they have", async (_whose, turn) => {
    const { ctl, el, make } = open(table(turn));
    make(...grown(turn, BO));
    expect(getPending(ctl.state)).toEqual({ kind: 'newAncient', actors: [BO] });
    expect([q(el, CHOICE), q(el, PASS_BUTTON)]).toEqual([null, null]);
    expect(says(el)).toMatch(/(Bo chooses|They choose) a new Ancient\.$/);
    make([BO, { t: 'reselectAncient', defId: 'nest_of_swarm' }]);
    expect(says(el)).not.toMatch(/new Ancient/);
    expect(q(el, PASS_BUTTON) !== null).toBe(turn === ANN);
  });

  it('what I have open to read while Bo thinks gives way to it: the clock runs', async () => {
    const { el, make } = open(table(BO));
    const windows = () => [...el.querySelectorAll('.overlay')].filter(o => o.matches('.is-aside') === false).map(({ id }) => id);
    const over = grown(BO, ANN);
    make(...over.slice(0, -1));
    await click(el, '#btn-settings');
    expect(windows()).toContain('settings-overlay');
    q(el, '#my-landscapes .card')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    expect(windows()).toContain('card-sheet');
    make(...over.slice(-1));
    expect(windows().filter(id => id !== 'stack-overlay')).toEqual(['ancient-choice-overlay']);
  });

  it('it lies over the target window of a ritual that my time ran out on, and that one is there again after it', async () => {
    const zone = ['landscape', 'landscape', 'ignite', 'merfolk'].map((defId, i): CardInstance => ({ id: `c${9120 + i}`, defId, exhausted: false, counters: 0 }));
    const { ctl, el, make } = open(withPlayer(table(ANN), ANN, p => ({ ...p, ritualZone: zone })));
    make([ANN, { t: 'playCard', cardId: 'c9102' }], [ANN, { t: 'ritualForm' }], [ANN, { t: 'claimTimeout' }], [BO, PASS]);
    expect(getPending(ctl.state)).toEqual({ kind: 'newAncient', actors: [ANN] });
    const top = () => [...el.querySelectorAll('.overlay:not(.is-aside)')].at(-1)?.id;
    expect(top()).toBe('ancient-choice-overlay');
    await vi.advanceTimersByTimeAsync(LATE_PRESS_MS);
    await click(el, `${CHOICE} .btn-ancient-choice[data-defid="misty_isle"]`);
    expect([getPlayerState(ctl.state, ANN).ancient!.defId, top()]).toEqual(['misty_isle', 'ritual-target-overlay']);
  });

  it('as the last card of the stack: no card is named, as for an exiled Cancel', () => {
    const { ctl, el, make } = open(table(BO));
    make([BO, PASS], [ANN, grow(ANN)], [ANN, PASS], [BO, PASS]);
    expect(ctl.state.stack).toEqual([]);
    expect(seen(q(el, CHOICE))).not.toContain('Next on the stack');
  });

  it('a card of mine clicked while Bo chooses stays in the hand, and a note says why', async () => {
    const { ctl, el, make } = open(table(ANN));
    make(...grown(ANN, BO));
    await click(el, '#hand-cards .hand-card[data-id="c9102"]');
    expect(ctl.acts).toEqual([]);
    expect(q(el, '#notice-toast')?.textContent?.trim()).toBe('Not yet: Bo chooses a new Ancient.');
  });
});

describe('the Ancient that a Grow is about to replace', () => {
  it.each([
    ['the wide board', DESKTOP, 'Use your Nest of Swarm now, or pass: your Grow brings a new Ancient.'],
    ['the small board', TABLET, 'Use your Ancient now, or pass.'],
    ['a phone', PHONE, 'Use your Ancient now, or pass.'],
  ] as const)('%s says that this is the last time to use it, until it is used', (_board, size, words) => {
    windowSize(size);
    const { el, make } = open(table(ANN));
    make([ANN, grow(ANN)]);
    expect(says(el)).toContain(words);
    make([ANN, { t: 'useAncient' }]);
    expect(says(el)).not.toMatch(/^.*Use your/);
  });

  it('not over a Grow of theirs: the two are an Ancient Stasis, and it stays', () => {
    windowSize(DESKTOP);
    const { el, make } = open(table(BO));
    make([BO, grow(BO)], [BO, PASS], [ANN, grow(ANN)]);
    expect(says(el)).toBe('Your Grow is on the stack. Add a card, or pass, and Bo may answer.');
  });
});

describe('with a message to read', () => {
  /** The titles of the windows over the board. */
  const windows = (el: HTMLElement) => [...el.querySelectorAll('.overlay .dialog-title')].map(title => seen(title).trim());

  it('the choice comes first and alone, since the clock runs for that, and no key reads the message under it; then the message is there', async () => {
    windowSize(DESKTOP);
    const { ctl, el, make } = open(withPlayer(table(BO), BO, p => ({ ...p, ancient: { ...p.ancient!, defId: 'nest_of_swarm' } })));
    make([BO, ignite(BO)], [BO, PASS], [ANN, grow(ANN)], [ANN, PASS], [BO, { t: 'useAncient' }]);
    expect(windows(el)).toEqual(['[ancient] Bo used an Ancient']);
    make([BO, PASS], [ANN, PASS]);
    expect(getPending(ctl.state)).toEqual({ kind: 'newAncient', actors: [ANN] });
    expect(windows(el)).toEqual(['[ancient] Choose a New Ancient']);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    expect(windows(el)).toEqual(['[ancient] Choose a New Ancient']);
    await vi.advanceTimersByTimeAsync(LATE_PRESS_MS);
    await click(el, `${CHOICE} .btn-ancient-choice[data-defid="misty_isle"]`);
    expect(windows(el)).toEqual(['[ancient] Bo used an Ancient']);
    await click(el, '#btn-told-ok');
    expect(windows(el)).toEqual([]);
  });

  it('what the stack did, where the Grow was its last card, comes after the choice as well, and stays for a moment even if a move follows at once', async () => {
    windowSize(DESKTOP);
    const { ctl, el, make } = open(table(ANN));
    make([ANN, grow(ANN)], [ANN, ignite(ANN)], [ANN, PASS], [BO, PASS], [ANN, PASS], [BO, PASS]);
    expect([ctl.state.stack, windows(el)]).toEqual([[], ['[ancient] Choose a New Ancient']]);
    await vi.advanceTimersByTimeAsync(5_000);
    await click(el, `${CHOICE} .btn-ancient-choice[data-defid="misty_isle"]`);
    expect(windows(el)).toEqual(['[stack] THE STACK RESOLVED']);
    await click(el, '#btn-next-phase');
    expect([ctl.acts.at(-1), windows(el)]).toEqual([{ t: 'advancePhase' }, ['[stack] THE STACK RESOLVED']]);
  });
});

describe('against Willow', () => {
  /** The player's Ignite and Willow's Grow, or the other way round, in the player's turn: both have passed, and the Grow has resolved. */
  function against(grower: Uid) {
    const start = new LocalController(genesis(), HUMAN, { now: () => Date.now() });
    start.actNow({ t: 'selectAncient', defId: 'nest_of_swarm' });
    start.actNow({ t: 'selectAncient', defId: 'misty_isle' }, WILLOW);
    let s: GameState = { ...start.state, currentTurn: HUMAN, priorityPlayer: HUMAN, phase: 'play1', combatStep: 'none', turnNumber: 5, p1TurnCount: 3, p2TurnCount: 2 };
    for (const [uid, from] of [[HUMAN, 9100], [WILLOW, 9200]] as const) {
      const cards = (defs: string[], at: number): CardInstance[] => defs.map((defId, i) => ({ id: `c${from + at + i}`, defId, exhausted: false, counters: 0 }));
      s = withPlayer(s, uid, p => ({ ...p, hand: cards(['ignite', 'grow'], 1), battlefield: cards(['landscape', 'landscape'], 10), deck: cards(['landscape', 'landscape'], 30), hadLandscape: true }));
    }
    const foe = grower === HUMAN ? WILLOW : HUMAN;
    const id = (uid: Uid, n: number): string => `c${(uid === HUMAN ? 9100 : 9200) + n}`;
    const moves: Array<readonly [Uid, GameAction]> = [
      ...(foe === HUMAN ? [] : [[HUMAN, PASS] as const]), [foe, { t: 'playCard', cardId: id(foe, 1), target: 'opponent' }], [foe, PASS],
      [grower, { t: 'playCard', cardId: id(grower, 2) }], [grower, PASS], [foe, PASS],
    ];
    for (const [by, action] of moves) {
      const r = applyAction(s, by, action, { now: T, online: false });
      if (!r.ok) throw new Error(`${by}'s ${action.t}: ${r.reason}`);
      s = r.state;
    }
    const ctl = new LocalController(s, HUMAN, { now: () => Date.now() });
    screen = new GameScreen(() => {}, { controller: ctl });
    return { ctl, el: mount(screen.getElement()) };
  }

  it('she chooses hers after a moment, and the board says so meanwhile', async () => {
    windowSize(DESKTOP);
    const { ctl, el } = against(WILLOW);
    expect([getPending(ctl.state), says(el), q(el, PASS_BUTTON)]).toEqual([{ kind: 'newAncient', actors: [WILLOW] }, 'Willow chooses a new Ancient.', null]);
    await vi.advanceTimersByTimeAsync(1_200);
    expect([getPlayerState(ctl.state, WILLOW).needsNewAncient, ctl.state.stack.length]).toEqual([false, 1]);
    expect(q(el, PASS_BUTTON)).not.toBeNull();
  });

  it('she waits for the player\'s, 30 s', async () => {
    windowSize(DESKTOP);
    const { ctl, el } = against(HUMAN);
    expect(q(el, CHOICE)).not.toBeNull();
    await vi.advanceTimersByTimeAsync(29_000);
    expect([getPending(ctl.state), ctl.state.stack.length]).toEqual([{ kind: 'newAncient', actors: [HUMAN] }, 1]);
    await click(el, `${CHOICE} .btn-ancient-choice[data-defid="misty_isle"]`);
    expect([getPlayerState(ctl.state, HUMAN).ancient!.defId, q(el, CHOICE)]).toEqual(['misty_isle', null]);
  });
});
