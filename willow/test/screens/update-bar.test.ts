// @vitest-environment happy-dom
// The installed app's own update, as the player sees it (ui/UpdateBar.ts): the bar on the start screen and in the
// lobby, the ten seconds' notice, "Later", and everything that a restart waits for. The same bar on the cover:
// test/net/budget.test.ts. How the app fetches the new version: test/electron/updates.test.ts. How the bar looks was
// looked at in a browser, at every size of the window.
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SECRET_STORAGE_PREFIX } from '../../src/net/contract';
import { retainOnline } from '../../src/net/firebase';
import type { MatchmakingState } from '../../src/net/matchmaking';
import { pushIdTime } from '../../src/net/pushId';
import { UPDATE_RESTARTED_KEY, type AppUpdate } from '../../src/net/version';
import { LobbyScreen } from '../../src/screens/LobbyScreen';
import { StartScreen, underWindow } from '../../src/screens/StartScreen';
import { BLOCKS, NOTICE_S, updateBar } from '../../src/ui/UpdateBar';
import { fakeApp } from '../net/app-fake';
import { FakeMatchmaker, MID, fakeContext, fakeOnline, paired, searching } from './lobby-fakes';

const READY = { state: 'ready', version: '1.7.0' } as const;
const loading = (percent: number): AppUpdate => ({ state: 'loading', percent, version: '1.7.0' });
const IS_READY = 'Scape 1.7.0 is ready.';
/** While a restart would end a game or a search there is no button for one either. What only the player can finish, they may give up. */
const WAITS = { text: `${IS_READY} It waits until you are done.`, buttons: [] };
const WAITS_FOR_THEM = { ...WAITS, buttons: ['Restart now'] };
const counts = (seconds: number) => ({ text: `${IS_READY} It restarts in ${seconds} ${seconds === 1 ? 'second' : 'seconds'}.`, buttons: ['Restart now', 'Later'] });

let hidden = false;
Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });

