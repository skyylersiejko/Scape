// The page itself (index.html): its name, which a tab, a bookmark and the desktop app's window show,
// and its picture, which has to be among the game's files.
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const file = (path: string) => fileURLToPath(new URL(`../../${path}`, import.meta.url));

it('is called Scape and has its picture', () => {
  const page = readFileSync(file('index.html'), 'utf8');
  expect(/<title>(.*)<\/title>/.exec(page)?.[1]).toBe('Scape');
  const icon = /<link rel="icon" type="image\/png" href="\/(.+?)"/.exec(page)?.[1];
  expect([icon, existsSync(file(`public/${icon}`))]).toEqual(['cards/Scape_logo_noText.png', true]);
});
