// The fingerprint of what the kit is made from: the website's words and cards, the kit's own page, and the pictures.
// build.mjs writes it into the zip's comment; test/tools/kit.test.ts works it out again from the files as they are, and a
// difference means that the kit is out of date: npm run kit, in willow. The website's look (its stylesheets and
// typefaces) is left out: a change there alone does not make the kit wrong, and the next build takes it in.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { printed } from './rulebook.mjs';

/** The text files the kit is made from, under the repository. */
export const SOURCES = [
  'src/rulebook.json',
  'src/components/HowTo/Rules.js',
  'src/components/Rituals/rituals.json',
  'src/CardData.js',
  'willow/tools/kit/lib/content.mjs',
  'willow/tools/kit/page/rulebook.html',
  'willow/tools/kit/page/page.mjs',
  'willow/tools/kit/page/rulebook.css',
];

/** What counts of a source where that isn't its whole text, so that a kit with the same words in it stays up to date. */
const COUNTED = {
  // The parts that the kit prints.
  'src/rulebook.json': (text) => `${JSON.stringify(printed(JSON.parse(text)), null, 2)}\n`,
  // It takes them from rulebook.mjs, which counts as the rule book itself.
  'willow/tools/kit/lib/content.mjs': (text) => text.replace("'./rulebook.mjs'", "'../../../../src/rulebook.json'"),
};
function textOf(file, bytes) {
  const text = bytes.toString('utf8').replace(/\r\n/g, '\n');
  return COUNTED[file]?.(text) ?? text;
}

/** "sha256:…" over each source (its line ends made \n) and each picture (`pictures`: their paths under `repo`). */
export function fingerprint(repo, pictures) {
  const hash = createHash('sha256');
  for (const file of [...new Set([...SOURCES, ...pictures])].sort()) {
    const bytes = readFileSync(join(repo, file));
    hash.update(`${file}\0`);
    hash.update(SOURCES.includes(file) ? Buffer.from(textOf(file, bytes), 'utf8') : bytes);
    hash.update('\0');
  }
  return `sha256:${hash.digest('hex')}`;
}

/** The fingerprint as the zip's comment carries it, and how to find it there. */
export const commentOf = (print) => `Scape print-and-play kit (scapecg.com). Made from: ${print}`;
export const printIn = (comment) => /Made from: (sha256:[0-9a-f]{64})/.exec(comment)?.[1] ?? null;
