// What the print-and-play kit's rule book and deck list say, all from the website's own files, so that the kit says what
// scapecg.com and the game's Rules tab say, word for word: the rule book (src/rulebook.json), the rituals
// (src/components/Rituals/rituals.json), the cards (src/CardData.js), and the terminology, abilities and Deck Proxy of
// src/components/HowTo/Rules.js. page/page.mjs draws it, build.mjs writes the kit from it (npm run kit), and
// test/tools/kit.test.ts checks it. Its imports are Vite's: the pictures come in as their addresses.
import rulebook from '../../../../src/rulebook.json';
import rules, { ABILITIES, DECK_TO_MTG, TERMS } from '../../../../src/components/HowTo/Rules.js';
import CardData from '../../../../src/CardData.js';
import RITUALS from '../../../../src/components/Rituals/rituals.json';
import logo from '../../../../src/res/Scape_logo.png';
import back from '../../../../src/res/scape_back_logo.png';
import backBlank from '../back_blank.png';

export { rulebook, RITUALS, TERMS, ABILITIES, DECK_TO_MTG, logo, back, backBlank };

/** The website's tagline, under its logo (src/components/Main/Main.js): the cover's words. */
export const TAGLINE = 'A new card game; Scape brings all the best aspects of interaction within current TCG(s), but with a set-deck and more complex actions.';

/** The colours of the card frames, in the website's order. */
export const COLOURS = ['sage', 'sky', 'salmon', 'lav', 'gold'];

/** A part's colour, as on the website's How to play: by its place among the rule book's parts. */
export const colourOf = (section) => COLOURS[Object.keys(rules).indexOf(section) % COLOURS.length];

/** A ritual's bar takes the colour of its kind, the first word of what it is, as on the website. */
export const KIND_COLOURS = { Action: 'gold', Stack: 'sky', Player: 'lav', Ritual: 'sage' };

const ritualLines = new Set(RITUALS.map(({ line }) => line.join(' ')));
/** The rule book's parts that How to play shows: all but those whose every line stands with its ritual, and the
 *  rituals' opening line, which leads the Rituals part. */
export const HOW_TO = Object.keys(rulebook).filter((s) => s !== 'RITUAL' && !rulebook[s].every((_, i) => ritualLines.has(`${s} ${i}`)));

/** The cards, in the website's order. */
export const CARDS = Object.values(CardData);

/** The kinds of card in a deck: the type, its name for many, and what the deck list says beside it. */
export const KINDS = [['Ancient', 'Ancients', 'placed outside the game'], ['Being', 'Beings'], ['Spell', 'Spells'], ['Landscape', 'Landscapes']];

/** A card's picture in the kit, by its name: "Smoldering Volcano" is cards/smoldering_volcano.png. */
export const fileOf = (card) => `cards/${card.name.toLowerCase().replace(/[^a-z0-9]+/g, '_')}.png`;

/** The website's file behind a picture's address: src/res/<its name>. */
const fromWebsite = (url) => `src/res/${decodeURIComponent(url.split('?')[0].split('/').pop())}`;

/** The kit's pictures: where each goes in the zip, and the file it is, under the repository. */
export const PICTURES = [
  ...CARDS.map((card) => [fileOf(card), fromWebsite(card.image)]),
  ['cards/back.png', fromWebsite(back)],
  ['cards/back_blank.png', 'bot-demo/tools/kit/back_blank.png'],
  ['cards/Scape_logo.png', fromWebsite(logo)],
];

/** How many cards the deck holds, the Ancients aside. */
export const inDeck = () => CARDS.filter((card) => card.type !== 'Ancient').reduce((n, card) => n + card.amount, 0);

/** decklist.txt: what a deck holds, kind by kind, each card with its picture in the kit. */
export function deckList() {
  const lines = ['Each deck will have the following:', ''];
  for (const [type, words, note] of KINDS) {
    lines.push(note ? `${words} (${note})` : words);
    for (const card of CARDS.filter((c) => c.type === type)) lines.push(`${`${card.amount}x ${card.name}`.padEnd(26)}${fileOf(card)}`);
    lines.push('');
  }
  lines.push(`Total: ${inDeck()}`);
  return `${lines.join('\n')}\n`;
}

/** Everything the rule book must show, word for word: every line of the rule book, every ritual's name, every card's
 *  name, words and abilities, every term, the Deck Proxy. */
export function expectedWords() {
  return [
    ...Object.values(rulebook).flat(),
    ...RITUALS.map(({ name }) => name),
    ...CARDS.flatMap((card) => [card.name, card.text, ...(ABILITIES[card.type] || [])]),
    ...TERMS.map(([term, meaning]) => `${term}: ${meaning}`),
    ...DECK_TO_MTG,
    TAGLINE,
  ];
}
