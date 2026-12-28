// Faces of the game's beings, cut from the pictures of their own cards: the game has no other
// pictures of them. A card's picture is 512 x 512, and draws every pixel of the painting 8 wide; a
// face is a square of 24 of those pixels, so at 24, 48, 72 … px wide each of them comes out whole.
//
// A player's picture is one of them in a frame. It is stored as two characters (contract.ts
// PICTURE_RE), and who has not chosen one still has one, always the same: it follows from the uid.

import { el } from './dom';

const PIXEL = 8;
const CARD_PIXELS = 512 / PIXEL;
const FACE_PIXELS = 24;

/** Where each face is on its card: the picture's name, and the upper left corner in pixels of the painting. */
const FACES = {
  merfolk: { card: 'being_two', x: 17, y: 10 },
  wasp: { card: 'being_flyer', x: 18, y: 7 },
  insect: { card: 'being_one', x: 20, y: 9 },
  cephalodon: { card: 'being_four', x: 20, y: 11 },
  shroon: { card: 'being_five', x: 19, y: 8 },
  pondus: { card: 'being_three', x: 19, y: 13 },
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

/** The first character of a picture, and who it is. */
export const PICTURE_FACES = [['a', 'merfolk'], ['b', 'wasp'], ['c', 'insect'], ['d', 'cephalodon'], ['e', 'shroon'], ['f', 'pondus']] as const;
/** The second one, its frame: a name for the choice, and the color. */
export const PICTURE_FRAMES = [
  ['0', 'green', '#68e246'],
  ['1', 'ice', '#a7e6e5'],
  ['2', 'gold', '#ffd700'],
  ['3', 'red', '#ff2d55'],
  ['4', 'purple', '#a855f7'],
  ['5', 'orange', '#e8632c'],
  ['6', 'bone', '#f3ead2'],
] as const;

/** The picture of a player: the one that was chosen, or else the one that follows from the uid. */
export function pictureOf(uid: string, chosen: string | null): string {
  if (chosen !== null) return chosen;
  const sum = [...uid].reduce((n, char) => (n * 31 + char.charCodeAt(0)) >>> 0, 0);
  return PICTURE_FACES[sum % PICTURE_FACES.length][0] + PICTURE_FRAMES[Math.floor(sum / PICTURE_FACES.length) % PICTURE_FRAMES.length][0];
}

/** A player's picture: the face `size` px wide, the frame around it. Decoration, like the face alone. */
export function picture(code: string, size: number): HTMLElement {
  const [, face] = PICTURE_FACES.find(([id]) => id === code[0]) ?? PICTURE_FACES[0];
  const [, , color] = PICTURE_FRAMES.find(([id]) => id === code[1]) ?? PICTURE_FRAMES[0];
  return el('span', {
    class: 'picture',
    attrs: { 'aria-hidden': 'true', 'data-picture': code, style: `border:${size >= 72 ? 4 : 2}px solid ${color}` },
  }, portrait(face, size));
}
