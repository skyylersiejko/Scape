// "Opponent found" banner for a player who is paired away from the lobby (Phase 0).
//
// A queued player can be paired at any moment, also while playing "Willow while you wait"
// (CONTRACT.md §6.2). The lobby shows a pairing itself and the match screen needs none, so
// this fixed banner shows only while mm is 'paired' and the route is neither lobby nor
// match: "Opponent found: <name> — joining in 10 s" with Join now. When the countdown ends,
// or on Join now, it resets mm and opens the match. A paired player must join within
// noShowMs (60 s) or the match is voided, so the countdown starts when the banner first
// shows for a pairing and moving between screens does not restart it.
//
// main.ts mounts it once and puts the element in the page, e.g.
//   document.body.append(mountMatchFoundBanner(mm, { navigate, currentRoute }).element);
// The element carries the `hidden` attribute whenever there is nothing to show.

import '../styles/lobby.css';
import type { Navigate, Route } from '../main';
import type { Matchmaker, MatchmakingState } from '../net/matchmaking';
import { el } from '../ui/dom';
import { stakesOf } from './lobby/RankedPanel';

/** Seconds the banner counts down before it opens the match. */
export const BANNER_COUNTDOWN_S = 10;
/** How often the banner checks the clock and the route while paired. */
const TICK_MS = 250;

export interface MatchFoundBannerDeps {
  readonly navigate: Navigate;
  /** The route on screen now, e.g. `() => parseRoute(location.hash) ?? { name: 'start' }`. */
  readonly currentRoute: () => Route;
}

export interface MatchFoundBanner {
  /** The banner; the caller puts it in the page (document.body). */
  readonly element: HTMLElement;
  /** Stops listening and removes the element. */
  destroy(): void;
}

export function mountMatchFoundBanner(mm: Matchmaker, deps: MatchFoundBannerDeps): MatchFoundBanner {
  const nameEl = el('span', { class: 'match-found-name', attrs: { id: 'match-found-name' } });
  const secondsEl = el('span', { class: 'match-found-seconds', attrs: { id: 'match-found-seconds', role: 'timer' } });
  const stakesEl = el('span', { class: 'match-found-stakes', attrs: { id: 'match-found-stakes', hidden: true } });
  const element = el('div', {
    class: 'match-found-banner',
    attrs: { id: 'match-found-banner', role: 'status', 'aria-live': 'polite', hidden: true },
  },
    el('span', { class: 'match-found-text', attrs: { id: 'match-found-text' } },
      'Opponent found: ', nameEl, ' — joining in ', secondsEl, ' s'),
    stakesEl,
    el('button', {
      class: 'btn-green match-found-join',
      attrs: { id: 'btn-match-found-join', type: 'button' },
      on: { click: () => join() },
    }, 'Join now'),
  );

  let state: MatchmakingState = mm.state();
  /** The pairing being counted down and when its countdown ends (Date.now() ms). */
  let countdown: { readonly mid: string; readonly deadline: number } | null = null;
  let ticker: ReturnType<typeof setInterval> | null = null;
  let destroyed = false;

  function update(): void {
    if (destroyed) return;
    if (state.phase !== 'paired') {
      countdown = null;
      element.hidden = true;
      stopTicker();
      return;
    }
    // Poll while paired: the route can change without a hashchange having fired yet.
    if (ticker === null) ticker = setInterval(update, TICK_MS);
    const route = deps.currentRoute();
    if (route.name === 'lobby' || route.name === 'match') {
      element.hidden = true;
      return;
    }
    if (countdown === null || countdown.mid !== state.mid) {
      countdown = { mid: state.mid, deadline: Date.now() + BANNER_COUNTDOWN_S * 1000 };
    }
    const left = Math.max(0, Math.ceil((countdown.deadline - Date.now()) / 1000));
    nameEl.textContent = state.opponent.name ?? 'another player';
    secondsEl.textContent = String(left);
    stakesEl.textContent = state.ranked ? stakesOf(state.ranked) : '';
    stakesEl.hidden = state.ranked === undefined;
    element.hidden = false;
    if (left === 0) join();
  }

  function join(): void {
    if (destroyed) return;
    const current = mm.state();
    if (current.phase !== 'paired') return;
    const mid = current.mid;
    countdown = null;
    element.hidden = true;
    stopTicker();
    mm.reset();
    state = mm.state();
    try {
      deps.navigate({ name: 'match', mid });
    } catch (error) {
      console.error('[scape] match-found banner: could not open the match:', error);
    }
  }

  function stopTicker(): void {
    if (ticker !== null) clearInterval(ticker);
    ticker = null;
  }

  const onHashChange = (): void => update();
  window.addEventListener('hashchange', onHashChange);
  const unsubscribe = mm.subscribe((next) => {
    state = next;
    update();
  });
  update();

  return {
    element,
    destroy(): void {
      if (destroyed) return;
      destroyed = true;
      unsubscribe();
      window.removeEventListener('hashchange', onHashChange);
      stopTicker();
      element.remove();
    },
  };
}
