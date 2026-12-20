// @vitest-environment happy-dom
// The app's own page, opened on a game against Willow (parts/willow.ts): it has the player's card back
// and counts for their achievements, and the page tells what was unlocked. Without Firebase, as that game
// is. What counts in a game: test/match/observe.test.ts; an online match: match-feats.test.ts.
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import type { LocalBotController } from '../../src/match/LocalBotController';
import { achievementsOfPage } from '../../src/net/achievements';
import { keepSkin } from '../../src/net/skins';
import { BOT_USER, type GameScreenOptions } from '../../src/screens/GameScreen';
import { GATHER_MS } from '../../src/ui/AchievementNotice';

const game = vi.hoisted(() => ({ options: {} as GameScreenOptions }));
vi.mock('../../src/screens/BotGameScreen', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/screens/BotGameScreen')>()),
  BotGameScreen: class {
    constructor(_onNav: unknown, options: GameScreenOptions) { game.options = options; }
    getElement() { return document.createElement('div'); }
    destroy() {}
  },
}));

beforeAll(async () => {
  vi.useFakeTimers();
  document.body.innerHTML = '<div id="app"></div>';
  location.hash = '#/willow';
  keepSkin({ of: null, skin: '13469' });
  await import('../../src/main');
  await vi.waitFor(() => expect(game.options.controller).toBeDefined());
});
afterAll(() => { vi.useRealTimers(); });

it('the player has their card back, and Willow the game\'s own', () => {
  expect(game.options.cardBacks).toEqual({ mine: '13469', theirs: null });
});

it('beating Willow unlocks the achievement, and the page says so', () => {
  const controller = game.options.controller as LocalBotController;
  expect(controller.kind).toBe('local');
  expect(achievementsOfPage().record.willow).toBe(0);
  expect(controller.actNow({ t: 'concede' }, BOT_USER.uid).ok).toBe(true);
  expect(achievementsOfPage().record).toMatchObject({ willow: 1, got: { willow: expect.any(Number) } });
  vi.advanceTimersByTime(GATHER_MS);
  expect(document.querySelector('#achievement-notice')!.textContent).toBe('Achievement unlockedWillow bows: Beat Willow.');
});
