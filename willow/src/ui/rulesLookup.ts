// What the Rules tab (ui/RulesTab.ts) looks through: the rule book of scapecg.com, word for word, the rituals
// with their cards, and the cards of the game. The rule book is src/rulebook.json at the root of the repository,
// the file that the website's How to Play reads too, taken into the game when it is built. A ritual's own line
// of it stands with the ritual, every other line on its own: each line once.
import rulebook from '../../../src/rulebook.json';
import type { ActionType } from '../game/actions/types';
import { ANCIENTS, CARD_DEFS, buildStandardDeck } from '../game/constants';
import { RITUAL_RECIPES, TWO_FOR_A_CARD, findStackRitual, foreseenPlays, formableRituals, getPlayerState, readyRitual, type RitualRequirement } from '../game/engine';
import type { CardInstance, CardType, GameState, SpellType, StackPlay } from '../types';
import type { IconName } from './icons';

/** A section of the rule book, by its key: START_OF_GAME, CASTING, … */
export type Section = keyof typeof rulebook;

/** A line of the rule book: its section, and its place there. */
export type Line = readonly [section: Section, index: number];

/** A card of a ritual: its icon, and what it stands for, written beside the icon when it is one card by its name or power. */
export interface RecipeCard {
  readonly icon: IconName;
  readonly words: string;
  readonly named?: boolean;
}

/** A ritual's cards in their order; 'or' between two that can stand for each other. */
export type Recipe = ReadonlyArray<RecipeCard | 'or'>;

export type EntryKind = 'ritual' | 'rule' | 'card';

export interface Entry {
  readonly kind: EntryKind;
  /** A ritual's or a card's name. A rule has none. */
  readonly title: string;
  /** What it is, over it: "Stack ritual · on either player's turn", "Rule · casting", "Card · spell · costs 1 WP". */
  readonly meta: string;
  /** The rule book's line, word for word; for a card, its text. */
  readonly text: string;
  /** A ritual's cards. */
  readonly recipe: Recipe;
  /** The rule book's line that it shows. A card shows none. */
  readonly line: Line | null;
  /** What a search looks through: all of the above, in small letters. */
  readonly words: string;
}

const KIND_ICON: Readonly<Record<CardType, IconName>> = { landscape: 'landscape', being: 'being', spell: 'spell', ancient: 'ancient' };
const SPELL_ICON: Readonly<Record<SpellType, IconName>> = { ignite: 'ignite', cancel: 'cancel', spike: 'spike', grow: 'grow' };
const capital = (word: string): string => word.charAt(0).toUpperCase() + word.slice(1);

/** The card of a recipe that a place of one of the engine's rituals asks for. */
export function recipeCard({ defId, spellType, cardType, isFlyer, exactPower }: RitualRequirement): RecipeCard {
  if (defId !== undefined) {
    const def = CARD_DEFS[defId];
    return { icon: def?.spellType ? SPELL_ICON[def.spellType] : KIND_ICON[def?.type ?? 'being'], words: def?.name ?? defId, named: true };
  }
  if (spellType !== undefined) return { icon: SPELL_ICON[spellType as SpellType] ?? 'spell', words: capital(spellType) };
  if (isFlyer) return { icon: 'flyer', words: 'Flyer' };
  if (exactPower !== undefined) return { icon: 'being', words: `Power ${exactPower}`, named: true };
  return { icon: KIND_ICON[cardType as CardType] ?? 'spell', words: capital(cardType ?? 'card') };
}

const of = (kind: CardType | SpellType): RecipeCard => recipeCard(kind in SPELL_ICON ? { spellType: kind } : { cardType: kind });

const ACTION = 'Action ritual · on your turn';
/** What a stack ritual is. Its tooltip also says that it comes after the stack (ritualTips.ts). */
export const STACK_RITUAL = "Stack ritual · on either player's turn";
const PLAYER = 'Player ritual';
/** A being that the other player must have in play. The player puts none in. */
const THEIR_BEING: RecipeCard = { icon: KIND_ICON.being, words: 'Their being', named: true };

/** The rule book's line of each ritual that the engine has the cards of (RITUAL_RECIPES), by its name. */
export const RECIPE_LINES: Readonly<Record<string, Line>> = {
  'Ignite Surge': ['ACTION_RITUALS', 0],
  'Primal Ignite': ['ACTION_RITUALS', 1],
  'Flock Control': ['ACTION_RITUALS', 4],
  'Void Cancel': ['ACTION_RITUALS', 5],
  'Double Cancel Spike': ['STACK_RITUALS', 0],
  'Power Summon': ['STACK_RITUALS', 1],
  'Flame Wave': ['STACK_RITUALS', 2],
  'Storm Flyer': ['STACK_RITUALS', 3],
  'Ancient Stasis': ['STACK_RITUALS', 4],
  'Knowledge Draw': ['STACK_RITUALS', 5],
};

