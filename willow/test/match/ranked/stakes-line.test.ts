// @vitest-environment happy-dom
// The stakes line on the match screen (src/ui/match/StakesLine.ts): what each player wins or
// loses in a ranked match, in the lobby's words, capped at the rating floor; nothing in a
// casual match, and nothing once the match has a result. A desktop shows it all match long; a
// touch screen folds it into a chip after the first seconds of play (e2e bug E2E-1), and a tap on
// the chip shows it again for a while.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as chromeItems from '../../../src/screens/match/chrome-items';
import { STAKES_SHOWN_MS, mountStakesLine, stakesChipText, stakesLine, stakesLineText, touchScreen, type TouchScreen } from '../../../src/ui/match/StakesLine';
import type { ClientConfig } from '../../../src/net/config';
import type { FirebaseClient } from '../../../src/net/firebase';
import type { SessionPhase } from '../../../src/match/online/types';
import type { MatchMeta, RankedMeta } from '../../../src/net/contract';
import { DESKTOP, PHONE, TABLET, windowSize } from '../local/fakes';
import { A, B, CONFIG, META } from './world';

describe('stakesLineText()', () => {
  it("the worked example: each player's own stakes", () => {
    expect(stakesLineText(META, A, 100)).toBe('Ranked · win +13 / lose −19');
    expect(stakesLineText(META, B, 100)).toBe('Ranked · win +19 / lose −13');
  });

  it('just above the floor a loss costs only what is left; placement moves nothing; casual says nothing', () => {
    const erin: RankedMeta = { ...META, ra: 110, sa: 29, sb: 16 };
    expect(stakesLineText(erin, A, 100)).toBe('Ranked · win +29 / lose −10');
    expect(stakesLineText({ ...META, ra: 100 } as RankedMeta, A, 100)).toBe('Ranked · win +13 / lose 0');
    expect(stakesLineText({ ...META, pl: true } as RankedMeta, B, 100)).toBe('Ranked · Placement game: no rating change');
    expect(stakesLineText({ a: A, b: B, mode: 'casual', v: 2, at: 1 }, A, 100)).toBeNull();
    expect(stakesLineText(null, A, 100)).toBeNull();
  });
});

describe('stakesChipText()', () => {
  it('even stakes as ±, the win over the loss otherwise, ±0 for a placement game; nothing in a casual match', () => {
    expect(stakesChipText({ ...META, sa: 16, sb: 16 } as RankedMeta, A, 100)).toEqual(['±16']);
    expect(stakesChipText(META, A, 100)).toEqual(['+13', '−19']);
    expect(stakesChipText(META, B, 100)).toEqual(['+19', '−13']);
    expect(stakesChipText({ ...META, ra: 100 } as RankedMeta, A, 100)).toEqual(['+13', '0']);
    expect(stakesChipText({ ...META, pl: true } as RankedMeta, B, 100)).toEqual(['±0']);
    expect(stakesChipText({ a: A, b: B, mode: 'casual', v: 2, at: 1 }, A, 100)).toBeNull();
    expect(stakesChipText(null, A, 100)).toBeNull();
  });
});

