// @vitest-environment happy-dom
// A phone's board (board/phoneBoard.ts), laid out as MTG Arena's phone app has its own: which button stands where, what
// the round one holds, the hand that a tap brings up, and that nothing is said twice. Ann's screen of a match against
// Bo. The phone is held upright, but where it says "sideways". Where each piece lies on the screen, and that no button
// lies on a card, is seen in the browser (test/e2e/mobile).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CardInstance, CombatStep, GamePhase, GameState } from '../../src/types';
import { createInitialGameState } from '../../src/game/engine';
import { applyAction } from '../../src/game/reducer';
import { LocalController } from '../../src/match/LocalController';
import { writeAutoPass } from '../../src/match/autoPassSetting';
import { GameScreen } from '../../src/screens/GameScreen';
import { seen } from '../ui/seen';
import { LONG_PRESS_MS } from '../../src/ui/CardActionSheet';
import { DESKTOP, FakeOnlineController, HUMAN, PHONE, SEED, T, WILLOW, genesis, mount, windowSize, withPlayer } from '../match/local/fakes';

/** The phone turned, as high as its browser leaves it. */
const SIDEWAYS = [844, 340] as const;
const ANN = 'uid-ann-7f3';
const BO = 'uid-bo-21c';

const card = (defId: string, id: number): CardInstance => ({ id: `c${id}`, defId, exhausted: false, counters: 0 });
const cards = (defIds: readonly string[], first: number) => defIds.map((defId, i) => card(defId, first + i));

/** A match in `phase` of `turn`'s turn: each has an Ignite and a landscape in the hand, a Merfolk and two landscapes in play. */
function at(turn: string, phase: GamePhase, combatStep: string = 'none', priority = turn): GameState {
  let s = createInitialGameState('match1', ANN, BO, { seed: SEED, now: Date.now() });
  for (const [by, defId] of [[ANN, 'nest_of_swarm'], [BO, 'misty_isle']] as const) {
    const r = applyAction(s, by, { t: 'selectAncient', defId }, { now: Date.now(), online: true });
    if (!r.ok) throw new Error(r.reason);
    s = r.state;
  }
  for (const [uid, n] of [[ANN, 9100], [BO, 9200]] as const) {
    s = withPlayer(s, uid, p => ({ ...p, hand: cards(['ignite', 'landscape'], n), battlefield: cards(['merfolk', 'landscape', 'landscape'], n + 50) }));
  }
  return { ...s, currentTurn: turn, phase, combatStep: combatStep as CombatStep, priorityPlayer: priority, stack: [], p1TurnCount: 1, p2TurnCount: 1 };
}
const having = (s: GameState, zone: 'battlefield' | 'ritualZone' | 'yard', defIds: readonly string[]): GameState =>
  withPlayer(s, ANN, p => ({ ...p, [zone]: cards(defIds, 9500) }));

let screen: GameScreen | null = null;
function open(state: GameState) {
  const ctl = new FakeOnlineController(state, ANN);
  screen = new GameScreen(() => {}, { controller: ctl, opponentName: 'Bo' });
  return { ctl, ...on(mount(screen.getElement())) };
}
function on(el: HTMLElement) {
  const q = (sel: string): HTMLElement => {
    const found = el.querySelector<HTMLElement>(sel);
    if (!found) throw new Error(`${sel} isn't there`);
    return found;
  };
  return {
    el, q,
    ids: (sel: string) => [...el.querySelectorAll<HTMLElement>(sel)].map(node => node.id),
    /** (The words about the hand are there only while it is up: the styles.) */
    says: (sel: string) => {
      const node = el.querySelector(sel)?.cloneNode(true) as HTMLElement | undefined;
      node?.querySelector('.hand-tip')?.remove();
      return node ? seen(node).replace(/\s+/g, ' ').trim() : null;
    },
    isUp: () => el.classList.contains('hand-up'),
    isOpen: () => q('.more').classList.contains('is-open'),
    click: (sel: string) => q(sel).click(),
    /**
     * A finger's tap: down, up, click, always on the same spot. `then`: how long until the next one; after a second it is
     * no double tap. (An iPhone's browser counts every tap as a first one: `detail` is 1.)
     */
    tap(sel: string, then = 1000): void {
      const target = q(sel);
      const init = { bubbles: true, cancelable: true, pointerId: 7, isPrimary: true, pointerType: 'touch', clientX: 40, clientY: 40, detail: 1 };
      for (const type of ['pointerdown', 'pointerup']) target.dispatchEvent(new PointerEvent(type, init));
      target.dispatchEvent(new MouseEvent('click', init));
      vi.advanceTimersByTime(then);
    },
    /** A finger down on a card for long enough to open its sheet, and up. */
    hold(sel: string): void {
      const init = { bubbles: true, cancelable: true, pointerId: 7, isPrimary: true, pointerType: 'touch', clientX: 40, clientY: 40 };
      q(sel).dispatchEvent(new PointerEvent('pointerdown', init));
      vi.advanceTimersByTime(LONG_PRESS_MS);
      const under = el.querySelector('#card-sheet') ?? q(sel);
      under.dispatchEvent(new PointerEvent('pointerup', init));
      under.dispatchEvent(new MouseEvent('click', { ...init, detail: 1 }));
      vi.advanceTimersByTime(1000);
    },
    /** A finger that comes down on `sel` and lifts `down` px lower (above, if it is less than nothing) and `right` px beside it. */
    draw(sel: string, down: number, right = 0): void {
      const at = (y: number, x: number) => [{ clientX: 100 + x, clientY: 300 + y }];
      const send = (type: string, touches: unknown, changedTouches: unknown) =>
        q(sel).dispatchEvent(Object.assign(new Event(type, { bubbles: true, cancelable: true }), { touches, changedTouches }));
      send('touchstart', at(0, 0), at(0, 0));
      send('touchend', [], at(down, right));
    },
    /** The open sheet: the card's name and what can be done with it; null: none. */
    sheet: () => {
      const box = el.querySelector('#card-sheet');
      return box && [box.querySelector('#card-sheet-title')!.textContent!.trim(), ...[...box.querySelectorAll<HTMLElement>('.card-sheet-item')].map(b => b.dataset.item)];
    },
    mouseOver: (sel: string) => q(sel).dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' })),
  };
}
const escape = () => document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));

