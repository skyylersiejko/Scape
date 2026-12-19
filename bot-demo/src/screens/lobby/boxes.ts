// The two boxes of the Play tab: the big cards (Quick play, Ranked, Willow), each a way to play with
// its one button at the foot, and the small ones under them. The lobby and its panels build theirs
// here, so that they are made alike. lobby.css lays them out.

import { el, type Child } from '../../ui/dom';
import { emblem, type EmblemName } from '../../ui/emblem';

export interface PlayCardParts {
  readonly id: string;
  readonly heading: string;
  /** The card's own color: the heading's, and its button's. */
  readonly color: 'green' | 'gold' | 'cyan';
  readonly art: Child;
  readonly text: Child;
  readonly button: HTMLElement;
  /** After the button, e.g. what went wrong. */
  readonly after?: Child;
}

/** A way to play. Its heading has the id `<id>-heading`. */
export function playCard({ id, heading, color, art, text, button, after }: PlayCardParts): HTMLElement {
  return el('section', { class: ['lobby-card', `is-${color}`], attrs: { id, 'aria-labelledby': `${id}-heading` } },
    el('h2', { class: 'lobby-card-title', attrs: { id: `${id}-heading` } }, heading),
    el('div', { class: 'lobby-card-art' }, art),
    text, button, after);
}

export interface TileParts {
  readonly id: string;
  readonly emblem: EmblemName;
  readonly heading: Child;
  readonly text: Child;
  readonly button?: HTMLElement;
}

/** A small box: a picture, a heading with the id `<id>-heading`, a line, and what can be pressed. */
export function tile({ id, emblem: picture, heading, text, button }: TileParts): HTMLElement {
  return el('section', { class: 'lobby-tile', attrs: { id, 'aria-labelledby': `${id}-heading` } },
    emblem(picture, 3),
    el('div', { class: 'lobby-tile-text' }, el('h2', { class: 'lobby-tile-title', attrs: { id: `${id}-heading` } }, heading), text),
    button);
}
