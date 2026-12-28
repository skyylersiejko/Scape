// Each card's picture is a file of the game, and prints the card's own numbers: the Storm Flyer (3/1) once had the
// Wasp's picture, which says 2|3.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { CARD_DEFS } from '../../src/game/constants';

const pictures = Object.values(CARD_DEFS).flatMap(({ id, imageUrl }) => (imageUrl ? [[id, imageUrl] as const] : []));

it.each(pictures)('%s has its picture', (_id, url) => {
  expect(existsSync(join(import.meta.dirname, '../../public/cards', url.split('/').at(-1)!))).toBe(true);
});

it('no two cards share one', () => {
  expect(new Set(pictures.map(([, url]) => url)).size).toBe(pictures.length);
});
