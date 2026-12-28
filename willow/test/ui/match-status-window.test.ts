// @vitest-environment happy-dom
// The turn window's notice (src/ui/match/TurnWindowNotice.ts), from the watchers' view of the
// turn: there while the window cuts the viewer's steps short, and only then. When that is:
// match/online/deadlines.ts and its tests.
import { describe, expect, it } from 'vitest';
import { NO_ABANDON } from '../../src/match/online/abandon';
import type { TurnDeadlineView } from '../../src/match/online/deadlines';
import { LIMITS, TEST_LIMITS } from '../../src/net/contract';
import type { MatchChromeContext } from '../../src/screens/match/chrome';
import * as chromeItems from '../../src/screens/match/chrome-items';
import { mountTurnWindowNotice, turnWindowItem } from '../../src/ui/match/TurnWindowNotice';

const TEXT = "The game has waited for you for almost 3 minutes.";

function mounted(limits = LIMITS) {
  let turn: TurnDeadlineView | null = null;
  const ctx = {
    session: { limits },
    get resilience() {
      return turn && { view: () => ({ turn: turn!, abandon: NO_ABANDON }) };
    },
  } as unknown as Pick<MatchChromeContext, 'session' | 'resilience'>;
  const item = mountTurnWindowNotice(ctx);
  return {
    set: (next: TurnDeadlineView) => void (turn = next),
    /** What the player reads after the next update; null while it is hidden. */
    shown(): string | null {
      item.update!();
      return item.el!.hidden ? null : item.el!.textContent;
    },
    item,
  };
}

describe("the turn window's notice", () => {
  it('shows while the window cuts the viewer\'s step short, and only then', () => {
    const notice = mounted();
    expect(notice.shown()).toBeNull(); // before the match is played there are no watchers
    notice.set({ mine: true, byWindow: false });
    expect(notice.shown()).toBeNull(); // the step has its whole turn time
    notice.set({ mine: true, byWindow: true });
    expect(notice.shown()).toBe(TEXT);
    notice.set({ mine: false, byWindow: true });
    expect(notice.shown()).toBeNull(); // the other player's time
    notice.item.dispose();
  });

  it('says how long the window of this build is', () => {
    const notice = mounted({ ...TEST_LIMITS, windowMs: 15_000 });
    notice.set({ mine: true, byWindow: true });
    expect(notice.shown()).toBe("The game has waited for you for almost 15 seconds.");
  });

  it('is one of the match screen\'s items, under the opponent\'s status at the top, and presses nothing', () => {
    expect(Object.values(chromeItems)).toContain(turnWindowItem);
    expect([turnWindowItem.slot, turnWindowItem.order]).toEqual(['top', 20]);
    expect(Object.values(chromeItems).filter((item) => item.slot === 'top').map((item) => item.order).sort((a, b) => a - b)).toEqual([10, 20, 90, 91, 92]);
    const notice = mounted();
    expect(notice.item.el!.className).toBe('match-window-notice');
    expect(notice.item.el!.getAttribute('role')).toBe('status');
  });
});
