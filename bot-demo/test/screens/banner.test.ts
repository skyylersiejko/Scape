// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Navigate, Route } from '../../src/main';
import type { MatchmakingState } from '../../src/net/matchmaking';
import { BANNER_COUNTDOWN_S, mountMatchFoundBanner } from '../../src/screens/MatchFoundBanner';
import { FakeMatchmaker, HOSTILE, MID, OTHER_MID, paired, searching } from './lobby-fakes';

function setup(initial: MatchmakingState = { phase: 'idle' }, route: Route = { name: 'willow' }) {
  let current = route;
  const log: string[] = [];
  const mm = new FakeMatchmaker(initial, log);
  const navigate = vi.fn<Navigate>((next) => { log.push(`navigate:${next.name}`); });
  const banner = mountMatchFoundBanner(mm, { navigate, currentRoute: () => current });
  document.body.append(banner.element);
  return {
    mm,
    navigate,
    banner,
    log,
    /** Changes the route the way the router does: the hash, then a hashchange event. */
    goTo(next: Route): void {
      current = next;
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    },
    /** Changes the route before any hashchange has fired. */
    goToQuietly(next: Route): void {
      current = next;
    },
  };
}

function bannerEl(): HTMLElement {
  const node = document.getElementById('match-found-banner');
  if (!node) throw new Error('no banner');
  return node;
}

function text(selector: string): string | null {
  return document.querySelector(selector)?.textContent ?? null;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-03T12:00:00Z'));
});