beforeEach(() => {
  vi.useFakeTimers({ now: T });
  windowSize(PHONE);
  writeAutoPass({ on: false, explained: true }); // every window waits for Ann's press
});
afterEach(() => {
  screen?.destroy();
  screen = null;
  document.body.innerHTML = '';
  vi.useRealTimers();
});

describe('the buttons: the next step, the second choice, and the rare ones behind the round button', () => {
  const STATES: ReadonlyArray<readonly [string, GameState, string[], string[], string[]]> = [
    ['her play phase', at(ANN, 'play1'), ['btn-next-phase'], ['btn-end-turn'], ['btn-pass-priority', 'btn-rituals']],
    ['ten cards in her yard', having(at(ANN, 'play2'), 'yard', Array<string>(10).fill('landscape')), ['btn-next-phase'], ['btn-end-turn'], ['btn-pass-priority', 'btn-rituals', 'btn-last-breath']],
    ['two of one name in her ritual zone', having(at(ANN, 'play1'), 'ritualZone', ['wasp', 'wasp']), ['btn-next-phase'], ['btn-end-turn'], ['btn-pass-priority', 'btn-rituals', 'btn-ritual-draw']],
    ['her start of combat', at(ANN, 'combat', 'pre'), ['btn-next-phase'], [], []],
    ['her attackers', at(ANN, 'combat', 'attackers'), ['btn-done-attackers'], ['btn-attack-all'], []],
    ['her attackers, nobody to pick', having(at(ANN, 'combat', 'attackers'), 'battlefield', ['landscape']), ['btn-done-attackers'], [], []],
    ["her blocks in Bo's turn", at(BO, 'combat', 'blocks', ANN), ['btn-done-blocks'], [], []],
    ['her draw step', at(ANN, 'draw'), ['btn-pass-priority'], [], []],
    ['the attackers are chosen', at(ANN, 'combat', 'attacked'), ['btn-pass-priority'], [], []],
    ['before the damage', at(ANN, 'combat', 'pre-damage'), ['btn-pass-priority'], [], []],
    ['after the damage', at(ANN, 'combat', 'after'), ['btn-pass-priority'], [], []],
    ['her end step', at(ANN, 'end'), ['btn-pass-priority'], [], []],
    ["her answer in Bo's turn", at(BO, 'play2', 'none', ANN), ['btn-pass-priority'], [], []],
    ['the same, and a spell to study', having(at(BO, 'play2', 'none', ANN), 'yard', ['ignite']), ['btn-pass-priority'], [], ['btn-rituals']],
    ['Bo has priority', at(BO, 'play2'), [], [], []],
  ];

  it.each(STATES)('%s', (_when, state, next, second, rare) => {
    const { ids } = open(state);
    expect({ next: ids('.next-step button'), second: ids('.second-step button'), rare: ids('.more-list button') })
      .toEqual({ next, second, rare: [...rare, 'btn-discard-three', 'btn-open-log'] });
  });

  it('with auto-pass on, a window that goes by has no button for her', () => {
    writeAutoPass({ on: true, explained: true });
    const { ids, says } = open(at(ANN, 'draw'));
    expect([ids('.action-bar button'), says('.priority-theirs')]).toEqual([[], "[bolt] Bo's priority"]);
  });

  it('End Turn has a place that Pass Priority never has, so a second quick press on Pass Priority ends no turn', () => {
    for (const [when, state] of STATES) {
      const { ids } = open(state);
      expect(ids('.next-step button, .more-list button'), when).not.toContain('btn-end-turn');
      expect(ids('.second-step button'), when).not.toContain('btn-pass-priority');
      screen!.destroy();
    }
  });

  it('against Willow the phase stop is in the list too', () => {
    const ctl = new LocalController(genesis(), HUMAN, { now: () => T });
    ctl.actNow({ t: 'selectAncient', defId: 'nest_of_swarm' });
    ctl.actNow({ t: 'selectAncient', defId: 'misty_isle' }, WILLOW);
    screen = new GameScreen(() => {}, { controller: new LocalController({ ...ctl.state, currentTurn: HUMAN, priorityPlayer: HUMAN, phase: 'play1' }, HUMAN, { now: () => T }) });
    const { q, click, says } = on(mount(screen.getElement()));
    expect(says('.more-list #btn-stop-auto')).toBe('[pause] Set stop');
    click('#btn-more');
    click('#btn-stop-auto');
    expect(q('#breakpoint-picker-overlay')).toBeTruthy();
  });

  it('there is none once the game is over', () => {
    const { ids } = open({ ...at(ANN, 'play1'), winner: ANN, endReason: 'wp' });
    expect(ids('.side-col button')).toEqual([]);
  });
});

describe('the list behind the round button', () => {
  it('opens and closes with it', () => {
    const { q, click, isOpen } = open(at(ANN, 'play1'));
    const state = () => [isOpen(), q('#btn-more').getAttribute('aria-expanded')];
    expect(state()).toEqual([false, 'false']);
    click('#btn-more');
    expect(state()).toEqual([true, 'true']);
    click('#btn-more');
    expect(state()).toEqual([false, 'false']);
  });

  it('leaves the keyboard on the round button', () => {
    const { q, click } = open(at(ANN, 'play1'));
    for (let i = 0; i < 2; i++) {
      q('#btn-more').focus();
      click('#btn-more');
      expect(document.activeElement?.id).toBe('btn-more');
    }
  });

  it('one of its buttons does what it says, and the list is closed', () => {
    const { q, click, isOpen } = open(at(ANN, 'play1'));
    click('#btn-more');
    click('#btn-rituals');
    expect([isOpen(), q('#ritual-modal-overlay') !== null]).toEqual([false, true]);
  });

  it('a press beside it closes it and does nothing else; so does Escape', () => {
    const { ctl, click, tap, isOpen } = open(at(ANN, 'combat', 'attackers'));
    for (const shut of [() => click('.game-area-bg'), () => click('#my-being-zone .card'), () => tap('#my-being-zone .card'), escape]) {
      click('#btn-more');
      expect(isOpen()).toBe(true);
      shut();
      expect(isOpen()).toBe(false);
    }
    expect(ctl.acts).toEqual([]);
  });

  it('the round button glows while a ritual can be formed', () => {
    const glows = (state: GameState) => {
      const lit = open(state).q('#btn-more').matches('.pulse-anim');
      screen!.destroy();
      return lit;
    };
    expect([glows(at(BO, 'play1', 'none', ANN)), glows(having(at(ANN, 'play1'), 'battlefield', ['landscape', 'landscape', 'insect', 'insect']))]).toEqual([false, true]);
  });
});

