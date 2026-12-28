// What the Rules tab looks through (ui/rulesLookup.ts): the rule book of scapecg.com word for word, each of its
// lines once; every ritual that the game knows, and none that it doesn't; a ritual's cards as icons; a search in
// which every word counts, case aside; and which rituals the player can form now.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import rulebook from '../../../src/rulebook.json';
import { ACTION_FAMILIES, type ActionType } from '../../src/game/actions/types';
import { RITUAL_RECIPES, TWO_FOR_A_CARD, createInitialGameState } from '../../src/game/engine';
import { applyAction } from '../../src/game/reducer';
import { RITUALS } from '../../src/screens/board/popups';
import { ENTRIES, OTHER_RITUALS, RECIPE_LINES, find, formable, marked, wordsOf, type Entry, type Now, type Section } from '../../src/ui/rulesLookup';
import type { CardInstance, GameState, StackEntry } from '../../src/types';
import { playsOf } from '../lib/stack';
import { SEED, withPlayer } from '../match/local/fakes';

const ANN = 'uid-ann-7f3';
const BO = 'uid-bo-21c';
const card = (id: number, defId: string): CardInstance => ({ id: `c${id}`, defId, exhausted: false, counters: 0 });

const rituals = ENTRIES.filter((e) => e.kind === 'ritual');
const titles = rituals.map((e) => e.title);
const named = (title: string): Entry => rituals.find((e) => e.title === title)!;
/** A ritual's cards as their words, 'or' between two that stand for each other. */
const cardsOf = (title: string): string[] => named(title).recipe.map((c) => (c === 'or' ? 'or' : `${c.icon}${c.named ? `:${c.words}` : ''}`));

/** The moves that make a ritual: the abilities, and the Rituals window's. */
const RITUAL_MOVES: ReadonlySet<ActionType> = new Set([...ACTION_FAMILIES.abilities, ...RITUALS.map((r) => r.t)]);
/** What the engine does by itself, with no move and no cards of its own: website-rules.test.ts plays each of them. */
const BY_ITSELF = ['Final Blow', 'Stack War', 'Three of a Name'];

