// The blockers of a fight on the wide board: each one stands in front of the attacker it blocks, the player's right
// under it, the other player's right over it, so that a block looks like one. Its place in its row stays, dashed.
// The card is still its row's (view.ts puts it into its place there); here it is only moved, by what the board
// measures once it is drawn. The lines from blocker to attacker are blockLines.ts.
import type { CardId, Uid } from '../../game/actions/types';
import { getOpponentState, getPlayerState } from '../../game/engine';
import { opponentOf } from '../../game/pending';
import { inPlay } from '../../game/rules';
import type { GameState } from '../../types';

export interface Block { readonly blocker: CardId; readonly attacker: CardId }

/** The blocks of `uid` in this fight, until its damage. One whose blocker or attacker has left play is none any more. */
export function blocksOf(gs: GameState, uid: Uid): Block[] {
  if (gs.phase !== 'combat') return [];
  const mine = getPlayerState(gs, uid);
  const there = new Set([...inPlay(mine), ...inPlay(getOpponentState(gs, uid))].map((c) => c.id));
  return Object.entries(mine.blockers)
    .map(([blocker, attacker]) => ({ blocker, attacker }))
    .filter((b) => there.has(b.blocker) && there.has(b.attacker));
}

/** How far a blocker reaches over its attacker's edge, and over its own row's while there is room, in its height. */
const OVER = 0.1;
const BACK = 0.06;
/** The most it covers of any card in its attacker's row, in that one's height: where the rows are close it reaches over its own instead. */
const COVER = 0.24;
/** From one blocker to the next where they stand close, in their width: the numbers of each stay in view. */
const APART = 0.78;
/** Between the blockers and what stands beside them in the line between the sides, px. */
const CLEAR = 10;

/** Moves the blockers of both sides in `root` in front of their attackers, as the board stands now. */
export function standBlockers(root: HTMLElement, gs: GameState, uid: Uid): void {
  stand(root, blocksOf(gs, uid), 'under');
  stand(root, blocksOf(gs, opponentOf(gs, uid)), 'over');
}

function stand(root: HTMLElement, blocks: readonly Block[], side: 'under' | 'over'): void {
  const cards = blocks.flatMap(({ blocker, attacker }) => {
    // Only the wide board gives a blocker a place of its own to leave.
    const card = root.querySelector<HTMLElement>(`.being-slot > [data-id="${blocker}"]`);
    const other = root.querySelector(`[data-id="${attacker}"]`);
    // An attacker that its player has put into the ritual zone stands in no row.
    const row = other?.closest('.fan');
    if (!card || !other || !row) return [];
    const to = other.getBoundingClientRect();
    const theirs = [...row.querySelectorAll('.card')].map((c) => c.getBoundingClientRect());
    const least = side === 'under' ? Math.max(...theirs.map((r) => r.bottom - r.height * COVER)) : Math.min(...theirs.map((r) => r.top + r.height * COVER));
    return [{ card, to, least, place: card.parentElement!.getBoundingClientRect(), middle: to.left + to.width / 2 }];
  }).sort((a, b) => a.middle - b.middle);
  if (cards.length === 0) return;

  // Never over whose turn it is, nor over the buttons: those are pressed next. And no further than the other player's
  // beings, the longer row of the two: what stands beside it stays clear.
  const { width, height } = cards[0].place;
  const row = root.querySelector('#opp-being-zone')!.getBoundingClientRect();
  const min = Math.max(row.left, (root.querySelector('.center-turn-label')?.getBoundingClientRect().right ?? 0) + CLEAR);
  const max = Math.min(row.right, (root.querySelector('.action-bar')?.getBoundingClientRect().left ?? Infinity) - CLEAR) - width;
  const lefts = spread(cards.map((c) => c.middle - width / 2), min, max, width * APART);
  cards.forEach(({ card, place, to, least }, i) => {
    const top = side === 'under'
      ? Math.max(Math.min(to.bottom - height * OVER, place.top + height * BACK - height), least)
      : Math.min(Math.max(to.top + height * OVER, place.top + height), least) - height;
    card.style.translate = `${Math.round(lefts[i] - place.left)}px ${Math.round(top - place.top)}px`;
    card.style.zIndex = String(20 + i);
  });
}

/** `lefts`, which rise, each moved as little as it takes for all to be `gap` apart, or as far as there is room, from `min` to `max`. */
export function spread(lefts: readonly number[], min: number, max: number, gap: number): number[] {
  const steps = lefts.length - 1;
  const far = Math.max(min, max);
  const apart = steps > 0 ? Math.min(gap, (far - min) / steps) : 0;
  // Those that are too close become one group, which stands around the middle of where its cards want to be.
  const groups: Array<{ sum: number; n: number }> = [];
  lefts.forEach((left, i) => {
    let group = { sum: left - i * apart, n: 1 };
    for (let before = groups.at(-1); before && before.sum / before.n > group.sum / group.n; before = groups.at(-1)) {
      group = { sum: before.sum + group.sum, n: before.n + group.n };
      groups.pop();
    }
    groups.push(group);
  });
  return groups.flatMap(({ sum, n }) => Array<number>(n).fill(sum / n)).map((at, i) => Math.min(Math.max(at, min), far - steps * apart) + i * apart);
}
