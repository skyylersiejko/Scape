// What the player has to know about their time in an online match (CONTRACT.md §6.8), just below the countdown: that they
// lose when it runs out now, that the game goes on without them until the turn ends, that extra time runs, that little is
// left of their game clock. The clocks themselves are on the board (screens/GameScreen.ts); the words are here.
import { clockView, timeUp, turnLeftInAll } from '../../game/clock';
import { getPending } from '../../game/pending';
import type { Uid } from '../../game/actions/types';
import type { MatchChromeContext, MatchChromeItem, MountedItem } from '../../screens/match/chrome';
import type { GameState } from '../../types';
import '../../styles/match-status.css';
import { el, say } from '../dom';

export const timeNoticeItem: MatchChromeItem = { id: 'time-notice', slot: 'top', order: 20, mount: mountTimeNotice };

/** From here on the player is told how little is left of their game clock. */
export const GAME_CLOCK_LOW_MS = 60_000;
/** How often the words are looked at: they change with the time, not only with a move. */
const TICK_MS = 500;

const seconds = (ms: number): string => `${Math.round(ms / 1000)} seconds`;
const extraTimes = (n: number): string => (n === 0 ? 'This is your last one.' : `You have ${n} more after it.`);

/** What `viewer` is told about their time at `now`; null for nothing. The most pressing thing alone. */
export function timeNotice(state: GameState | null, viewer: Uid, now: number): string | null {
  const cfg = state?.cfg?.clock;
  const clock = state?.clocks?.[viewer];
  const view = state && clockView(state, viewer, now);
  if (!state || !cfg || !clock || !view || !getPending(state)) return null;
  if (view.asked) {
    const end = timeUp(state, true);
    if (end === 'time' && view.game < GAME_CLOCK_LOW_MS) return 'Your game clock is running out: at 0:00 you lose.';
    // In the last stretch only: before it they have extra time.
    if (end === 'afk' && view.rope !== null && view.extra === 0) return "Play or pass now: you haven't for a while, and you lose when this time is up.";
  }
  // A later step of the turn can add time, and then the game asks them again.
  if (turnLeftInAll(clock, cfg) <= 0) return 'Your time is up: the game passes for you until you get more time or the turn ends.';
  // The clock has run into an extra time that it had not at the start of this wait.
  if (view.asked && view.extra < clock.extra) return `Extra time: ${seconds(cfg.extraMs)} more. ${extraTimes(view.extra)}`;
  return view.game < GAME_CLOCK_LOW_MS ? 'Less than a minute is left on your game clock: at 0:00 you lose.' : null;
}

/** Whether `viewer`'s own rope burns; null while the game waits for the other player, for it is the same rope that goes on afterwards. */
export function ropeBurns(state: GameState | null, viewer: Uid, now: number): boolean | null {
  const view = state && getPending(state) && clockView(state, viewer, now);
  if (!view) return false;
  return view.asked ? view.rope !== null && view.rope > 0 : null;
}

export function mountTimeNotice(ctx: { readonly session: Pick<MatchChromeContext['session'], 'state' | 'serverNow' | 'viewerUid' | 'phase'> }): MountedItem {
  const { session } = ctx;
  const box = el('div', { class: 'match-time-notice', attrs: { id: 'time-notice', hidden: true } });
  /** The rope is a picture and a sound: these are its words, for a screen reader alone. */
  const rope = el('p', { class: 'match-time-rope', attrs: { id: 'time-rope' } });
  const update = (): void => {
    // A match without a winner has ended too: its state still names a player to act.
    const state = session.phase === 'playing' ? session.state() : null;
    const text = timeNotice(state, session.viewerUid, session.serverNow());
    box.hidden = text === null;
    say(box, text ?? '');
    const burns = ropeBurns(state, session.viewerUid, session.serverNow());
    const ropeMs = state?.cfg?.clock?.ropeMs;
    if (burns !== null) say(rope, burns && ropeMs !== undefined ? `${seconds(ropeMs)} left.` : '');
  };
  const tick = setInterval(update, TICK_MS);
  // The place that is read aloud is there before its words, or a screen reader says nothing.
  return { el: el('div', { class: 'match-time', attrs: { role: 'status' } }, box, rope), update, dispose: () => clearInterval(tick) };
}