let app: ReturnType<typeof fakeApp>;
let screens: Array<{ destroy(): void }> = [];
beforeEach(() => {
  vi.useFakeTimers({ now: pushIdTime(MID) + 60_000 }); // the match MID began a minute ago
  sessionStorage.clear();
  localStorage.clear();
  hidden = false;
  vi.stubEnv('VITE_FB_MODE', 'emulator'); // online play is there, so a match can be waiting
  vi.stubEnv('VITE_FB_PROJECT_ID', 'demo-scape-update-bar');
  startApp();
});
afterEach(() => {
  for (const screen of screens.splice(0)) screen.destroy();
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

/** The app begins, or the page is loaded again: the page asks how its update stands. */
function startApp(first?: AppUpdate): void {
  app = fakeApp(first);
  vi.stubGlobal('electronAPI', app.electronAPI);
}
const seconds = (n: number) => vi.advanceTimersByTimeAsync(n * 1000);
function show<T extends { getElement(): HTMLElement; destroy(): void }>(screen: T): T {
  for (const before of screens.splice(0)) before.destroy(); // as the router does
  screens.push(screen);
  document.body.replaceChildren(screen.getElement());
  return screen;
}
const start = () => show(new StartScreen({ onStart() {}, onPlayOnline() {} }));
function lobby(state?: MatchmakingState) {
  const mm = new FakeMatchmaker(state);
  let active: (mid: string | null) => void = () => {};
  const screen = show(new LobbyScreen(fakeContext().ctx, mm, {
    subscribeOnline: fakeOnline().subscribe, matchMedia: () => null, watchActiveMatch: (listener) => { active = listener; return () => {}; },
  }));
  return { mm, screen, active: (mid: string | null) => active(mid) };
}
const box = () => {
  const [one, ...more] = [...document.querySelectorAll<HTMLElement>('.update-box')].filter((el) => !el.hidden);
  expect(more).toEqual([]);
  return one;
};
/** What the player reads and can press; null while there is nothing. */
function bar(): { text: string; buttons: string[] } | null {
  if (!box()) return null;
  const buttons = box().querySelector<HTMLElement>('.update-buttons')!;
  return {
    text: box().querySelector('.update-line')!.textContent!.trim(),
    buttons: buttons.hidden ? [] : [...buttons.querySelectorAll('button')].filter((b) => !b.hidden).map((b) => b.textContent!),
  };
}
const progress = () => box().querySelector<HTMLElement>('[role="progressbar"]')!;
const spoken = () => document.querySelector('.update-spoken[role="status"]')?.textContent;
const press = (name: 'restart' | 'later') => document.querySelector<HTMLElement>(`.update-${name}`)!.click();
const restarts = () => app.update.restart.mock.calls.length;
/** Puts something on the page beside the screen, until the function it returns is called. */
function put(tag: string, attributes: Record<string, string> = {}, value = ''): () => void {
  const el = Object.assign(document.createElement(tag), value === '' ? {} : { value });
  for (const [name, to] of Object.entries(attributes)) el.setAttribute(name, to);
  document.body.append(el);
  return () => el.remove();
}

describe('while the new version is downloaded', () => {
  it.each([['the start screen', () => void start()], ['the lobby', () => void lobby()]])('%s has the bar: which version, how much of it, and nothing to press', async (_where, open) => {
    open();
    await seconds(0);
    for (const state of ['none', 'looking', 'failed'] as const) {
      app.says({ state });
      expect(bar()).toBeNull();
    }
    app.says(loading(43));
    expect(bar()).toEqual({ text: 'Updating Scape to 1.7.0 43%', buttons: [] });
    expect(progress().getAttribute('aria-label')).toBe('Updating Scape to 1.7.0');
    expect(['aria-valuemin', 'aria-valuenow', 'aria-valuemax'].map((name) => progress().getAttribute(name))).toEqual(['0', '43', '100']);
    app.says({ state: 'failed' }); // it is tried again later, and nobody needs to know
    expect(bar()).toBeNull();
    await seconds(60);
    expect(restarts()).toBe(0);
  });

  it.each([[0, 0], [4, 0], [5, 1], [43, 8], [99, 19], [100, 20]])('at %i per cent %i of its blocks are full', async (percent, full) => {
    start();
    app.says(loading(percent));
    const blocks = [...progress().children];
    expect(blocks).toHaveLength(BLOCKS);
    expect(blocks.map((block) => block.classList.contains('is-full'))).toEqual(blocks.map((_, i) => i < full)); // from the left, whole ones
  });

  it('in the lobby it stands in the bar, which every tab has', () => {
    lobby();
    app.says(loading(10));
    for (const tab of document.querySelectorAll<HTMLElement>('.lobby-tabs [role="tab"]')) {
      tab.click();
      expect(document.querySelector('.lobby-navbar > .update-bar > .update-box:not([hidden])')).not.toBeNull();
    }
  });

  it('a browser has none of this', async () => {
    vi.unstubAllGlobals();
    start();
    lobby();
    await seconds(60);
    expect(document.querySelector('.update-bar')).toBeNull();
  });
});

describe('when it is ready', () => {
  it.each([['the start screen', () => void start()], ['the lobby', () => void lobby()]])('%s gives ten seconds\' notice, and then the app restarts by itself', async (_where, open) => {
    open();
    app.says(READY);
    expect(NOTICE_S).toBe(10);
    for (let left = 10; left > 0; left -= 1) {
      expect(bar()).toEqual(counts(left));
      expect(restarts()).toBe(0);
      await seconds(1);
    }
    expect(restarts()).toBe(1);
    expect(bar()).toEqual({ text: `${IS_READY} It restarts now.`, buttons: [] });
    expect(progress().getAttribute('aria-valuenow')).toBe('100');
    await seconds(60);
    expect(restarts()).toBe(1);
  });

  it('"Restart now" does not wait for the rest', async () => {
    lobby();
    app.says(READY);
    await seconds(3);
    press('restart');
    expect(restarts()).toBe(1);
    await seconds(60);
    expect(restarts()).toBe(1);
  });

  it('goes on counting while the lobby draws itself anew', async () => {
    const { mm, active } = lobby();
    app.says(READY);
    await seconds(4);
    mm.set({ phase: 'error', message: "Couldn't join the queue." });
    active(null);
    app.says(READY);
    expect(bar()).toEqual(counts(6));
    await seconds(6);
    expect(restarts()).toBe(1);
  });

  it('a screen that opens later gives the whole notice, and one that is closed restarts nothing', async () => {
    start();
    app.says(READY);
    await seconds(9);
    lobby();
    expect(bar()).toEqual(counts(10));
    await seconds(9);
    show({ getElement: () => document.createElement('div'), destroy() {} }); // a game began, for one
    expect(vi.getTimerCount()).toBe(0);
    await seconds(600);
    app.says(READY);
    expect(restarts()).toBe(0);
  });
});

describe('nothing counts down while the player is in the middle of something', () => {
  /** It waits as long as `goes on`, and gives the whole notice after it. */
  async function waitsFor(ends: () => void, waits: { text: string; buttons: string[] } = WAITS): Promise<void> {
    await seconds(1); // the bar looks once a second at what nobody tells it
    expect(bar()).toEqual(waits);
    await seconds(600);
    expect(bar()).toEqual(waits);
    expect(restarts()).toBe(0);
    ends();
    await seconds(1);
    expect([bar()?.buttons.length, restarts()]).toEqual([2, 0]);
    await seconds(8);
    expect(restarts()).toBe(0);
    await seconds(2);
    expect(restarts()).toBe(1);
  }

  it.each<[string, MatchmakingState]>([['joining the queue', { phase: 'joining' }], ['a search', searching(0)]])('in the lobby: %s', async (_what, state) => {
    const { mm } = lobby();
    app.says(READY);
    mm.set(state);
    expect(bar()).toEqual(WAITS); // at once
    await waitsFor(() => mm.set({ phase: 'error', message: 'x' }));
  });

  it('in the lobby: a match of theirs that goes on', async () => {
    const { active } = lobby();
    active(MID);
    app.says(READY);
    await waitsFor(() => active(null));
  });

  it('on the start screen: a match that waits for them', async () => {
    localStorage.setItem(SECRET_STORAGE_PREFIX + MID, 'a'.repeat(64));
    start();
    app.says(READY);
    expect(document.querySelector('#btn-return-match')).not.toBeNull();
    await waitsFor(() => {
      localStorage.clear(); // its result was seen in another window
      window.dispatchEvent(new Event('storage'));
    });
  });

  it('on the start screen: the queue, for who plays Willow meanwhile', async () => {
    const queued = retainOnline();
    start();
    app.says(READY);
    await waitsFor(queued);
  });

  it.each([
    ['a window', () => put('div', { role: 'dialog' })],
    ['a question', () => put('div', { role: 'alertdialog' })],
    ['the rulebook', () => put('dialog', { open: '' })],
    ['a message that is not sent yet', () => put('input', { type: 'text' }, 'gg')],
    ['a form with something in it', () => put('input', { type: 'password' }, 'x')],
    ['a longer text', () => put('textarea', {}, 'He left the game')],
    ['a part of the page that says it is not finished', () => put('div', { 'data-unfinished': '' })],
    ['a window of the app that nobody sees', () => { hidden = true; return () => { hidden = false; }; }],
  ])('on both: %s', async (_what, open) => {
    lobby();
    app.says(READY);
    await waitsFor(open(), WAITS_FOR_THEM);
    startApp(READY);
    localStorage.clear();
    start();
    await seconds(0);
    await waitsFor(open(), WAITS_FOR_THEM);
  });

  it('a search in the lobby with a window open: no button, as with the search alone', async () => {
    const { mm } = lobby();
    app.says(READY);
    put('div', { role: 'dialog' });
    mm.set(searching(0));
    expect(bar()).toEqual(WAITS);
    mm.set({ phase: 'idle' });
    expect(bar()).toEqual(WAITS_FOR_THEM);
  });

  it('whoever does not want to finish it presses "Restart now"', async () => {
    lobby();
    put('div', { 'data-unfinished': '' }); // a chat window that stays open all day
    app.says(READY);
    await seconds(60);
    press('restart');
    expect(restarts()).toBe(1);
    expect(bar()).toEqual({ text: `${IS_READY} It restarts now.`, buttons: [] });
  });

  it('a field with nothing typed in it, a box to tick or a closed window is nothing, nor is what is out of sight: a word in a list that is closed, an unfinished part of another tab', async () => {
    lobby();
    const outOfSight = { style: 'display: none' };
    put('div', { 'data-unfinished': '', ...outOfSight }); // it may have been finished meanwhile, and is not drawn
    put('input', { type: 'text', ...outOfSight }, 'bobb');
    put('input', { type: 'text' });
    put('input', { type: 'checkbox' }, 'on');
    put('dialog');
    document.querySelector<HTMLElement>('input[type="text"]')!.focus();
    app.says(READY);
    await seconds(10);
    expect(restarts()).toBe(1);
  });

  it('the page that has given its connection back because nobody uses it: there is no better moment', async () => {
    lobby();
    put('div', { role: 'alertdialog', 'data-cover': 'resting' }); // net/budget.ts
    app.says(READY);
    await seconds(10);
    expect(restarts()).toBe(1);
  });

  it('a game that begins during the notice ends it, from the moment in which the opponent is found', async () => {
    const { mm, screen } = lobby();
    app.says(READY);
    await seconds(9);
    expect(bar()).toEqual(counts(1));
    mm.set(paired());
    expect(bar()).toEqual(WAITS);
    await seconds(1.5); // "Opponent found", and the match opens
    screen.destroy();
    document.body.replaceChildren();
    await seconds(3_600);
    expect(restarts()).toBe(0);
    lobby(); // the game is over, and its result was seen
    expect(bar()).toEqual(counts(10));
  });
});

describe('"Later"', () => {
  it('puts it away on every screen and over a load of the page, until the app starts again', async () => {
    start();
    app.says(READY);
    press('later');
    expect(bar()).toBeNull();
    app.says(READY);
    await seconds(60);
    expect(bar()).toBeNull();
    lobby();
    await seconds(60);
    expect(bar()).toBeNull();
    startApp(READY); // the page was loaded again, as after signing in
    lobby();
    await seconds(60);
    expect(bar()).toBeNull();
    expect(restarts()).toBe(0);

    sessionStorage.clear(); // the app was closed: its window's storage is gone
    startApp(READY);
    start();
    await seconds(0);
    expect(bar()).toEqual(counts(10));
  });
});

it.each([['the start screen', () => void start()], ['the lobby', () => void lobby()]])('"Later" with the keys, on %s: they go on with a button beside the bar, not from the top of the page', (_where, open) => {
  open();
  app.says(READY);
  const later = document.querySelector<HTMLElement>('.update-later')!;
  later.focus();
  later.click();
  const now = document.activeElement!;
  expect([now.tagName, now.closest('.update-bar'), now.closest('[hidden]')]).toEqual(['BUTTON', null, null]);
  expect(document.querySelector('.update-bar')!.parentElement!.contains(now)).toBe(true);
});

describe('an app that can not be replaced where it is: opened from its disk image, or never moved from its downloads', () => {
  it('the start screen says so, and what to do: no blocks, nothing to press, nothing that counts down', async () => {
    start();
    app.says({ state: 'looking' });
    app.says({ state: 'misplaced' });
    expect(bar()).toEqual({ text: "Scape can't update itself from here. Move it to your Applications folder.", buttons: [] });
    expect([progress().hidden, box().querySelector<HTMLElement>('.update-percent')!.hidden]).toEqual([true, true]);
    await seconds(1);
    expect(spoken()).toBe("Scape can't update itself from here. Move it to your Applications folder.");
    await seconds(600);
    expect(restarts()).toBe(0);
    app.says(loading(10)); // it was moved
    expect([bar()?.text, progress().hidden]).toEqual(['Updating Scape to 1.7.0 10%', false]);
  });

  it('the lobby keeps quiet: it is no news there', () => {
    lobby();
    app.says({ state: 'misplaced' });
    expect(bar()).toBeNull();
  });
});

it('"Later" on the cover counts for the lobby under it', async () => {
  lobby();
  const cover = updateBar({ onCover: true })!;
  const over = document.createElement('div');
  over.setAttribute('role', 'alertdialog');
  over.append(cover.el);
  document.body.append(over);
  app.says(READY);
  expect(cover.el.textContent).toContain('It restarts in 10 seconds.');
  cover.el.querySelector<HTMLElement>('.update-later')!.click();
  cover.dispose();
  over.remove(); // the servers take this version again
  await seconds(60);
  expect([bar(), restarts()]).toEqual([null, 0]);
});

describe('a restart after which the app is still the old one', () => {
  it('is not repeated: that version stays out of sight, and the next one has its bar again', async () => {
    start();
    app.says(READY);
    await seconds(10);
    expect(restarts()).toBe(1);
    startApp(); // it was not installed
    start();
    await seconds(0);
    for (const state of [loading(100), READY]) {
      app.says(state);
      expect(bar()).toBeNull();
    }
    await seconds(600);
    expect(restarts()).toBe(0);
    app.says({ ...READY, version: '1.7.1' });
    expect(bar()?.text).toContain('Scape 1.7.1 is ready.');
    await seconds(10);
    expect(restarts()).toBe(1);
  });

  it('does not happen at all where it could not be noted: then it is installed when the app closes', async () => {
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => { throw new Error('full'); }, removeItem() {}, key: () => null, length: 0 });
    start();
    app.says(READY);
    press('restart');
    expect(bar()).toBeNull();
    await seconds(60);
    expect(restarts()).toBe(0);
  });

  it('the version is noted before the app is asked, which ends the page', async () => {
    start();
    app.says(READY);
    app.update.restart.mockImplementation(async () => {
      expect(localStorage.getItem(UPDATE_RESTARTED_KEY)).toBe('1.7.0');
      return true;
    });
    press('restart');
    expect(restarts()).toBe(1);
  });
});

