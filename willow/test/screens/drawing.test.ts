// @vitest-environment happy-dom
// When the board is drawn: once something on it has changed. Until then it stays as it is, with the card under
// the pointer, the place in the log and a note. Ann's screen of a match against Bo, on every board.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CardInstance, GameState } from '../../src/types';
import { createInitialGameState } from '../../src/game/engine';
import { applyAction } from '../../src/game/reducer';
import { GameScreen } from '../../src/screens/GameScreen';
import { DESKTOP, FakeOnlineController, PHONE, SEED, T, TABLET, mount, windowSize, withPlayer } from '../match/local/fakes';

const ANN = 'uid-ann-7f3';
const BO = 'uid-bo-21c';

/** Ann's first main phase, with an Ignite in her hand. */
function annsTurn(): GameState {
  let s = createInitialGameState('match1', ANN, BO, { seed: SEED, now: Date.now() });
  for (const [by, defId] of [[ANN, 'nest_of_swarm'], [BO, 'misty_isle']] as const) {
    const r = applyAction(s, by, { t: 'selectAncient', defId }, { now: Date.now(), online: true });
    if (!r.ok) throw new Error(r.reason);
    s = r.state;
  }
  const ignite: CardInstance = { id: 'c9100', defId: 'ignite', exhausted: false, counters: 0 };
  s = withPlayer(s, ANN, p => ({ ...p, hand: [ignite] }));
  return { ...s, currentTurn: ANN, priorityPlayer: ANN, phase: 'play1', combatStep: 'none', stack: [], p1TurnCount: 1, p2TurnCount: 1 };
}

let screen: GameScreen | null = null;
function open() {
  const ctl = new FakeOnlineController(annsTurn(), ANN);
  screen = new GameScreen(() => {}, { controller: ctl, opponentName: 'Bo' });
  const el = mount(screen.getElement());
  return {
    ctl,
    q: (sel: string) => el.querySelector<HTMLElement>(sel),
    async click(sel: string): Promise<void> {
      el.querySelector<HTMLElement>(sel)!.click();
      await vi.advanceTimersByTimeAsync(0);
    },
    /** An update in which nothing has happened that the board shows. */
    nothingNew: () => ctl.snapshot({ ...ctl.state }),
    boHurt: () => ctl.snapshot(withPlayer(ctl.state, BO, p => ({ ...p, willPower: p.willPower - 1 }))),
  };
}

beforeEach(() => { vi.useFakeTimers({ now: T }); });
afterEach(() => {
  screen?.destroy();
  screen = null;
  vi.useRealTimers();
});

describe.each([['the wide board', DESKTOP], ['the small board', TABLET], ['a phone\'s board', PHONE]] as const)('%s', (_board, size) => {
  beforeEach(() => windowSize(size));

  it('stays as it is until it has something new to show', () => {
    const { q, nothingNew, boHurt } = open();
    const board = q('.game-area');
    nothingNew();
    expect(q('.game-area')).toBe(board);
    boHurt();
    expect(q('.game-area')).not.toBe(board);
    expect(q('.opp-wp-circle .wp-value')!.textContent).toBe('24');
  });

  it('a note about a refused move has its time meanwhile', async () => {
    const { ctl, q, click, nothingNew } = open();
    ctl.mode = { refuse: 'The server said no' };
    await click('#btn-next-phase');
    expect(q('#notice-toast')).not.toBeNull();
    nothingNew();
    expect(q('#notice-toast')).not.toBeNull();
    await vi.advanceTimersByTimeAsync(3200);
    expect(q('#notice-toast')).toBeNull();
  });

  it('a question that was answered with no can be asked again', async () => {
    const { q, click } = open();
    await click('#btn-settings');
    for (let i = 0; i < 2; i += 1) {
      await click('#btn-settings-concede');
      expect(q('#game-question')).not.toBeNull();
      await click('#btn-question-cancel');
      expect(q('#game-question')).toBeNull();
    }
  });

  it('a list of targets that was left can be opened again', async () => {
    const { q, click } = open();
    for (let i = 0; i < 2; i += 1) {
      await click('#hand-cards .card');
      expect([q('#target-overlay') !== null, q('#hand-cards .card')!.matches('.selected')]).toEqual([true, true]);
      await click('#btn-cancel-target');
      expect([q('#target-overlay') !== null, q('#hand-cards .card')!.matches('.selected')]).toEqual([false, false]);
    }
  });
});
