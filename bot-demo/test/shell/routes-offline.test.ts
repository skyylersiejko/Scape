// @vitest-environment happy-dom
// The on-demand routes (main.ts) in a build without online config, which is what players have
// today: they say that online play isn't available, like the lobby does, and fetch neither a
// screen nor the Firebase SDK. Hashes that are no route still lead to the start screen.
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

/** The modules that were fetched. */
const fetched = vi.hoisted(() => [] as string[]);
const { note } = vi.hoisted(() => ({
  note: (name: string) => () => {
    fetched.push(name);
    return {};
  },
}));
vi.mock('firebase/app', note('firebase/app'));
vi.mock('firebase/auth', note('firebase/auth'));
vi.mock('firebase/database', note('firebase/database'));
vi.mock('../../src/screens/AccountScreen', note('AccountScreen'));
vi.mock('../../src/screens/ProfileScreen', note('ProfileScreen'));
vi.mock('../../src/screens/LeaderboardScreen', note('LeaderboardScreen'));
vi.mock('../../src/screens/FriendsScreen', note('FriendsScreen'));
vi.mock('../../src/screens/AdminScreen', note('AdminScreen'));

const $ = (selector: string) => document.querySelector<HTMLElement>(selector);

function setHash(hash: string): void {
  location.hash = hash;
  window.dispatchEvent(new HashChangeEvent('hashchange'));
}

beforeAll(async () => {
  vi.stubEnv('VITE_FB_MODE', '');
  document.body.innerHTML = '<div id="app"></div>';
  await import('../../src/main');
  return () => {
    setHash('#/');
    vi.unstubAllEnvs();
  };
});

afterEach(() => {
  expect(fetched).toEqual([]);
});

it.each(['#/signin', '#/account', '#/profile', '#/profile/opp1', '#/leaderboard', '#/friends', '#/admin'])(
  '%s says online play is unavailable; Back leads to the start screen', async (hash) => {
    setHash(hash);
    expect($('#online-message')!.textContent).toBe("Online play isn't available in this build yet");
    await new Promise((resolve) => setTimeout(resolve, 0));
    $('#btn-online-back')!.click();
    expect(location.hash).toBe('#/');
    expect($('#btn-play')).not.toBeNull();
  });

it('#/willow/placement with no placement game noted leads to the lobby, which says online play is unavailable', () => {
  setHash('#/');
  setHash('#/willow/placement');
  expect(location.hash).toBe('#/lobby');
  expect($('#online-message')!.textContent).toBe("Online play isn't available in this build yet");
  expect(document.querySelector('.game-screen')).toBeNull();
});

it('#/admin does not say what it is for', () => {
  setHash('#/admin');
  expect($('#app')!.textContent).not.toMatch(/admin|staff|moderat/i);
});

describe('hashes that are no route', () => {
  it.each(['#/nope', '#/admin/reports', '#/profile/<img src=x onerror=alert(1)>', '#/account/x'])(
    '%s lands on the start screen', (hash) => {
      setHash('#/lobby');
      expect($('#btn-play')).toBeNull();
      setHash(hash);
      expect(location.hash).toBe('#/');
      expect($('#btn-play')).not.toBeNull();
      expect(document.querySelector('#app img[src="x"]')).toBeNull();
    });
});
