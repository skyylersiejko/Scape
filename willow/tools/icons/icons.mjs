// Scape's pixel icons: 16 x 16, in the colours of the card pictures, with the black outline every card has.
// This file is their source. Each icon is a grid of palette letters ('.' is empty), most of them drawn as filled
// shapes and outlined by outline(); `npm run icons` (build.mjs) makes the SVG and PNG files from it, for the game
// (public/icons) and the website (../src/res/icons), and the list of names the game's code knows (src/ui/icon-names.ts).
// To redraw an icon, change its grid here and run `npm run icons`: test/ui/icons.test.ts fails while the files differ.

export const PALETTE = {
  k: '#000000', // the outline, as on the cards
  w: '#ffffff',
  c: '#f1e9d2', // cream
  g: '#95c772', l: '#bedfa7', d: '#66874e', D: '#415632', // sage: the landscape, being and Grow frames
  s: '#8fb9d4', i: '#bddbee', S: '#3c6c8b', // sky: Cancel
  r: '#df8476', h: '#e1a092', R: '#c75b4b', // salmon: Ignite and Spike
  o: '#e37046', O: '#e3a746', x: '#ec6447', z: '#9c2a11', // fire and the Volcano
  p: '#b3a5d8', j: '#d6cdee', P: '#6041b0', q: '#422887', // lavender: the fourth being
  m: '#5b4067', M: '#6b5e70', // plum: the card back
  n: '#78563b', N: '#49321b', // brown
  e: '#bec4c5', E: '#7a8486', f: '#4b5254', // stone and steel
  L: '#68e246', v: '#a7e6e5', // the logo's green and sky
  y: '#ffd700', u: '#f3e3a0', Y: '#b8960a', // gold: your WP, the ritual
};

const N = 16;
const grid = () => Array.from({ length: N }, () => Array(N).fill('.'));
const rows = (g) => g.map((r) => r.join(''));
const parse = (lines) => [...lines, ...Array(Math.max(0, N - lines.length)).fill('')].map((l) => l.padEnd(N, '.').slice(0, N).split(''));
/** Moves what is drawn to the middle of the 16 x 16 (whole pixels; an odd leftover goes right and down). */
function centre(g) {
  let [x0, y0, x1, y1] = [N, N, -1, -1];
  g.forEach((r, y) => r.forEach((c, x) => { if (c !== '.') { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); } }));
  const dx = Math.floor((N - (x1 - x0 + 1)) / 2) - x0, dy = Math.floor((N - (y1 - y0 + 1)) / 2) - y0;
  const out = grid();
  g.forEach((r, y) => r.forEach((c, x) => { if (c !== '.') out[y + dy][x + dx] = c; }));
  return out;
}
const set = (g, x, y, c) => { if (x >= 0 && y >= 0 && x < N && y < N) g[y][x] = c; };
const rect = (g, x0, y0, w, h, c) => { for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) set(g, x, y, c); };
const disc = (g, cx, cy, r, c) => { for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) if (Math.hypot(x + 0.5 - cx, y + 0.5 - cy) <= r) g[y][x] = c; };
function line(g, x0, y0, x1, y1, c, w = 1) {
  const n = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0));
  for (let i = 0; i <= n; i++) {
    const x = Math.round(x0 + ((x1 - x0) * i) / n), y = Math.round(y0 + ((y1 - y0) * i) / n);
    rect(g, x, y, w, w, c);
  }
}
/** A black line around every filled pixel: its four neighbours, and the corners too with `corners`. */
function outline(g, corners = false) {
  const filled = (x, y) => x >= 0 && y >= 0 && x < N && y < N && g[y][x] !== '.' && g[y][x] !== '#';
  const out = g.map((r) => [...r]);
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    if (g[y][x] !== '.') continue;
    const near = [[1, 0], [-1, 0], [0, 1], [0, -1], ...(corners ? [[1, 1], [1, -1], [-1, 1], [-1, -1]] : [])];
    if (near.some(([dx, dy]) => filled(x + dx, y + dy))) out[y][x] = 'k';
  }
  return out;
}
/** Lays `glyph` (letters; 'X' takes `color`, '.' leaves the base) over `g`, centred unless placed. */
function put(g, glyph, color, x0, y0) {
  const h = glyph.length, w = Math.max(...glyph.map((l) => l.length));
  x0 ??= Math.floor((N - w) / 2); y0 ??= Math.floor((N - h) / 2);
  glyph.forEach((l, y) => [...l].forEach((ch, x) => { if (ch !== '.') set(g, x0 + x, y0 + y, ch === 'X' ? color : ch); }));
  return g;
}

