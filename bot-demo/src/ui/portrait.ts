// Faces of the game's beings, cut from the pictures of their own cards: the game has no other
// pictures of them. A card's picture is 512 x 512, and draws every pixel of the painting 8 wide; a
// face is a square of 24 of those pixels, so at 24, 48, 72 … px wide each of them comes out whole.

import { el } from './dom';

const PIXEL = 8;
const CARD_PIXELS = 512 / PIXEL;
const FACE_PIXELS = 24;

/** Where each face is on its card: the picture's name, and the upper left corner in pixels of the painting. */
const FACES = {
  merfolk: { card: 'being_two', x: 17, y: 10 },
  pondus: { card: 'being_three', x: 19, y: 13 },
  shroon: { card: 'being_five', x: 19, y: 8 },
} as const;
export type Face = keyof typeof FACES;

/** `face`, `size` px wide and high. Only decoration: hidden from screen readers. */
export function portrait(face: Face, size: number): HTMLElement {
  const { card, x, y } = FACES[face];
  const scale = size / FACE_PIXELS;
  return el('span', {
    class: 'portrait',
    attrs: {
      'aria-hidden': 'true',
      'data-face': face,
      style: `width:${size}px;height:${size}px;background-image:url("${import.meta.env.BASE_URL}cards/${card}.png");`
        + `background-size:${CARD_PIXELS * scale}px;background-position:${-x * scale}px ${-y * scale}px`,
    },
  });
}
