// Why the player's countdown is short: they have had the turn for almost 3 minutes, and the turn
// window (CONTRACT.md §6.8) ends the step before its usual 30 seconds are over. The words and when
// they apply come from match/online/deadlines.ts; they change only with the head, so update() is
// enough and no timer is needed.
import { turnWindowNotice } from '../../match/online/deadlines';
import type { MatchChromeContext, MatchChromeItem, MountedItem } from '../../screens/match/chrome';
import '../../styles/match-status.css';
import { el } from '../dom';
import { say } from './ConnectionBanner';

export const turnWindowItem: MatchChromeItem = { id: 'turn-window', slot: 'top', order: 20, mount: mountTurnWindowNotice };

export function mountTurnWindowNotice(ctx: Pick<MatchChromeContext, 'session' | 'resilience'>): MountedItem {
  const box = el('div', { class: 'match-window-notice', attrs: { id: 'turn-window-notice', role: 'status', hidden: true } });
  return {
    el: box,
    update() {
      const turn = ctx.resilience?.view().turn;
      const text = turn ? turnWindowNotice(turn, ctx.session.limits) : null;
      box.hidden = text === null;
      say(box, text ?? '');
    },
    dispose() {},
  };
}