// The round badge printed at the foot of every card, in the card's light colour.
const BADGE = [
  '.....kkkkkk.....',
  '...kkFFFFFFkk...',
  '..kFFFFFFFFFFk..',
  '.kFFFFFFFFFFFFk.',
  '.kFFFFFFFFFFFFk.',
  'kFFFFFFFFFFFFFFk',
  'kFFFFFFFFFFFFFFk',
  'kFFFFFFFFFFFFFFk',
  'kFFFFFFFFFFFFFFk',
  'kFFFFFFFFFFFFFFk',
  'kFFFFFFFFFFFFFFk',
  '.kFFFFFFFFFFFFk.',
  '.kFFFFFFFFFFFFk.',
  '..kFFFFFFFFFFk..',
  '...kkFFFFFFkk...',
  '.....kkkkkk.....',
];
const badge = (fill) => parse(BADGE.map((l) => l.replaceAll('F', fill)));

export const ICONS = {};
const icon = (name, what, draw) => { ICONS[name] = { what, rows: rows(centre(draw())) }; };

// ── The game's own symbols, as the cards print them ────────────────────────
icon('landscape', 'A landscape: the L of the landscape card. Prices of beings ("3 landscapes").', () =>
  put(badge('l'), ['XX....', 'XX....', 'XX....', 'XX....', 'XX....', 'XX....', 'XXXXXX', 'XXXXXX'], 'k', 5, 4));
icon('spell', 'A spell: the dots of the spell cards (each dot one WP of its cost).', () =>
  put(badge('h'), ['.kk..kk..kk.', 'kwwkkwwkkwwk', 'kwwkkwwkkwwk', '.kk..kk..kk.'], 'k', 2, 6));
icon('ancient', 'An Ancient: the figure on the Ancients.', () =>
  put(badge('u'), ['...XX...', '..X..X..', '...XX...', '..XXXX..', '..X..X..', '.XXXXXX.', '.X....X.', 'XXXXXXXX'], 'k', 4, 4));
icon('being', 'A being: power | toughness, as on the beings.', () =>
  put(badge('i'), ['....X....', '....X....', 'XX..X..XX', 'XX..X..XX', 'XX..X..XX', '....X....', '....X....', '....X....'], 'k', 4, 4));
