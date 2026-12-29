// What a player can do right now, and whether any of it is worth stopping for.
// Three features use it:
// - auto-pass lets a window go by only when stopReasons() is empty;
// - the touch action sheet lists what one card can do: legalActionsForCard();
// - the board's dialogs offer what is legal (legalOf()) and say why a choice is not (whyIllegal()),
//   and the board asks first when a move would lose the game (attempt()).
//
// Everything is tried on applyAction, the reducer the match runs on. A generator only
// lists the shapes worth trying, from where the cards are; the reducer says which are
// legal and what they lead to. So no gate is written down twice, the final-blow
// window's included (finalBlowRefusal): its refusals and its outcome come from there.
//
// Pure functions of the state and the clock passed in: no DOM, no Date.now, no
// randomness, inputs never changed. The answers never enter a state or a match log.
import type { CardInstance, CardType, GameState, PendingKind, PlayerGameState } from '../types';
import { mainActionError } from './actions/plays';
import type { ActionOf, ActionType, CardId, GameAction, Target, Uid } from './actions/types';
import { ANCIENTS, CARD_DEFS, WIN_CONDITION_LANDSCAPES } from './constants';
import { anyBlockPossible, completesRitual, getOpponentState, getPlayerState, makeInstance, readyRitual, setPlayerState } from './engine';
import { finalBlowPlan } from './finalBlow';
import { getPending, opponentOf, owedChoice } from './pending';
import { applyAction } from './reducer';
import { inPlay, isOnePlayers, landless, priceOf, studyDamage, studyWorth } from './rules';

/** What the answers may depend on besides the state: ApplyCtx's two fields. */
export interface LegalCtx {
  /** Milliseconds, as in ApplyCtx. Only the deadlines and claimTimeout read it. */
  readonly now: number;
  readonly online: boolean;
}

// ─── The shapes worth trying ─────────────────────────────────────────────────

/** A state as one player sees it: what a generator picks from. */
interface Board {
  readonly state: GameState;
  readonly uid: Uid;
  readonly me: PlayerGameState;
  readonly opp: PlayerGameState;
}

const boardOf = (state: GameState, uid: Uid): Board =>
  ({ state, uid, me: getPlayerState(state, uid), opp: getOpponentState(state, uid) });

const isType = (type: CardType) => (c: CardInstance): boolean => CARD_DEFS[c.defId]?.type === type;
const isBeing = isType('being');
const isLandscape = isType('landscape');
const isSpell = isType('spell');
const ids = (cards: readonly CardInstance[]): CardId[] => cards.map(c => c.id);

/** Targets to try, the most likely first; undefined is no target. */
type Aims = (b: Board) => Array<Target | undefined>;
const noTarget: Aims = () => [undefined];
/** Damage: the opponent or a being. */
const toDamage = ({ me, opp }: Board): Target[] =>
  ['opponent', ...ids(inPlay(opp).filter(isBeing)), ...ids(inPlay(me).filter(isBeing))];
const everyTarget: Aims = b => [undefined, ...toDamage(b), ...ids(b.opp.hand)];
/** A card on the stack, the top one first. */
const onTheStack: Aims = ({ state }) => state.stack.map(e => e.id).reverse();

/** What each spell and Ancient is aimed at. One that is missing here is tried with every target. */
const AIMS: Readonly<Partial<Record<string, Aims>>> = {
  ignite: toDamage,
  spike: toDamage,
  cancel: onTheStack,
  grow: noTarget,
  smoldering_volcano: toDamage,
  cavern_of_the_see: noTarget,
  nest_of_swarm: noTarget,
  misty_isle: noTarget,
  field_of_imagination: noTarget,
};
const aimsFor = (b: Board, c: CardInstance): Array<Target | undefined> =>
  (AIMS[c.defId] ?? (isBeing(c) || isLandscape(c) ? noTarget : everyTarget))(b);

const aimed = <A extends object>(action: A, target: Target | undefined): A & { target?: Target } =>
  (target === undefined ? action : { ...action, target });

/** Playing `card` from the hand: at each target, and a Wasp in each way to pay for it. */
function plays(b: Board, card: CardInstance): Array<ActionOf<'playCard'>> {
  const play: ActionOf<'playCard'> = { t: 'playCard', cardId: card.id };
  if (card.defId !== 'wasp') return aimsFor(b, card).map(target => aimed(play, target));
  const others = b.me.hand.filter(c => c.id !== card.id);
  return [
    { ...play, pay: { k: 'extraLandscape' } },
    { ...play, pay: { k: 'sacrificeLandscape' } },
    ...others.map((c): ActionOf<'playCard'> => ({ ...play, pay: { k: 'discard', cardId: c.id } })),
  ];
}

/**
 * The sets of `cards` whose weights add up to `total`: the cards an ability can cost.
 * Copies of a card in the same condition are interchangeable, so this lists every
 * combination of kinds rather than of cards, each in as many versions as it takes for
 * every copy to be in one.
 */
function costs(cards: readonly CardInstance[], total: number, weight: (c: CardInstance) => number): CardId[][] {
  const kinds = new Map<string, CardInstance[]>();
  for (const c of cards) {
    const kind = [c.defId, c.exhausted, c.counters].join();
    kinds.set(kind, [...(kinds.get(kind) ?? []), c]);
  }
  const groups = [...kinds.values()];
  // How many of each kind, one entry per group.
  let picks: Array<{ counts: number[]; left: number }> = [{ counts: [], left: total }];
  for (const group of groups) {
    const each = weight(group[0]);
    picks = picks
      .flatMap(({ counts, left }) => Array.from({ length: group.length + 1 }, (_, n) => ({ counts: [...counts, n], left: left - n * each })))
      .filter(p => p.left >= 0);
  }
  return picks.filter(p => p.left === 0).flatMap(({ counts }) => {
    const versions = Math.max(0, ...counts.map((n, g) => (n > 0 ? Math.ceil(groups[g].length / n) : 0)));
    return Array.from({ length: versions }, (_, v) => counts.flatMap((n, g) =>
      Array.from({ length: n }, (_, i) => groups[g][(v * n + i) % groups[g].length].id)));
  });
}

/** The first copy of each card in the yard: the one that gets every combination; its other copies get one. */
const isFirstCopy = (yard: readonly CardInstance[], c: CardInstance): boolean => yard.find(y => y.defId === c.defId) === c;

