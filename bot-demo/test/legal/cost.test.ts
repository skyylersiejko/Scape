// What the answers cost. The target is 5 ms or less for a window (retention design §4.4),
// but a clock is no test on a busy machine, so this counts what takes the time: the
// actions tried on the reducer, 1 to 5 microseconds each.
import { expect, it, vi } from 'vitest';
import { enumerateActions, legalActions, responseReasons } from '../../src/game/legal';
import { getPending } from '../../src/game/pending';
import { P1 } from '../reducer/fixtures';
import { NOW, isWindow, playGame, size } from './games';
import { ONLINE, position, times } from './positions';

const tried = vi.hoisted(() => ({ actions: 0 }));
vi.mock('../../src/game/reducer', async original => {
  const real = await original<typeof import('../../src/game/reducer')>();
  const applyAction: typeof real.applyAction = (...args) => {
    tried.actions++;
    return real.applyAction(...args);
  };
  return { ...real, applyAction };
});

function trials(run: () => unknown): number {
  tried.actions = 0;
  run();
  return tried.actions;
}

it('fifty late-game windows: at most 400 tries each, and 150 in the middle', { timeout: 60_000 }, () => {
  // The fullest window from turn 12 on of each of fifty games.
  const windows = [];
  for (let seed = 1; windows.length < 50; seed++) {
    const late = playGame(seed, 'natural').filter(s => s.turnNumber >= 12 && isWindow(s));
    if (late.length > 0) windows.push(late.reduce((most, s) => (size(s) > size(most) ? s : most)));
  }
  const counts = windows.map(s => trials(() => responseReasons(s, getPending(s)!.actors[0], NOW))).sort((a, b) => a - b);
  expect(counts[49]).toBeLessThanOrEqual(400);
  expect(counts[25]).toBeLessThanOrEqual(150);
  expect(counts[0]).toBeGreaterThan(0);
});

it('a board far fuller than games get: at most 500 tries', () => {
  const s = position({
    at: 'pre-damage',
    me: { field: [...times(9, 'landscape'), ...times(6, 'wasp'), ...times(4, 'merfolk')], hand: [...times(5, 'spike'), ...times(5, 'cancel')], wp: 2, yard: times(4, 'insect') },
    opp: { field: [...times(9, 'landscape'), ...times(6, 'wasp'), ...times(6, 'pondus')], yard: [...times(5, 'ignite'), ...times(5, 'spike')], ancient: 'smoldering_volcano' },
    attackers: ['pondus', 'pondus#2', 'wasp'],
  }, P1);
  expect(trials(() => responseReasons(s, P1, ONLINE))).toBeLessThanOrEqual(500);
});

it('legalActions tries each shape once', () => {
  const s = position({ turn: 'me', me: { field: times(6, 'landscape'), hand: ['wasp', 'ignite', 'spike'], yard: ['grow', 'merfolk'] } }, P1);
  expect(trials(() => legalActions(s, P1, ONLINE))).toBe(enumerateActions(s, P1).length);
});
