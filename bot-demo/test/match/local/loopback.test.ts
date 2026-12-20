// @vitest-environment happy-dom
// Player 2's view: two screens, one per seat, over a loopback pair of online
// controllers that share one action log (a hot-seat stand-in for two devices).
// Each device applies the log itself; both screens stay in step, and each
// renders its own side: its own hand face up, the other's as card backs.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GameState } from '../../../src/types';
import { CARD_DEFS } from '../../../src/game/constants';
import { createInitialGameState, getPlayerState } from '../../../src/game/engine';
import { BotGameScreen } from '../../../src/screens/BotGameScreen';
import { LoopbackPair, SEED } from './fakes';

const A = 'alice';
const B = 'bob';
const NAMES: Record<string, string> = { [A]: 'Alice', [B]: 'Bob' };
const other = (uid: string) => (uid === A ? B : A);

let screens: Record<string, BotGameScreen> = {};
let els: Record<string, HTMLElement> = {};

function openPair(): LoopbackPair {
  const pair = new LoopbackPair(createInitialGameState('match1', A, B, 100, 100, { seed: SEED, now: Date.now() }));
  document.body.innerHTML = '';
  for (const uid of [A, B]) {
    screens[uid] = new BotGameScreen(() => {}, {
      controller: pair.controllers[uid], opponentName: NAMES[other(uid)],
    });
    els[uid] = screens[uid].getElement();
    document.body.appendChild(els[uid]);
  }
  return pair;
}

const q = (uid: string, sel: string) => els[uid].querySelector<HTMLElement>(sel);
const all = (uid: string, sel: string) => Array.from(els[uid].querySelectorAll<HTMLElement>(sel));
const settle = () => vi.advanceTimersByTimeAsync(0);
const handIds = (s: GameState, uid: string) => getPlayerState(s, uid).hand.map(c => c.id).sort();

beforeEach(() => {
  vi.useFakeTimers({ now: 1_700_000_000_000 });
  localStorage.clear();
});

afterEach(() => {
  for (const s of Object.values(screens)) s.destroy();
  screens = {};
  els = {};
  vi.useRealTimers();
});

describe('two seats over one action log', () => {
  it('both screens stay in step and each shows its own side, player 2 included', async () => {
    const pair = openPair();

    // Each player picks on their own screen.
    q(A, '.ancient-select-card[data-id="nest_of_swarm"]')!.click();
    await settle();
    expect(q(A, '.ancient-selection-subtitle')!.textContent).toBe('Waiting for Bob to choose…');
    expect(q(B, '.ancient-selection-subtitle')!.textContent).not.toContain('Waiting');
    q(B, '.ancient-select-card[data-id="misty_isle"]')!.click();
    await settle();
    for (const uid of [A, B]) expect(q(uid, '.ancient-selection-screen')).toBeNull();

    const turn = pair.state.currentTurn;
    const idle = other(turn);
    expect(q(turn, '.center-turn-label.turn-yours')).not.toBeNull();
    expect(q(idle, '.center-turn-label.turn-bot')!.textContent).toContain(NAMES[turn]);

    // Nothing moves by itself. The replenish and the draw step end by the turn player's
    // timeouts, which are claimed on the controller's side.
    await vi.advanceTimersByTimeAsync(2_600);
    expect(pair.log).toHaveLength(2);
    for (let i = 0; i < 2; i++) await pair.controllers[turn].act({ t: 'claimTimeout' });
    expect(pair.log.map(m => [m.by, m.action.t])).toEqual([
      [A, 'selectAncient'], [B, 'selectAncient'], [turn, 'claimTimeout'], [turn, 'claimTimeout'],
    ]);
    for (const uid of [A, B]) expect(q(uid, '.center-phase-text')!.textContent).toBe('PLAY 1');

    // The turn player plays a landscape from their hand.
    const land = all(turn, '#hand-cards .hand-card').find(el => CARD_DEFS[el.dataset.def ?? '']?.type === 'landscape');
    expect(land).toBeDefined();
    land!.click();
    await settle();
    expect(pair.log[pair.log.length - 1]).toMatchObject({ by: turn, action: { t: 'playCard', cardId: land!.dataset.id } });

    // Both devices derived the same state from the log.
    const sa = pair.controllers[A].state;
    const sb = pair.controllers[B].state;
    expect(sb).toEqual(sa);
    expect(sa).toEqual(pair.state);

    // Each screen: its own hand face up, the other's as backs; the board from its side.
    for (const uid of [A, B]) {
      expect(all(uid, '#hand-cards .hand-card').map(el => el.dataset.id!).sort()).toEqual(handIds(sa, uid));
      expect(all(uid, '.opp-hand-cards .card-back')).toHaveLength(getPlayerState(sa, other(uid)).hand.length);
      expect(q(uid, '.wp-label-opp')!.textContent).toBe(NAMES[other(uid)]);
    }
    expect(all(turn, '#my-landscapes .card').map(el => el.dataset.id)).toEqual([land!.dataset.id]);
    expect(all(idle, '#opp-landscapes .card').map(el => el.dataset.id)).toEqual([land!.dataset.id]);

    // The same game log on both screens, each in its own player's words.
    const log = (uid: string) => all(uid, '#game-log .game-log-entry').map(el => el.dataset.line);
    expect(log(B)).toEqual(log(A));
    expect(log(A).length).toBeGreaterThan(0);
    expect(all(turn, '.game-log-entry').at(-1)!.textContent).toBe('> You played a Landscape.');
    expect(all(idle, '.game-log-entry').at(-1)!.textContent).toBe(`> ${NAMES[turn]} played a Landscape.`);
  });
});
