// @vitest-environment happy-dom
// The champion's crown (src/ui/crown.ts): before every name of the last winner, and of nobody else.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CUP_CROWN_MIN, type CupTop } from '../../src/net/contract';
import { showCrown } from '../../src/ui/crown';

const cup = {
  winner: null as CupTop | null,
  listeners: new Set<() => void>(),
  subscribe(listener: () => void) {
    cup.listeners.add(listener);
    return () => void cup.listeners.delete(listener);
  },
  set(winner: CupTop | null) {
    cup.winner = winner;
    for (const listener of [...cup.listeners]) listener();
  },
};
const rules = () => document.head.querySelector('style')?.textContent;
/** Whose names have it. */
const wearers = () => [...(rules() ?? '').matchAll(/\[data-name-of="([^"]*)"\]::before \{ content: ''/g)].map(([, uid]) => uid);
let stop: () => void;

beforeEach(() => {
  vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/png;base64,crown');
  cup.winner = null;
  stop = showCrown(cup);
});
afterEach(() => {
  stop();
  expect([document.head.querySelector('style'), cup.listeners.size]).toEqual([null, 0]);
  vi.restoreAllMocks();
});

it('nobody has it before there is a winner, then the winner, and then the next one alone', () => {
  expect(wearers()).toEqual([]);
  cup.set({ u: 'me1', n: 'Fox', p: CUP_CROWN_MIN });
  expect(wearers()).toEqual(['me1']);
  expect(rules()).toContain("content: '' / 'Champion'");
  expect(rules()).toContain('url(data:image/png;base64,crown)');
  cup.set({ u: 'you2', n: 'Owl', p: 30 });
  expect(wearers()).toEqual(['you2']);
  cup.set(null);
  expect(rules()).toBe('');
});

it('a winner who is known from the start has it at once', () => {
  stop();
  cup.winner = { u: 'me1', n: 'Fox', p: 20 };
  stop = showCrown(cup);
  expect(wearers()).toEqual(['me1']);
});

it('not with too few points, and not under a name that is no player\'s', () => {
  for (const [u, p] of [['me1', CUP_CROWN_MIN - 1], ['x"] *, [a="', 40], ['', 40]] as const) {
    cup.set({ u, n: 'Fox', p });
    expect([u, rules()]).toEqual([u, '']);
  }
});

it('is drawn once, however often the cup changes', () => {
  cup.set({ u: 'me1', n: 'Fox', p: 20 });
  const before = document.head.querySelector('style')!.firstChild;
  cup.set({ u: 'me1', n: 'Fox', p: 20 });
  expect(document.head.querySelector('style')!.firstChild).toBe(before);
});
