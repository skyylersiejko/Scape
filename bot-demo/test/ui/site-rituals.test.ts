// The rituals on the website (src/components/Rituals/rituals.json at the root of the repository) are the Rules tab's:
// the same names, kinds, rule book lines and cards, in the same order. The website shows each with its line of the rule
// book (src/rulebook.json), which both read. After a change to the rituals, `npx vitest run test/ui/site-rituals.test.ts -u`
// writes the file anew.
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { ENTRIES } from '../../src/ui/rulesLookup';

const rituals = ENTRIES.filter(e => e.kind === 'ritual');

it('the website lists the rituals of the Rules tab', async () => {
  const listed = rituals.map(({ title, meta, line, recipe }) => ({ name: title, meta, line, recipe }));
  await expect(`${JSON.stringify(listed, null, 2)}\n`).toMatchFileSnapshot('../../../src/components/Rituals/rituals.json');
});

it('the website has the icon of every card of a recipe', () => {
  const site = readFileSync(new URL('../../../src/components/Icon/Icon.js', import.meta.url), 'utf8');
  const icons = new Set(rituals.flatMap(({ recipe }) => recipe.flatMap(card => (card === 'or' ? [] : [card.icon]))));
  expect([...icons].filter(name => !site.includes(`"../../res/icons/${name}.svg"`))).toEqual([]);
});
