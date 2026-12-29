// @vitest-environment happy-dom
// What lies in the player's ritual zone behind its cards (GameScreen.layInRitualZone), on every board: the match's chat
// writes there (ui/ChatSlate.ts). The board is drawn anew at every move; this stays, and the zone stays the ritual zone.
// Ann's screen of a match against Bo.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CardInstance, GameState } from '../../src/types';
import { createInitialGameState } from '../../src/game/engine';
import { applyAction } from '../../src/game/reducer';
import { LocalController } from '../../src/match/LocalController';
import { GameScreen } from '../../src/screens/GameScreen';
import { drag, moveOver, press, release } from '../ui/drag';
import { DESKTOP, FakeOnlineController, HUMAN, PHONE, SEED, T, TABLET, mount, windowSize, withPlayer } from '../match/local/fakes';

const ANN = 'uid-ann-7f3';
const BO = 'uid-bo-21c';
const card = (defId: string, id: number): CardInstance => ({ id: `c${id}`, defId, exhausted: false, counters: 0 });

/** Ann's first main phase, with a landscape in her hand and `ritual` in her ritual zone. */
function annsTurn(ritual: readonly string[] = [], me = ANN, other = BO): GameState {
  let s = createInitialGameState('match1', me, other, { seed: SEED, now: Date.now() });
  for (const [by, defId] of [[me, 'nest_of_swarm'], [other, 'misty_isle']] as const) {
    const r = applyAction(s, by, { t: 'selectAncient', defId }, { now: Date.now(), online: true });
    if (!r.ok) throw new Error(r.reason);
    s = r.state;
  }
  s = withPlayer(s, me, p => ({ ...p, hand: [card('landscape', 9100)], ritualZone: ritual.map((defId, i) => card(defId, 9500 + i)) }));
  return { ...s, currentTurn: me, priorityPlayer: me, phase: 'play1', combatStep: 'none', stack: [], p1TurnCount: 1, p2TurnCount: 1 };
}

let screen: GameScreen | null = null;
function open(state = annsTurn()) {
  const ctl = new FakeOnlineController(state, ANN);
  screen = new GameScreen(() => {}, { controller: ctl, opponentName: 'Bo' });
  const el = mount(screen.getElement());
  const slate = Object.assign(document.createElement('div'), { id: 'slate' });
  const moved = vi.fn();
  return {
    ctl, el, slate, moved, board: screen,
    q: (sel: string) => el.querySelector<HTMLElement>(sel)!,
    /** A move after which the board is drawn anew. */
    boHurt: () => ctl.snapshot(withPlayer(ctl.state, BO, p => ({ ...p, willPower: p.willPower - 1 }))),
  };
}

beforeEach(() => { vi.useFakeTimers({ now: T }); });
afterEach(() => {
  screen?.destroy();
  screen = null;
  document.body.replaceChildren();
  vi.useRealTimers();
});

describe.each([['the wide board', DESKTOP], ['the small board', TABLET], ['a phone\'s board', PHONE]] as const)('%s', (_board, size) => {
  beforeEach(() => windowSize(size));

  it('lies there through every drawing, the same element, and is told each time that the zone may have moved', () => {
    const { board, slate, moved, q, boHurt } = open(annsTurn(['landscape']));
    board.layInRitualZone(slate, moved);
    const zone = q('#ritual-zone');
    expect([slate.parentElement, moved.mock.calls.length > 0]).toEqual([zone, true]);
    moved.mockClear();
    boHurt();
    expect(q('#ritual-zone')).not.toBe(zone);
    expect([slate.parentElement, q('#ritual-zone').querySelectorAll('.card').length, moved.mock.calls.length]).toEqual([q('#ritual-zone'), 1, 1]);
  });

  it('comes into an empty zone too, and goes again', () => {
    const { board, slate, el, q } = open();
    const before = el.querySelector('.game-area')!.outerHTML;
    board.layInRitualZone(slate);
    expect([slate.parentElement, el.classList.contains('has-slate')]).toEqual([q('#ritual-zone'), true]);
    board.layInRitualZone(null);
    expect([slate.isConnected, el.classList.contains('has-slate'), el.querySelector('.game-area')!.outerHTML]).toEqual([false, false, before]);
  });

  it('a card let go on what lies there is put into the ritual zone', () => {
    const { board, ctl, slate, q } = open();
    board.layInRitualZone(slate);
    drag(q('#hand-cards .card'), slate);
    expect(ctl.acts).toEqual([{ t: 'ritualAdd', cardId: 'c9100' }]);
  });

  it('so is one let go on what hangs beside it, over the board and not on it, and nothing stays lit', () => {
    const { ctl, el, q } = open();
    const tab = document.createElement('button');
    tab.dataset.drop = 'ritual';
    el.after(tab);
    press(q('#hand-cards .card'));
    moveOver(tab);
    expect(tab.className).toBe('drag-over');
    release(tab);
    expect([ctl.acts, tab.className]).toEqual([[{ t: 'ritualAdd', cardId: 'c9100' }], '']);
  });

  it('a game against Willow has none of it', () => {
    screen = new GameScreen(() => {}, { controller: new LocalController(annsTurn(['landscape'], HUMAN), HUMAN, { now: () => Date.now() }) });
    const el = mount(screen.getElement());
    expect([el.classList.contains('has-slate'), el.querySelectorAll('.ritual-row').length, el.querySelector('#ritual-zone')!.children.length]).toEqual([false, 0, 1]);
  });
});