/**
 * The other rituals of the rule book. Those with a move of their own (`action`) are made with a button. Final
 * Blow and Stack War the game does by itself, and an Ignite or a Spike at one of three beings of one name in
 * the player's own turn hits the others (game/engine.ts, website-rules.test.ts): they have no move, and the
 * last one no name of the rule book's, so it has the one here.
 */
export const OTHER_RITUALS: ReadonlyArray<{ readonly name: string; readonly meta: string; readonly line: Line; readonly recipe?: Recipe; readonly action?: ActionType }> = [
  { name: 'Sac Ancient + 2 Lands', meta: ACTION, line: ['ACTION_RITUALS', 2], recipe: [of('ancient'), of('landscape'), of('landscape')], action: 'sacAncientAndLandscapes' },
  { name: 'Three of a Name', meta: ACTION, line: ['ACTION_RITUALS', 3], recipe: [THEIR_BEING, THEIR_BEING, THEIR_BEING, of('ignite'), 'or', of('spike')] },
  { name: TWO_FOR_A_CARD, meta: "Ritual · on either player's turn", line: ['GENERAL', 7], recipe: [of('landscape'), of('landscape'), 'or', of('being'), of('being')] },
  { name: 'Cultivate', meta: PLAYER, line: ['PLAYER_RITUALS', 0], action: 'cultivate' },
  { name: 'Study', meta: PLAYER, line: ['PLAYER_RITUALS', 1], action: 'study' },
  { name: 'Evolve', meta: PLAYER, line: ['PLAYER_RITUALS', 2], action: 'evolve' },
  { name: 'Nourish', meta: PLAYER, line: ['PLAYER_RITUALS', 3], action: 'nourish' },
  { name: 'Final Blow', meta: PLAYER, line: ['PLAYER_RITUALS', 4] },
  { name: 'Last Breath', meta: PLAYER, line: ['PLAYER_RITUALS', 5], action: 'lastBreath' },
  { name: 'Stack War', meta: PLAYER, line: ['PLAYER_RITUALS', 6] },
];

/** The rituals' sections in the order the tab lists them: those of the ritual zone first, as the play uses them most. */
const RITUAL_ORDER: readonly Section[] = ['ACTION_RITUALS', 'STACK_RITUALS', 'PLAYER_RITUALS', 'GENERAL'];

const textOf = ([section, index]: Line): string => rulebook[section][index];
const sectionWords = (section: Section): string => section.replace(/_/g, ' ').toLowerCase();

function entry(kind: EntryKind, title: string, meta: string, text: string, recipe: Recipe, line: Line | null): Entry {
  const cards = recipe.map(card => (card === 'or' ? 'or' : card.words)).join(' ');
  return { kind, title, meta, text, recipe, line, words: [title, meta, text, cards].join('\n').toLowerCase() };
}

const place = ([section, index]: Line): number => RITUAL_ORDER.indexOf(section) * 100 + index;

const RITUALS: readonly Entry[] = [
  ...RITUAL_RECIPES.map(({ name, where, cards }) => ({ name, meta: where === 'stack' ? STACK_RITUAL : ACTION, line: RECIPE_LINES[name], recipe: cards.map(recipeCard) })),
  ...OTHER_RITUALS.map(({ name, meta, line, recipe = [] }) => ({ name, meta, line, recipe })),
]
  .sort((a, b) => place(a.line) - place(b.line))
  .map(({ name, meta, line, recipe }) => entry('ritual', name, meta, textOf(line), recipe, line));

/** Every line of the rule book that no ritual shows, in the book's order. */
const RULES: readonly Entry[] = (Object.keys(rulebook) as Section[]).flatMap(section => rulebook[section].flatMap((text, index) =>
  RITUALS.some(({ line }) => line?.[0] === section && line[1] === index) ? [] : [entry('rule', '', `Rule · ${sectionWords(section)}`, text, [], [section, index])]));

const cardMeta = (defId: string): string => {
  const def = CARD_DEFS[defId];
  if (def.type === 'spell') return `Card · spell · costs ${def.cost ?? 0} WP`;
  if (def.type === 'being') return `Card · being · ${def.power}/${def.toughness}${def.isFlyer ? ' · flyer' : ''}`;
  return `Card · ${def.type}`;
};