describe('the hand, tucked in at the foot', () => {
  it("a finger's first tap brings it up, the second one plays the card, and the hand goes down again", () => {
    const { ctl, tap, isUp } = open(at(ANN, 'play1'));
    expect(isUp()).toBe(false);
    tap('#hand-cards [data-id="c9101"]');
    expect([isUp(), ctl.acts]).toEqual([true, []]);
    tap('#hand-cards [data-id="c9101"]');
    expect([isUp(), ctl.acts]).toEqual([false, [{ t: 'playCard', cardId: 'c9101' }]]);
  });

  it('a card that asks for its target puts it down as well', () => {
    const { el, tap, isUp } = open(at(ANN, 'play1'));
    tap('#hand-cards [data-id="c9100"]');
    tap('#hand-cards [data-id="c9100"]');
    expect([isUp(), el.querySelector('#target-overlay') !== null]).toEqual([false, true]);
  });

  it('a tap on the board tucks it in and does nothing else; so does Escape', () => {
    const { ctl, el, tap, isUp } = open(at(ANN, 'combat', 'attackers'));
    for (const away of [() => tap('.game-area-bg'), () => tap('#my-being-zone .card'), () => tap('#my-landscapes .card'), escape]) {
      tap('#hand-cards .card');
      expect(isUp()).toBe(true);
      away();
      expect(isUp()).toBe(false);
    }
    expect([ctl.acts, el.querySelector('#card-sheet')]).toEqual([[], null]);
    tap('#my-being-zone .card'); // and the next one is a tap again
    expect(ctl.acts).toEqual([{ t: 'declareAttackers', cardIds: ['c9150'], on: true }]);
  });

  it('a button counts at once, also while it is up', () => {
    const { ctl, tap, isUp } = open(at(ANN, 'play1'));
    tap('#hand-cards .card');
    tap('#btn-next-phase');
    expect([isUp(), ctl.acts]).toEqual([false, [{ t: 'advancePhase' }]]);
  });

  it('stays up while the board is drawn anew', () => {
    const { ctl, tap, isUp } = open(at(ANN, 'play1'));
    tap('#hand-cards .card');
    ctl.snapshot(withPlayer(ctl.state, BO, p => ({ ...p, willPower: 20 })));
    expect(isUp()).toBe(true);
  });

  it('goes down by itself with its last card, and with none it does not come up', () => {
    const one = withPlayer(at(ANN, 'play1'), ANN, p => ({ ...p, hand: p.hand.slice(1) }));
    const { ctl, tap, isUp } = open(one);
    tap('#hand-cards .card');
    expect(isUp()).toBe(true);
    ctl.snapshot(withPlayer(ctl.state, ANN, p => ({ ...p, hand: [] })));
    expect(isUp()).toBe(false);
    tap('#hand-area');
    expect(isUp()).toBe(false);
  });

  it('goes down once a card of it is added to a ritual: what comes next is on the board under it', () => {
    const { ctl, tap, hold, sheet, isUp } = open(having(at(ANN, 'play1'), 'ritualZone', ['landscape', 'landscape']));
    tap('#hand-cards .card');
    hold('#hand-cards [data-id="c9100"]');
    expect(sheet()).toContain('ritual-add');
    tap('#card-sheet [data-item="ritual-add"]');
    expect([ctl.acts, isUp()]).toEqual([[{ t: 'ritualAdd', cardId: 'c9100' }], false]);
  });

  it('says how it is used, for as long as it is up (the styles)', () => {
    expect(seen(open(at(ANN, 'play1')).q('.hand-tip'))).toBe('Tap a card to play, hold to read.');
  });

  it('a finger draws it up and down, from anywhere on it', () => {
    const { ctl, draw, isUp } = open(at(ANN, 'play1'));
    for (const [from, down, right, up] of [
      ['#hand-cards .card', -30, 0, false], // too short
      ['#hand-cards .card', -60, 90, false], // across it
      ['#my-being-zone .card', -80, 0, false], // not the hand
      ['#hand-cards .card', -60, 20, true],
      ['#hand-area', -60, 0, true],
      ['#hand-cards .card', 60, 0, false],
      ['#hand-area', 60, 0, false],
    ] as const) {
      draw(from, down, right);
      expect(isUp(), `${from} ${down} ${right}`).toBe(up);
    }
    expect(ctl.acts).toEqual([]);
  });

  it('a long hand scrolls down to its first row before it is drawn down', () => {
    const { q, draw, isUp } = open(at(ANN, 'play1'));
    draw('#hand-area', -60);
    q('#hand-area').scrollTop = 80;
    draw('#hand-cards .card', 60);
    expect(isUp()).toBe(true);
    q('#hand-area').scrollTop = 0;
    draw('#hand-cards .card', 60);
    expect(isUp()).toBe(false);
  });

  it('beside its cards a tap brings it up and tucks it in', () => {
    const { tap, isUp } = open(at(ANN, 'play1'));
    tap('#hand-area');
    expect(isUp()).toBe(true);
    tap('#hand-area');
    expect(isUp()).toBe(false);
  });

  it('comes up under the mouse, whose click plays at once', () => {
    const { ctl, click, mouseOver, isUp } = open(at(ANN, 'play1'));
    mouseOver('#hand-cards .card');
    expect(isUp()).toBe(true);
    mouseOver('#my-being-zone');
    expect(isUp()).toBe(false);
    click('#hand-cards [data-id="c9101"]');
    expect(ctl.acts).toEqual([{ t: 'playCard', cardId: 'c9101' }]);
  });
});