describe('the rule book', () => {
  it('is one file, which the website reads too', () => {
    const website = readFileSync(join(__dirname, '../../../src/components/HowTo/Rules.js'), 'utf8');
    expect(website).toContain("import rulebook from '../../rulebook.json';");
    expect(website).toContain('...rulebook,');
    // No line of it is written into the website's own file besides.
    expect(Object.values(rulebook).flat().filter((line) => website.includes(line))).toEqual([]);
  });

  it('has each of its lines in the lookup once, word for word', () => {
    const shown = ENTRIES.filter((e) => e.line !== null);
    const places = shown.map((e) => e.line!.join(' '));
    expect(new Set(places).size).toBe(places.length);
    const book = (Object.keys(rulebook) as Section[]).flatMap((section) => rulebook[section].map((_, i) => `${section} ${i}`));
    expect([...places].sort()).toEqual([...book].sort());
    for (const e of shown) expect(e.text).toBe(rulebook[e.line![0]][e.line![1]]);
  });

  it('names its sections over its rules, and lists the rules in its own order', () => {
    const rules = ENTRIES.filter((e) => e.kind === 'rule');
    expect(rules[0]).toMatchObject({ meta: 'Rule · start of game', text: rulebook.START_OF_GAME[0] });
    expect(rules.find((e) => e.text === rulebook.CASTING[4])?.meta).toBe('Rule · casting');
    const order = rules.map((e) => Object.keys(rulebook).indexOf(e.line![0]) * 100 + e.line![1]);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it('tells how the time runs in an online game, at the end of the rules, and the website under a key of its own', () => {
    const time = rulebook.TIME_IN_ONLINE_GAMES;
    const rules = ENTRIES.filter((e) => e.kind === 'rule');
    expect(rules.slice(-time.length).map((e) => [e.meta, e.text])).toEqual(time.map((text) => ['Rule · time in online games', text]));
    expect(find(wordsOf('time online games')).map((e) => e.text)).toEqual(time);
    expect(find(wordsOf('rope')).map((e) => e.text)).toEqual([time[2], time[3]]);
    // How to play has a key for every part of the rule book, and shows all of its lines.
    const page = readFileSync(join(__dirname, '../../../src/components/HowTo/HowTo.js'), 'utf8');
    expect(page).toContain('const SECTIONS = Object.keys(rules);');
    expect(page).toContain('{SECTIONS.map((section) => (');
  });
});

describe('the rituals', () => {
  it('are every ritual the game knows', () => {
    for (const { name } of RITUAL_RECIPES) expect(titles, name).toContain(name);
    expect(titles).toContain(TWO_FOR_A_CARD);
    for (const move of RITUAL_MOVES) {
      const ritual = OTHER_RITUALS.find((r) => r.action === move);
      expect(ritual, move).toBeDefined();
      expect(titles).toContain(ritual!.name);
    }
  });

  it('and none that the game does not know', () => {
    const known = (title: string): boolean => RITUAL_RECIPES.some((r) => r.name === title) || title === TWO_FOR_A_CARD
      || OTHER_RITUALS.some((r) => r.name === title && r.action !== undefined && RITUAL_MOVES.has(r.action))
      || BY_ITSELF.includes(title);
    expect(titles.filter((title) => !known(title))).toEqual([]);
    expect(new Set(titles).size).toBe(titles.length);
    expect(Object.keys(RECIPE_LINES).sort()).toEqual(RITUAL_RECIPES.map((r) => r.name).sort());
  });

  it("each with the rule book's line for it, those of the ritual zone first", () => {
    expect(named('Ignite Surge')).toMatchObject({ meta: 'Action ritual · on your turn', text: rulebook.ACTION_RITUALS[0] });
    expect(named('Flame Wave')).toMatchObject({ meta: "Stack ritual · on either player's turn", text: rulebook.STACK_RITUALS[2] });
    expect(named('Cultivate')).toMatchObject({ meta: 'Player ritual', text: rulebook.PLAYER_RITUALS[0] });
    expect(named(TWO_FOR_A_CARD)).toMatchObject({ meta: "Ritual · on either player's turn", text: rulebook.GENERAL[7] });
    expect(titles.slice(0, 6)).toEqual(['Ignite Surge', 'Primal Ignite', 'Sac Ancient + 2 Lands', 'Three of a Name', 'Flock Control', 'Void Cancel']);
    expect(titles).toHaveLength(20);
  });

  it('show their cards as icons, a card of a name or a power with it written beside', () => {
    expect(cardsOf('Ignite Surge')).toEqual(['landscape', 'landscape', 'ignite', 'being:Merfolk']);
    expect(cardsOf('Primal Ignite')).toEqual(['landscape', 'landscape', 'being:Insect', 'being:Insect', 'ignite']);
    expect(cardsOf('Flock Control')).toEqual(['flyer', 'flyer']);
    expect(cardsOf('Power Summon')).toEqual(['being:Power 5', 'spike', 'grow']);
    expect(cardsOf('Storm Flyer')).toEqual(['flyer', 'cancel', 'ignite']);
    expect(cardsOf(TWO_FOR_A_CARD)).toEqual(['landscape', 'landscape', 'or', 'being', 'being']);
    // Whose beings: the opponent's. Nobody needs one of their own for it.
    expect(cardsOf('Three of a Name')).toEqual(['being:Their being', 'being:Their being', 'being:Their being', 'ignite', 'or', 'spike']);
    expect(cardsOf('Cultivate')).toEqual([]);
  });
});

describe('the cards', () => {
  it('are the Ancients and the cards of the deck, each once, with what it is and its text', () => {
    const cards = ENTRIES.filter((e) => e.kind === 'card');
    expect(cards.map((e) => e.title)).toEqual([
      'Nest of Swarm', 'Misty Isle', 'Smoldering Volcano', 'Cavern of the See', 'Field of Imagination',
      'Landscape', 'Insect', 'Merfolk', 'Pondus', 'Cephalodon', 'Shroon', 'Wasp', 'Ignite', 'Cancel', 'Grow', 'Spike',
    ]);
    expect(cards.find((e) => e.title === 'Ignite')).toMatchObject({ meta: 'Card · spell · costs 1 WP', text: 'Deal 2 damage to any target, and 1 more for each other Ignite cast on the same stack.' });
    expect(cards.find((e) => e.title === 'Wasp')?.meta).toBe('Card · being · 2/3 · flyer');
    expect(cards.find((e) => e.title === 'Misty Isle')?.meta).toBe('Card · ancient');
  });
});

describe('the search', () => {
  it('finds what has every word in it, case aside: the rituals of a card, the rules about it, and the card', () => {
    const ignite = find(wordsOf('IGNITE'));
    expect(ignite.filter((e) => e.kind === 'ritual').map((e) => e.title)).toEqual(['Ignite Surge', 'Primal Ignite', 'Three of a Name', 'Flame Wave', 'Storm Flyer', 'Final Blow']);
    expect(ignite.filter((e) => e.kind === 'rule').map((e) => e.text)).toEqual([rulebook.CASTING[4]]);
    expect(ignite.filter((e) => e.kind === 'card').map((e) => e.title)).toEqual(['Ignite']);
    expect(find(wordsOf('  ignite   surge ')).map((e) => e.title)).toEqual(['Ignite Surge']);
    expect(find(wordsOf('merfolk')).map((e) => e.title)).toEqual(['Ignite Surge', 'Power Summon', 'Merfolk']);
  });

  it('finds all without a word, and nothing for words that no entry has together', () => {
    expect(find(wordsOf(''))).toHaveLength(ENTRIES.length);
    expect(find(wordsOf('ignite zebra'))).toEqual([]);
  });

  it('marks the words in what it shows, case aside', () => {
    expect(marked('Ignite deals cumulative damage', ['ignite', 'dam'])).toEqual([['Ignite', true], [' deals cumulative ', false], ['dam', true], ['age', false]]);
    expect(marked('grow/grow', ['grow'])).toEqual([['grow', true], ['/', false], ['grow', true]]);
    expect(marked('surge', ['sur', 'urge'])).toEqual([['surge', true]]);
    expect(marked('Ignite', [])).toEqual([['Ignite', false]]);
  });
});

describe('the rituals that the player can form now', () => {
  /** Ann's play 1 with priority: two landscapes and a Merfolk in play, an Ignite in hand. */
  function annsTurn(): GameState {
    let s = createInitialGameState('match1', ANN, BO, { seed: SEED, now: Date.now() });
    for (const [by, defId] of [[ANN, 'nest_of_swarm'], [BO, 'misty_isle']] as const) {
      const r = applyAction(s, by, { t: 'selectAncient', defId }, { now: Date.now(), online: true });
      if (!r.ok) throw new Error(r.reason);
      s = r.state;
    }
    s = withPlayer(s, ANN, (p) => ({ ...p, hand: [card(1, 'ignite'), card(2, 'spike'), card(3, 'grow'), card(4, 'cancel')], battlefield: [card(10, 'landscape'), card(11, 'landscape'), card(12, 'merfolk')] }));
    return { ...s, currentTurn: ANN, phase: 'play1', combatStep: 'none', priorityPlayer: ANN, stack: [] };
  }
  const now = (gs: GameState, can: readonly ActionType[] = [], plays: readonly string[] = []): Now => ({ gs, uid: ANN, can: (t) => can.includes(t), plays: () => plays });
  /** These cards on the stack, bottom first, a Cancel aimed at the one under it. */
  const onTheStack = (gs: GameState, cards: ReadonlyArray<readonly [defId: string, by: string]>): GameState => {
    const stack = cards.map(([cardDefId, playerId], i): StackEntry => ({
      id: `c${900 + i}`, cardInstanceId: `c${800 + i}`, cardDefId, playerId, paid: 0,
      ...(cardDefId === 'cancel' && i > 0 && { target: `c${899 + i}` }),
    }));
    return { ...gs, stack, stackHistoryPlays: playsOf(stack) };
  };

  it("those of the ritual zone in the player's turn, with the cards they have, when the rules let them add to it", () => {
    expect([...formable(now(annsTurn(), ['ritualAdd']))].sort()).toEqual(['Ignite Surge', TWO_FOR_A_CARD]);
    expect([...formable(now(annsTurn()))]).toEqual([]);
  });

  it("in the other player's turn only two of a name", () => {
    expect([...formable(now({ ...annsTurn(), currentTurn: BO }, ['ritualAdd']))]).toEqual([TWO_FOR_A_CARD]);
  });

  it('two of a name once they are in the zone, waiting to be asked for', () => {
    expect([...formable(now(annsTurn(), ['ritualDraw']))]).toEqual([TWO_FOR_A_CARD]);
  });

  it("a stack's ritual when a card they can play now completes it", () => {
    const cancels = onTheStack(annsTurn(), [['cancel', BO], ['cancel', ANN]]);
    expect([...formable(now(cancels, [], ['c2']))]).toEqual(['Double Cancel Spike']);
    expect([...formable(now(cancels, [], ['c1', 'c3']))]).toEqual([]);
    expect([...formable(now(onTheStack(annsTurn(), [['grow', BO]]), [], ['c3', 'c4']))].sort()).toEqual(['Ancient Stasis', 'Knowledge Draw']);
    // Grow and Grow by one player are no ritual.
    expect([...formable(now(onTheStack(annsTurn(), [['grow', ANN]]), [], ['c3']))]).toEqual([]);
    // Without a stack nothing completes one.
    expect([...formable(now({ ...cancels, stack: [] }, [], ['c2']))]).toEqual([]);
  });

  it('a Cancel by what it takes: at either Grow it breaks the Ancient Stasis, and completes a Knowledge Draw', () => {
    const withCancel = (...cards: ReadonlyArray<readonly [defId: string, by: string]>) => [...formable(now(onTheStack(annsTurn(), cards), [], ['c4']))];
    expect(withCancel(['grow', ANN], ['grow', BO])).toEqual(['Knowledge Draw']);
    // The same at a card of a Flame Wave.
    expect(withCancel(['ignite', ANN], ['ignite', BO], ['grow', BO])).toEqual(['Knowledge Draw']);
    // No Grow right under it.
    expect(withCancel(['grow', BO], ['ignite', ANN])).toEqual([]);
  });

  it('a ritual of its own button when the rules allow its move', () => {
    expect([...formable(now(annsTurn(), ['cultivate', 'sacAncientAndLandscapes', 'lastBreath']))].sort()).toEqual(['Cultivate', 'Last Breath', 'Sac Ancient + 2 Lands']);
  });
});