/** The abilities of the play phase all start with the rules' own gate, so when it refuses, none of them is worth trying. */
const inMain = (b: Board): boolean => mainActionError(b.state, b.uid) === null;

function cultivations({ me }: Board): Array<ActionOf<'cultivate'>> {
  const power = (c: CardInstance) => CARD_DEFS[c.defId]?.power ?? 0;
  return me.yard.filter(isBeing).flatMap(y => {
    const sets = costs(me.battlefield.filter(isBeing), power(y), power);
    return (isFirstCopy(me.yard, y) ? sets : sets.slice(0, 1))
      .map((sacrificeIds): ActionOf<'cultivate'> => ({ t: 'cultivate', yardBeingId: y.id, sacrificeIds }));
  });
}

/** Each yard spell with each target, and with each set of cards that is worth what it costs. Like any spell it needs priority. */
function studies(b: Board): Array<ActionOf<'study'>> {
  if (b.state.priorityPlayer !== b.uid) return [];
  return b.me.yard.filter(isSpell).flatMap(y => {
    const [first, ...rest] = costs(b.me.battlefield, CARD_DEFS[y.defId]?.cost ?? 0, studyWorth);
    if (!first) return [];
    const study = (sacrificeIds: CardId[], target: Target | undefined): ActionOf<'study'> =>
      aimed({ t: 'study', yardSpellId: y.id, sacrificeIds }, target);
    const aims = aimsFor(b, y);
    return [
      ...aims.map(target => study(first, target)),
      ...(isFirstCopy(b.me.yard, y) ? rest.map(set => study(set, aims[0])) : []),
    ];
  });
}

function evolutions({ me }: Board): Array<ActionOf<'evolve'>> {
  const out: Array<ActionOf<'evolve'>> = [];
  for (const landscapeId of ids(me.battlefield.filter(isLandscape))) {
    for (let wp = 1; CARD_DEFS[`evolved_${wp}`]; wp++) out.push({ t: 'evolve', wp, landscapeId });
  }
  return out;
}

/** The first being for each landscape in the yard, and each other being for the first landscape. */
function nourishments({ me }: Board): Array<ActionOf<'nourish'>> {
  const lands = ids(me.yard.filter(isLandscape));
  return ids(me.battlefield.filter(isBeing)).flatMap((beingId, i) => (i === 0 ? lands : lands.slice(0, 1))
    .map((yardLandscapeId): ActionOf<'nourish'> => ({ t: 'nourish', beingId, yardLandscapeId })));
}

/** One being at a time, and all of them at once. */
function attackers({ me }: Board): Array<ActionOf<'declareAttackers'>> {
  return [true, false].flatMap(on => {
    const beings = ids(me.battlefield.filter(c => isBeing(c) && me.attackers.includes(c.id) !== on));
    const lists = [...beings.map(id => [id]), ...(beings.length > 1 ? [beings] : [])];
    return lists.map((cardIds): ActionOf<'declareAttackers'> => ({ t: 'declareAttackers', cardIds, on }));
  });
}

/**
 * The shapes worth trying of every action. A new action type without a generator does
 * not compile. They cover:
 * - every card id the action can name, and every target: none, 'opponent' (the
 *   opponent's uid means the same), either player's beings, the opponent's hand;
 * - every way to pay for a Wasp;
 * - attackers and blockers one by one (a longer list equals its parts one after the
 *   other), and all attackers at once;
 * - for what costs several cards, every combination of kinds (see costs). Study goes
 *   through its targets with one set of cards and through the sets with one target,
 *   since neither limits the other. Any three cards of the hand can be discarded for one:
 *   each card stands in one set of three.
 */
const GENERATORS: { readonly [T in ActionType]: (b: Board) => Array<ActionOf<T>> } = {
  passPriority: () => [{ t: 'passPriority' }],
  finishBlocks: () => [{ t: 'finishBlocks' }],
  advancePhase: () => [{ t: 'advancePhase' }],
  endTurn: () => [{ t: 'endTurn' }],
  playCard: b => b.me.hand.flatMap(card => plays(b, card)),
  useAncient: b => (b.me.ancient ? aimsFor(b, b.me.ancient).map(target => aimed({ t: 'useAncient' }, target)) : []),
  recycle: ({ opp }) => ids(opp.hand).map(cardId => ({ t: 'recycle', cardId })),
  exileCancel: ({ me }) => ids(me.hand.filter(c => c.defId === 'cancel')).map(cardId => ({ t: 'exileCancel', cardId })),
  declareAttackers: attackers,
  declareBlockers: ({ me, opp }) => ids(me.battlefield.filter(isBeing))
    .flatMap(blocker => opp.attackers.map((attacker): ActionOf<'declareBlockers'> => ({ t: 'declareBlockers', pairs: [[blocker, attacker]] }))),
  withdrawBlockers: ({ me }) => Object.keys(me.blockers).map(cardId => ({ t: 'withdrawBlockers', cardIds: [cardId] })),
  chooseDamageMode: () => [{ t: 'chooseDamageMode', mode: 'additive' }, { t: 'chooseDamageMode', mode: 'multiplicative' }],
  sacrificeLandscape: ({ me }) => ids(me.battlefield.filter(isLandscape)).map(cardId => ({ t: 'sacrificeLandscape', cardId })),
  ritualAdd: ({ me }) => ids([...me.battlefield, ...me.hand.filter(isSpell)]).map(cardId => ({ t: 'ritualAdd', cardId })),
  ritualRemove: ({ me }) => ids(me.ritualZone).map(cardId => ({ t: 'ritualRemove', cardId })),
  ritualDraw: ({ me }) => (me.ritualZone.length === 2 ? [{ t: 'ritualDraw' }] : []),
  ritualForm: ({ me }) => (me.ritualZone.length > 0 ? [{ t: 'ritualForm' }] : []),
  resolveRitualTarget: b => toDamage(b).map(target => ({ t: 'resolveRitualTarget', target })),
  cancelRitualTarget: () => [{ t: 'cancelRitualTarget' }],
  cultivate: b => (inMain(b) ? cultivations(b) : []),
  study: studies,
  evolve: b => (inMain(b) ? evolutions(b) : []),
  nourish: b => (inMain(b) ? nourishments(b) : []),
  lastBreath: () => [{ t: 'lastBreath' }],
  sacAncientAndLandscapes: b => (inMain(b) ? costs(b.me.battlefield.filter(isLandscape), 2, () => 1) : [])
    .map(([one, two]) => ({ t: 'sacAncientAndLandscapes', landscapeIds: [one, two] })),
  reselectAncient: () => ANCIENTS.map(defId => ({ t: 'reselectAncient', defId })),
  selectAncient: () => ANCIENTS.map(defId => ({ t: 'selectAncient', defId })),
  discard: ({ me }) => ids(me.hand).map(cardId => ({ t: 'discard', cardId })),
  discardThree: ({ me: { hand } }) => Array.from({ length: hand.length < 3 ? 0 : Math.ceil(hand.length / 3) }, (_, i) => {
    const [one, two, three] = ids(hand.slice(Math.min(3 * i, hand.length - 3)));
    return { t: 'discardThree', cardIds: [one, two, three] };
  }),
  concede: () => [{ t: 'concede' }],
  claimTimeout: () => [{ t: 'claimTimeout' }],
  claimAbandon: () => [{ t: 'claimAbandon' }],
};