icon('wp', 'Will-Power: one dot, as a spell counts its cost.', () => {
  const g = grid(); disc(g, 8, 8, 5.6, 'c'); disc(g, 8.7, 8.7, 4.2, 'w'); rect(g, 5, 5, 2, 2, 'w'); rect(g, 10, 11, 2, 1, 'p'); rect(g, 11, 9, 1, 2, 'p');
  return outline(g, true);
});
icon('deck', 'Your deck: the card back, more under it.', () => {
  const g = grid();
  rect(g, 5, 1, 10, 13, 'M'); rect(g, 2, 3, 10, 13, 'm'); rect(g, 3, 4, 8, 11, 'M'); rect(g, 4, 5, 6, 9, 'm');
  put(g, ['.vv.', 'vvvv', 'LLLL', '.DD.'], '', 5, 7);
  const o = outline(g);
  for (let y = 3; y < 16; y++) o[y][12] = 'k'; for (let x = 2; x < 12; x++) o[3][x] = 'k';
  return o;
});
icon('yard', 'The yard: where cards go when they are used or die.', () => {
  const g = parse([
    '................',
    '.....eeeeee.....',
    '....eeeeeeee....',
    '...eeeeEEeeee...',
    '...eeEEEEEEee...',
    '...eeeeEEeeee...',
    '...eeeeEEeeee...',
    '...eeeeEEeeEe...',
    '...eeeeeeeeEe...',
    '...eeeeeeeEEe...',
    '...eeeeeeEEEe...',
    '..deeeeeeeeeed..',
    '.dgdddddddddgdd.',
  ]);
  return outline(g);
});
icon('exile', 'Exile: out of the game.', () => {
  const g = grid(); disc(g, 8, 8, 7.2, 'q'); disc(g, 8, 8, 5.4, 'P'); disc(g, 8, 8, 3.6, 'p'); disc(g, 8, 8, 1.8, 'k');
  set(g, 4, 3, 'j'); set(g, 12, 12, 'j'); return outline(g);
});
icon('stack', 'The stack: cards waiting to resolve, the newest on top.', () => {
  const g = grid();
  const card = (x, y, c) => { rect(g, x, y, 8, 10, 'k'); rect(g, x + 1, y + 1, 6, 8, c); rect(g, x + 1, y + 1, 6, 1, 'w'); };
  card(7, 0, 'r'); card(4, 3, 's'); card(1, 6, 'g');
  return g;
});
icon('ritual', 'A ritual: the ritual zone.', () => {
  const g = grid(); disc(g, 8, 8, 7.4, 'y'); disc(g, 8, 8, 5.6, 'q');
  put(g, ['...X...', '...X...', '..XXX..', 'XXXXXXX', '..XXX..', '...X...', '...X...'], 'y');
  return outline(g, true);
});
icon('attack', 'Attack.', () => {
  const g = grid();
  line(g, 2, 2, 10, 10, 'e'); line(g, 13, 2, 5, 10, 'e');
  line(g, 3, 2, 10, 9, 'w');
  rect(g, 9, 11, 3, 1, 'Y'); rect(g, 11, 9, 1, 3, 'Y'); rect(g, 4, 11, 3, 1, 'Y'); rect(g, 4, 9, 1, 3, 'Y');
  line(g, 11, 11, 13, 13, 'n'); line(g, 4, 11, 2, 13, 'n');
  return outline(g);
});
icon('block', 'Block.', () => {
  const g = parse([
    '................',
    '...ssssssssss...',
    '..siiiissssssS..',
    '..siiissssssSS..',
    '..siissssssSSS..',
    '..sissssssSSSS..',
    '..ssssssssSSSS..',
    '..ssssssssSSSS..',
    '...sssssssSSS...',
    '...sssssssSSS...',
    '....ssssssSS....',
    '.....sssssS.....',
    '......ssSS......',
    '.......sS.......',
  ]);
  return outline(g);
});
icon('ignite', 'Ignite.', () => {
  const g = grid(); disc(g, 8, 8, 7, 'x'); disc(g, 8, 8, 5.4, 'o'); disc(g, 8, 8, 3.8, 'O'); disc(g, 8, 8, 2.2, 'v'); disc(g, 8, 8, 1, 'w');
  set(g, 1, 4, 'o'); set(g, 14, 11, 'o'); set(g, 12, 1, 'O');
  return outline(g);
});
icon('cancel', 'Cancel.', () => {
  const g = grid(); disc(g, 8, 8, 7, 'S'); disc(g, 8, 8, 5, '#');
  line(g, 4, 11, 11, 4, 'S', 2); disc(g, 5, 5, 1.2, 'i'); disc(g, 11, 11, 1.2, 'i');
  for (const r of g) for (let x = 0; x < N; x++) if (r[x] === '#') r[x] = 'i';
  const o = outline(g); return o;
});
icon('grow', 'Grow.', () => {
  const g = parse([
    '................',
    '.........gg.....',
    '........gLLg....',
    '..gg....gLLLg...',
    '.gLLg....gLLg...',
    '.gLLLg...ddg....',
    '..gLLLg.dd......',
    '...gLLgdd.......',
    '....ggdd........',
    '......dd........',
    '......dd........',
    '.....nddn.......',
    '...nnnnnnnn.....',
  ]);
  return outline(g);
});
icon('spike', 'Spike.', () => {
  const g = parse([
    '................',
    '......w.........',
    '.....wi......w..',
    '.....wi.....wi..',
    '....wiis....wi..',
    '....wiis...wiis.',
    '..w.wiiss..wiis.',
    '.wi.wiiss.wiiss.',
    '.wiwiiisswiiiss.',
    'wiiwiiisswiiisss',
    'wiiwiiissiiiisss',
    'SSSSSSSSSSSSSSSS',
  ]);
  return outline(g);
});
icon('flyer', 'A flyer: a being with wings.', () => outline(parse([
  '................',
  '...........ppp..',
  '.........ppjjp..',
  '.......ppjjjjp..',
  '.....ppjjjjjjp..',
  '...ppjjjjjjjjp..',
  '..pjjjjjjjjjp...',
  '.pjjjjjjjjjp....',
  '.pjjPjjPjjp.....',
  '.pjPpjPpjPp.....',
  '.pPp.pPp.pp.....',
  '.pp..pp..p......',
])));

