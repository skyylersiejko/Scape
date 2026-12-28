// The print-and-play kit that scapecg.com offers (src/res/Scape_Kit.zip, made by tools/kit/build.mjs: npm run kit): the
// rule book, the deck list and the pictures in cards/ and nothing else; the pictures are the website's; the deck list
// is the game's deck; its rule book shows the website's words, all but those about games online; and it was made from
// the files as they are now.
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import rulebook from '../../../src/rulebook.json';
import { ANCIENTS, CARD_DEFS, buildStandardDeck } from '../../src/game/constants';
import { CARDS, DECK_TO_MTG, HOW_TO, PICTURES, RITUALS, TAGLINE, TERMS, deckList, expectedWords } from '../../tools/kit/lib/content.mjs';
import { SOURCES, fingerprint, printIn } from '../../tools/kit/lib/fingerprint.mjs';
import { NOT_PRINTED, printed } from '../../tools/kit/lib/rulebook.mjs';
import { readZip, writeZip } from '../../tools/kit/lib/zip.mjs';

const REPO = join(__dirname, '../../..');
const { entries, comment } = readZip(readFileSync(join(REPO, 'src/res/Scape_Kit.zip')));
const inKit = (name: string): Buffer | undefined => entries.find((entry) => entry.name === `Scape_Kit/${name}`)?.data;
const website = rulebook as Record<string, string[]>;
/** What the kit shows of the rule book. */
const book: Record<string, string[]> = printed(website);

