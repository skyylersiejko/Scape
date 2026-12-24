// @vitest-environment happy-dom
// The lobby's placement games against Willow (N20.10): the offer of a ranked search in placement that has found
// nobody in the matchmaker's first try, the question before it, the way into the game, and the count back in the
// lobby. Fakes for the matchmaker and for net/willowPlacement.ts (its own tests: test/net/willow-placement.test.ts).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MatchmakingState } from '../../src/net/matchmaking';
import type { LobbyPlacement, PlacementGame, PlacementStart } from '../../src/net/willowPlacement';
import {
  LobbyScreen, PLACEMENT_CONFIRM_TEXT, PLACEMENT_ERRORS, PLACEMENT_OFFER_AFTER_MS, placementOfferText,
} from '../../src/screens/LobbyScreen';
import { FakeMatchmaker, fakeContext, fakeOnline, paired, searching } from './lobby-fakes';

const GAME_5: PlacementGame = { game: 5, of: 10 };

/** net/willowPlacement.ts as the lobby sees it, driven by the test. */
function fakePlacement(next: PlacementGame | null = GAME_5, counted: Promise<PlacementGame | null> = Promise.resolve(null)) {
  const watchers = new Set<(next: PlacementGame | null) => void>();
  let current = next;
  let answer: ((start: PlacementStart) => void) | null = null;
  const fake = {
    starts: 0,
    placement: {
      watch(listener) {
        watchers.add(listener);
        listener(current);
        return () => { watchers.delete(listener); };
      },
      settle: () => counted,
      start() {
        fake.starts += 1;
        return new Promise<PlacementStart>((resolve) => { answer = resolve; });
      },
    } satisfies LobbyPlacement,
    tell(next: PlacementGame | null) {
      current = next;
      for (const listener of [...watchers]) listener(next);
    },
    answer(start: PlacementStart) {
      answer?.(start);
      answer = null;
    },
    watching: () => watchers.size,
  };
  return fake;
}

function setup(initial: MatchmakingState, placement = fakePlacement()) {
  const log: string[] = [];
  const fake = fakeContext(log);
  const mm = new FakeMatchmaker(initial, log);
  const screen = new LobbyScreen(fake.ctx, mm, { subscribeOnline: fakeOnline().subscribe, placement: placement.placement });
  document.body.replaceChildren(screen.getElement());
  return { ...fake, log, mm, screen, placement };
}

const ranked = (since: number): MatchmakingState => ({ phase: 'searching', since, willow: false, mode: 'ranked' });
const $ = (selector: string) => document.querySelector<HTMLElement>(selector);
const text = (selector: string) => $(selector)?.textContent ?? null;
const offer = () => $('#btn-lobby-placement') as HTMLButtonElement | null;
const off = (...selectors: string[]) => selectors.map((selector) => ($(selector) as HTMLButtonElement).disabled);

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-24T12:00:00Z'));
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('the offer', () => {
  it('comes once the matchmaker\'s first try has found nobody, beside the search', () => {
    const { ctx } = setup(ranked(Date.now() + 5_000)); // now on the server clock
    expect(offer()).toBeNull();
    vi.advanceTimersByTime(PLACEMENT_OFFER_AFTER_MS - 1);
    expect(offer()).toBeNull();
    vi.advanceTimersByTime(2);
    expect(offer()!.textContent).toBe('Play Willow as placement game 5/10');
    expect(text('#lobby-search-about')).toBe(placementOfferText(GAME_5));
    expect(text('#lobby-search-about')).toBe('No ranked opponent yet. You can play this placement game against Willow: it counts as game 5 of 10 and changes no rating.');
    expect([...$('.lobby-search-buttons')!.children].map((b) => b.id)).toEqual(['btn-lobby-placement', 'btn-lobby-willow-wait', 'btn-lobby-cancel']);
    expect(ctx.serverNow()).toBeGreaterThan(0);
  });

  it('is there at once for a search that is older', () => {
    setup(ranked(Date.now() - 60_000));
    expect(offer()).not.toBeNull();
  });

  it('never comes to a casual search, nor to a player who is placed, and goes when the player is placed', () => {
    const casual = setup(searching(Date.now() - 60_000));
    expect(offer()).toBeNull();
    casual.screen.destroy();

    const placed = fakePlacement(null);
    setup(ranked(Date.now() - 60_000), placed);
    expect(offer()).toBeNull();
    placed.tell(GAME_5);
    expect(offer()).not.toBeNull();
    placed.tell(null);
    expect(offer()).toBeNull();
  });
});