describe('the line between the sides', () => {
  it.each([
    ['replenish', 'none', 'REPLENISH'], ['play1', 'none', 'PLAY 1'], ['end', 'none', 'END'],
    ['combat', 'pre', '[attack]BEFORE ATTACKERS'], ['combat', 'attackers', '[attack]ATTACKERS'], ['combat', 'attacked', '[attack]AFTER ATTACKERS'],
    ['combat', 'blocks', '[attack]BLOCKERS'], ['combat', 'pre-damage', '[attack]BEFORE DAMAGE'], ['combat', 'after', '[attack]AFTER DAMAGE'],
    ['combat', 'none', '[attack]COMBAT'],
  ] as const)('names the phase, or the step of the fight: %s %s', (phase, step, expected) => {
    expect(open(at(BO, phase, step)).says('.center-phase-text')).toBe(expected);
  });

  it('says whose turn it is, whose priority and what to do, each once', () => {
    const count = (el: HTMLElement, what: RegExp) => seen(el).match(what)?.length ?? 0;
    const mine = open(at(ANN, 'play1'));
    expect([count(mine.el, /your turn/gi), count(mine.el, /priority/gi)]).toEqual([1, 2]); // the button in the list says Pass Priority
    expect([mine.says('.center-turn-label'), mine.says('.priority-mine'), mine.says('.what-now')]).toEqual(['Your turn', '[bolt] Your priority', 'Play cards, summon beings. Landscapes: 0 of 1 played']);
    screen!.destroy();
    // Bo's answer in her turn.
    const waits = open(at(ANN, 'play1', 'none', BO));
    expect([count(waits.el, /has priority|priority/gi), waits.says('.priority-theirs'), waits.says('.what-now')]).toEqual([1, "[bolt] Bo's priority", 'Bo may answer before the next step. Landscapes: 0 of 1 played']);
    screen!.destroy();
    const his = open(at(BO, 'play1'));
    expect([his.says('.center-turn-label'), his.says('.priority-theirs'), his.says('.what-now')]).toEqual(["[player] Bo's turn", "[bolt] Bo's priority", 'Bo plays cards.']);
  });

  it('is for a finger', () => {
    expect(open(at(ANN, 'combat', 'attackers')).says('.what-now')).toBe('Tap the beings that attack.');
    screen!.destroy();
    expect(open(at(BO, 'combat', 'blocks', ANN)).says('.what-now')).toBe('Tap your being, then the attacker it blocks.');
  });

  it('leaves the word to the stack while a card is on it, which has a place on the board and is no window', () => {
    const { el, ctl, says } = open(at(ANN, 'play1'));
    expect(ctl.arrive(ANN, { t: 'playCard', cardId: 'c9100', target: 'opponent' }).ok).toBe(true);
    const words = () => [says('.what-now'), says('.side-col .stack-popup [class^="priority-banner"]')];
    expect(words()).toEqual([null, '[bolt] Add a card, or pass.']);
    expect(ctl.arrive(ANN, { t: 'passPriority' }).ok).toBe(true);
    expect(words()).toEqual([null, '[bolt] You passed. They may still answer.']);
    expect(el.querySelectorAll('.stack-popup')).toHaveLength(1);
  });
});

describe('the cards', () => {
  it("the player's attackers keep their place in the row, and a being is dragged to the other side to attack", () => {
    const picked = withPlayer(having(at(ANN, 'combat', 'attackers'), 'battlefield', ['merfolk', 'insect']), ANN, p => ({ ...p, attackers: ['c9500'] }));
    const { el, ctl, tap } = open(picked);
    expect([...el.querySelectorAll<HTMLElement>('#my-being-zone > *')].map(c => `${c.dataset.def}${c.classList.contains('attacker') ? ' attacks' : ''}`)).toEqual(['merfolk attacks', 'insect']);
    tap('#my-being-zone [data-id="c9500"]');
    expect(ctl.acts).toEqual([{ t: 'declareAttackers', cardIds: ['c9500'], on: false }]);
    expect([el.querySelector('#attack-zone'), el.querySelector('.opponent-area')!.matches('[data-drop="attack"]')]).toEqual([null, true]);
    screen!.destroy();
    expect(open(at(ANN, 'play1')).el.querySelector('[data-drop="attack"]')).toBeNull();
  });

  it('many beings stand in rows, where a side is high enough for them', () => {
    const rows = (n: number) => {
      const { q } = open(having(at(ANN, 'play1'), 'battlefield', Array<string>(n).fill('insect')));
      const zone = q('#my-being-zone');
      screen!.destroy();
      return [zone.classList.contains('in-rows'), zone.style.getPropertyValue('--rows'), zone.style.getPropertyValue('--cols')];
    };
    expect([rows(5), rows(6), rows(14), rows(15)]).toEqual([[false, '1', '5'], [true, '2', '3'], [true, '2', '7'], [true, '3', '5']]);
  });

  it('how many landscapes still stand is said beside them, for they overlap', () => {
    const s = withPlayer(at(ANN, 'play1'), ANN, p => ({ ...p, battlefield: p.battlefield.map(c => (c.id === 'c9151' ? { ...c, exhausted: true } : c)) }));
    const { says } = open(s);
    expect([says('.player-area .lands-count'), says('.opponent-area .lands-count')]).toEqual(['[landscape]1/2', '[landscape]2/2']);
  });
});