describe('the print-and-play kit', () => {
  it('holds the rule book, the deck list and every picture in cards/, and nothing else', () => {
    const files = ['Scape_Rule_Book.pdf', 'decklist.txt', 'cards/', ...PICTURES.map(([name]) => name)];
    expect(entries.map((entry) => entry.name).sort()).toEqual(['Scape_Kit/', ...files.map((name) => `Scape_Kit/${name}`)].sort());
    // Each card by its name, the two backs, the logo.
    expect(PICTURES.map(([name]) => name)).toEqual([
      'cards/field_of_imagination.png', 'cards/cavern_of_the_see.png', 'cards/nest_of_swarm.png', 'cards/smoldering_volcano.png',
      'cards/misty_isle.png', 'cards/insect.png', 'cards/merfolk.png', 'cards/pondus.png', 'cards/cephalodon.png', 'cards/shroon.png',
      'cards/wasp.png', 'cards/cancel.png', 'cards/ignite.png', 'cards/grow.png', 'cards/spike.png', 'cards/landscape.png',
      'cards/back.png', 'cards/back_blank.png', 'cards/Scape_logo.png',
    ]);
  });

  it("has the website's pictures, byte for byte; only the blank back is the kit's own", () => {
    for (const [name, source] of PICTURES) expect(inKit(name)?.equals(readFileSync(join(REPO, source))), name).toBe(true);
    expect(PICTURES.filter(([, source]) => !source.startsWith('src/res/'))).toEqual([['cards/back_blank.png', 'willow/tools/kit/back_blank.png']]);
  });

  it("lists the game's deck, each card with its picture", () => {
    const text = inKit('decklist.txt')?.toString('utf8') ?? '';
    expect(text).toBe(deckList());
    const game = new Map<string, number>();
    for (const id of [...buildStandardDeck(), ...ANCIENTS]) game.set(CARD_DEFS[id].name, (game.get(CARD_DEFS[id].name) ?? 0) + 1);
    const listed = new Map([...text.matchAll(/^(\d+)x (.+?) {2,}cards\/[a-z_]+\.png$/gm)].map((m) => [m[2], Number(m[1])] as const));
    expect(listed).toEqual(game);
    expect(text).toContain(`Total: ${buildStandardDeck().length}\n`);
  });

  it('was made from the files as they are now: after a change to the rule book or the cards, npm run kit in willow', () => {
    expect(printIn(comment), 'the kit is out of date: run npm run kit in willow').toBe(fingerprint(REPO, PICTURES.map(([, source]) => source)));
  });

  it('is out of date after a change to a line that it shows, and not after one to a part that it leaves out', () => {
    const repo = mkdtempSync(join(tmpdir(), 'scape-kit-'));
    try {
      for (const file of SOURCES) cpSync(join(REPO, file), join(repo, file));
      const made = fingerprint(repo, []);
      const after = (edit: (rules: Record<string, string[]>) => void): string => {
        const rules = structuredClone(website);
        edit(rules);
        writeFileSync(join(repo, 'src/rulebook.json'), `${JSON.stringify(rules, null, 2)}\n`);
        return fingerprint(repo, []);
      };
      for (const part of NOT_PRINTED) {
        expect(after((rules) => rules[part].push('One line more.')), part).toBe(made);
        expect(after((rules) => { delete rules[part]; }), part).toBe(made);
      }
      for (const part of Object.keys(book)) expect(after((rules) => rules[part].push('One line more.')), part).not.toBe(made);
      // The rule book as it is again. Then one line more in each of the other files.
      expect(after(() => undefined)).toBe(made);
      for (const file of SOURCES.filter((name) => name !== 'src/rulebook.json')) {
        const text = readFileSync(join(repo, file), 'utf8');
        writeFileSync(join(repo, file), `${text}\n`);
        expect(fingerprint(repo, []), file).not.toBe(made);
        writeFileSync(join(repo, file), text);
      }
      expect(fingerprint(repo, [])).toBe(made);
    } finally {
      rmSync(repo, { recursive: true });
    }
  });

  it('leaves out what the rule book says of games online, and nothing else: its table has no computer', () => {
    expect(NOT_PRINTED).toEqual(['TIME_IN_ONLINE_GAMES']);
    expect(Object.keys(website).filter((part) => !(part in book))).toEqual(NOT_PRINTED);
    const words = expectedWords();
    for (const part of NOT_PRINTED) {
      expect(HOW_TO).not.toContain(part);
      expect(website[part].filter((line) => words.includes(line))).toEqual([]);
    }
  });

  it("shows every other line of the rule book, every ritual, card and term, and the Deck Proxy, in the website's words", () => {
    // Each line of the rule book in How to play, or leading the rituals, or standing with its ritual.
    const shown = new Set([
      ...HOW_TO.flatMap((section) => book[section].map((_, i) => `${section} ${i}`)),
      'RITUAL 0',
      ...RITUALS.map(({ line }) => line.join(' ')),
    ]);
    expect(Object.keys(book).flatMap((section) => book[section].map((_, i) => `${section} ${i}`)).filter((line) => !shown.has(line))).toEqual([]);
    const words = expectedWords();
    for (const line of Object.values(book).flat()) expect(words).toContain(line);
    for (const card of CARDS) expect(words).toEqual(expect.arrayContaining([card.name, card.text]));
    for (const [term, meaning] of TERMS) expect(words).toContain(`${term}: ${meaning}`);
    for (const line of DECK_TO_MTG) expect(words).toContain(line);
    // The terms and abilities are Rules.js's, which the website reads too; the cover's tagline is the website's.
    expect(readFileSync(join(REPO, 'src/components/HowTo/HowTo.js'), 'utf8')).toContain('import rules, { TERMS } from "./Rules";');
    expect(readFileSync(join(REPO, 'src/components/Cards/Cards.js'), 'utf8')).toContain('import { ABILITIES } from "../HowTo/Rules";');
    expect(readFileSync(join(REPO, 'src/components/Main/Main.js'), 'utf8')).toContain(TAGLINE);
  });

  it('has a PDF that tells nothing of where it was made', () => {
    const pdf = inKit('Scape_Rule_Book.pdf') ?? Buffer.alloc(0);
    expect(pdf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    const raw = pdf.toString('latin1');
    for (const local of ['/Users/', '/home/', '127.0.0.1', 'localhost', 'file:']) expect(raw.includes(local), local).toBe(false);
    expect((raw.match(/\/Type\s*\/Page\b(?!s)/g) ?? []).length).toBeGreaterThanOrEqual(8);
  });
});

describe("the kit's zip", () => {
  it('reads back what it wrote: files deflated or stored, folders, UTF-8 names, the comment', () => {
    const text = Buffer.from('Each deck will have the following:\n'.repeat(40), 'utf8');
    const noise = Buffer.from(Array.from({ length: 64 }, (_, i) => (i * 97) % 256));
    const zip = writeZip([['a/', null], ['a/b.txt', text], ['a/ü.bin', noise]], { comment: 'Made from: here' });
    const back = readZip(zip);
    expect(back.comment).toBe('Made from: here');
    expect(back.entries.map((entry) => entry.name)).toEqual(['a/', 'a/b.txt', 'a/ü.bin']);
    expect(back.entries[0].data.length).toBe(0);
    expect(back.entries[1].data.equals(text)).toBe(true);
    expect(back.entries[2].data.equals(noise)).toBe(true);
    expect(zip.length).toBeLessThan(text.length);
  });
});