/** The state after `uid` takes `action`, or null when the reducer refuses it. */
export function attempt(state: GameState, uid: Uid, action: GameAction, ctx: LegalCtx): GameState | null {
  const result = applyAction(state, uid, action, ctx);
  return result.ok ? result.state : null;
}

function accepted(
  state: GameState, uid: Uid, actions: readonly GameAction[], ctx: LegalCtx,
): Array<{ action: GameAction; next: GameState }> {
  return actions.flatMap(action => {
    const next = attempt(state, uid, action, ctx);
    return next ? [{ action, next }] : [];
  });
}

/** Every shape worth trying for `uid` in `state`, legal or not (see GENERATORS), of these types or of all. None for a stranger. */
export function enumerateActions(state: GameState, uid: Uid, types = Object.keys(GENERATORS) as readonly ActionType[]): GameAction[] {
  if (uid !== state.player1 && uid !== state.player2) return [];
  const board = boardOf(state, uid);
  return types.flatMap((t): GameAction[] => GENERATORS[t](board));
}

/** Every action `uid` may take now, with the state it leads to: passes, concede and the claims included. */
export function legalActions(state: GameState, uid: Uid, ctx: LegalCtx): Array<{ action: GameAction; next: GameState }> {
  return accepted(state, uid, enumerateActions(state, uid), ctx);
}

/** The legal actions of one kind, in the order of legalActions(). */
export function legalOf<T extends ActionType>(state: GameState, uid: Uid, t: T, ctx: LegalCtx): Array<ActionOf<T>> {
  if (uid !== state.player1 && uid !== state.player2) return [];
  return (GENERATORS[t] as (b: Board) => Array<ActionOf<T>>)(boardOf(state, uid))
    .filter(action => attempt(state, uid, action, ctx) !== null);
}

/** Whether `uid` can take any action of one kind now. */
export function canDo(state: GameState, uid: Uid, t: ActionType, ctx: LegalCtx): boolean {
  if (uid !== state.player1 && uid !== state.player2) return false;
  return (GENERATORS[t] as (b: Board) => GameAction[])(boardOf(state, uid)).some(action => attempt(state, uid, action, ctx) !== null);
}

/** What casts a card of the yard, or brings it to the hand: a spell is studied, a being cultivated, a landscape comes back with Nourish. */
export type YardUse = 'study' | 'cultivate' | 'nourish';

/** The cards of `uid`'s yard that they can use now, each with what does it. The moves it takes, dialogs.ts puts together. */
export function yardCasts(state: GameState, uid: Uid, ctx: LegalCtx): ReadonlyMap<CardId, YardUse> {
  const usable = new Map<CardId, YardUse>();
  const board = boardOf(state, uid);
  const look = <T extends YardUse>(t: T, cardOf: (a: ActionOf<T>) => CardId): void => {
    for (const a of (GENERATORS[t] as (b: Board) => Array<ActionOf<T>>)(board)) {
      if (!usable.has(cardOf(a)) && attempt(state, uid, a, ctx) !== null) usable.set(cardOf(a), t);
    }
  };
  look('study', a => a.yardSpellId);
  look('cultivate', a => a.yardBeingId);
  look('nourish', a => a.yardLandscapeId);
  return usable;
}

/** Why the rules refuse `action` by `uid` now, in the reducer's words. Null: they allow it. */
export function whyIllegal(state: GameState, uid: Uid, action: GameAction, ctx: LegalCtx): string | null {
  const result = applyAction(state, uid, action, ctx);
  return result.ok ? null : result.reason;
}

const noCard = (): CardId[] => [];
/**
 * The player's own cards an action is about: the card it plays, uses, moves, gives up or
 * gets back. Not the cards it is aimed at, nor the card discarded to pay for a Wasp
 * (that is the Wasp's play), nor the members of "all attackers at once".
 */
const CARDS_OF: { readonly [T in ActionType]: (a: ActionOf<T>, me: PlayerGameState) => Array<CardId | undefined> } = {
  passPriority: noCard,
  finishBlocks: noCard,
  advancePhase: noCard,
  endTurn: noCard,
  playCard: a => [a.cardId],
  useAncient: (_, me) => [me.ancient?.id],
  recycle: noCard,
  exileCancel: a => [a.cardId],
  declareAttackers: a => (a.cardIds.length === 1 ? a.cardIds : []),
  declareBlockers: a => a.pairs.map(([blocker]) => blocker),
  withdrawBlockers: a => a.cardIds,
  chooseDamageMode: noCard,
  sacrificeLandscape: a => [a.cardId],
  ritualAdd: a => [a.cardId],
  ritualRemove: a => [a.cardId],
  ritualDraw: (_, me) => ids(me.ritualZone),
  ritualForm: (_, me) => ids(me.ritualZone),
  resolveRitualTarget: noCard,
  cancelRitualTarget: noCard,
  cultivate: a => [a.yardBeingId, ...a.sacrificeIds],
  study: a => [a.yardSpellId, ...a.sacrificeIds],
  evolve: a => [a.landscapeId],
  nourish: a => [a.beingId, a.yardLandscapeId],
  lastBreath: noCard,
  sacAncientAndLandscapes: (a, me) => [me.ancient?.id, ...a.landscapeIds],
  reselectAncient: noCard,
  selectAncient: noCard,
  discard: a => [a.cardId],
  discardThree: a => a.cardIds,
  concede: noCard,
  claimTimeout: noCard,
  claimAbandon: noCard,
};