describe("a finger's double tap", () => {
  const QUICK = 260;
  const blocks = () => withPlayer(having(at(BO, 'combat', 'blocks', ANN), 'battlefield', ['merfolk', 'insect']), BO, p => ({ ...p, attackers: ['c9250'] }));

  it('on the tucked hand only brings it up, whatever lies under the second tap', () => {
    for (const second of ['#hand-cards [data-id="c9101"]', '#hand-cards [data-id="c9100"]', '#hand-area']) {
      const { ctl, el, tap, isUp } = open(at(ANN, 'play1'));
      tap('#hand-cards [data-id="c9101"]', QUICK);
      tap(second, QUICK);
      expect([isUp(), ctl.acts, el.querySelector('.overlay')], second).toEqual([true, [], null]);
      screen!.destroy();
    }
  });

  it('on a spell asks for its target and takes none', () => {
    const { ctl, q, tap } = open(at(ANN, 'play1'));
    tap('#hand-cards .card');
    tap('#hand-cards [data-id="c9100"]', QUICK);
    tap('#target-overlay .btn-target', QUICK);
    tap('#btn-cancel-target', QUICK);
    expect([ctl.acts, q('#target-overlay') !== null]).toEqual([[], true]);
    vi.advanceTimersByTime(400);
    tap('#target-overlay .btn-target');
    expect(ctl.acts).toEqual([{ t: 'playCard', cardId: 'c9100', target: 'opponent' }]);
  });

  it('on a card in the last row of the hand plays it, and presses no button that was under it', () => {
    const { ctl, tap } = open(at(ANN, 'play1'));
    tap('#hand-cards .card');
    tap('#hand-cards [data-id="c9101"]', QUICK);
    tap('#btn-end-turn', QUICK);
    tap('#btn-next-phase', QUICK);
    expect(ctl.acts).toEqual([{ t: 'playCard', cardId: 'c9101' }]);
  });

  it('on a being picks it once: it attacks, or it is ready to block', () => {
    const mine = open(at(ANN, 'combat', 'attackers'));
    mine.tap('#my-being-zone .card', QUICK);
    mine.tap('#my-being-zone .card');
    expect(mine.ctl.acts).toEqual([{ t: 'declareAttackers', cardIds: ['c9150'], on: true }]);
    screen!.destroy();
    const his = open(blocks());
    his.tap('#my-being-zone .card', QUICK);
    his.tap('#my-being-zone .card');
    expect(his.q('#my-being-zone .card').classList.contains('selected')).toBe(true);
  });

  it("on the log's line opens the log, and beside a window closes the window: nothing else", () => {
    const { ctl, el, tap } = open(at(ANN, 'play1'));
    tap('.game-log', QUICK);
    tap('#log-overlay', 1000);
    expect(el.querySelector('#log-overlay')).not.toBeNull();
    tap('#log-overlay', QUICK); // beside it, where the log's line is
    tap('.game-log', 1000);
    expect([el.querySelector('#log-overlay'), ctl.acts]).toEqual([null, []]);
  });

  it('beside a window closes it, and opens no card of the stack that was under it', () => {
    const { ctl, el, tap, sheet } = open(at(BO, 'play1'));
    expect(ctl.arrive(BO, { t: 'playCard', cardId: 'c9200', target: 'opponent' }).ok).toBe(true);
    tap('#btn-opp-yard');
    tap('#graveyard-overlay', QUICK);
    tap('.stack-entry', 1000);
    expect([el.querySelector('#graveyard-overlay'), sheet()]).toEqual([null, null]);
    tap('.stack-entry');
    expect(sheet()).toEqual(['Ignite (opponent)']);
  });

  it('on Next Phase goes one phase on, though the button stands there again at once', async () => {
    const { ctl, tap } = open(having(at(ANN, 'play1'), 'battlefield', ['landscape'])); // nobody can attack
    tap('#btn-next-phase', 150);
    await vi.advanceTimersByTimeAsync(0); // her move counts
    expect(ctl.arrive(BO, { t: 'passPriority' }).ok).toBe(true);
    expect(ctl.state.phase).toBe('play2');
    tap('#btn-next-phase', QUICK);
    expect([ctl.acts, ctl.state.phase]).toEqual([[{ t: 'advancePhase' }], 'play2']);
    tap('#btn-next-phase'); // she presses it on and on
    expect(ctl.acts).toEqual([{ t: 'advancePhase' }, { t: 'advancePhase' }]);
  });

  it('on Pass Priority lets one card of the stack resolve, not two', async () => {
    const { ctl, tap, q } = open(withPlayer(at(ANN, 'play1'), ANN, p => ({ ...p, hand: cards(['ignite', 'ignite'], 9100) })));
    for (const cardId of ['c9100', 'c9101']) expect(ctl.arrive(ANN, { t: 'playCard', cardId, target: 'opponent' }).ok).toBe(true);
    tap('#btn-pass-priority', 150);
    await vi.advanceTimersByTimeAsync(0);
    expect(ctl.arrive(BO, { t: 'passPriority' }).ok).toBe(true);
    expect([ctl.state.stack.length, q('#btn-pass-priority') !== null]).toEqual([1, true]);
    tap('#btn-pass-priority');
    expect([ctl.state.stack.length, ctl.acts]).toEqual([1, [{ t: 'passPriority' }]]);
  });

  it('on the OK of a window to read closes that one, and not the next one unread', () => {
    const { ctl, tap, says } = open(at(BO, 'play1'));
    for (const [by, action] of [
      [BO, { t: 'useAncient' }],
      [BO, { t: 'playCard', cardId: 'c9200', target: 'opponent' }],
      [BO, { t: 'passPriority' }],
      [ANN, { t: 'playCard', cardId: 'c9100', target: 'opponent' }],
      ...[ANN, BO, BO, ANN].map(uid => [uid, { t: 'passPriority' }] as const),
    ] as const) expect(ctl.arrive(by, action).ok, `${by} ${action.t}`).toBe(true);
    expect(ctl.state.stack).toEqual([]);
    const first = says('.dialog-title');
    tap('#btn-told-ok', QUICK);
    const second = says('.dialog-title');
    tap('#btn-told-ok');
    expect([first !== second, says('.dialog-title')]).toEqual([true, second]);
    tap('#btn-told-ok');
    expect(says('.dialog-title')).toBeNull();
  });

  it('on one button counts twice, as with the mouse', () => {
    const { ctl, tap } = open(at(ANN, 'combat', 'attackers'));
    tap('#btn-attack-all', QUICK);
    tap('#btn-attack-all', QUICK);
    expect(ctl.acts.length).toBeGreaterThan(0);
    const { isOpen, tap: again } = open(at(ANN, 'play1'));
    again('#btn-more', QUICK);
    again('#btn-more', QUICK);
    expect(isOpen()).toBe(false);
  });

  it("on the wide board too, where the buttons stand in the hand's row", () => {
    windowSize(DESKTOP);
    const { q, tap } = open(at(ANN, 'play1'));
    expect(q('#btn-log').closest('#hand-area')).not.toBeNull();
    tap('#btn-log', QUICK);
    tap('#btn-log', QUICK);
    expect(q('#btn-log').getAttribute('aria-expanded')).toBe('false');
  });

  it('on a box to tick, and the press of the box that some browsers count besides the one on its words', () => {
    const { q, tap } = open(withPlayer(at(ANN, 'play1'), ANN, p => ({ ...p, hand: cards(['landscape', 'ignite', 'grow', 'wasp'], 9100) })));
    tap('#btn-more');
    tap('#btn-discard-three');
    const ticked = () => q('.dialog-box').querySelector('input')!.checked;
    tap('.dialog-box', QUICK);
    expect(ticked()).toBe(true);
    tap('.dialog-box', 0);
    expect(ticked()).toBe(false);
    tap('.dialog-box input');
    expect(ticked()).toBe(true);
  });
});

