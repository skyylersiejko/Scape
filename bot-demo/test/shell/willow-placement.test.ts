// @vitest-environment happy-dom
// The app's own page on #/willow/placement (N20.10, main.ts and parts/willow.ts): the placement game against Willow
// that the lobby noted on this device opens once, as a placement game, and how it ends is noted for the lobby; without
// one the route leads to the lobby. Without Firebase, as that game is (the lobby then says online play isn't here).
// The lobby's half: test/screens/lobby-placement.test.ts and test/net/willow-placement.test.ts.
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import type { LocalBotController } from '../../src/match/LocalBotController';
import { notePlacement, readPlacement } from '../../src/net/placementRecord';
import { browserStore } from '../../src/net/store';
import { BOT_USER, type GameScreenOptions } from '../../src/screens/GameScreen';

const game = vi.hoisted(() => ({
  built: [] as Array<{ readonly onNav: (nav: string) => void; readonly options: GameScreenOptions; destroyed: boolean }>,
}));
vi.mock('../../src/screens/GameScreen', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/screens/GameScreen')>()),
  GameScreen: class {
    private readonly entry: (typeof game.built)[number];
    constructor(onNav: (nav: string) => void, options: GameScreenOptions) {
      this.entry = { onNav, options, destroyed: false };
      game.built.push(this.entry);
    }
    getElement() { return document.createElement('div'); }
    destroy() { this.entry.destroyed = true; }
  },
}));

const AT = 1_766_000_000_000;
const store = () => browserStore();

function setHash(hash: string): void {
  location.hash = hash;
  window.dispatchEvent(new HashChangeEvent('hashchange'));
}

/** The lobby notes a game, and the page goes to its route. */
async function open(): Promise<(typeof game.built)[number]> {
  const before = game.built.length;
  notePlacement(store(), 'acct1', AT);
  setHash('#/willow/placement');
  await vi.waitFor(() => expect(game.built).toHaveLength(before + 1));
  return game.built.at(-1)!;
}

const controllerOf = (built: (typeof game.built)[number]) => built.options.controller as LocalBotController;

beforeAll(async () => {
  vi.stubEnv('VITE_FB_MODE', '');
  document.body.innerHTML = '<div id="app"></div>';
  await import('../../src/main');
});

afterAll(() => {
  setHash('#/');
  vi.unstubAllEnvs();
});

it('opens the noted game once, as a placement game; leaving before the end leads to the lobby and doesn\'t count', async () => {
  const played = await open();
  expect(played.options.placement).toBe(true);
  expect(readPlacement(store())).toMatchObject({ of: 'acct1', at: AT, start: expect.any(Number), end: null, how: null });
  played.onNav('lobby');
  expect(location.hash).toBe('#/lobby');
  expect(played.destroyed).toBe(true);
  expect(readPlacement(store())).toMatchObject({ end: expect.any(Number), how: 'left' });

  setHash('#/willow/placement'); // no second game on one ticket
  expect(location.hash).toBe('#/lobby');
  expect(game.built).toHaveLength(1);
});

it('a game won is noted as won, and the way back leaves it so', async () => {
  const played = await open();
  const controller = controllerOf(played);
  expect(controller.actNow({ t: 'concede' }, BOT_USER.uid).ok).toBe(true);
  expect(readPlacement(store())).toMatchObject({ how: 'won' });
  played.onNav('lobby');
  expect(readPlacement(store())).toMatchObject({ how: 'won' });
  expect(location.hash).toBe('#/lobby');
});

it('a game the player concedes is noted as conceded: it won\'t count', async () => {
  const played = await open();
  const controller = controllerOf(played);
  expect(controller.actNow({ t: 'concede' }, controller.viewerUid).ok).toBe(true);
  expect(readPlacement(store())).toMatchObject({ how: 'conceded' });
  played.onNav('lobby');
  expect(readPlacement(store())).toMatchObject({ how: 'conceded' });
});

it('a page that goes away before the end leaves the game', async () => {
  await open();
  window.dispatchEvent(new Event('pagehide'));
  expect(readPlacement(store())).toMatchObject({ how: 'left' });
});

it('without a noted game the route leads to the lobby', () => {
  localStorage.clear();
  setHash('#/');
  const before = game.built.length;
  setHash('#/willow/placement');
  expect(location.hash).toBe('#/lobby');
  expect(game.built).toHaveLength(before);
});
