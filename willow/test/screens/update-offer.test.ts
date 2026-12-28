// @vitest-environment happy-dom
// The installed app has fetched a new version of itself (ui/UpdateOffer.ts): the offer to restart with it, on the
// start screen and in the lobby's bar, and nowhere else. Where it stands there was looked at in a browser. How the
// app fetches it: test/electron/updates.test.ts.
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SECRET_STORAGE_PREFIX } from '../../src/net/contract';
import { pushIdTime } from '../../src/net/pushId';
import type { MatchmakingState } from '../../src/net/matchmaking';
import { LobbyScreen } from '../../src/screens/LobbyScreen';
import { StartScreen, underWindow } from '../../src/screens/StartScreen';
import { fakeApp } from '../net/app-fake';
import { FakeMatchmaker, MID, fakeContext, fakeOnline, paired, searching } from './lobby-fakes';

const READY = { state: 'ready', version: '1.6.1' } as const;

let screens: Array<{ destroy(): void }> = [];
beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  vi.stubEnv('VITE_FB_MODE', 'emulator'); // online play is there, so a match can be waiting
  vi.stubEnv('VITE_FB_PROJECT_ID', 'demo-scape-update-offer');
});
afterEach(() => {
  for (const screen of screens.splice(0)) screen.destroy();
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

/** The page in the installed app; how its update stands is known by then. */
async function inApp(first?: Parameters<typeof fakeApp>[0]) {
  const app = fakeApp(first);
  vi.stubGlobal('electronAPI', app.electronAPI);
  show(start()).destroy();
  await Promise.resolve();
  return app;
}
function show<T extends { getElement(): HTMLElement; destroy(): void }>(screen: T): T {
  screens.push(screen);
  document.body.replaceChildren(screen.getElement());
  return screen;
}
const start = () => new StartScreen({ onStart() {}, onPlayOnline() {} });
function lobby(state?: MatchmakingState) {
  const mm = new FakeMatchmaker(state);
  let active: (mid: string | null) => void = () => {};
  const screen = show(new LobbyScreen(fakeContext().ctx, mm, {
    subscribeOnline: fakeOnline().subscribe, matchMedia: () => null, watchActiveMatch: (listener) => { active = listener; return () => {}; },
  }));
  return { mm, screen, active: (mid: string | null) => active(mid) };
}
/** What the player reads and can press, or null while there is no offer. */
function offer(): { text: string; buttons: string[] } | null {
  const el = document.querySelector<HTMLElement>('.update-offer');
  if (!el || el.hidden || el.classList.contains('lobby-off')) return null;
  return { text: el.querySelector('p')!.textContent!, buttons: [...el.querySelectorAll('button')].map((b) => b.textContent!) };
}
const press = (id: string) => document.querySelector<HTMLElement>(`#${id}`)!.click();
const OFFER = { text: 'Version 1.6.1 is ready. It is installed when you close Scape.', buttons: ['Restart to update', 'Later'] };

describe('the start screen', () => {
  it('offers the restart once the new version is ready, and says nothing before', async () => {
    const app = await inApp();
    show(start());
    for (const state of [{ state: 'looking' }, { state: 'none' }, { state: 'failed' }, { state: 'loading', percent: 60 }] as const) {
      app.says(state);
      expect(offer()).toBeNull();
    }
    app.says(READY);
    expect(offer()).toEqual(OFFER);
    expect(app.update.restart).not.toHaveBeenCalled();
    press('btn-update-restart');
    expect(app.update.restart).toHaveBeenCalledTimes(1);
  });

  it('a browser has no such offer', () => {
    show(start());
    expect(offer()).toBeNull();
  });

  it('a match that is waiting comes first', async () => {
    const app = await inApp();
    vi.useFakeTimers({ now: pushIdTime(MID) + 60_000 });
    localStorage.setItem(SECRET_STORAGE_PREFIX + MID, 'a'.repeat(64));
    show(start());
    app.says(READY);
    expect(document.querySelector('#btn-return-match')).not.toBeNull();
    expect(offer()).toBeNull();
    localStorage.clear(); // another window has seen its result
    window.dispatchEvent(new Event('storage'));
    expect(offer()).toEqual(OFFER);
  });

  it('under the window of Play Online it is only a picture, without the offer', async () => {
    await inApp(READY);
    show(underWindow({ getElement: () => document.createElement('div'), destroy() {} }));
    expect(document.querySelector('.start-screen')).not.toBeNull();
    expect(document.querySelector('.update-offer')).toBeNull();
  });
});

describe('the lobby', () => {
  it('offers it in its bar while nothing goes on, and not during a search or a match', async () => {
    const app = await inApp();
    const { mm, active } = lobby();
    app.says(READY);
    expect(offer()).toEqual(OFFER);
    expect(document.querySelector('.lobby-navbar > .update-offer')).not.toBeNull();
    for (const state of [{ phase: 'joining' }, searching(Date.now()), paired()] as const) {
      mm.set(state);
      expect(offer()).toBeNull();
    }
    mm.set({ phase: 'error', message: 'x' });
    expect(offer()).toEqual(OFFER);
    active(MID); // a match of theirs goes on
    expect(offer()).toBeNull();
    active(null);
    expect(offer()).toEqual(OFFER);
  });
});

describe('"Later"', () => {
  it('puts it away on every screen and over a load of the page, until the app starts again', async () => {
    const app = await inApp(READY);
    show(start());
    press('btn-update-later');
    expect(offer()).toBeNull();
    app.says(READY);
    expect(offer()).toBeNull();
    show(start());
    expect(offer()).toBeNull();
    lobby();
    expect(offer()).toBeNull();
    sessionStorage.clear(); // the window was closed: its storage is gone
    show(start());
    expect(offer()).toEqual(OFFER);
    expect(app.update.restart).not.toHaveBeenCalled();
  });
});

it('is on no other screen, so never over a game', () => {
  const src = resolve('src');
  const using = (readdirSync(src, { recursive: true }) as string[]).filter((file) => file.endsWith('.ts') && /from '.*\/UpdateOffer'/.test(readFileSync(join(src, file), 'utf8')));
  expect(using.sort()).toEqual([join('screens', 'LobbyScreen.ts'), join('screens', 'StartScreen.ts')]);
});

it('a screen that is closed hears nothing any more', async () => {
  const app = await inApp();
  const screen = show(start());
  screen.destroy();
  app.says(READY);
  expect(offer()).toBeNull();
});
