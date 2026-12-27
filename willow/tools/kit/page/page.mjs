// The kit's rule book as a page in the website's look: its stylesheet, panels, colours, typefaces and pixel icons, and
// its dusk on the cover. What it says comes from ../lib/content.mjs, the website's own files. build.mjs (npm run kit)
// serves it with Vite, waits for window.kit, checks it and has Chrome print it to the kit's PDF.
import '../../../../src/styles.css';
import '../../../../src/components/Heading/Heading.css';
import '../../../../src/components/Cards/CardPicture.css';
import './rulebook.css';
import dusk from '../../../../src/components/Dusk/paint.js';
import {
  ABILITIES, CARDS, COLOURS, DECK_TO_MTG, HOW_TO, KINDS, KIND_COLOURS, PICTURES, RITUALS, TAGLINE, TERMS,
  back, backBlank, colourOf, deckList, expectedWords, fileOf, inDeck, logo, rulebook,
} from '../lib/content.mjs';

/** An element with its attributes and children. */
function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  for (const kid of kids.flat()) if (kid !== null && kid !== undefined && kid !== false) el.append(kid);
  return el;
}

/** One of the website's pixel icons (src/res/icons), 16 or 32 pixels. */
const ico = (name, size = 16) =>
  h('img', { class: size === 32 ? 'ico x2' : 'ico', src: new URL(`../../../../src/res/icons/${name}.svg`, import.meta.url).href, alt: '' });

const titleOf = (section) => section.replace(/_/g, ' ');
const counted = (n) => `${n} ${n === 1 ? 'rule' : 'rules'}`;

/** The five colour blocks under a heading. */
const blocks = (cls) => h('div', { class: cls, 'aria-hidden': 'true' }, COLOURS.map((c) => h('i', { style: `background: var(--${c})` })));

/** A part's heading, as on the website: its icon, its words, the blocks. */
const heading = (icon, words) => [h('h2', { class: 'Heading' }, ico(icon, 32), words), blocks('Heading_Blocks')];

/** A picture drawn again `scale` times larger, every pixel square, so that the PDF keeps it sharp at any zoom. */
function sharp(source, scale, cls) {
  const big = document.createElement('canvas');
  big.width = source.width * scale;
  big.height = source.height * scale;
  const g = big.getContext('2d');
  g.imageSmoothingEnabled = false;
  g.drawImage(source, 0, 0, big.width, big.height);
  big.className = cls;
  return big;
}

/** A card's picture, cut to the card as on the website (CardPicture.css). */
const picture = (src, name = '') => h('span', { class: 'Card_Picture' }, h('img', { src, alt: name, width: '512', height: '512' }));

/** The cover: the website's dusk over the whole page (its painter, src/components/Dusk/paint.js), the logo, the words,
 *  and what the book holds. The page is 816 x 1056 of CSS's pixels, four to one of the landscape's. */
async function cover() {
  const cols = 204;
  const rows = 264;
  const sky = document.createElement('canvas');
  dusk(sky, {
    cols, rows, px: 4, seed: 5, horizon: rows - 12,
    moon: { x: Math.round(cols * 0.8), y: 30, r: 10 }, stars: Math.round((cols * rows) / 240),
    noStars: [[30, 18, 174, 160]],
    far: { base: rows - 16, amp: 20, f: 0.028 }, back: { base: rows - 8, amp: 14, f: 0.021 }, front: { base: rows - 3, amp: 6, f: 0.04 },
    ground: 3, trees: { back: Math.round(cols / 20), front: Math.round(cols / 30) }, clear: [Math.round(cols * 0.3), Math.round(cols * 0.7)],
  });
  const mark = new Image();
  mark.src = logo;
  await mark.decode();
  const parts = [['#how', 'book', 'How to play'], ['#rituals', 'ritual', 'Rituals'], ['#cards', 'deck', 'The cards'], ['#deck', 'deck', 'Your deck']];
  return h('section', { class: 'Cover' },
    sharp(sky, 8, 'Cover_Sky'),
    h('div', { class: 'Cover_In' },
      sharp(mark, 4, 'Cover_Logo'),
      h('h1', { class: 'Cover_Title' }, 'RULE BOOK'),
      blocks('Cover_Blocks'),
      h('p', { class: 'Cover_Tagline' }, TAGLINE),
      h('p', { class: 'Cover_Kit' }, 'PRINT-AND-PLAY KIT · ', h('a', { href: 'https://scapecg.com' }, 'SCAPECG.COM')),
      h('nav', { class: 'px-panel Cover_Contents' },
        h('h2', { class: 'px-head lav' }, 'In this book'),
        parts.map(([href, icon, words]) => h('a', { href }, ico(icon), words)))));
}

/** How to play: the terms, then each part of the rule book in a panel of its colour, as on the website. */
function howTo() {
  return h('section', { class: 'Part', id: 'how' }, heading('book', 'How to play'),
    h('p', { class: 'Lead' }, '(assumes familiarity with other TCGs)'),
    h('div', { class: 'px-panel Terms_Panel' },
      h('h3', { class: 'px-head lav' }, 'Terminology'),
      h('ul', { class: 'Terms' }, TERMS.map(([term, meaning]) => h('li', {}, h('strong', {}, `${term}:`), ` ${meaning}`)))),
    HOW_TO.map((section) => {
      const colour = colourOf(section);
      return h('div', { class: 'px-panel Rules_Part' },
        h('h3', { class: `px-head ${colour}` }, titleOf(section), h('span', { class: 'right' }, counted(rulebook[section].length))),
        h('ul', { style: `--b: var(--${colour})` }, rulebook[section].map((line) => h('li', {}, line))));
    }));
}

