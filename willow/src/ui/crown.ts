// The champion's crown: whoever won the last Saturday Cup has it before their name, wherever the game
// shows that name, until the next cup is over. A name says with `data-name-of` whose it is, and one style
// rule for the page draws the crown there: no list has to know about the cup, or to draw itself again
// when the crown goes to somebody else.

import { CUP_CROWN_MIN, UID_RE } from '../net/contract';
import type { PageCup } from '../net/cup';
import { emblem } from './emblem';

/** Shows the crown from now on. Returns the function that takes it away. */
export function showCrown(cup: Pick<PageCup, 'winner' | 'subscribe'>): () => void {
  const sheet = document.createElement('style');
  document.head.append(sheet);
  let wearer: string | null = null;
  const draw = () => {
    const { winner } = cup;
    const next = winner && winner.p >= CUP_CROWN_MIN && UID_RE.test(winner.u) ? winner.u : null;
    if (next === wearer) return;
    wearer = next;
    sheet.textContent = wearer === null ? '' : ruleFor(wearer);
  };
  const off = cup.subscribe(draw);
  draw();
  return () => {
    off();
    sheet.remove();
  };
}

function ruleFor(uid: string): string {
  const crown = `[data-name-of="${uid}"]::before`;
  // The second `content` has words for screen readers; a browser that can't read it keeps the first.
  return `${crown} { content: ''; content: '' / 'Champion'; display: inline-block; width: 11px; height: 11px; margin-right: 5px; background: url(${emblem('crown', 1).toDataURL()}); image-rendering: pixelated; }
:is(h1, h2)${crown} { width: 22px; height: 22px; margin-right: 8px; background-size: 100%; }`;
}