// ── Moments of the game ────────────────────────────────────────────────────
icon('bolt', 'Final Blow; Pass Priority.', () => outline(parse([
  '................',
  '..........yy....',
  '.........yy.....',
  '........yyy.....',
  '.......yyy......',
  '......yyyyyyy...',
  '.........yyy....',
  '........yyy.....',
  '.......yyy......',
  '......yy........',
  '.....yy.........',
  '....y...........',
])));
icon('skull', 'Last Breath; a lost game.', () => outline(parse([
  '................',
  '................',
  '.....cccccc.....',
  '....cccccccc....',
  '...cccccccccc...',
  '...cccccccccc...',
  '...ckkcccckkc...',
  '...ckkcccckkc...',
  '...cccckkcccc...',
  '....cccccccc....',
  '.....ckckckc....',
  '.....cccccc.....',
])));
icon('flame', 'Sacrifice.', () => outline(parse([
  '................',
  '.......x........',
  '......xx........',
  '......xxx.......',
  '.....xxxx..x....',
  '.....xxoox.xx...',
  '....xxoooxxxx...',
  '....xxoOOoxxx...',
  '...xxooOOooxx...',
  '...xxoOyyOoxx...',
  '...xxoOyyOoxx...',
  '...xxooOOooxx...',
  '....xxooooxx....',
  '.....xxxxxx.....',
])));
icon('trophy', 'A won game.', () => outline(parse([
  '................',
  '...yyyyyyyyyy...',
  '.y.yuuyyyyyYy.y.',
  '.y.yuyyyyyyYy.y.',
  '.yyyuyyyyyyYyyy.',
  '...yuyyyyyyYy...',
  '....yyyyyyYY....',
  '.....yyyyYY.....',
  '.......yY.......',
  '.......yY.......',
  '.....nnnnnn.....',
  '....nnnnnnnn....',
])));

