// @vitest-environment happy-dom
// Willow's games and wins where the player sees them: a line on the start page and on the lobby's Willow
// card. They are counted in net/achievements.ts (achievements.test.ts).
import { afterEach, beforeEach, expect, it } from 'vitest';
import { achievementsOfPage } from '../../src/net/achievements';
import { LobbyScreen } from '../../src/screens/LobbyScreen';
import { StartScreen } from '../../src/screens/StartScreen';
import { FakeMatchmaker, fakeContext, fakeOnline } from './lobby-fakes';

const game = (r: 'won' | 'lost', at: number) => ({ r, t: 9, l: 300, at });

beforeEach(() => achievementsOfPage().clear());
afterEach(() => document.body.replaceChildren());

it('the start page: nothing before the first game, then the games and the wins', () => {
  const line = () => {
    const screen = new StartScreen({ onStart() {}, onPlayOnline() {} });
    screen.destroy();
    return screen.getElement().querySelector('#start-willow')?.textContent ?? null;
  };
  expect(line()).toBeNull();
  achievementsOfPage().playedWillow(game('won', 1));
  expect(line()).toBe('Against Willow: 1 game, 1 win');
  achievementsOfPage().playedWillow(game('lost', 2));
  expect(line()).toBe('Against Willow: 2 games, 1 win');
});

it("the lobby's Willow card, also when a game ends while it is open", () => {
  achievementsOfPage().playedWillow(game('lost', 1));
  const screen = new LobbyScreen(fakeContext().ctx, new FakeMatchmaker(), { subscribeOnline: fakeOnline().subscribe, matchMedia: () => null });
  document.body.append(screen.getElement());
  const record = () => document.querySelector<HTMLElement>('#lobby-willow #lobby-willow-record')!;
  expect([record().textContent, record().hidden]).toEqual(['You: 1 game, 0 wins', false]);
  achievementsOfPage().playedWillow(game('won', 2));
  expect(record().textContent).toBe('You: 2 games, 1 win');
  achievementsOfPage().clear();
  expect(record().hidden).toBe(true);
  screen.destroy();
});
