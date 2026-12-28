// @vitest-environment happy-dom
// The app has restarted for a new version (net/version.ts): whoever was in the lobby is there again, everybody else
// begins with the start screen. What the note is and how long it counts: test/net/version.test.ts.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { UPDATE_LOBBY_KEY, UPDATE_LOBBY_MS } from '../../src/net/version';

/** The page as the app opens it. */
async function open(): Promise<void> {
  vi.resetModules();
  document.body.innerHTML = '<div id="app"></div>';
  location.hash = '';
  await import('../../src/main');
}
const shows = () => [location.hash, document.querySelector('#online-title')?.textContent ?? null, document.querySelector('#btn-play') !== null];

beforeEach(() => {
  vi.stubEnv('VITE_FB_MODE', ''); // the lobby is a message then, and nothing connects
  localStorage.clear();
});
afterEach(() => { vi.unstubAllEnvs(); });

it('from the lobby: the lobby again, and only that one time', async () => {
  localStorage.setItem(UPDATE_LOBBY_KEY, String(Date.now() - 20_000));
  await open();
  expect(shows()).toEqual(['#/lobby', 'Play Online', false]);
  await open();
  expect(shows()).toEqual(['', null, true]);
});

it('from anywhere else, or long ago: the start screen', async () => {
  await open();
  expect(shows()).toEqual(['', null, true]);
  localStorage.setItem(UPDATE_LOBBY_KEY, String(Date.now() - UPDATE_LOBBY_MS));
  await open();
  expect(shows()).toEqual(['', null, true]);
});
