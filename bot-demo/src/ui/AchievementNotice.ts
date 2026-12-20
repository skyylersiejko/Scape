// "Achievement unlocked", over whatever screen is open. One for the whole page: it hears of everything
// new in this browser's record (net/achievements.ts). It only tells: it lets clicks through to what
// lies under it and goes by itself. What comes at the same time is told together, and what comes
// while one is on screen, together after it.

import '../styles/achievements.css';
import { achievementsOfPage, type Achievements } from '../net/achievements';
import { unlockedBy, type Achievement } from './achievements';
import { el } from './dom';
import { emblem } from './emblem';

/** How long one notice stays. */
export const NOTICE_MS = 5_000;
/** The end of a game unlocks one after another within a moment: wait for the others. */
export const GATHER_MS = 250;
/** The most that one notice names and shows. */
const NAMED = 3;

export const NOTICE_TEXT = {
  title: (count: number) => (count === 1 ? 'Achievement unlocked' : `${count} achievements unlocked`),
  more: (count: number) => `and ${count} more`,
} as const;

function notice(unlocked: readonly Achievement[]): HTMLElement {
  const named = unlocked.slice(0, NAMED);
  const names = [...named.map(({ name }) => name), ...(unlocked.length > NAMED ? [NOTICE_TEXT.more(unlocked.length - NAMED)] : [])].join(', ');
  return el('div', { class: 'ach-notice-box' },
    named.map((achievement) => emblem(achievement.emblem, 3)),
    el('div', { class: 'ach-text' },
      el('p', { class: 'ach-notice-title' }, NOTICE_TEXT.title(unlocked.length)),
      el('p', null, unlocked.length === 1 ? `${names}: ${unlocked[0].how}` : names)));
}

let shown = false;

/** For the page's own record, from the first time on that a part is here in which something can be unlocked. */
export function showAchievements(): void {
  if (shown) return;
  shown = true;
  mountAchievementNotice(achievementsOfPage());
}

/** Puts the notices of `achievements` onto the page. Returns their end. */
export function mountAchievementNotice(achievements: Achievements): () => void {
  const root = el('div', { class: 'ach-notice', attrs: { id: 'achievement-notice', role: 'status' } });
  document.body.append(root);
  const waiting: Achievement[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  const next = () => {
    const unlocked = waiting.splice(0);
    root.replaceChildren(...(unlocked.length > 0 ? [notice(unlocked)] : []));
    timer = unlocked.length > 0 ? setTimeout(next, NOTICE_MS) : null;
  };
  const off = achievements.subscribe((fresh) => {
    waiting.push(...unlockedBy(fresh, achievements.record.got));
    timer ??= setTimeout(next, GATHER_MS);
  });
  return () => {
    off();
    if (timer !== null) clearTimeout(timer);
    root.remove();
  };
}