describe('the item', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    document.body.replaceChildren();
    vi.useRealTimers();
  });

  /** A screen that is a touch screen or not, a phone's or not, and can turn into the other. */
  function screenOf(touch: boolean): TouchScreen & { set(touch: boolean, phone?: boolean): void } {
    let listener = () => {};
    let small = false;
    return {
      matches: () => touch,
      small: () => small,
      onChange: (l) => ((listener = l), () => { listener = () => {}; }),
      set(now, phone = false) {
        touch = now;
        small = phone;
        listener();
      },
    };
  }

  /** The line of a ranked match between A and B, seen by A, mounted as the match screen does. */
  function mounted(touch: boolean, phase: SessionPhase = 'picking', meta: MatchMeta | null = META) {
    const session = { viewerUid: A, meta: () => meta, phase };
    let listener: (c: ClientConfig) => void = () => {};
    const config = { value: { elo: { ...CONFIG.elo, floor: 100 } } as ClientConfig, subscribe: (l: (c: ClientConfig) => void) => ((listener = l), () => {}) };
    const screen = screenOf(touch);
    const item = mountStakesLine({ client: {} as FirebaseClient, session }, config, screen);
    document.body.append(item.el!);
    return {
      item, screen, config,
      to(next: SessionPhase) {
        session.phase = next;
        item.update!();
      },
      setMeta(next: MatchMeta | null) {
        meta = next;
        item.update!();
      },
      setConfig(next: ClientConfig) {
        config.value = next;
        listener(next);
      },
    };
  }

  const node = (id: string) => document.getElementById(id) as HTMLElement;
  /** On screen for the player: not hidden, nor invisible. */
  const seen = (id: string) => {
    const n = document.getElementById(id);
    return n !== null && n.closest('[hidden]') === null && n.style.visibility !== 'hidden';
  };
  const lineSeen = () => seen('match-stakes');
  const chipSeen = () => seen('btn-match-stakes');

  it('is listed in the side column, above the match chat', () => {
    expect(Object.values(chromeItems)).toContain(stakesLine);
    expect(stakesLine).toMatchObject({ id: 'match-stakes', slot: 'side', order: 10 });
  });

  it('shows the line, follows the floor in /config, and goes once the match has a result', () => {
    const m = mounted(false, 'playing', null);
    expect(lineSeen()).toBe(false);
    m.setMeta({ ...META, ra: 110, sa: 29, sb: 16 } as RankedMeta);
    expect(lineSeen()).toBe(true);
    expect(node('match-stakes').textContent).toBe('Ranked · win +29 / lose −10');
    expect(parseFloat(node('match-stakes').style.fontSize)).toBeGreaterThanOrEqual(11);
    expect(node('match-stakes').style.pointerEvents).toBe('none');
    m.setConfig({ elo: { ...CONFIG.elo, floor: 50 } } as ClientConfig);
    expect(node('match-stakes').textContent).toBe('Ranked · win +29 / lose −16');
    m.to('ended');
    expect(lineSeen()).toBe(false);
    // The line itself is hidden and empty then, as the e2e suites read it.
    expect([node('match-stakes').hidden, node('match-stakes').textContent]).toEqual([true, '']);
    m.item.dispose();
  });

  it('a desktop keeps the line all match long, and has no chip', () => {
    const m = mounted(false);
    expect([lineSeen(), chipSeen()]).toEqual([true, false]);
    m.to('playing');
    vi.advanceTimersByTime(10 * 60_000);
    expect([lineSeen(), chipSeen()]).toEqual([true, false]);
    expect(node('match-stakes').style.position).toBe('');
    m.item.dispose();
  });

  it('a tablet shows the line while the Ancients are picked and for the first seconds of play, then the chip', () => {
    const m = mounted(true);
    vi.advanceTimersByTime(60_000); // picking takes as long as it takes
    expect([lineSeen(), chipSeen()]).toEqual([true, false]);
    m.to('playing');
    vi.advanceTimersByTime(STAKES_SHOWN_MS - 1);
    expect([lineSeen(), chipSeen()]).toEqual([true, false]);
    vi.advanceTimersByTime(1);
    expect([lineSeen(), chipSeen()]).toEqual([false, true]);
    const chip = node('btn-match-stakes');
    expect([...chip.children].map((part) => part.textContent)).toEqual(['+13', '−19']);
    // A screen reader hears the whole line on the chip.
    expect(chip.getAttribute('aria-label')).toBe('Ranked · win +13 / lose −19');
    expect(chip.getAttribute('aria-expanded')).toBe('false');
    m.item.dispose();
  });

  it('a phone has the chip while the Ancients are picked, where the line would lie on them or their words, and the line on a tap', () => {
    const m = mounted(true);
    m.screen.set(true, true);
    expect([lineSeen(), chipSeen()]).toEqual([false, true]);
    node('btn-match-stakes').click();
    expect([lineSeen(), chipSeen()]).toEqual([true, false]);
    vi.advanceTimersByTime(STAKES_SHOWN_MS);
    expect([lineSeen(), chipSeen()]).toEqual([false, true]);
    m.to('playing'); // the board has a place for the line
    expect([lineSeen(), chipSeen()]).toEqual([true, false]);
    m.item.dispose();
    const grown = mounted(true);
    grown.screen.set(true, true);
    grown.screen.set(true);
    expect([lineSeen(), chipSeen()]).toEqual([true, false]);
    grown.item.dispose();
  });

  it('a tap on the chip shows the line again for a few seconds; the chip keeps its place under it', () => {
    const m = mounted(true, 'playing');
    vi.advanceTimersByTime(STAKES_SHOWN_MS);
    node('btn-match-stakes').click();
    expect([lineSeen(), chipSeen()]).toEqual([true, false]);
    expect(node('btn-match-stakes').closest('[hidden]')).toBeNull(); // invisible, not gone: the chat below stays put
    expect(node('match-stakes').style.position).toBe('absolute');
    expect(node('btn-match-stakes').getAttribute('aria-expanded')).toBe('true');
    vi.advanceTimersByTime(STAKES_SHOWN_MS);
    expect([lineSeen(), chipSeen()]).toEqual([false, true]);
    m.item.dispose();
  });

  it('the chip takes taps and fits the strip left of the board (52 px); the line never takes a click', () => {
    mounted(true, 'playing');
    vi.advanceTimersByTime(STAKES_SHOWN_MS);
    const chip = node('btn-match-stakes');
    expect(chip.style.pointerEvents).toBe('auto');
    expect(parseFloat(chip.style.maxWidth)).toBeLessThanOrEqual(52);
    expect(parseFloat(chip.style.minWidth)).toBeGreaterThanOrEqual(44);
    expect(parseFloat(chip.style.minHeight)).toBeGreaterThanOrEqual(44);
    expect(parseFloat(chip.style.fontSize)).toBeGreaterThanOrEqual(11);
    expect(node('match-stakes').style.pointerEvents).toBe('none');
  });

  it('a placement game folds into ±0; a casual match shows neither', () => {
    const placement = mounted(true, 'playing', { ...META, pl: true } as RankedMeta);
    vi.advanceTimersByTime(STAKES_SHOWN_MS);
    expect(node('btn-match-stakes').textContent).toBe('±0');
    expect(node('btn-match-stakes').getAttribute('aria-label')).toBe('Ranked · Placement game: no rating change');
    placement.item.dispose();
    document.body.replaceChildren();
    const casual = mounted(true, 'playing', { a: A, b: B, mode: 'casual', v: 2, at: 1 });
    vi.advanceTimersByTime(STAKES_SHOWN_MS);
    expect([lineSeen(), chipSeen()]).toEqual([false, false]);
    casual.item.dispose();
  });

  it('follows the screen when it turns into a touch screen or back', () => {
    const m = mounted(false, 'playing');
    vi.advanceTimersByTime(STAKES_SHOWN_MS);
    expect([lineSeen(), chipSeen()]).toEqual([true, false]);
    m.screen.set(true);
    expect([lineSeen(), chipSeen()]).toEqual([false, true]);
    m.screen.set(false);
    expect([lineSeen(), chipSeen()]).toEqual([true, false]);
    m.item.dispose();
  });

  it('a window with the board of a phone counts as a touch screen', () => {
    const folds = (size: readonly [number, number]) => {
      windowSize(size);
      return touchScreen().matches();
    };
    expect([DESKTOP, TABLET, PHONE, [844, 390] as const].map(folds)).toEqual([false, false, true, true]);
    const small = (size: readonly [number, number]) => {
      windowSize(size);
      return touchScreen().small();
    };
    expect([DESKTOP, TABLET, PHONE, [844, 390] as const, [844, 550] as const].map(small)).toEqual([false, false, true, true, false]);
    windowSize(DESKTOP);
  });

  it('goes with the result, and leaves no timer behind', () => {
    const m = mounted(true, 'playing');
    m.to('ended');
    expect([lineSeen(), chipSeen()]).toEqual([false, false]);
    m.item.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });
});
