// @vitest-environment happy-dom
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// Counts imports of the SDK modules: none may happen in these flows.
const loads = vi.hoisted(() => ({ app: 0, auth: 0, database: 0 }));
vi.mock('firebase/app', () => { loads.app += 1; return {}; });
vi.mock('firebase/auth', () => { loads.auth += 1; return {}; });
vi.mock('firebase/database', () => { loads.database += 1; return {}; });

type Main = typeof import('../../src/main');
let main: Main;

const UNAVAILABLE = "Online play isn't available in this build yet";

function $(selector: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(selector);
}

function setHash(hash: string): void {
  location.hash = hash;
  window.dispatchEvent(new HashChangeEvent('hashchange'));
}

beforeAll(async () => {
  vi.stubEnv('VITE_FB_MODE', '');
  localStorage.setItem('willow_ai_model_v1', '{}');
  localStorage.setItem('scape.autopass.v1', '{}');
  document.body.innerHTML = '<div id="app"></div>';
  main = await import('../../src/main');
});

afterAll(() => {
  setHash('#/'); // tears down whatever is mounted
  vi.unstubAllEnvs();
});

describe('routes', () => {
  // The on-demand routes (#/account, #/profile[/uid], #/leaderboard, #/friends, #/admin): test/shell/routes.test.ts.
  it('parses the start, Willow, lobby and match routes, and nothing that only looks like them', () => {
    expect(main.parseRoute('')).toEqual({ name: 'start' });
    expect(main.parseRoute('#')).toEqual({ name: 'start' });
    expect(main.parseRoute('#/')).toEqual({ name: 'start' });
    expect(main.parseRoute('#/willow')).toEqual({ name: 'willow' });
    expect(main.parseRoute('#/willow/placement')).toEqual({ name: 'placement' });
    expect(main.parseRoute('#/willow/placement/x')).toBeNull();
    expect(main.parseRoute('#/lobby/')).toEqual({ name: 'lobby' });
    expect(main.parseRoute('#/match/-Nx_9abcdefghijklmno')).toEqual({ name: 'match', mid: '-Nx_9abcdefghijklmno' });
    expect(main.parseRoute('#/match/')).toBeNull();
    expect(main.parseRoute('#/match/abc')).toBeNull(); // match ids are 20-char push ids
    expect(main.parseRoute('#/match/-Nx_9abcdefghijklmn/x')).toBeNull();
    expect(main.parseRoute('#/match/<img src=x>aaaaaaaaaa')).toBeNull();
    expect(main.parseRoute(`#/match/${'a'.repeat(21)}`)).toBeNull();
    expect(main.parseRoute('#/nope')).toBeNull();
  });

  it('formats hashes that parse back', () => {
    for (const route of [{ name: 'start' }, { name: 'willow' }, { name: 'placement' }, { name: 'lobby' }, { name: 'match', mid: 'test-match-000000001' }] as const) {
      expect(main.parseRoute(main.routeHash(route))).toEqual(route);
    }
  });
  // The online count's format ("N online", "200+ online") is LobbyScreen's onlineCountText,
  // tested in test/screens/lobby.test.ts.
});

describe('app shell without emulator config', () => {
  it('boots to the start screen: the existing controls plus Play Online', () => {
    expect(location.hash).toBe('');
    expect($('#btn-play')?.textContent).toBe('Start');
    expect($('#btn-play-online')?.textContent).toBe('Play Online');
    expect($('#btn-play')?.nextElementSibling?.id).toBe('btn-play-online');
    expect($('img[alt="Scape"]')?.getAttribute('src')).toBe(`${import.meta.env.BASE_URL}cards/Scape_logo.png`);
  });

  it('takes what Willow had learned in earlier versions out of the browser\'s storage, and nothing else', () => {
    expect(Object.keys(localStorage)).toEqual(['scape.autopass.v1']);
  });

  it('Play Online says online play is unavailable and loads no Firebase code', async () => {
    $('#btn-play-online')!.click();
    expect(location.hash).toBe('#/lobby');
    expect($('#online-message')?.textContent).toBe(UNAVAILABLE);
    const fb = await import('../../src/net/firebase');
    expect(fb.isFirebaseLoaded()).toBe(false);
    expect(loads).toEqual({ app: 0, auth: 0, database: 0 });
  });

  it('Back returns to the start screen', () => {
    $('#btn-online-back')!.click();
    expect(location.hash).toBe('#/');
    expect($('#btn-play')).not.toBeNull();
  });

  it('match routes are unavailable too', () => {
    setHash('#/match/test-match-000000001');
    expect($('#online-message')?.textContent).toBe(UNAVAILABLE);
    setHash('#/');
    expect($('#btn-play')).not.toBeNull();
  });

  it('unknown hashes land on the start screen', () => {
    setHash('#/lobby');
    expect($('#online-message')).not.toBeNull();
    setHash('#/nope');
    expect(location.hash).toBe('#/');
    expect($('#btn-play')).not.toBeNull();
  });

  it('Start opens the Willow game, and leaving it destroys the game screen', async () => {
    const { GameScreen } = await import('../../src/screens/GameScreen');
    const destroy = vi.spyOn(GameScreen.prototype, 'destroy');
    $('#btn-play')!.click();
    expect(location.hash).toBe('#/willow');
    await vi.waitFor(() => expect($('.game-screen')).not.toBeNull());
    expect($('.ancient-select-card')).not.toBeNull();
    setHash('#/');
    expect(destroy).toHaveBeenCalledTimes(1);
    expect($('.game-screen')).toBeNull();
    expect($('#btn-play')).not.toBeNull();
    expect(loads).toEqual({ app: 0, auth: 0, database: 0 });
    destroy.mockRestore();
  });
});