/** A ritual's cards in their order, as tiles: "+" between two, "or" between two that can stand for each other. */
function recipe(cards) {
  return h('div', { class: 'Recipe' }, cards.map((card, i) => {
    if (card === 'or') return null;
    const sign = i === 0 ? null : cards[i - 1] === 'or' ? h('span', { class: 'Recipe_Or' }, 'or') : h('span', { class: 'Recipe_Plus' }, '+');
    return h('span', { class: 'Recipe_Step' }, sign,
      h('span', { class: 'Recipe_Card' }, h('span', { class: 'Recipe_Tile' }, ico(card.icon, 32)), h('span', {}, card.words)));
  }));
}

/** The rituals, as on the website: each with its kind, its cards and its line of the rule book. */
function rituals() {
  return h('section', { class: 'Part', id: 'rituals' }, heading('ritual', 'Rituals'),
    h('p', { class: 'Lead' }, rulebook.RITUAL[0]),
    h('div', { class: 'Rituals_Grid' }, RITUALS.map(({ name, meta, line, recipe: cards }) =>
      h('article', { class: 'px-panel Ritual' },
        h('h3', { class: `px-head big ${KIND_COLOURS[meta.split(' ')[0]] || 'sage'}` }, ico('ritual'), name),
        h('p', { class: 'Ritual_Kind' }, meta),
        cards.length > 0 ? recipe(cards) : null,
        h('p', { class: 'Ritual_Line' }, ico('arrow'), h('span', {}, rulebook[line[0]][line[1]]))))));
}

/** The cards, as in the website's gallery: picture, kind, count, words and abilities. */
function cards() {
  return h('section', { class: 'Part', id: 'cards' }, heading('deck', 'The cards'),
    h('div', { class: 'Cards_Gallery' }, CARDS.map((card) =>
      h('article', { class: 'px-panel Tile' },
        h('div', { class: 'Tile_Mat' }, picture(card.image, card.name)),
        h('div', { class: 'Tile_Info' },
          h('h3', { class: 'Tile_Name' }, card.name),
          h('p', { class: 'Tile_Type' }, ico(card.type.toLowerCase()), card.type + (card.type === 'Being' ? ` · ${card.power}/${card.defense}` : ''),
            h('span', { class: 'Tile_Count' }, `X${card.amount}`)),
          h('p', { class: 'Tile_Rules' }, `@${card.rules_name}`),
          h('p', { class: 'Tile_Text' }, card.text),
          h('ul', { class: 'Tile_Abilities' }, (ABILITIES[card.type] || []).map((ability) => h('li', {}, ability))))))));
}

/** What a deck holds, each card with its picture's file in the kit; the backs and the logo; the Deck Proxy. */
function deck() {
  const kind = ([type, words, note], k) => {
    const these = CARDS.filter((card) => card.type === type);
    const n = these.reduce((sum, card) => sum + card.amount, 0);
    return h('div', { class: 'px-panel Deck_Kind' },
      h('h3', { class: `px-head ${COLOURS[k]}` }, ico(type.toLowerCase()), words, h('span', { class: 'right' }, note ? `${n} · ${note}` : `${n}`)),
      h('ul', {}, these.map((card) => h('li', { class: 'Deck_Row' },
        picture(card.image, card.name),
        h('span', { class: 'Deck_N' }, `${card.amount}x`),
        h('span', { class: 'Deck_Name' }, card.name, h('span', { class: 'Deck_File' }, fileOf(card)))))));
  };
  const figure = (art, file) => h('figure', {}, art, h('figcaption', {}, file));
  return h('section', { class: 'Part', id: 'deck' }, heading('deck', 'Your deck'),
    h('p', { class: 'Lead' }, 'Each deck will have the following:'),
    h('div', { class: 'Deck' },
      h('div', { class: 'Deck_Col' }, kind(KINDS[0], 0), kind(KINDS[1], 1),
        h('div', { class: 'px-panel Backs' },
          h('h3', { class: 'px-head plum' }, 'The backs and the logo'),
          h('div', { class: 'Backs_In' },
            figure(picture(back), 'cards/back.png'),
            figure(picture(backBlank), 'cards/back_blank.png'),
            figure(h('img', { class: 'Backs_Logo', src: logo, alt: '' }), 'cards/Scape_logo.png')))),
      h('div', { class: 'Deck_Col' }, kind(KINDS[2], 2), kind(KINDS[3], 3),
        h('p', { class: 'px-panel Deck_Total' }, h('span', {}, 'Total'), h('span', { class: 'Deck_Total_N' }, `${inDeck()}`), h('span', {}, '+ 5 Ancients')),
        h('div', { class: 'px-panel Proxy' },
          h('h3', { class: 'px-head sky' }, 'Deck Proxy (MTG-to-Scape)'),
          h('ul', {}, DECK_TO_MTG.map((line) => h('li', {}, line))),
          h('p', { class: 'Proxy_Cost' }, 'Deck Cost: $3.28')))));
}

const book = document.getElementById('book');
book.append(await cover(), howTo(), rituals(), cards(), deck());
await document.fonts.ready;
await Promise.all([...document.images].map((img) => img.decode().catch(() => null)));

/** What build.mjs reads: the deck list, the pictures, the words the page must show, and anything that went wrong. */
const loaded = new Set([...document.fonts].filter((face) => face.status === 'loaded').map((face) => face.family.replace(/["']/g, '')));
const problems = [
  ...[...document.images].filter((img) => !img.complete || img.naturalWidth === 0).map((img) => `picture not loaded: ${img.src}`),
  ...['Press Start 2P', 'Share Tech Mono'].filter((family) => !loaded.has(family)).map((family) => `typeface not loaded: ${family}`),
];
window.kit = { deckList: deckList(), pictures: PICTURES, expected: expectedWords(), problems };
