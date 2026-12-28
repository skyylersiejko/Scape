// @vitest-environment happy-dom
// What Willow made of a game (ui/WillowNotice.ts): what it says and for how long, and that it keeps out of the way of
// a game being played (the owner: "just make sure teaching doesnt intterupt gameplay flow").
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { LearningNews } from '../../src/match/local/learning';
import { Listeners } from '../../src/net/listeners';
import { WILLOW_NOTICE_MS, WILLOW_NOTICE_TEXT, gameInPlay, mountWillowNotice } from '../../src/ui/WillowNotice';

let news: Listeners<[LearningNews]>;
let end: () => void;
const tell = (n: LearningNews) => news.tell(n);
const says = () => document.querySelector('#willow-notice p')?.textContent ?? null;
/** A board, with its game over or not. */
function board(over: boolean): HTMLElement {
  const screen = document.createElement('div');
  screen.className = 'game-screen';
  if (over) screen.append(Object.assign(document.createElement('div'), { id: 'win-overlay' }));
  document.body.append(screen);
  return screen;
}

beforeEach(() => {
  vi.useFakeTimers();
  news = new Listeners('test');
  end = mountWillowNotice((hear) => news.add(hear));
});
afterEach(() => {
  end();
  expect(document.querySelector('#willow-notice')).toBeNull();
  document.body.replaceChildren();
  vi.useRealTimers();
});

it('says she is going over the game until she is done, then what she learned, for a while', () => {
  expect(document.querySelector('#willow-notice')!.getAttribute('role')).toBe('status');
  tell({ phase: 'studying' });
  expect(says()).toBe('Willow is going over the game…');
  vi.advanceTimersByTime(10 * WILLOW_NOTICE_MS);
  expect(says()).toBe(WILLOW_NOTICE_TEXT.studying);
  tell({ phase: 'learned', learned: 2, total: 39 });
  expect(says()).toBe('Willow learned 2 moves from you (39 in all)');
  vi.advanceTimersByTime(WILLOW_NOTICE_MS - 1);
  expect(says()).not.toBeNull();
  vi.advanceTimersByTime(1);
  expect(says()).toBeNull();
  tell({ phase: 'learned', learned: 1, total: 1 });
  expect(says()).toBe('Willow learned 1 move from you (1 in all)');
  tell({ phase: 'nothing' });
  expect(says()).toBe('Nothing new to learn this time.');
  tell({ phase: 'quiet' });
  expect(says()).toBeNull();
});

it('no update restarts the app while she is at it (ui/UpdateBar.ts), also when nobody reads it', () => {
  const root = document.querySelector('#willow-notice')!;
  expect(root.hasAttribute('data-unfinished')).toBe(false);
  for (const playing of [false, true]) {
    if (playing) board(false);
    tell({ phase: 'studying' });
    expect(root.hasAttribute('data-unfinished')).toBe(true);
    tell({ phase: 'learned', learned: 2, total: 39 });
    expect(root.hasAttribute('data-unfinished')).toBe(false);
  }
});

it('is never shown over a game being played, and goes when one begins under it', () => {
  const playing = board(false);
  expect(gameInPlay()).toBe(true);
  tell({ phase: 'studying' });
  tell({ phase: 'learned', learned: 2, total: 39 });
  expect(says()).toBeNull();
  playing.remove();
  const over = board(true);
  expect(gameInPlay()).toBe(false);
  tell({ phase: 'learned', learned: 2, total: 39 });
  expect(says()).not.toBeNull();
  // "Play again": the next game's board, without its window.
  over.querySelector('#win-overlay')!.remove();
  vi.advanceTimersByTime(300);
  expect(says()).toBeNull();
});
