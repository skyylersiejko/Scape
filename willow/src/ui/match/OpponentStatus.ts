// The opponent's connection, at the top of the match screen. While they are away and this client
// will claim the win for it (match/online/abandon.ts), a banner counts down to that claim. When
// they come back, it says so.
import { getPending } from '../../game/pending';
import type { MatchChromeContext, MatchChromeItem, MountedItem } from '../../screens/match/chrome';
import '../../styles/match-status.css';
import { el, say } from '../dom';

/** How long "… is back." stays. */
export const OPPONENT_BACK_MS = 3_000;

export const opponentStatus: MatchChromeItem = { id: 'opponent-status', slot: 'top', order: 10, mount: mountOpponentStatus };

/** The away banner's text: `secondsLeft` until this client claims the win by abandon. */
export function awayText(opponentName: string | null, secondsLeft: number): string {
  return `${opponentName ?? 'Your opponent'} left the match. You win in ${secondsLeft}s unless they come back.`;
}
/** And while the game waits for this player. A phone held sideways has no room for it: the countdown beside it shows it (phone.css). */
const STILL_RUNS = ' Your time for the turn still runs.';

export function mountOpponentStatus(ctx: Pick<MatchChromeContext, 'session' | 'resilience'>): MountedItem {
  const { session } = ctx;
  /** The player has read that the opponent is away, so they are told of the return as well. */
  let told = false;
  let tickTimer: ReturnType<typeof setInterval> | null = null;
  let backTimer: ReturnType<typeof setTimeout> | undefined;

  const words = el('span');
  const stillRuns = el('span', { class: 'still-runs' });
  const countdown = el('p', { class: 'match-clock', attrs: { id: 'match-opponent-away', hidden: true, 'aria-live': 'off' } }, words, stillRuns);
  const away = el('div', { class: 'match-notice', attrs: { hidden: true } }, el('strong', null, 'Opponent disconnected'), countdown);
  const back = el('div', { class: 'match-notice is-good', attrs: { id: 'match-opponent-back', hidden: true } });

  /** Ms until this client's claim; null while there is none to count down to. */
  function untilClaim(): number | null {
    const view = ctx.resilience?.view().abandon;
    if (!view?.opponentOff || !view.willClaim || view.claimAt === null) return null;
    return Math.max(0, view.claimAt - session.serverNow());
  }

  function draw(): void {
    const left = untilClaim();
    away.hidden = countdown.hidden = left === null;
    if (left === null) {
      stopTicking();
      return;
    }
    told = true;
    hideBack();
    const state = session.state();
    const asked = state !== null && (getPending(state)?.actors.includes(session.viewerUid) ?? false);
    say(words, awayText(session.opponent.name, Math.ceil(left / 1000)));
    say(stillRuns, asked ? STILL_RUNS : '');
    tickTimer ??= setInterval(draw, 1000);
  }

  function stopTicking(): void {
    if (tickTimer !== null) clearInterval(tickTimer);
    tickTimer = null;
  }

  function hideBack(): void {
    clearTimeout(backTimer);
    back.hidden = true;
  }

  return {
    el: el('div', { class: 'match-notices', attrs: { role: 'status' } }, away, back),
    update() {
      draw();
      if (!told || session.opponentPresence()?.on !== true) return;
      told = false;
      if (session.phase !== 'playing') return; // the match is over: the result says it all
      back.textContent = `${session.opponent.name ?? 'Your opponent'} is back.`;
      back.hidden = false;
      backTimer = setTimeout(hideBack, OPPONENT_BACK_MS);
    },
    dispose() {
      stopTicking();
      clearTimeout(backTimer);
    },
  };
}