// ── The screen's own buttons ───────────────────────────────────────────────
icon('play', 'Go on: Next Phase, Resume.', () => outline(parse([
  '................', '................', '.....w..........', '.....ww.........', '.....www........', '.....wwww.......',
  '.....wwwww......', '.....wwwwww.....', '.....wwwwww.....', '.....wwwww......', '.....wwww.......', '.....www........',
  '.....ww.........', '.....w..........',
])));
icon('end-turn', 'End Turn.', () => outline(parse([
  '................', '................', '................', '..w.....w.......', '..ww....ww......', '..www...www.....',
  '..wwww..wwww....', '..wwwww.wwwww...', '..wwwww.wwwww...', '..wwww..wwww....', '..www...www.....', '..ww....ww......', '..w.....w.......',
])));
icon('pause', 'Pause; Stop.', () => { const g = grid(); rect(g, 4, 3, 3, 10, 'w'); rect(g, 9, 3, 3, 10, 'w'); return outline(g); });
icon('close', 'Close.', () => { const g = grid(); line(g, 3, 3, 11, 11, 'w', 2); line(g, 11, 3, 3, 11, 'w', 2); return outline(g); });
icon('gear', 'Settings.', () => {
  const g = grid(); disc(g, 8, 8, 5.2, 'e');
  for (const [x, y] of [[7, 1], [7, 13], [1, 7], [13, 7], [3, 3], [11, 3], [3, 11], [11, 11]]) rect(g, x, y, 2, 2, 'e');
  disc(g, 8, 8, 3, 'E'); disc(g, 8, 8, 1.6, '#');
  const o = outline(g, false); for (const r of o) for (let x = 0; x < N; x++) if (r[x] === '#') r[x] = '.';
  return o;
});
icon('flag', 'Concede.', () => outline(parse([
  '................', '...n............', '...nwwwwwww.....', '...nwwwwwwwww...', '...nwcwwwcwww...', '...nwwwwwwwww...',
  '...nwwwwwww.....', '...n............', '...n............', '...n............', '...n............', '...n............', '..nnn...........',
])));
icon('chat', 'Chats.', () => outline(parse([
  '................', '..cccccccccccc..', '.cccccccccccccc.', '.cccccccccccccc.', '.cckkcckkcckkcc.', '.cckkcckkcckkcc.',
  '.cccccccccccccc.', '.cccccccccccccc.', '..cccccccccccc..', '...ccc..........', '..cc............', '.c..............',
])));
icon('bell', 'A new message.', () => outline(parse([
  '................', '.......yy.......', '.....yyyyyy.....', '....yuyyyyyy....', '....yuyyyyyy....', '....yuyyyyyy....',
  '....yuyyyyyY....', '...yuyyyyyyYy...', '..yyyyyyyyyYYy..', '..yyyyyyyyyyyy..', '......yyyy......', '.......YY.......',
])));
icon('book', 'The rules.', () => outline(parse([
  '................', '................', '.ccccc....ccccc.', '.ckkkcc..cckkkc.', '.cccccccccccccc.', '.ckkkkccccckkkc.',
  '.cccccccccccccc.', '.ckkkccccckkkkc.', '.cccccccccccccc.', '.cccccnnnnccccc.', '.nnnnnn..nnnnnn.', '......nnnn......',
])));
icon('search', 'Find.', () => {
  const g = grid(); disc(g, 6.5, 6.5, 5, 'e'); disc(g, 6.5, 6.5, 3.4, 'i'); rect(g, 4, 4, 2, 1, 'w');
  line(g, 10, 10, 13, 13, 'n', 2); return outline(g);
});
icon('crown', 'Premium.', () => outline(parse([
  '................', '................', '..y....y....y...', '..yy..yyy..yy...', '..yyy.yry.yyy...', '..yyyyyyyyyyy...',
  '..yyyyyyyyyyy...', '..yysyyryysyy...', '..yyyyyyyyyyy...', '..YYYYYYYYYYY...',
])));
icon('ranks', 'The leaderboard.', () => {
  const g = grid(); rect(g, 6, 2, 3, 11, 'y'); rect(g, 2, 6, 3, 7, 'e'); rect(g, 10, 8, 3, 5, 'O');
  rect(g, 6, 2, 3, 1, 'u'); rect(g, 2, 6, 3, 1, 'w'); rect(g, 10, 8, 3, 1, 'u'); return outline(g);
});
icon('lock', 'For premium members.', () => outline(parse([
  '................', '.....eeeeee.....', '....ee....ee....', '....e......e....', '....e......e....', '..yyyyyyyyyyyy..',
  '..yuuyyyyyyyyY..', '..yuyyykkyyyyY..', '..yuyyykkyyyyY..', '..yyyyyykyyyyY..', '..yyyyyyyyyyyY..', '..YYYYYYYYYYYY..',
])));
icon('timer', 'The countdown; an extra time.', () => outline(parse([
  '................', '...nnnnnnnnnn...', '....iiiiiiii....', '....iOOOOOOi....', '.....iOOOOi.....', '......iOOi......',
  '.......ii.......', '......iiii......', '.....iiOiii.....', '....iiOOOiii....', '....iOOOOOOi....', '...nnnnnnnnnn...',
])));

icon('clock', "A player's game clock.", () => {
  const g = grid(); disc(g, 8, 8, 6.8, 'e'); disc(g, 8, 8, 5.2, 'c');
  rect(g, 7, 4, 2, 5, 'q'); rect(g, 9, 7, 2, 2, 'q');
  return outline(g);
});