describe('taking it', () => {
  it('asks first; Keep searching leaves the search as it was', () => {
    const { mm, placement } = setup(ranked(Date.now() - 60_000));
    offer()!.click();
    expect(text('#lobby-placement-dialog-title')).toBe('Play placement game 5 of 10 against Willow?');
    expect(text('#lobby-placement-dialog-text')).toBe(PLACEMENT_CONFIRM_TEXT);
    expect(text('#lobby-placement-dialog-text')).toBe("Your search ends. Play it to the end: a game you leave or concede doesn't count.");
    expect([text('#btn-lobby-placement-dialog-cancel'), text('#btn-lobby-placement-dialog-confirm')]).toEqual(['Keep searching', 'Play']);
    $('#btn-lobby-placement-dialog-cancel')!.click();
    expect($('#lobby-placement-dialog')).toBeNull();
    expect(placement.starts).toBe(0);
    expect(mm.state()).toMatchObject({ phase: 'searching', mode: 'ranked' });
  });

  it('Play starts it; once the search is over the Willow route opens in the lobby\'s place', async () => {
    const { mm, log, placement } = setup(ranked(Date.now() - 60_000));
    offer()!.click();
    $('#btn-lobby-placement-dialog-confirm')!.click();
    await flush();
    expect(placement.starts).toBe(1);
    expect(text('#lobby-mm-status')).toBe('Starting the placement game…');
    expect(off('#btn-lobby-placement', '#btn-lobby-willow-wait', '#btn-lobby-cancel')).toEqual([true, true, true]);
    mm.finishLeaveWith(true); // what the real start does first
    placement.answer('started');
    await flush();
    expect(log.at(-1)).toBe('navigate:placement:replace');
  });

  it('refused, the search goes on and the line says so', async () => {
    const { mm, placement } = setup(ranked(Date.now() - 60_000));
    offer()!.click();
    $('#btn-lobby-placement-dialog-confirm')!.click();
    await flush();
    placement.answer('refused');
    await flush();
    expect(mm.state()).toMatchObject({ phase: 'searching' });
    expect(text('#lobby-placement-error')).toBe(PLACEMENT_ERRORS.refused);
    expect(off('#btn-lobby-placement', '#btn-lobby-willow-wait', '#btn-lobby-cancel')).toEqual([false, false, false]);
  });

  it('a search that ended without a game says to search again, until the next search', async () => {
    const { mm, placement } = setup(ranked(Date.now() - 60_000));
    offer()!.click();
    $('#btn-lobby-placement-dialog-confirm')!.click();
    await flush();
    mm.finishLeaveWith(true);
    placement.answer('failed');
    await flush();
    expect(text('#lobby-placement-error')).toBe(PLACEMENT_ERRORS.failed);
    expect(($('#btn-lobby-play') as HTMLButtonElement).disabled).toBe(false);
    $('#btn-lobby-play')!.click();
    expect($('#lobby-placement-error')).toBeNull();
  });

  it('a pairing meanwhile closes the question', () => {
    const { mm, placement } = setup(ranked(Date.now() - 60_000));
    offer()!.click();
    expect($('#lobby-placement-dialog')).not.toBeNull();
    mm.set(paired());
    expect($('#lobby-placement-dialog')).toBeNull();
    expect(placement.starts).toBe(0);
  });

  it('leaving the lobby closes the question and stops the watch', () => {
    const { screen, placement } = setup(ranked(Date.now() - 60_000));
    offer()!.click();
    screen.destroy();
    expect($('#lobby-placement-dialog')).toBeNull();
    expect(placement.watching()).toBe(0);
    expect(placement.starts).toBe(0);
  });
});

describe('back in the lobby', () => {
  it('a placement game counted as the lobby opens is said, until the next search', async () => {
    setup({ phase: 'idle' }, fakePlacement(GAME_5, Promise.resolve({ game: 5, of: 10 })));
    await flush();
    expect(text('#lobby-placement-counted')).toBe('Placement game 5 of 10 counted.');
    expect(($('#btn-lobby-play') as HTMLButtonElement).disabled).toBe(false);
    $('#btn-lobby-play')!.click();
    expect($('#lobby-placement-counted')).toBeNull();
  });

  it('placement games that cannot be followed cost the offer, never the lobby', async () => {
    const broken = fakePlacement();
    broken.placement.watch = () => { throw new TypeError('no database here'); };
    setup(ranked(Date.now() - 60_000), broken);
    await flush();
    expect($('#lobby-screen')).not.toBeNull();
    expect(text('#btn-lobby-cancel')).toBe('Cancel');
    expect(offer()).toBeNull();
  });

  it('a count that fails says nothing', async () => {
    setup({ phase: 'idle' }, fakePlacement(GAME_5, Promise.reject(new Error('offline'))));
    await flush();
    expect($('#lobby-matchmaking')!.textContent).toBe('');
  });
});