afterEach(() => {
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('MatchFoundBanner', () => {
  it('a ranked pairing says what is at stake', () => {
    const { mm } = setup(searching(Date.now(), true));
    mm.set(paired('Guest-2042'));
    expect(document.getElementById('match-found-stakes')!.hidden).toBe(true);
    mm.set({ ...paired('Bob'), ranked: { win: 13, lose: 19, placement: false } } as MatchmakingState);
    expect(text('#match-found-text')).toBe(`Opponent found: Bob — joining in ${BANNER_COUNTDOWN_S} s`);
    expect(document.getElementById('match-found-stakes')!.hidden).toBe(false);
    expect(text('#match-found-stakes')).toBe('win +13 / lose −19');
    mm.set({ ...paired('Bob'), mid: 'OTHER', ranked: { win: 0, lose: 0, placement: true } } as MatchmakingState);
    expect(text('#match-found-stakes')).toBe('Placement game: no rating change');
  });

  it('stays hidden unless paired', () => {
    const { mm, navigate } = setup();
    expect(bannerEl().hidden).toBe(true);
    for (const state of [{ phase: 'joining' }, searching(Date.now(), true), { phase: 'error', message: 'x' }, { phase: 'idle' }] as MatchmakingState[]) {
      mm.set(state);
      expect(bannerEl().hidden, state.phase).toBe(true);
    }
    vi.advanceTimersByTime(30_000);
    expect(navigate).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('paired during Willow: names the opponent and counts down from 10 s, then opens the match', () => {
    const { mm, navigate, log } = setup(searching(Date.now(), true));
    mm.set(paired('Guest-2042'));
    expect(bannerEl().hidden).toBe(false);
    expect(text('#match-found-text')).toBe(`Opponent found: Guest-2042 — joining in ${BANNER_COUNTDOWN_S} s`);
    expect(text('#btn-match-found-join')).toBe('Join now');

    vi.advanceTimersByTime(1000);
    expect(text('#match-found-seconds')).toBe('9');
    vi.advanceTimersByTime(8000);
    expect(text('#match-found-seconds')).toBe('1');
    expect(navigate).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1000);
    expect(log).toEqual(['reset', 'navigate:match']);
    expect(navigate).toHaveBeenCalledWith({ name: 'match', mid: MID });
    expect(bannerEl().hidden).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(30_000);
    expect(navigate).toHaveBeenCalledTimes(1);
  });

  it('Join now opens the match at once', () => {
    const { mm, navigate, log } = setup();
    mm.set(paired());
    (document.getElementById('btn-match-found-join') as HTMLButtonElement).click();
    expect(log).toEqual(['reset', 'navigate:match']);
    expect(navigate).toHaveBeenCalledWith({ name: 'match', mid: MID });
    expect(bannerEl().hidden).toBe(true);
    vi.advanceTimersByTime(30_000);
    expect(navigate).toHaveBeenCalledTimes(1);
  });

  it('shows on the start screen too', () => {
    const { mm } = setup(undefined, { name: 'start' });
    mm.set(paired());
    expect(bannerEl().hidden).toBe(false);
  });

  it('is hidden on the lobby and match routes, and never opens the match from there', () => {
    for (const route of [{ name: 'lobby' }, { name: 'match', mid: OTHER_MID }] as Route[]) {
      const { mm, navigate, banner } = setup(undefined, route);
      mm.set(paired());
      expect(bannerEl().hidden, route.name).toBe(true);
      vi.advanceTimersByTime(30_000);
      expect(bannerEl().hidden, route.name).toBe(true);
      expect(navigate, route.name).not.toHaveBeenCalled();
      expect(mm.calls, route.name).toEqual([]);
      banner.destroy();
    }
  });

  it('appears when the player leaves the lobby while paired', () => {
    const { mm, goTo } = setup(searching(Date.now()), { name: 'lobby' });
    mm.set(paired());
    expect(bannerEl().hidden).toBe(true);
    goTo({ name: 'start' });
    expect(bannerEl().hidden).toBe(false);
    expect(text('#match-found-seconds')).toBe('10');
  });

  it('notices a route change before the hashchange event', () => {
    const { mm, goToQuietly } = setup(undefined, { name: 'lobby' });
    mm.set(paired());
    goToQuietly({ name: 'willow' });
    vi.advanceTimersByTime(250);
    expect(bannerEl().hidden).toBe(false);
  });

  it('keeps counting while on the lobby: coming back does not restart the countdown', () => {
    const { mm, goTo } = setup();
    mm.set(paired());
    vi.advanceTimersByTime(4000);
    expect(text('#match-found-seconds')).toBe('6');
    goTo({ name: 'lobby' });
    expect(bannerEl().hidden).toBe(true);
    vi.advanceTimersByTime(2000);
    goTo({ name: 'willow' });
    expect(bannerEl().hidden).toBe(false);
    expect(text('#match-found-seconds')).toBe('4');
  });

  it('a new pairing starts a new countdown', () => {
    const { mm, navigate } = setup();
    mm.set(paired('Guest-2042', MID));
    vi.advanceTimersByTime(4000);
    mm.set(paired('Guest-7777', OTHER_MID));
    expect(text('#match-found-seconds')).toBe('10');
    vi.advanceTimersByTime(10_000);
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledWith({ name: 'match', mid: OTHER_MID });
  });

  it('renders a hostile or missing name as text', () => {
    const { mm } = setup();
    mm.set(paired(HOSTILE));
    expect(text('#match-found-name')).toBe(HOSTILE);
    expect(document.querySelector('img')).toBeNull();
    mm.set(paired(null, OTHER_MID));
    expect(text('#match-found-text')).toBe('Opponent found: another player — joining in 10 s');
  });

  it('shows at once when created while already paired', () => {
    setup(paired());
    expect(bannerEl().hidden).toBe(false);
    expect(text('#match-found-seconds')).toBe('10');
  });

  it('destroy() stops listening and removes the banner', () => {
    const removed = vi.spyOn(window, 'removeEventListener');
    const { mm, navigate, banner, goTo } = setup();
    mm.set(paired());
    banner.destroy();
    expect(document.getElementById('match-found-banner')).toBeNull();
    expect(mm.listenerCount).toBe(0);
    expect(removed).toHaveBeenCalledWith('hashchange', expect.any(Function));
    expect(vi.getTimerCount()).toBe(0);
    goTo({ name: 'start' });
    vi.advanceTimersByTime(30_000);
    expect(navigate).not.toHaveBeenCalled();
    expect(mm.calls).toEqual([]);
    banner.destroy(); // twice is fine
  });
});