// ── More moments of the game ───────────────────────────────────────────────
icon('damage', 'Damage.', () => outline(parse([
  '.......x........',
  '..x....xx...x...',
  '...x..xxx..x....',
  '....xxxoxxxx....',
  '..xxxooOooxx....',
  '...xxoOyOoxxxx..',
  '.xxxxoOyyOox....',
  '....xxoOOoxx....',
  '...xxxxooxxxx...',
  '..x..xx.xx...x..',
  '.....x...x......',
])));
icon('discard', 'Discard a card.', () => outline(parse([
  '.cccccc.........',
  '.cccccc.........',
  '.cccccc....rr...',
  '.cccccc....rr...',
  '.cccccc....rr...',
  '.cccccc..rrrrrr.',
  '.cccccc...rrrr..',
  '.cccccc....rr...',
])));
icon('draw', 'Draw a card.', () => outline(parse([
  '.cccccc.....L...',
  '.cccccc....LLL..',
  '.cccccc...LLLLL.',
  '.cccccc....LL...',
  '.cccccc....LL...',
  '.cccccc....LL...',
  '.cccccc.........',
  '.cccccc.........',
])));
icon('sprout', 'Cultivate; a landscape that comes by itself.', () => outline(parse([
  '..gg......gg....',
  '.gLLg....gLLg...',
  '.gLLLg..gLLLg...',
  '..gLLLggLLLg....',
  '...ggLddLgg.....',
  '......dd........',
  '......dd........',
  '...nnnnnnnn.....',
  '..nNNNNNNNNn....',
])));
icon('spiral', 'Evolve; Ancient Stasis.', () => outline(parse([
  '....SSSSS.......',
  '..SSiiiiiSS.....',
  '.SiiSSSSSiiS....',
  '.SiS.....SiS....',
  'SiS..SSS..SiS...',
  'SiS.SiiiS.SiS...',
  'SiS.SiS.SiiS....',
  'SiS.SiSSSiS.....',
  '.SiS.SiiiS......',
  '.SiiSSSSS.......',
  '..SSiiiiiiS.....',
  '....SSSSSS......',
])));
icon('star', 'Power Summon; Ancient Sacrifice.', () => outline(parse([
  '......yy......',
  '......yy......',
  '.....yyyy.....',
  '.....yuyy.....',
  'yyyyyyuyyyyyyy',
  '.yyyyuyyyyyyY.',
  '..yyyyyyyyyY..',
  '...yyyyyyyYY..',
  '...yyyyyyyYY..',
  '..yyyyYYyyyYY.',
  '..yyyY..YyyYY.',
  '.yyY......YYY.',
  '.yY........YY.',
])));
icon('leaf', 'A card more after three turns without a spell.', () => outline(parse([
  '.........gggg',
  '.......ggLLLg',
  '.....ggLLLLLg',
  '....gLLLLLLgg',
  '...gLLLLLLgdg',
  '..gLLLLLLgdLg',
  '..gLLLLLgdLLg',
  '..gLLLLgdLLg.',
  '..gLLLgdLLg..',
  '...gLgdLLg...',
  '....gdggg....',
  '...dd........',
  '..d..........',
])));
icon('target', 'A target.', () => {
  const g = grid(); disc(g, 8, 8, 7, 'x'); disc(g, 8, 8, 5.4, 'c'); disc(g, 8, 8, 3.8, 'x'); disc(g, 8, 8, 2.2, 'c'); disc(g, 8, 8, 1, 'x');
  return outline(g);
});
icon('volcano', 'Smoldering Volcano.', () => outline(parse([
  '......ee.ee.....',
  '.....eEeeEe.....',
  '......eeee......',
  '.......xx.......',
  '......NoON......',
  '.....NnoxnN.....',
  '....NnnxxnnN....',
  '...NnnoxxonnN...',
  '..NnnnoxxonnnN..',
  '.NnnnnoxxonnnnN.',
  'NnnnnnnxxnnnnnnN',
])));
icon('return', 'Take back.', () => outline(parse([
  '....w...........',
  '...ww...........',
  '..wwwwwwwwww....',
  '.wwwwwwwwwwww...',
  '..wwwwwwwwwwww..',
  '...ww......www..',
  '....w.......ww..',
  '............ww..',
  '......wwwwwwww..',
  '......wwwwwww...',
])));
icon('hand', 'Hold back: do not attack.', () => outline(parse([
  '.....c.c.c......',
  '.....c.c.c.c....',
  '.....c.c.c.c....',
  '...c.c.c.c.c....',
  '...c.ccccccc....',
  '...ccccccccc....',
  '....cccccccc....',
  '....ccccccc.....',
  '.....ccccc......',
  '.....ccccc......',
])));
icon('stop', 'Stop at a phase.', () => outline(parse([
  '....xxxxxx....',
  '...xxxxxxxx...',
  '..xxxxxxxxxx..',
  '.xxxxxxxxxxxx.',
  '.xxxxxxxxxxxx.',
  '.xwwwwwwwwwwx.',
  '.xwwwwwwwwwwx.',
  '.xxxxxxxxxxxx.',
  '.xxxxxxxxxxxx.',
  '..xxxxxxxxxx..',
  '...xxxxxxxx...',
  '....xxxxxx....',
])));
icon('check', 'Done.', () => outline(parse([
  '............LL',
  '...........LLL',
  '..........LLL.',
  '.........LLL..',
  'LL......LLL...',
  'LLL....LLL....',
  '.LLL..LLL.....',
  '..LLLLLL......',
  '...LLLL.......',
  '....LL........',
])));
icon('times', 'Multiplied.', () => { const g = grid(); line(g, 3, 3, 11, 11, 'r', 2); line(g, 11, 3, 3, 11, 'r', 2); return outline(g); });
icon('plus', 'Added.', () => { const g = grid(); rect(g, 6, 2, 3, 11, 'g'); rect(g, 2, 6, 11, 3, 'g'); return outline(g); });