describe('a screen reader hears', () => {
  it('that it begins, that it is ready, and that it failed; not each per cent, and not each second', async () => {
    start();
    const heard: string[] = [];
    const listen = async (n: number): Promise<void> => {
      for (let i = 0; i < n * 10; i += 1) {
        await seconds(0.1);
        const now = spoken()!;
        if (now !== (heard.at(-1) ?? '')) heard.push(now);
      }
    };
    for (let percent = 0; percent <= 100; percent += 10) {
      app.says(loading(percent));
      await listen(1);
    }
    app.says(READY);
    await listen(5);
    expect(heard).toEqual(['Updating Scape to 1.7.0', `${IS_READY} It restarts in 10 seconds.`]);

    startApp();
    start();
    app.says(loading(3));
    app.says({ state: 'failed' });
    await listen(1);
    expect(spoken()).toBe('The update did not work. Scape tries again later.');
  });

  it('nothing again on the next screen', async () => {
    start();
    app.says(loading(3));
    await seconds(1);
    lobby();
    app.says(loading(4));
    await seconds(1);
    expect(spoken()).toBe('');
  });

  it('nothing of a look that fails, as without a network: it had heard of no update', async () => {
    startApp();
    start();
    app.says({ state: 'looking' });
    app.says({ state: 'failed' });
    await seconds(1);
    expect(spoken()).toBe('');
  });
});