/**
 * What `uid` can do now with one of its own cards, wherever it lies: the actions of
 * legalActions() that are about that card (see CARDS_OF), in the same order. Empty for
 * any other card.
 */
export function legalActionsForCard(
  state: GameState, uid: Uid, cardId: CardId, ctx: LegalCtx,
): Array<{ action: GameAction; next: GameState }> {
  const about = (a: GameAction) =>
    (CARDS_OF[a.t] as (a: GameAction, me: PlayerGameState) => Array<CardId | undefined>)(a, getPlayerState(state, uid));
  return accepted(state, uid, enumerateActions(state, uid).filter(a => about(a).includes(cardId)), ctx);
}

/** Passing, or leaving the game: never a response. At blocks finishBlocks is the defender's pass. */
const NO_RESPONSE: ReadonlySet<ActionType> =
  new Set<ActionType>(['passPriority', 'finishBlocks', 'concede', 'claimTimeout', 'claimAbandon']);

/**
 * Whether `uid` can do anything but pass or leave. The literal "has a legal response",
 * for measurement only: it almost always holds, since a landscape can be sacrificed and
 * a card moved to the ritual zone whenever the game waits on you.
 */
export function hasNonPassAction(state: GameState, uid: Uid, ctx: LegalCtx): boolean {
  return enumerateActions(state, uid).some(a => !NO_RESPONSE.has(a.t) && attempt(state, uid, a, ctx) !== null);
}

// ─── Where a window leads ───────────────────────────────────────────────────

/** The waits a pass answers. In every other wait the game wants a decision. */
export const WINDOWS: ReadonlySet<PendingKind> = new Set<PendingKind>(['stack', 'predamage', 'respond', 'blocks']);
const PASS: GameAction = { t: 'passPriority' };
const LAST_BREATH: GameAction = { t: 'lastBreath' };

/** The game is over, or a final-blow window is open, which always ends it. */
const isDecided = (s: GameState): boolean => !!s.winner || !!s.aborted || !!s.finalBlow;

/** Whoever has a new Ancient to choose in `s`. */
const choosers = (s: GameState): Uid[] => [s.player1, s.player2].filter(uid => getPlayerState(s, uid).needsNewAncient);
const choosing = (s: GameState, uids: Iterable<Uid>, needsNewAncient: boolean): GameState =>
  [...uids].reduce((at, uid) => setPlayerState(at, uid, { ...getPlayerState(at, uid), needsNewAncient }), s);

/**
 * `s` once every new Ancient that is owed has been chosen: the rules let nobody do anything before that, so whatever looks
 * past the choice looks at this state. The Ancient that they had is gone, and what the new one is nobody knows yet.
 */
export const pastTheChoice = (s: GameState): GameState =>
  choosers(s).reduce((at, uid) => setPlayerState(at, uid, { ...getPlayerState(at, uid), needsNewAncient: false, ancient: null }), s);

/** `s`, which came of `pastTheChoice(before)`, with the new Ancients of `before` still to choose. */
export const withTheChoice = (s: GameState, before: GameState): GameState => choosing(s, choosers(before), true);

/**
 * Where the open window leads if nobody does anything but pass: a pass for whoever holds
 * priority, again and again, until the window is over: the stack has resolved to its last card, or
 * the next step has begun (after the last answers: the combat damage is dealt). The result can be a
 * finished game, or an open final-blow window. A new Ancient that a Grow asks for on the way is not
 * chosen here: it is still owed at the end.
 *
 * Returns `state` itself when the game waits on a decision instead of a pass (a main
 * phase, a final blow, a discard, ...).
 */
export function projectWindow(state: GameState, ctx: LegalCtx): GameState {
  const window = getPending(pastTheChoice(state))?.kind;
  return window !== undefined && WINDOWS.has(window) ? passedOut(state, state, ctx) : state;
}

/** `state`, once both players have passed to the end of the window that `from` waits in: its stack is empty, or without a card on it its step is over. */
function passedOut(state: GameState, from: GameState, ctx: LegalCtx): GameState {
  const over = (s: GameState): boolean => (from.stack.length > 0 ? s.stack.length === 0
    : s.phase !== from.phase || s.combatStep !== from.combatStep || s.turnNumber !== from.turnNumber);
  let s = state;
  const owing = new Set<Uid>();
  while (!over(s) && !s.winner && !s.aborted && !(s.finalBlow && s.stack.length === 0)) {
    const owed = owedChoice(s);
    if (owed?.kind === 'newAncient') {
      owing.add(owed.uid);
      s = choosing(s, [owed.uid], false);
      continue;
    }
    const next = attempt(s, s.priorityPlayer, PASS, ctx);
    if (!next) break; // a choice is owed first
    s = next;
  }
  return choosing(s, owing, true);
}

/**
 * Whether the open window is one that a player lets go by even with a card they could cast, as Magic's own
 * programs do: the same card can be cast in a window near it that does stop. For the turn player, who has their play
 * phases, these are the draw, the end, and every step of a combat but the last answers before the damage. The other
 * player stops there too, before the attackers are chosen, once the attack is declared if they can block, and as the
 * turn ends.
 */
export function isQuiet(state: GameState, uid: Uid): boolean {
  if (state.stack.length > 0 || state.finalBlow || getPending(state)?.kind !== 'respond') return false;
  const { phase, combatStep, currentTurn } = state;
  if (currentTurn === uid || phase === 'draw' || phase === 'play1' || phase === 'play2') return true;
  return combatStep === 'after' || (combatStep === 'attacked' && !anyBlockPossible(state) && !swarmCanBlock(state, uid));
}

/** Once the attack on `uid` is declared: whether the Insects of a Nest of Swarm that they still have could block it. They have to come before the blockers are chosen. */
const swarmCanBlock = (state: GameState, uid: Uid): boolean =>
  state.combatStep === 'attacked' && state.currentTurn !== uid
  && getPlayerState(state, uid).ancient?.defId === 'nest_of_swarm' && anyBlockPossible(state, [makeInstance('insect', '')]);

// ─── Reasons to stop ─────────────────────────────────────────────────────────

/** Why a window should not be passed automatically. REASONS says when each one holds. */
export type ResponseReason = 'spell' | 'spellAfterSacrifice' | 'ability' | 'ritualFires' | 'block' | 'danger' | 'decision';