// ── More of the screen's own signs ─────────────────────────────────────────
icon('home', 'Back to the lobby.', () => outline(parse([
  '.......rr.......',
  '......rrrr......',
  '.....rrrrrr.....',
  '....rrrrrrrr....',
  '...rrrrrrrrrr...',
  '..rrrrrrrrrrrr..',
  '...cccccccccc...',
  '...cnnccccccc...',
  '...cnncciiicc...',
  '...cnncciiicc...',
  '...cnnccccccc...',
  '...cnnccccccc...',
])));
icon('bug', 'Report a bug.', () => outline(parse([
  '....e......e....',
  '.....e....e.....',
  '......gggg......',
  '.....gLLLLg.....',
  '..e.gggddggg.e..',
  '...egLLddLLge...',
  '....gLLddLLg....',
  '..eegggddgggee..',
  '....gLLddLLg....',
  '...egggddggge...',
  '..e..gggggg..e..',
])));
icon('more', 'More to do with it.', () => outline(parse(['.ww..ww..ww.', '.ww..ww..ww.'])));
icon('caret-up', 'Open upwards.', () => outline(parse(['....w....', '...www...', '..wwwww..', '.wwwwwww.', 'wwwwwwwww'])));
icon('caret-down', 'Close downwards.', () => outline(parse(['wwwwwwwww', '.wwwwwww.', '..wwwww..', '...www...', '....w....'])));
icon('warning', 'Careful.', () => outline(parse([
  '.......yy.......',
  '......yyyy......',
  '......yyyy......',
  '.....yykkyy.....',
  '.....yykkyy.....',
  '....yyykkyyy....',
  '....yyykkyyy....',
  '...yyyykkyyyy...',
  '...yyyyyyyyyy...',
  '..yyyyykkyyyyy..',
  '..yyyyykkyyyyy..',
  '.yyyyyyyyyyyyyy.',
  '.YYYYYYYYYYYYYY.',
])));
icon('info', 'More about it.', () => {
  const g = grid(); disc(g, 8, 8, 6.8, 's');
  put(g, ['.ww.', '....', 'www.', '.ww.', '.ww.', '.ww.', 'wwww'], '', 6, 4);
  return outline(g);
});
icon('player', 'A player.', () => {
  const g = grid(); disc(g, 8, 5, 3.2, 'j'); rect(g, 3, 10, 10, 5, 'p'); rect(g, 4, 9, 8, 1, 'p');
  return outline(g);
});
icon('willow', 'Willow, the game that plays against you.', () => outline(parse([
  '.....gggggg.....',
  '...ggLLggLLgg...',
  '..gLLggLLggLLg..',
  '.gLggLLggLLggLg.',
  '.gLgLggLLggLgLg.',
  '.g.gLg.nn.gLg.g.',
  '.g.gg..nn..gg.g.',
  '.g..g..nn..g..g.',
  '....g..nn..g....',
  '.......nn.......',
  '.....nnnnnn.....',
])));

// ── The website's signs ────────────────────────────────────────────────────
icon('download', 'Download: the app for a computer.', () => parse([
  '......kkkk......',
  '......kcck......',
  '......kcck......',
  '......kcck......',
  '......kcck......',
  '...kkkkcckkkk...',
  '...kcccccccck...',
  '....kcccccck....',
  '.....kcccck.....',
  '......kcck......',
  '.kk....kk....kk.',
  '.kck........kck.',
  '.kckkkkkkkkkkck.',
  '.kcccccccccccck.',
  '.kkkkkkkkkkkkkk.',
]));
icon('arrow', 'What it comes to: the result of a ritual.', () => parse([
  '........k.......',
  '........kk......',
  '........kck.....',
  '........kcck....',
  '.kkkkkkkkccck...',
  '.kccccccccccck..',
  '.kccccccccccck..',
  '.kkkkkkkkccck...',
  '........kcck....',
  '........kck.....',
  '........kk......',
  '........k.......',
]));
