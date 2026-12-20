// @vitest-environment happy-dom
// "Achievement unlocked" (ui/AchievementNotice.ts): what it says and for how long, several at once,
// and what it keeps to itself.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { memoryStore } from '../../src/match/online/storage';
import { Achievements } from '../../src/net/achievements';
import { ANCIENT_IDS } from '../../src/net/contract';
import { GATHER_MS, NOTICE_MS, mountAchievementNotice } from '../../src/ui/AchievementNotice';

let achievements: Achievements;
let end: () => void;
/** What is on screen: the lines, and the emblems beside them. */
const says = () => {
  const lines = [...document.querySelectorAll('#achievement-notice p')].map((line) => line.textContent);
  return lines.length === 0 ? null : [...lines, [...document.querySelectorAll<HTMLElement>('#achievement-notice .emblem')].map((picture) => picture.dataset.emblem).join(' ')];
};

beforeEach(() => {
  vi.useFakeTimers();
  achievements = new Achievements(memoryStore());
  end = mountAchievementNotice(achievements);
});
afterEach(() => {
  end();
  expect(document.querySelector('#achievement-notice')).toBeNull();
  vi.useRealTimers();
});

it('tells what was unlocked, how, and goes by itself', () => {
  expect(document.querySelector('#achievement-notice')!.getAttribute('role')).toBe('status'); // there before its text
  achievements.unlock('ritual');
  vi.advanceTimersByTime(GATHER_MS);
  expect(says()).toEqual(['Achievement unlocked', 'Ritualist: Complete a ritual.', 'shroom']);
  vi.advanceTimersByTime(NOTICE_MS - 1);
  expect(says()).not.toBeNull();
  vi.advanceTimersByTime(1);
  expect(says()).toBeNull();
  vi.advanceTimersByTime(10 * NOTICE_MS);
  achievements.unlock('willow');
  vi.advanceTimersByTime(GATHER_MS);
  expect(says()![1]).toBe('Willow bows: Beat Willow.');
});

it('tells several together: at the end of a game, and what came meanwhile', () => {
  for (const id of ['above', 'untouched', 'willow'] as const) achievements.unlock(id);
  vi.advanceTimersByTime(GATHER_MS);
  expect(says()).toEqual(['3 achievements unlocked', 'From above, Untouched, Willow bows', 'wing leaf bug']);
  for (const id of ['first', 'win1', 'run3', 'win10', 'settled'] as const) achievements.unlock(id);
  expect(says()![0]).toBe('3 achievements unlocked');
  vi.advanceTimersByTime(NOTICE_MS);
  expect(says()).toEqual(['5 achievements unlocked', 'First steps, First blood, On a roll, and 2 more', 'leaf sword star']);
  vi.advanceTimersByTime(NOTICE_MS);
  expect(says()).toBeNull();
});

it('says nothing about four of the five roads, nor about what the account had before', () => {
  for (const id of ANCIENT_IDS.slice(0, 4)) achievements.unlock(id);
  achievements.belongTo('ann1', { win1: 5, win10: 6 });
  achievements.reread(); // another tab's news: that tab has told them
  vi.advanceTimersByTime(GATHER_MS);
  expect(says()).toBeNull();
  achievements.unlock(ANCIENT_IDS[4]);
  vi.advanceTimersByTime(GATHER_MS);
  expect(says()![1]).toBe('Five roads: Win a ranked game with each of the five Ancients.');
});