describe('a card that a tap does nothing else with opens large, with its text', () => {
  it("the beings of both sides outside a fight, and the other player's landscapes", () => {
    const { ctl, tap, sheet } = open(at(ANN, 'play1'));
    for (const [sel, expected] of [
      ['#my-being-zone .card', ['Merfolk', 'ritual-add', 'details']],
      ['#opp-being-zone .card', ['Merfolk (opponent)']],
      ['#opp-landscapes .card', ['Landscape (opponent)']],
      ['.opponent-area .ancient-col .card', ['Misty Isle (opponent)']],
    ] as const) {
      tap(sel);
      expect(sheet(), sel).toEqual(expected);
      tap('#btn-sheet-close');
    }
    expect(ctl.acts).toEqual([]);
  });

  it('in the blocks step the attacker too, until a being is picked to block it', () => {
    const { ctl, tap, sheet } = open(withPlayer(at(BO, 'combat', 'blocks', ANN), BO, p => ({ ...p, attackers: ['c9250'] })));
    tap('#opp-being-zone .card');
    expect(sheet()).toEqual(['Merfolk (opponent)']);
    tap('#btn-sheet-close');
    tap('#my-being-zone .card');
    tap('#opp-being-zone .card');
    expect([sheet(), ctl.acts]).toEqual([null, [{ t: 'declareBlockers', pairs: [['c9150', 'c9250']] }]]);
  });

  it('a card on the stack, by a tap or a hold: it stays open when the card has resolved', () => {
    const { ctl, tap, hold, sheet, q } = open(at(BO, 'play1'));
    expect(ctl.arrive(BO, { t: 'playCard', cardId: 'c9200', target: 'opponent' }).ok).toBe(true);
    hold('.stack-entry');
    expect(sheet()).toEqual(['Ignite (opponent)']);
    tap('#btn-sheet-close');
    tap('.stack-entry');
    expect([sheet(), q('.card-sheet-line').textContent]).toEqual([['Ignite (opponent)'], 'Spell · 1 WP']);
    expect(ctl.arrive(BO, { t: 'passPriority' }).ok && ctl.arrive(ANN, { t: 'passPriority' }).ok).toBe(true);
    expect([ctl.state.stack, sheet()]).toEqual([[], ['Ignite (opponent)']]);
  });

  it('a being of hers on the stack: when it comes into play its text stays, and what can be done with it comes under it', () => {
    const { ctl, el, tap, sheet } = open(withPlayer(at(ANN, 'play1'), ANN, p => ({ ...p, hand: cards(['insect'], 9100) })));
    expect(ctl.arrive(ANN, { t: 'playCard', cardId: 'c9100' }).ok && ctl.arrive(ANN, { t: 'passPriority' }).ok).toBe(true);
    const text = () => el.querySelector('.card-sheet-desc')?.textContent;
    tap('.stack-entry');
    const read = text();
    expect([sheet(), Boolean(read)]).toEqual([['Insect'], true]);
    expect(ctl.arrive(BO, { t: 'passPriority' }).ok).toBe(true);
    expect([ctl.state.stack, sheet(), text()]).toEqual([[], ['Insect', 'ritual-add'], read]);
  });

  it("a card in the other player's yard by a tap, one in the player's own by a hold: a tap on that one is its button", () => {
    const s = withPlayer(having(at(ANN, 'play1'), 'yard', ['pondus']), BO, p => ({ ...p, yard: cards(['grow'], 9600) }));
    const { ctl, el, tap, hold, sheet, q } = open(s);
    tap('#btn-opp-yard');
    tap('.graveyard-grid .card');
    expect(sheet()).toEqual(['Grow (opponent)']);
    tap('#btn-sheet-close');
    expect(el.querySelector('#graveyard-overlay')).not.toBeNull();
    tap('#btn-close-yard');
    tap('#btn-my-yard');
    hold('.graveyard-grid .yard-press');
    expect(sheet()).toEqual(['Pondus']);
    tap('#btn-sheet-close');
    tap('.graveyard-grid .yard-press');
    expect([sheet(), seen(q('#yard-why')).length > 0, ctl.acts]).toEqual([null, true, []]);
  });

  it('one of the board closes when its card leaves it', () => {
    const { ctl, tap, sheet } = open(at(ANN, 'play1'));
    tap('#my-being-zone .card');
    ctl.snapshot(withPlayer(ctl.state, ANN, p => ({ ...p, battlefield: p.battlefield.slice(1), yard: p.battlefield.slice(0, 1) })));
    expect(sheet()).toBeNull();
  });
});