/** A window of mine, with what the reasons need to look at. */
interface Window {
  readonly state: GameState;
  readonly uid: Uid;
  readonly ctx: LegalCtx;
  readonly kind: PendingKind;
  /** `state` with my ritual zone emptied (tidy). */
  readonly tidied: GameState;
  /** Where passing leads from there (projectWindow). */
  readonly end: GameState;
  /** `tidied` with every landscape of mine sacrificed, as far as the rules allow: the most WP I can have. */
  readonly harvested: GameState;
}

const mine = (w: Window, s: GameState = w.state): PlayerGameState => getPlayerState(s, w.uid);
const tryIt = (w: Window, a: GameAction, s: GameState = w.state): GameState | null => attempt(s, w.uid, a, w.ctx);
/** `s` after I have made these moves, or null when one of them is refused. */
const make = (w: Window, moves: readonly GameAction[], s: GameState, ctx = w.ctx): GameState | null =>
  moves.reduce<GameState | null>((at, a) => at && attempt(at, w.uid, a, ctx), s);
/** Whether an action of type `t` that `only` accepts is legal for me in `s`. */
const can = <T extends ActionType>(w: Window, t: T, s: GameState = w.state, only: (a: ActionOf<T>) => boolean = () => true): boolean =>
  (GENERATORS[t] as (b: Board) => Array<ActionOf<T>>)(boardOf(s, w.uid)).some(a => only(a) && tryIt(w, a, s) !== null);

/**
 * `s` after `uid` has taken every card back from the ritual zone, which costs nothing and only
 * adds options: what lay there can be played, block or be given up.
 */
const tidy = (s: GameState, uid: Uid, ctx: LegalCtx): GameState =>
  GENERATORS.ritualRemove(boardOf(s, uid)).reduce((out, a) => attempt(out, uid, a, ctx) ?? out, s);

/** `s` after `uid` sacrifices its landscapes one by one, all but `keep` of them, for as long as the rules allow it. */
const harvest = (s: GameState, uid: Uid, ctx: LegalCtx, keep = 0): GameState =>
  GENERATORS.sacrificeLandscape(boardOf(s, uid)).slice(keep).reduce((out, a) => attempt(out, uid, a, ctx) ?? out, s);

/** The most WP I can have, and the most with a landscape left: where the turn ends next, giving up the last one loses the game. */
const harvests = (w: Window): GameState[] => [w.harvested, harvest(w.tidied, w.uid, w.ctx, 1)];

/**
 * Whether Last Breath is within my reach here: with ten cards in the yard, or once the landscapes and three cards of the
 * hand that I can give up at any time lie there too.
 */
function lastBreathInReach(w: Window): boolean {
  const discards = GENERATORS.discardThree(boardOf(w.harvested, w.uid)).slice(0, 1);
  const spared = harvests(w);
  return [w.tidied, ...spared, ...spared.map(s => make(w, discards, s))].some(s => {
    const saved = s && tryIt(w, LAST_BREATH, s);
    return !!saved && projectWindow(saved, w.ctx).winner !== opponentOf(saved, w.uid);
  });
}

/** What two lines of play must agree on to come to the same thing. Leaves out the log, the clock, the ids and the order cards lie in. */
function position(s: GameState): string {
  const card = (c: CardInstance) => `${c.defId}${c.exhausted ? ' tapped' : ''} ${c.counters}`;
  const side = (p: PlayerGameState) => [
    p.willPower, p.hand.length, p.deck.length, p.limbo.length, p.yard.length, p.exile.length,
    p.battlefield.map(card).sort().join(), p.ritualZone.map(card).join(), p.needsNewAncient ? 'a new Ancient' : p.ancient ? card(p.ancient) : '',
  ].join('|');
  return [side(s.p1State), side(s.p2State), s.phase, s.combatStep, s.winner, s.finalBlow?.uid].join('/');
}

/**
 * Whether `moves`, made with my ritual zone emptied, can be made just as well after the window:
 * making them now and then passing comes to the same position as passing first. Not when one of
 * them is gone by then, nor when they win now. Moves I can't make now don't count, nor those that
 * lose the game now.
 */
function canWait(w: Window, moves: readonly GameAction[]): boolean {
  const now = make(w, moves, w.tidied);
  if (!now) return true;
  const here = passedOut(now, w.state, w.ctx);
  if (here.winner) return here.winner !== w.uid;
  const later = make(w, moves, openAgain(w), { ...w.ctx, online: false });
  return later !== null && position(here) === position(settledLater(w, later));
}

/**
 * The end of the window with me to act: what I would still do then. It may be the opponent's turn: the local rules
 * leave out whose turn it is. What needs priority waits until I have it again, until every new Ancient is chosen (the one
 * that I have now is gone by then: a Grow of mine on the stack takes it), and until the step is over that is one player's
 * alone (rules.ts isOnePlayers).
 */
function openAgain({ end, uid }: Window): GameState {
  const step: Partial<GameState> = !isOnePlayers(end) ? {} : end.phase === 'combat' ? { combatStep: 'pre-damage' } : { phase: 'draw' };
  return { ...pastTheChoice(end), ...step, priorityPlayer: uid, pendingDamageChoice: undefined };
}

/** `later`, once the cards that I cast then have resolved, back in the step in which the window ends, with the new Ancients that are chosen there. */
const settledLater = (w: Window, later: GameState): GameState =>
  ({ ...withTheChoice(later.stack.length > 0 ? passedOut(later, later, w.ctx) : later, w.end), phase: w.end.phase, combatStep: w.end.combatStep });

/** A player's landscapes and beings in play, those of the ritual zone included. */
const keptOf = (p: PlayerGameState): CardInstance[] => [...p.battlefield, ...p.ritualZone].filter(c => isLandscape(c) || isBeing(c));

/**
 * What is worth having, for one player: more of each is better for them. Their yard is left out: a card more or
 * less there is too little to stop for. Damage counts only on the cards of `both`, those in play either way: a card
 * that is gone takes its damage with it, and that is no gain. `stoodUp`: their turn has just begun, and every card
 * of theirs stands again whatever came before.
 */
function worth(p: PlayerGameState, both: ReadonlySet<CardId>, stoodUp: boolean): Record<string, number> {
  const kept = keptOf(p);
  const out: Record<string, number> = {
    wp: p.willPower, hand: p.hand.length, ancient: p.ancient || p.needsNewAncient ? 1 : 0,
    untapped: stoodUp ? 0 : kept.filter(c => !c.exhausted).length, unhurt: -kept.reduce((n, c) => n + (both.has(c.id) ? c.counters : 0), 0),
  };
  for (const c of kept) out[c.defId] = (out[c.defId] ?? 0) + 1;
  return out;
}

