// What the player does in an online match, for their achievements (net/achievements.ts). Draws
// nothing; it is an item so that it follows the match exactly as long as that is on screen.

import { achievementsOfPage, recordFeats } from '../../net/achievements';
import type { MatchChromeItem } from './chrome';

export const matchFeats: MatchChromeItem = {
  id: 'feats',
  slot: 'top',
  order: 91,
  mount({ controller, session }) {
    const stop = recordFeats(controller);
    return {
      update() {
        const { kind } = session.outcome;
        // A finished game, whoever won it. The match is the proof, so the server has to know the result.
        if (kind === 'claimed' || kind === 'final') achievementsOfPage().unlock('first', session.mid);
      },
      dispose: stop,
    };
  },
};