describe('where the bar stands', () => {
  it('on no other screen, so never over a game', () => {
    const src = resolve('src');
    const using = (readdirSync(src, { recursive: true }) as string[]).filter((file) => file.endsWith('.ts') && /from '.*\/UpdateBar'/.test(readFileSync(join(src, file), 'utf8')));
    expect(using.sort()).toEqual([join('net', 'budget.ts'), join('screens', 'LobbyScreen.ts'), join('screens', 'StartScreen.ts')]);
  });

  it('nothing else asks the app to restart', () => {
    const src = resolve('src');
    const asking = (readdirSync(src, { recursive: true }) as string[]).filter((file) => file.endsWith('.ts') && /\b(updates|bridge|appUpdates\(\)\??)\.restart\(/.test(readFileSync(join(src, file), 'utf8')));
    expect(asking.sort()).toEqual([join('net', 'version.ts'), join('ui', 'UpdateBar.ts')]);
  });

  it('under the window of Play Online the start screen is only a picture, without it', async () => {
    startApp(READY);
    show(underWindow({ getElement: () => document.createElement('div'), destroy() {} }));
    await seconds(60);
    expect(document.querySelector('.start-screen')).not.toBeNull();
    expect(document.querySelector('.update-bar')).toBeNull();
    expect(restarts()).toBe(0);
  });
});