/**
 * Whether `a` is better for `uid` than `b` in some way: more of something of `uid`'s, or less of something of the
 * opponent's. A finished game is worth its winner alone. `begins`: whose turn has just begun in both, if one has.
 */
function betterIn(a: GameState, b: GameState, uid: Uid, begins: Uid | null): boolean {
  const foe = opponentOf(a, uid);
  if (a.winner || b.winner) return (a.winner === uid && b.winner !== uid) || (b.winner === foe && a.winner !== foe);
  const more = (x: Record<string, number>, y: Record<string, number>) => Object.keys({ ...x, ...y }).some(k => (x[k] ?? 0) > (y[k] ?? 0));
  // One player's worth in `a` and in `b`.
  const sides = (who: Uid): [Record<string, number>, Record<string, number>] => {
    const [inA, inB] = [getPlayerState(a, who), getPlayerState(b, who)];
    const there = new Set(ids(keptOf(inB)));
    const both = new Set(ids(keptOf(inA)).filter(id => there.has(id)));
    return [worth(inA, both, who === begins), worth(inB, both, who === begins)];
  };
  const [mineA, mineB] = sides(uid);
  const [theirsA, theirsB] = sides(foe);
  return more(mineA, mineB) || more(theirsB, theirsA);
}

/**
 * Whether making `moves` now, and then passing, comes to more for me than passing first and then making those of
 * them that I still can: whether waiting loses me something, not only whether it comes to something else. A plan
 * that I can't make now, that leaves me below 1 WP or after which I lose, gains nothing; one that wins the game gains it.
 */
function gainsNow(w: Window, moves: readonly GameAction[]): boolean {
  const now = make(w, moves, w.tidied);
  if (!now || mine(w, now).willPower < 1) return false;
  const here = passedOut(now, w.state, w.ctx);
  if (here.winner) return here.winner === w.uid;
  const ctx = { ...w.ctx, online: false };
  const later = moves.reduce((at, a) => attempt(at, w.uid, a, ctx) ?? at, openAgain(w));
  return betterIn(here, settledLater(w, later), w.uid, w.end.turnNumber === w.state.turnNumber ? null : w.end.currentTurn);
}

/**
 * Whether the spells of my hand win here and now: Ignites and Spikes with the landscapes given up that pay for them
 * (finalBlowPlan; that the opponent might strike back is left out, or a stop would tell that they can't), or the Grows
 * that I can pay for, which bring my tenth landscape.
 */
function winsFromHand(w: Window): boolean {
  if (finalBlowPlan(w.tidied, w.uid) !== null) return true;
  const grown = mine(w, w.tidied).hand.filter(c => c.defId === 'grow')
    .reduce((at, { id: cardId }) => tryIt(w, { t: 'playCard', cardId }, at) ?? at, w.tidied);
  return grown !== w.tidied && passedOut(grown, w.state, w.ctx).winner === w.uid;
}

const add = (c: CardInstance): GameAction => ({ t: 'ritualAdd', cardId: c.id });
const FORM: GameAction = { t: 'ritualForm' };

/** `uid`'s moves into the ritual zone whose card completes a ritual that is formed then: only after one of them can Form make one happen. */
function completingAdds(s: GameState, uid: Uid): GameAction[] {
  const board = boardOf(s, uid);
  const cards = new Map([...board.me.battlefield, ...board.me.hand].map(c => [c.id, c]));
  return GENERATORS.ritualAdd(board).filter(({ cardId }) => completesRitual(s, uid, cards.get(cardId)!));
}

/**
 * What I could do here without priority, as plans:
 * - every landscape given up at once, and three cards of the hand discarded for one: that changes
 *   whatever giving up fewer would (Flame Wave finds no landscape, a Cancel of mine finds five
 *   cards in the yard and exiles the opponent's);
 * - two beings of one name for a card, each being with another of its name;
 * - Flock Control on each of the opponent's beings, which takes three moves before it fires: its two flyers and Form.
 */
function anyTimePlans(w: Window): GameAction[][] {
  const board = boardOf(w.tidied, w.uid);
  const beings = board.me.battlefield.filter(isBeing);
  const pairs = beings.flatMap((one, i): GameAction[][] => {
    const two = beings.find((c, j) => c.defId === one.defId && j !== i);
    return two ? [[add(one), add(two), { t: 'ritualDraw' }]] : [];
  });
  const flyers = beings.filter(c => CARD_DEFS[c.defId].isFlyer).slice(0, 2);
  const flock = flyers.length < 2 ? [] : ids(inPlay(board.opp).filter(isBeing))
    .map((target): GameAction[] => [...flyers.map(add), FORM, { t: 'resolveRitualTarget', target }]);
  return [[...GENERATORS.sacrificeLandscape(board), ...GENERATORS.discardThree(board).slice(0, 1)], ...pairs, ...flock];
}

/** My uses of my Ancient here, as plans. The fifth Field of Imagination needs 1 WP, which a landscape given up first can give. */
function usePlans(w: Window): GameAction[][] {
  const board = boardOf(w.tidied, w.uid);
  const { me } = board;
  return GENERATORS.useAncient(board).map((use): GameAction[] => [
    ...(me.ancient!.defId === 'field_of_imagination' && me.willPower < 1 ? GENERATORS.sacrificeLandscape(board).slice(0, 1) : []),
    use,
    ...(me.ancient!.defId === 'cavern_of_the_see' ? GENERATORS.recycle(board).slice(0, 1) : []),
  ]);
}

/**
 * The uses of my Ancient here, as plans (usePlans). And what a Cancel of my hand could bring, after
 * the landscapes it takes to live on: of all the new Ancients a Misty Isle against damage that is to
 * be dealt, the two that can win at once, and a Smoldering Volcano at a being that is hurt, which heals.
 */
function ancientPlans(w: Window): GameAction[][] {
  const board = boardOf(w.tidied, w.uid);
  const { me } = board;
  const lands = GENERATORS.sacrificeLandscape(board);
  const cancel = me.hand.find(c => c.defId === 'cancel');
  const short = cancel ? Math.max(0, priceOf(me, cancel).cost + 1 - me.willPower) : 0;
  const hurt = ids(inPlay(board.opp).filter(c => isBeing(c) && c.counters > 0));
  const uses: Array<[Ancient: string, target?: Target]> = [
    ['misty_isle'], ['field_of_imagination'], ...['opponent', ...hurt].map((target): [string, Target] => ['smoldering_volcano', target]),
  ];
  const brought = !cancel || short > lands.length ? [] : uses.map(([defId, target]): GameAction[] => [
    ...lands.slice(0, short), { t: 'exileCancel', cardId: cancel.id }, { t: 'reselectAncient', defId }, aimed({ t: 'useAncient' }, target),
  ]);
  return [...usePlans(w), ...brought];
}