describe('sideways', () => {
  beforeEach(() => windowSize(SIDEWAYS));
  /** The buttons over the big one, and those in the list. */
  const places = (state: GameState) => {
    const { ids } = open(state);
    const found = [ids('.quick-steps button'), ids('.more-list button')];
    screen!.destroy();
    return found;
  };

  it('the hand lies there whole: one tap plays a card, and nothing brings it up', () => {
    const { ctl, draw, tap, mouseOver, isUp } = open(at(ANN, 'play1'));
    mouseOver('#hand-cards .card');
    draw('#hand-cards .card', -60);
    tap('#hand-area');
    expect([isUp(), ctl.acts]).toEqual([false, []]);
    tap('#hand-cards [data-id="c9101"]');
    expect([isUp(), ctl.acts]).toEqual([false, [{ t: 'playCard', cardId: 'c9101' }]]);
  });

  it('two quick taps on one spot of it play one card, and what the first one opens takes nothing', () => {
    const one = open(at(ANN, 'play1'));
    one.tap('#hand-cards [data-id="c9101"]', 260);
    one.tap('#hand-cards [data-id="c9100"]', 260);
    expect([one.ctl.acts, one.el.querySelector('#target-overlay')]).toEqual([[{ t: 'playCard', cardId: 'c9101' }], null]);
    screen!.destroy();
    const spell = open(at(ANN, 'play1'));
    spell.tap('#hand-cards [data-id="c9100"]', 260);
    spell.tap('#target-overlay .btn-target', 260);
    expect([spell.ctl.acts, spell.el.querySelector('#target-overlay') !== null]).toEqual([[], true]);
  });

  it('a held card opens its sheet, as on every board', () => {
    const { ctl, hold, sheet } = open(at(ANN, 'play1'));
    hold('#hand-cards [data-id="c9101"]');
    expect([sheet()?.[0], ctl.acts]).toEqual(['Landscape', []]);
  });

  it('the rituals stand over the buttons, each once; while a card is on the stack they are in the list', () => {
    expect(places(at(ANN, 'play1'))).toEqual([['btn-rituals'], ['btn-pass-priority', 'btn-discard-three', 'btn-open-log']]);
    expect(places(having(at(ANN, 'play2'), 'yard', Array<string>(10).fill('landscape')))).toEqual([['btn-rituals', 'btn-last-breath'], ['btn-pass-priority', 'btn-discard-three', 'btn-open-log']]);
    expect(places(at(ANN, 'combat', 'pre'))).toEqual([[], ['btn-discard-three', 'btn-open-log']]);
    const { ctl, ids } = open(having(at(ANN, 'play1'), 'yard', ['ignite']));
    expect(ctl.arrive(ANN, { t: 'playCard', cardId: 'c9100', target: 'opponent' }).ok).toBe(true);
    expect([ids('.quick-steps button'), ids('.more-list button')]).toEqual([[], ['btn-rituals', 'btn-discard-three', 'btn-open-log']]);
  });

  it('what the cards of the ritual zone make up, and Undo, stand there too, and not over the zone', () => {
    const { el, ids, click, ctl } = open(having(at(ANN, 'play1'), 'ritualZone', ['wasp', 'wasp']));
    const buttons = ['btn-zone-form', 'btn-zone-draw', 'btn-zone-undo'];
    expect([ids('.quick-steps button'), el.querySelector('.ritual-col button')]).toEqual([buttons, null]);
    expect(ids('.more-list button')).toContain('btn-rituals');
    click('#btn-zone-draw');
    expect(ctl.acts.map((a) => a.t)).toEqual(['ritualDraw']);
    screen!.destroy();
    windowSize(PHONE);
    const upright = open(having(at(ANN, 'play1'), 'ritualZone', ['wasp', 'wasp']));
    expect([upright.ids('.quick-steps button'), upright.ids('.ritual-col button')]).toEqual([[], buttons]);
  });

  it('while a card is on the stack they are in the list, so that it is in sight', () => {
    const { ids, ctl } = open(having(at(ANN, 'play1'), 'ritualZone', ['wasp', 'wasp']));
    expect(ctl.arrive(ANN, { t: 'playCard', cardId: 'c9100', target: 'opponent' }).ok).toBe(true);
    expect(ids('.quick-steps button')).toEqual([]);
    expect(ids('.more-list button').filter((id) => id.startsWith('btn-zone-'))).toContain('btn-zone-undo');
    expect(new Set(ids('button')).size).toBe(ids('button').length);
  });

  it('turned under an open sheet: the sheet stays, and the board is the other one as soon as it is closed', async () => {
    windowSize(PHONE);
    const { el, hold, tap, ids } = open(at(ANN, 'play1'));
    hold('#my-being-zone .card');
    windowSize(SIDEWAYS);
    expect([el.querySelector('#card-sheet') !== null, ids('.quick-steps button')]).toEqual([true, []]);
    tap('#btn-sheet-close');
    await vi.advanceTimersByTimeAsync(1);
    expect(ids('.quick-steps button')).toEqual(['btn-rituals']);
  });

  it('the line tells a finger how a card is played, in the place of what it says of the phase', () => {
    const says = () => {
      const { el } = open(at(ANN, 'play1'));
      const found = [seen(el.querySelector('.what-now')!).replace(/\s+/g, ' ').trim(), el.querySelector('.hand-tip')];
      screen!.destroy();
      return found;
    };
    expect(says()).toEqual(['Play cards, summon beings. Landscapes: 0 of 1 played', null]);
    const real = matchMedia;
    vi.stubGlobal('matchMedia', (query: string) => (query === '(pointer: coarse)' ? { matches: true, media: query, addEventListener() {}, removeEventListener() {} } : real.call(window, query)));
    try {
      expect(says()).toEqual(['Tap a card to play, hold to read. Landscapes: 0 of 1 played', null]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('turned in the middle of a game: the board of the other way at once, and a hand that was up is down', () => {
    windowSize(PHONE);
    const { el, tap, isUp, ids } = open(at(ANN, 'play1'));
    tap('#hand-cards .card');
    expect([isUp(), ids('.quick-steps button')]).toEqual([true, []]);
    windowSize(SIDEWAYS);
    expect([isUp(), ids('.quick-steps button')]).toEqual([false, ['btn-rituals']]);
    windowSize(PHONE);
    expect([isUp(), ids('.quick-steps button'), el.querySelectorAll('#btn-rituals').length]).toEqual([false, [], 1]);
  });
});

it('a tap on a being that blocks takes its block back, a click of the mouse too, and it is ready for another attacker', () => {
  const s = withPlayer(withPlayer(at(BO, 'combat', 'blocks', ANN), BO, p => ({ ...p, attackers: ['c9250'] })), ANN, p => ({ ...p, blockers: { c9150: 'c9250' } }));
  const { ctl, tap, says, q } = open(s);
  expect(says('.what-now')).toBe('Block more, or tap a blocker to take it back.');
  tap('#my-being-zone .card');
  expect([ctl.acts, q('#my-being-zone .card').classList.contains('selected')]).toEqual([[{ t: 'withdrawBlockers', cardIds: ['c9150'] }], true]);
  expect(says('.what-now')).toBe('Tap your being, then the attacker it blocks.');
  screen!.destroy();
  // The line says "tap" to a mouse on this board, so its click does the same. (On the others the right click does it.)
  const mouse = open(s);
  mouse.click('#my-being-zone .card');
  expect([mouse.ctl.acts, mouse.q('#my-being-zone .card').classList.contains('selected')]).toEqual([[{ t: 'withdrawBlockers', cardIds: ['c9150'] }], true]);
});

it('with the hand up the line says how a card is played only while one can be', () => {
  const tip = (state: GameState) => open(state).el.querySelector('.hand-tip') !== null;
  expect([tip(at(ANN, 'play1')), tip(at(BO, 'play2', 'none', ANN))]).toEqual([true, true]);
  expect([tip(at(BO, 'combat', 'blocks', ANN)), tip(at(BO, 'play2')), tip(withPlayer(at(ANN, 'play1'), ANN, p => ({ ...p, hand: [] })))]).toEqual([false, false, false]);
});

describe('a window that the player has opened', () => {
  const OWN: ReadonlyArray<readonly [string, string[], string, string]> = [
    ['the log', ['#btn-more', '#btn-open-log'], '#log-overlay', 'btn-more'],
    ['the rituals', ['#btn-more', '#btn-rituals'], '#ritual-modal-overlay', 'btn-more'],
    ['the settings', ['#btn-settings'], '#settings-overlay', 'btn-settings'],
    ["Bo's yard", ['#btn-opp-yard'], '#graveyard-overlay', 'btn-opp-yard'],
    ['her own yard', ['#btn-my-yard'], '#graveyard-overlay', 'btn-my-yard'],
  ];
  const start = () => withPlayer(having(at(ANN, 'play1'), 'yard', ['landscape']), BO, p => ({ ...p, yard: cards(['ignite'], 9700) }));

  it.each(OWN)('%s: from the keyboard it takes the keyboard, keeps it while the game goes on, and Escape gives it back to the button', (_which, way, overlay, opener) => {
    const { el, q, ctl } = open(start());
    for (const sel of way) {
      q(sel).focus();
      q(sel).click(); // a key's click: its detail is 0
    }
    expect(q(overlay).contains(document.activeElement)).toBe(true);
    ctl.snapshot(withPlayer(ctl.state, BO, p => ({ ...p, willPower: p.willPower - 1 })));
    expect(q(overlay).contains(document.activeElement)).toBe(true);
    escape();
    expect([el.querySelector(overlay), document.activeElement?.id]).toEqual([null, opener]);
  });

  it.each(OWN)('%s: from a finger Escape closes it, and the space bar is the board\'s again', (_which, way, overlay) => {
    const { el, tap } = open(start());
    for (const sel of way) tap(sel);
    expect(el.querySelector(overlay)).not.toBeNull();
    escape();
    expect([el.querySelector(overlay), document.activeElement]).toEqual([null, document.body]);
  });

  it('stays at what is read there, behind the sheet of a card and while the game goes on; another one opens at its top', () => {
    const { ctl, q, tap, sheet } = open(withPlayer(start(), BO, p => ({ ...p, yard: cards(Array<string>(20).fill('ignite'), 9700) })));
    const at = () => q('.dialog-body').scrollTop;
    tap('#btn-opp-yard');
    q('.dialog-body').scrollTop = 120;
    tap('.graveyard-grid .card');
    expect([sheet(), at()]).toEqual([['Ignite (opponent)'], 120]);
    tap('#btn-sheet-close');
    ctl.snapshot(withPlayer(ctl.state, BO, p => ({ ...p, willPower: p.willPower - 1 })));
    expect(at()).toBe(120);
    tap('#btn-close-yard');
    tap('#btn-settings');
    expect(at()).toBe(0);
  });
});

it("a deck's tip goes after two seconds, and leaves the window that was opened since", () => {
  const { el, tap } = open(at(ANN, 'play1'));
  tap('#my-deck', 400);
  tap('#hand-cards .card', 400);
  tap('#hand-cards [data-id="c9100"]', 1100);
  expect([el.querySelector('.pile.is-told')?.id, el.querySelector('#target-overlay') !== null]).toEqual(['my-deck', true]);
  vi.advanceTimersByTime(100);
  expect([el.querySelector('.pile.is-told'), el.querySelector('#target-overlay') !== null]).toEqual([null, true]);
});

it('a landscape in the ritual zone: the rituals that it has begun, and how far each has come', () => {
  expect(open(having(at(ANN, 'play1'), 'ritualZone', ['landscape'])).says('.what-now'))
    .toBe('[ritual]3 rituals begun: Ignite Surge 1/4, Primal Ignite 1/5, Two for a Card 1/2.');
});

it('the log opens in a window, from the list and with a tap on its line, and closes again', () => {
  const s = at(ANN, 'play1');
  const { el, tap, q } = open({ ...s, log: Array.from({ length: 40 }, (_, i) => `line ${i}`) });
  const lines = () => [...el.querySelectorAll('#log-overlay .game-log-entry')].map(line => line.textContent);
  for (const way of [['#btn-more', '#btn-open-log'], ['.log-bar']]) {
    for (const sel of way) tap(sel);
    expect([lines().length, lines().at(-1), q('#game-log').children.length]).toEqual([30, '> line 39', 6]);
    tap('#btn-close-log');
    expect(el.querySelector('#log-overlay')).toBeNull();
  }
});
