// @vitest-environment happy-dom
// The app's own page (main.ts): a game against Willow counts for the player's achievements, and the
// page tells what was unlocked. Without Firebase, as that game is. What counts in a game:
// test/match/observe.test.ts; an online match: match-feats.test.ts.
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import type { LocalBotController } from '../../src/match/LocalBotController';
import { achievementsOfPage } from '../../src/net/achievements';
import { BOT_USER } from '../../src/screens/GameScreen';
import { GATHER_MS } from '../../src/ui/AchievementNotice';

const game = vi.hoisted(() => ({ controller: null as unknown }));
vi.mock('../../src/screens/BotGameScreen', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/screens/BotGameScreen')>()),
  BotGameScreen: class {
    constructor(_user: unknown, _onNav: unknown, options: { controller: unknown }) { game.controller = options.controller; }
    getElement() { return document.createElement('div'); }
    destroy() {}
  },
}));

beforeAll(async () => {
  vi.useFakeTimers();
  document.body.innerHTML = '<div id="app"></div>';
  location.hash = '#/willow';
  await import('../../src/main');
});
afterAll(() => { vi.useRealTimers(); });

it('beating Willow unlocks the achievement, and the page says so', () => {
  const controller = game.controller as LocalBotController;
  expect(controller.kind).toBe('local');
  expect(achievementsOfPage().record.willow).toBe(0);
  expect(controller.actNow({ t: 'concede' }, BOT_USER.uid).ok).toBe(true);
  expect(achievementsOfPage().record).toMatchObject({ willow: 1, got: { willow: expect.any(Number) } });
  vi.advanceTimersByTime(GATHER_MS);
  expect(document.querySelector('#achievement-notice')!.textContent).toBe('Achievement unlockedWillow bows: Beat Willow.');
});