/**
 * The spells of my yard that I could study here, as plans, each after as many landscapes given
 * up as it takes to survive it. Each spell once, at every target but my own cards in play: hurting
 * those is never worth a stop. With another price only where the price itself can come to something:
 * it gives up a card that I am about to lose; it keeps a card that the first price gives up and that
 * the window does something to or that does something in it (hurt, tapped or gone by its end, or in
 * combat); it keeps every landscape for a Grow that brings my tenth; or it gives up landscapes alone
 * for a Cancel, which could save a being like one that the first price gives up.
 */
function studyPlans(w: Window): GameAction[][] {
  const board = boardOf(w.tidied, w.uid);
  const { me } = board;
  const atEnd = new Map(mine(w, w.end).battlefield.map(c => [c.id, c]));
  const kept = new Set(atEnd.keys());
  const mineInPlay = new Set(ids(inPlay(me)));
  const landscapes = new Set(ids(inPlay(me).filter(isLandscape)));
  const touched = new Set([...me.attackers, ...Object.keys(me.blockers), ...ids(inPlay(me).filter(c => {
    const then = atEnd.get(c.id);
    return !then || then.counters !== c.counters || then.exhausted !== c.exhausted;
  }))]);
  // The generator gives a spell's first price at every target, then its other prices.
  const firstPrice = new Map<CardId, readonly CardId[]>();
  return GENERATORS.study(board).flatMap(study => {
    const spell = me.yard.find(c => c.id === study.yardSpellId)!;
    if (!isFirstCopy(me.yard, spell) || mineInPlay.has(study.target ?? '')) return [];
    const given = study.sacrificeIds;
    if (!firstPrice.has(spell.id)) firstPrice.set(spell.id, given);
    const first = firstPrice.get(spell.id)!;
    const tenth = spell.defId === 'grow' && landscapes.size === WIN_CONDITION_LANDSCAPES - 1 && !given.some(id => landscapes.has(id));
    const keepsTouched = first.some(id => touched.has(id) && !given.includes(id));
    const isFirst = given.join() === first.join();
    if (!isFirst && !tenth && !keepsTouched && given.every(id => kept.has(id))) return [];
    const cost = CARD_DEFS[spell.defId].cost ?? 0;
    const keepsBeings = isFirst && spell.defId === 'cancel' && landscapes.size >= cost && given.some(id => !landscapes.has(id));
    const short = Math.max(0, studyDamage(w.state, spell) + 1 - me.willPower);
    return [given, ...(keepsBeings ? [[...landscapes].slice(0, cost)] : [])].flatMap(sacrificeIds => {
      const lands = GENERATORS.sacrificeLandscape(board).filter(a => !sacrificeIds.includes(a.cardId));
      return lands.length < short ? [] : [[...lands.slice(0, short), { ...study, sacrificeIds }]];
    });
  });
}

/**
 * `s` with an Ignite in `uid`'s hand if they hold any card: whether they have the one that a ritual in their zone still
 * wants is theirs to know, and a stop only then would tell.
 */
function withIgnite(s: GameState, uid: Uid): GameState {
  const ps = getPlayerState(s, uid);
  return setPlayerState(s, uid, { ...ps, hand: ps.hand.map((c, i) => (i === 0 ? { ...c, defId: 'ignite' } : c)) });
}

/**
 * `s` with a Smoldering Volcano for `uid` where they could have one by their next moves: they have a
 * new Ancient to choose, or could exile a Cancel for one. Any card of their hand counts as one, as above.
 */
function withVolcano(s: GameState, uid: Uid): GameState {
  const ps = getPlayerState(s, uid);
  const choosesNew = ps.needsNewAncient || (ps.hand.length > 0 && ps.willPower > (CARD_DEFS.cancel.cost ?? 0));
  return choosesNew ? setPlayerState(s, uid, { ...ps, needsNewAncient: false, ancient: makeInstance('smoldering_volcano', '') }) : s;
}

/**
 * Whether the opponent could bring me to 0 WP after I pass in `s`, before I can act again:
 * damage that never uses the stack, from Smoldering Volcano or from a ritual's Ignite: one that
 * waits in their ritual zone, or one that takes them one more card, formed then. Or whether they have won by then.
 */
function canBeFinished(w: Window, s: GameState): boolean {
  const foe = opponentOf(s, w.uid);
  return [tryIt(w, PASS, s) ?? s, projectWindow(s, w.ctx)].map(at => withIgnite(at, foe)).some(reached => {
    if (reached.winner) return reached.winner === foe;
    const at = pastTheChoice(reached);
    const formed = (from: GameState | null): GameState[] => {
      const next = from && readyRitual(from, foe) ? attempt(from, foe, FORM, w.ctx) : null;
      return next?.pendingRitualTarget ? [next] : [];
    };
    const completed = [...formed(at), ...completingAdds(at, foe).flatMap(a => formed(attempt(at, foe, a, w.ctx)))];
    const hits = (from: GameState, t: 'useAncient' | 'resolveRitualTarget'): boolean => {
      const hit = attempt(from, foe, { t, target: 'opponent' }, w.ctx);
      return hit !== null && mine(w, hit).willPower < 1;
    };
    return hits(pastTheChoice(withVolcano(reached, foe)), 'useAncient') || [at, ...completed].some(from => hits(from, 'resolveRitualTarget'));
  });
}

/**
 * Whether passing could lose me the game, or leaves me below 1 WP:
 * - the window decides the game, whoever wins it, or opens a final-blow window. Also when nothing helps, and
 *   when I would win: whether the opponent can strike back is in their hand, and stopping only then would tell;
 * - the opponent's next move could finish me before I act again, and landscapes sacrificed now, or Last Breath,
 *   would prevent it;
 * - it leaves me without a landscape in the opponent's turn: they can end it next, and I lose the game. Also when
 *   nothing helps, as above.
 */