/** The cards that a game is played with: the Ancients, then those of the deck. */
const CARDS: readonly Entry[] = [...new Set([...ANCIENTS, ...buildStandardDeck()])]
  .map(defId => entry('card', CARD_DEFS[defId].name, cardMeta(defId), CARD_DEFS[defId].description, [], null));

/** All that the tab looks through: the rituals, then the rules, then the cards. */
export const ENTRIES: readonly Entry[] = [...RITUALS, ...RULES, ...CARDS];

/** The words of a search, in small letters. */
export const wordsOf = (query: string): string[] => query.toLowerCase().split(/\s+/).filter(Boolean);

/** The entries that have each of `words` in them, anywhere. */
export const find = (words: readonly string[]): Entry[] => ENTRIES.filter(e => words.every(w => e.words.includes(w)));

/** `text` in pieces, those that are one of `words` (case aside) marked, for the search's marks. */
export function marked(text: string, words: readonly string[]): Array<readonly [piece: string, mark: boolean]> {
  const lower = text.toLowerCase();
  // A letter whose small one is longer would put the marks beside their words.
  if (words.length === 0 || lower.length !== text.length) return [[text, false]];
  const hit = new Array<boolean>(text.length).fill(false);
  for (const w of words) for (let at = lower.indexOf(w); at !== -1; at = lower.indexOf(w, at + 1)) hit.fill(true, at, at + w.length);
  const pieces: Array<readonly [string, boolean]> = [];
  for (let start = 0, end = 1; end <= text.length; end++) {
    if (end < text.length && hit[end] === hit[start]) continue;
    pieces.push([text.slice(start, end), hit[start]]);
    start = end;
  }
  return pieces;
}

/** What the tab is told of a game: whose rituals, and what the rules let them do now. */
export interface Now {
  readonly gs: GameState;
  readonly uid: string;
  /** Whether the rules let the player make a move of this kind now. */
  can(t: ActionType): boolean;
  /** The ids of the cards of their hand that they can play now. */
  plays(): readonly string[];
}

/** Two permanents of one name among `cards`. */
const pairIn = (cards: readonly CardInstance[]): boolean => cards.some((c, i) => cards.findIndex(d => d.defId === c.defId) !== i);

/** The plays of the stack with `card` of `uid` cast over it at `target`, as they come out when nothing more is cast. */
function playsWith(gs: GameState, uid: string, card: CardInstance, target: string | undefined): StackPlay[] {
  const play = { id: 'next', playerId: uid, paid: 0, ...(target !== undefined && { target }) };
  return foreseenPlays({
    ...gs,
    stack: [...gs.stack, { ...play, cardInstanceId: card.id, cardDefId: card.defId }],
    stackHistoryPlays: [...gs.stackHistoryPlays, { ...play, defId: card.defId }],
  });
}

/** The names of the rituals that the player can form now: with the cards they have and the moves the rules let them make. */
export function formable({ gs, uid, can, plays }: Now): Set<string> {
  const names = new Set<string>();
  const ps = getPlayerState(gs, uid);
  if (can('ritualAdd')) {
    for (const name of formableRituals(gs, uid)) names.add(name);
    // Any two permanents of one name in play: the engine counts them once the first is in the zone.
    if (ps.ritualZone.length === 0 && pairIn(ps.battlefield)) names.add(TWO_FOR_A_CARD);
  }
  // The two are in the zone, and wait to be asked for.
  if (can('ritualDraw')) names.add(TWO_FOR_A_CARD);
  // The cards in the zone make it up, and it waits for Form.
  const ready = can('ritualForm') ? readyRitual(gs, uid) : undefined;
  if (ready) names.add(ready.name);
  // A card that the player can play now completes one on the stack, the one that happens when it has resolved.
  if (gs.stack.length > 0) {
    for (const id of plays()) {
      const card = ps.hand.find(c => c.id === id);
      if (!card) continue;
      // What a Cancel takes can break a ritual, so it counts at each card that it can be aimed at.
      const aims = CARD_DEFS[card.defId]?.spellType === 'cancel' ? gs.stack.map(e => e.id) : [undefined];
      for (const target of aims) {
        const done = findStackRitual(gs, playsWith(gs, uid, card, target));
        if (done?.at === gs.stackHistoryPlays.length) names.add(done.name);
      }
    }
  }
  for (const { name, action } of OTHER_RITUALS) if (action && can(action)) names.add(name);
  return names;
}