const couldLose = (w: Window): boolean => isDecided(w.end) || mine(w, w.end).willPower < 1
  || (canBeFinished(w, w.state) && (harvests(w).some(s => !canBeFinished(w, s)) || lastBreathInReach(w)))
  || (w.state.currentTurn !== w.uid && landless(mine(w, w.end)));

/**
 * When each reason holds, in the order they are reported. Where
 * passing might cost something, it counts as a reason: a needless stop costs a click, a
 * missed one costs the player their move.
 */
const REASONS: { readonly [R in ResponseReason]: (w: Window) => boolean } = {
  /**
   * A spell in my hand can be cast now, whatever it would do here, also one that lies in the ritual zone and can
   * be taken back first. Landscapes and beings are for the play phase with nothing on the stack, which no pass answers.
   */
  spell: w => mine(w, w.tidied).hand.filter(isSpell)
    .some(card => plays(boardOf(w.tidied, w.uid), card).some(a => tryIt(w, a, w.tidied) !== null)),

  /** A spell I can't cast now, but could after sacrificing landscapes. */
  spellAfterSacrifice: w => mine(w, w.tidied).hand.filter(isSpell).some(card => {
    const castable = (s: GameState) => plays(boardOf(s, w.uid), card).some(a => tryIt(w, a, s) !== null);
    return !castable(w.tidied) && castable(w.harvested);
  }),

  /**
   * My Ancient, a new one for a Cancel, or Study, where using it now gains me something that waiting
   * would lose: everybody has an Ancient until they use it, and nearly everybody a spell in the yard
   * and something to give up for it, so a use that only comes to something else later is no reason.
   * Insects of my Nest of Swarm that could block are a reason as any block is (block), whatever it comes to.
   * Last Breath only at 1 WP or less, where it costs none: it would save a being then. With more WP it is
   * for a danger alone, or everybody with ten cards in the yard would stop for each scratch. The other
   * abilities are for the play phase, which no pass answers.
   */
  ability: w => (swarmCanBlock(w.state, w.uid) && can(w, 'useAncient', w.tidied))
    || [...ancientPlans(w), ...studyPlans(w)].some(plan => gainsNow(w, plan))
    || (mine(w, w.tidied).willPower <= 1 && gainsNow(w, [LAST_BREATH])),

  /**
   * A ritual of what lies in the zone: formed now, or after one more card. Two of a name given up for a card.
   * Every ritual gives notice of itself.
   */
  ritualFires: w => {
    const fires = (s: GameState | null): boolean =>
      s !== null && readyRitual(s, w.uid) !== undefined && tryIt(w, FORM, s)?.pendingRitualPopup !== undefined;
    return fires(w.state) || completingAdds(w.state, w.uid).some(a => fires(tryIt(w, a)))
      || GENERATORS.ritualDraw(boardOf(w.state, w.uid)).some(a => tryIt(w, a)?.pendingRitualPopup !== undefined);
  },

  /** At blocks: a legal block, also by a being that first comes back from the ritual zone, or one that I can still take back: Done Blocking is mine to say. */
  block: w => w.kind === 'blocks' && (can(w, 'declareBlockers', w.tidied) || can(w, 'withdrawBlockers')),

  /**
   * Passing can cost me what I could still change: the game (couldLose), or something that I could give up and that
   * can't wait: it would be lost to the stack or in combat, or it changes how the stack resolves.
   */
  danger: w => couldLose(w) || anyTimePlans(w).some(plan => !canWait(w, plan)),

  /** I still have a ritual's target to choose, or a ritual's message has just come up. */
  decision: w => w.state.pendingRitualPopup !== undefined
    || (['resolveRitualTarget', 'cancelRitualTarget'] as const).some(t => can(w, t)),
};

/**
 * Why `uid` should stop here instead of passing. Empty means one thing only: the game
 * waits on `uid` in a window a pass answers (stack, predamage, respond, blocks), and
 * passing gives nothing up. So any other wait is a `decision`: a main phase, the damage
 * choice, a discard, a new Ancient, a final blow on its empty stack (where a pass declines
 * it and loses), a wait that is not `uid`'s, and a finished game.
 */
export function responseReasons(state: GameState, uid: Uid, ctx: LegalCtx): ResponseReason[] {
  const w = windowOf(state, uid, ctx);
  return w ? reasonsIn(w) : ['decision'];
}

/** The window that `uid` could pass in `state`, or null when there is none. */
function windowOf(state: GameState, uid: Uid, ctx: LegalCtx): Window | null {
  const wait = getPending(state);
  if (!wait || !WINDOWS.has(wait.kind) || !attempt(state, uid, PASS, ctx)) return null;
  const tidied = tidy(state, uid, ctx);
  return { state, uid, ctx, kind: wait.kind, tidied, end: projectWindow(tidied, ctx), harvested: harvest(tidied, uid, ctx) };
}
const reasonsIn = (w: Window): ResponseReason[] => (Object.keys(REASONS) as ResponseReason[]).filter(reason => REASONS[reason](w));

/**
 * Why auto-pass stops for `uid` here: responseReasons, but in a quiet window (isQuiet) only what waiting would lose. Empty:
 * it passes. Of the spells that is one that wins now, unless one's own play phase is still to come: the other player could
 * win before the next window that stops. A danger is new only after the damage, with the card that the other player has just
 * drawn, and in one's own end step, where the turn could end with a loss; in the other windows it was the same in the one before.
 * A ritual that lies ready can be formed later, but for one that takes one's own turn, as that ends.
 */
export function stopReasons(state: GameState, uid: Uid, ctx: LegalCtx): ResponseReason[] {
  const w = windowOf(state, uid, ctx);
  if (!w) return ['decision'];
  const reasons = reasonsIn(w);
  if (!isQuiet(state, uid)) return reasons;
  const theirTurn = state.currentTurn !== uid;
  const wins = () => (theirTurn || state.phase === 'end') && winsFromHand(w);
  const keeps: { readonly [R in ResponseReason]?: () => boolean } = {
    ability: () => true,
    decision: () => true,
    danger: () => state.combatStep === 'after' || (state.phase === 'draw' && theirTurn) || (state.phase === 'end' && couldLose(w)),
    spell: wins,
    spellAfterSacrifice: wins,
    ritualFires: () => !theirTurn && state.phase === 'end' && readyRitual(state, uid) !== undefined && readyRitual(w.end, uid) === undefined,
  };
  return reasons.filter(reason => keeps[reason]?.() ?? false);
}
