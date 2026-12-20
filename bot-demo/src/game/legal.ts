// What a player can do right now, and whether any of it is worth stopping for
// (Phase 1, retention design §4.2-§4.4). Owner: `p1-legal`. Three features use it:
// - auto-pass skips a response window only when responseReasons() is empty;
// - the touch action sheet lists what one card can do: legalActionsForCard();
// - the board's dialogs offer what is legal (legalOf()) and say why a choice is not (whyIllegal()).
//
// Everything is tried on applyAction, the reducer the match runs on. A generator only
// lists the shapes worth trying, from where the cards are; the reducer says which are
// legal and what they lead to. So no gate is written down twice, the final-blow
// window's included (finalBlowRefusal): its refusals and its outcome come from there.
//
// Pure functions of the state and the clock passed in: no DOM, no Date.now, no
// randomness, inputs never changed. The answers never enter a state or a match log.
import type { CardInstance, CardType, GameState, PendingKind, PlayerGameState } from '../types';
import { mainActionError } from './actions/abilities';
import type { ActionOf, ActionType, CardId, GameAction, Target, Uid } from './actions/types';
import { ANCIENTS, CARD_DEFS } from './constants';
import { getOpponentState, getPlayerState } from './engine';
import { getPending, opponentOf } from './pending';
import { applyAction } from './reducer';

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
/** Damage: the opponent or a being. Your own beings, or no target at all, are legal in local play only. */
const toDamage: Aims = ({ me, opp }) =>
  ['opponent', ...ids(opp.battlefield.filter(isBeing)), ...ids(me.battlefield.filter(isBeing)), undefined];
const everyTarget: Aims = b => [...toDamage(b), ...ids(b.opp.hand)];
/** A card on the stack, the top one first. None named is the top one, in local play only, or a Cancel studied from the yard. */
const onTheStack: Aims = ({ state }) => [...state.stack.map(e => e.id).reverse(), undefined];

/** What each spell and Ancient is aimed at. One that is missing here is tried with every target. */
const AIMS: Readonly<Partial<Record<string, Aims>>> = {
  ignite: toDamage,
  spike: toDamage,
  cancel: onTheStack,
  grow: noTarget,
  smoldering_volcano: toDamage,
  cavern_of_the_see: ({ opp }) => [...ids(opp.hand), undefined],
  nest_of_swarm: noTarget,
  misty_isle: noTarget,
  field_of_imagination: noTarget,
};
const aimsFor = (b: Board, c: CardInstance): Array<Target | undefined> =>
  (AIMS[c.defId] ?? (isBeing(c) || isLandscape(c) ? noTarget : everyTarget))(b);

const aimed = <A extends object>(action: A, target: Target | undefined): A & { target?: Target } =>
  (target === undefined ? action : { ...action, target });

/** Playing `card` from the hand: each target, and each way to pay for a Wasp. */
function plays(b: Board, card: CardInstance): Array<ActionOf<'playCard'>> {
  const play: ActionOf<'playCard'> = { t: 'playCard', cardId: card.id };
  const out = aimsFor(b, card).map(target => aimed(play, target));
  if (card.defId !== 'wasp') return out;
  const others = b.me.hand.filter(c => c.id !== card.id);
  return [
    ...out,
    { ...play, pay: { k: 'extraLandscape' } },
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
    const kind = [c.defId, c.exhausted, c.counters, c.summonedThisTurn === true].join();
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

/** The Rituals menu's actions all start with the rules' own gate, so when it refuses, none of them is worth trying. */
const inMain = (b: Board): boolean => mainActionError(b.state, b.uid) === null;

function cultivations({ me }: Board): Array<ActionOf<'cultivate'>> {
  const power = (c: CardInstance) => CARD_DEFS[c.defId]?.power ?? 0;
  return me.yard.filter(isBeing).flatMap(y => {
    const sets = costs(me.battlefield.filter(isBeing), power(y), power);
    return (isFirstCopy(me.yard, y) ? sets : sets.slice(0, 1))
      .map((sacrificeIds): ActionOf<'cultivate'> => ({ t: 'cultivate', yardBeingId: y.id, sacrificeIds }));
  });
}

/** Each yard spell with each target, and with each set of as many cards as it costs. */
function studies(b: Board): Array<ActionOf<'study'>> {
  return b.me.yard.filter(isSpell).flatMap(y => {
    const [first, ...rest] = costs(b.me.battlefield, CARD_DEFS[y.defId]?.cost ?? 0, () => 1);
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
 * - for what costs several cards, every combination of kinds (see costs). Study never
 *   gives up more cards than the spell costs, and goes through its targets with one set
 *   of cards and through the sets with one target, since neither limits the other.
 */
const GENERATORS: { readonly [T in ActionType]: (b: Board) => Array<ActionOf<T>> } = {
  passPriority: () => [{ t: 'passPriority' }],
  finishBlocks: () => [{ t: 'finishBlocks' }],
  advancePhase: () => [{ t: 'advancePhase' }],
  endTurn: () => [{ t: 'endTurn' }],
  playCard: b => b.me.hand.flatMap(card => plays(b, card)),
  useAncient: b => (b.me.ancient ? aimsFor(b, b.me.ancient).map(target => aimed({ t: 'useAncient' }, target)) : []),
  declareAttackers: attackers,
  declareBlockers: ({ me, opp }) => ids(me.battlefield.filter(isBeing))
    .flatMap(blocker => opp.attackers.map((attacker): ActionOf<'declareBlockers'> => ({ t: 'declareBlockers', pairs: [[blocker, attacker]] }))),
  chooseDamageMode: () => [{ t: 'chooseDamageMode', mode: 'additive' }, { t: 'chooseDamageMode', mode: 'multiplicative' }],
  sacrificeLandscape: ({ me }) => ids(me.battlefield.filter(isLandscape)).map(cardId => ({ t: 'sacrificeLandscape', cardId })),
  sacrificeAncient: () => [{ t: 'sacrificeAncient' }],
  ritualAdd: ({ me }) => ids([...me.battlefield, ...me.hand.filter(isSpell)]).map(cardId => ({ t: 'ritualAdd', cardId })),
  ritualRemove: ({ me }) => ids(me.ritualZone).map(cardId => ({ t: 'ritualRemove', cardId })),
  resolveRitualTarget: b => toDamage(b).filter(target => target !== undefined).map(target => ({ t: 'resolveRitualTarget', target })),
  cancelRitualTarget: () => [{ t: 'cancelRitualTarget' }],
  cultivate: b => (inMain(b) ? cultivations(b) : []),
  study: b => (inMain(b) ? studies(b) : []),
  evolve: b => (inMain(b) ? evolutions(b) : []),
  nourish: b => (inMain(b) ? nourishments(b) : []),
  lastBreath: () => [{ t: 'lastBreath' }],
  sacAncientAndLandscapes: b => (inMain(b) ? costs(b.me.battlefield.filter(isLandscape), 2, () => 1) : [])
    .map(([one, two]) => ({ t: 'sacAncientAndLandscapes', landscapeIds: [one, two] })),
  reselectAncient: () => ANCIENTS.map(defId => ({ t: 'reselectAncient', defId })),
  selectAncient: () => ANCIENTS.map(defId => ({ t: 'selectAncient', defId })),
  discard: ({ me }) => ids(me.hand).map(cardId => ({ t: 'discard', cardId })),
  concede: () => [{ t: 'concede' }],
  claimTimeout: () => [{ t: 'claimTimeout' }],
  claimAbandon: () => [{ t: 'claimAbandon' }],
};

/** The state after `uid` takes `action`, or null when the reducer refuses it. */
function attempt(state: GameState, uid: Uid, action: GameAction, ctx: LegalCtx): GameState | null {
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

/** Every shape worth trying for `uid` in `state`, legal or not (see GENERATORS). None for a stranger. */
export function enumerateActions(state: GameState, uid: Uid): GameAction[] {
  if (uid !== state.player1 && uid !== state.player2) return [];
  const board = boardOf(state, uid);
  return (Object.keys(GENERATORS) as ActionType[]).flatMap((t): GameAction[] => GENERATORS[t](board));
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
  declareAttackers: a => (a.cardIds.length === 1 ? a.cardIds : []),
  declareBlockers: a => a.pairs.map(([blocker]) => blocker),
  chooseDamageMode: noCard,
  sacrificeLandscape: a => [a.cardId],
  sacrificeAncient: (_, me) => [me.ancient?.id],
  ritualAdd: a => [a.cardId],
  ritualRemove: a => [a.cardId],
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
const WINDOWS: ReadonlySet<PendingKind> = new Set<PendingKind>(['stack', 'predamage', 'respond', 'blocks']);
const PASS: GameAction = { t: 'passPriority' };

/** The game is over, or a final-blow window is open, which always ends it. */
const isDecided = (s: GameState): boolean => !!s.winner || !!s.aborted || !!s.finalBlow;

/**
 * Where the open window leads if nobody does anything but pass: a pass for whoever holds
 * priority, again and again, until the window is over. That is at most two passes; then
 * the stack has resolved, combat damage is dealt, the blocks are final, or priority is
 * back with the turn player. The result can be a finished game, or an open final-blow
 * window.
 *
 * When the passes lead straight into combat damage, the attacker's choice of how it adds
 * up is made too, the way that hurts more: the defender gets no window in between.
 *
 * Returns `state` itself when the game waits on a decision instead of a pass (a main
 * phase, a final blow, a discard, ...), and stops after `maxSteps` actions.
 */
export function projectWindow(state: GameState, ctx: LegalCtx, maxSteps = 4): GameState {
  const window = getPending(state)?.kind;
  if (window === undefined || !WINDOWS.has(window)) return state;
  let s = state;
  for (let step = 0; step < maxSteps; step++) {
    const wait = getPending(s);
    if (wait?.kind === 'damageChoice') return worstDamage(s, wait.actors[0], ctx);
    const next = wait?.kind === window ? attempt(s, wait.actors[0], PASS, ctx) : null;
    if (!next) break;
    s = next;
  }
  return s;
}

/** The state after the attacker's damage choice that leaves the defender with less WP. */
function worstDamage(state: GameState, attacker: Uid, ctx: LegalCtx): GameState {
  const wpLeft = (s: GameState) => getOpponentState(s, attacker).willPower;
  const [first, ...rest] = accepted(state, attacker, GENERATORS.chooseDamageMode(boardOf(state, attacker)), ctx);
  if (!first) return state;
  return rest.reduce((worst, { next }) => (wpLeft(next) < wpLeft(worst) ? next : worst), first.next);
}

// ─── Reasons to stop ─────────────────────────────────────────────────────────

/** Why a window should not be passed automatically. REASONS says when each one holds. */
export type ResponseReason =
  | 'spell' | 'spellAfterSacrifice' | 'ability' | 'ritualFires' | 'block' | 'combatSave' | 'danger' | 'decision';

/** A window of mine, with what the reasons need to look at. */
interface Window {
  readonly state: GameState;
  readonly uid: Uid;
  readonly ctx: LegalCtx;
  readonly kind: PendingKind;
  /** Where passing leads (projectWindow). */
  readonly end: GameState;
  /** `state` with my ritual zone emptied and my beings untapped through it (tidy). */
  readonly tidied: GameState;
  /** `tidied` with every landscape of mine sacrificed, as far as the rules allow: the most WP I can have. */
  readonly harvested: GameState;
}

const mine = (w: Window, s: GameState = w.state): PlayerGameState => getPlayerState(s, w.uid);
const tryIt = (w: Window, a: GameAction, s: GameState = w.state): GameState | null => attempt(s, w.uid, a, w.ctx);
/** Whether an action of type `t` that `only` accepts is legal for me in `s`. */
const can = <T extends ActionType>(w: Window, t: T, s: GameState = w.state, only: (a: ActionOf<T>) => boolean = () => true): boolean =>
  (GENERATORS[t] as (b: Board) => Array<ActionOf<T>>)(boardOf(s, w.uid)).some(a => only(a) && tryIt(w, a, s) !== null);

/**
 * `s` after the ritual-zone moves that cost `uid` nothing and only add options: every
 * card in the zone goes back to the battlefield, which untaps it, and a tapped being that
 * may enter the empty zone goes in and out again. Moves that would do more are left out.
 */
function tidy(s: GameState, uid: Uid, ctx: LegalCtx): GameState {
  const move = (from: GameState | null, t: 'ritualAdd' | 'ritualRemove', cardId: CardId): GameState | null => {
    const next = from && attempt(from, uid, { t, cardId }, ctx);
    return next && (next.winner || next.pendingRitualPopup !== undefined) ? null : next;
  };
  const emptied = getPlayerState(s, uid).ritualZone.reduce((out, c) => move(out, 'ritualRemove', c.id) ?? out, s);
  return getPlayerState(emptied, uid).battlefield.filter(c => isBeing(c) && c.exhausted)
    .reduce((out, c) => move(move(out, 'ritualAdd', c.id), 'ritualRemove', c.id) ?? out, emptied);
}

/** `s` after `uid` sacrifices its landscapes one by one, for as long as the rules allow it. */
const harvest = (s: GameState, uid: Uid, ctx: LegalCtx): GameState =>
  GENERATORS.sacrificeLandscape(boardOf(s, uid)).reduce((out, a) => attempt(out, uid, a, ctx) ?? out, s);

/** What two lines of play must agree on to come to the same thing. Leaves out the log, the clock, the ids and the order cards lie in. */
function position(s: GameState): string {
  const card = (c: CardInstance) => `${c.defId}${c.exhausted ? ' tapped' : ''} ${c.counters}`;
  const side = (p: PlayerGameState) => [
    p.willPower, p.hand.length, p.deck.length, p.limbo.length, p.yard.length, p.exile.length,
    p.battlefield.map(card).sort().join(), p.ritualZone.map(card).join(), p.ancient ? card(p.ancient) : '',
  ].join('|');
  return [side(s.p1State), side(s.p2State), s.phase, s.combatStep, s.winner, s.finalBlow?.uid].join('/');
}

/**
 * Whether `moves` can be made just as well after the window: making them now and then
 * passing comes to the same position as passing first. Not when one of them is gone by
 * then, nor when they win now, with cards still on the stack. Moves I can't make now don't
 * count.
 *
 * Looked at twice, as things are and after tidy(), and once is enough: a move may need
 * the ritual zone emptied first, but a card can also be safer in there (a Wasp that hides
 * from an Ignite).
 */
function canWait(w: Window, moves: readonly GameAction[]): boolean {
  // Afterwards it may be the opponent's turn: the local rules leave out whose turn it is.
  const afterwards: LegalCtx = { ...w.ctx, online: false };
  const make = (from: GameState, ctx: LegalCtx): GameState | null =>
    moves.reduce<GameState | null>((s, a) => s && attempt(s, w.uid, a, ctx), from);
  const starts = [[w.state, w.end], [w.tidied, tidy(w.end, w.uid, afterwards)]] as const;
  const ways = starts.flatMap(([before, after]) => {
    const now = make(before, w.ctx);
    return now ? [{ now, later: make(after, afterwards) }] : [];
  });
  return ways.length === 0 || ways.some(({ now, later }) => later !== null
    // A card played afterwards still has to resolve; any other window open by then is a new one.
    && position(projectWindow(now, w.ctx)) === position(later.stack.length > 0 ? projectWindow(later, w.ctx) : later));
}

/**
 * The sacrifices and ritual-zone moves I could make here, as plans:
 * - every landscape and the Ancient given up at once: that changes whatever giving up
 *   fewer would (Flame Wave finds no landscape, a Cancel of mine finds five cards in the
 *   yard and exiles the opponent's);
 * - each being moved to the ritual zone;
 * - Flock Control on each of the opponent's beings, which takes two moves before it fires.
 */
function anyTimePlans(w: Window): GameAction[][] {
  const me = mine(w, w.tidied);
  const harvests = GENERATORS.sacrificeLandscape(boardOf(w.tidied, w.uid));
  const parks = ids(me.battlefield.filter(isBeing)).map((cardId): GameAction => ({ t: 'ritualAdd', cardId }))
    .filter(a => tryIt(w, a, w.tidied) !== null);
  const flock = parks.length < 2 ? [] : ids(getOpponentState(w.state, w.uid).battlefield.filter(isBeing))
    .map((target): GameAction[] => [parks[0], parks[1], { t: 'resolveRitualTarget', target }]);
  return [[...harvests, ...(me.ancient ? [{ t: 'sacrificeAncient' } as const] : [])], ...parks.map(a => [a]), ...flock];
}

/**
 * Whether the opponent's next move could bring me to 0 WP after I pass in `s`, before I
 * can act again: damage that never uses the stack, from Smoldering Volcano, a spell
 * studied from the yard (any cards will do as its cost) or a held ritual Ignite.
 */
function canBeFinished(w: Window, s: GameState): boolean {
  const foe = opponentOf(s, w.uid);
  return [tryIt(w, PASS, s), projectWindow(s, w.ctx)].some(after => {
    let at = after ?? s;
    // Nobody gets a window in the opponent's replenish and draw steps.
    while (at.phase === 'replenish' || at.phase === 'draw') {
      const next = attempt(at, foe, { t: 'advancePhase' }, w.ctx);
      if (!next) break;
      at = next;
    }
    const { battlefield, yard } = getPlayerState(at, foe);
    const hits: GameAction[] = [
      { t: 'useAncient', target: 'opponent' },
      { t: 'resolveRitualTarget', target: 'opponent' },
      ...yard.filter(isSpell).map((c): GameAction => ({
        t: 'study', yardSpellId: c.id, sacrificeIds: ids(battlefield.slice(0, CARD_DEFS[c.defId]?.cost ?? 0)), target: 'opponent',
      })),
    ];
    return hits.some(a => {
      const hit = attempt(at, foe, a, w.ctx);
      return hit !== null && mine(w, hit).willPower < 1;
    });
  });
}

/**
 * When each reason holds, in the order they are reported (retention design §4.2). Where
 * passing might cost something, it counts as a reason: a needless stop costs a click, a
 * missed one costs the player their move.
 */
const REASONS: { readonly [R in ResponseReason]: (w: Window) => boolean } = {
  /**
   * A card in my hand can be played now: any spell, whatever it would do here. Another
   * card, on my own turn, only if it can't wait: the tenth landscape wins at once, and a
   * fifth card on the stack draws one (STACK WAR).
   */
  spell: w => mine(w).hand.some(card => plays(boardOf(w.state, w.uid), card)
    .some(a => tryIt(w, a) !== null && (isSpell(card) || !canWait(w, [a])))),

  /** A spell I can't cast now, but could after sacrificing landscapes. */
  spellAfterSacrifice: w => mine(w).hand.filter(isSpell).some(card => {
    const castable = (s: GameState) => plays(boardOf(s, w.uid), card).some(a => tryIt(w, a, s) !== null);
    return !castable(w.state) && castable(w.harvested);
  }),

  /** My Ancient, or an ability. The fifth Field of Imagination needs 1 WP, which a sacrifice can give. */
  ability: w => (['useAncient', 'cultivate', 'study', 'evolve', 'nourish', 'lastBreath', 'sacAncientAndLandscapes'] as const)
    .some(t => can(w, t) || can(w, t, w.harvested)),

  /** One ritual-zone move that does more than move a card: a ritual fires, or a tenth landscape comes back and wins. */
  ritualFires: w => (['ritualAdd', 'ritualRemove'] as const).some(t => GENERATORS[t](boardOf(w.state, w.uid)).some(a => {
    const next = tryIt(w, a);
    if (!next) return false;
    const grew = mine(w, next).ritualZone.length - mine(w).ritualZone.length;
    return grew !== (t === 'ritualAdd' ? 1 : -1) || next.pendingRitualPopup !== undefined || !!next.winner;
  })),

  /** At blocks: a legal block, also by a being that first comes back from the ritual zone, or untaps in it. */
  block: w => w.kind === 'blocks' && can(w, 'declareBlockers', w.tidied),

  /** Combat damage comes next, and a being of mine in combat can still leave for the ritual zone. */
  combatSave: w => (w.kind === 'predamage' || !!w.state.pendingDamageChoice) && can(w, 'ritualAdd', w.tidied, a =>
    mine(w).attackers.includes(a.cardId) || a.cardId in mine(w).blockers),

  /**
   * Passing can cost me what I could still change:
   * - the window decides the game, whoever wins it, or opens a final-blow window, or
   *   leaves me below 1 WP. Also when nothing helps, and when I would win: whether the
   *   opponent can strike back is in their hand, and stopping only then would tell;
   * - a sacrifice or a ritual-zone move can't wait: it would save a card from the stack
   *   or from combat, or change how the stack resolves;
   * - the opponent's next move could finish me before I act again, and landscapes
   *   sacrificed now would prevent it.
   */
  danger: w => isDecided(w.end) || mine(w, w.end).willPower < 1
    || anyTimePlans(w).some(plan => !canWait(w, plan))
    || (canBeFinished(w, w.state) && !canBeFinished(w, w.harvested)),

  /** I still have a ritual's target or a new Ancient to choose, or a ritual's message has just come up. */
  decision: w => w.state.pendingRitualPopup !== undefined
    || (['resolveRitualTarget', 'cancelRitualTarget', 'reselectAncient'] as const).some(t => can(w, t)),
};

/**
 * Why `uid` should stop here instead of passing. Empty means one thing only: the game
 * waits on `uid` in a window a pass answers (stack, predamage, respond, blocks), and
 * passing gives nothing up. So any other wait is a `decision`: a main phase, the damage
 * choice, a discard, a final blow on its empty stack (where a pass declines it and loses),
 * a wait that is not `uid`'s, and a finished game.
 */
export function responseReasons(state: GameState, uid: Uid, ctx: LegalCtx): ResponseReason[] {
  const wait = getPending(state);
  if (!wait || !WINDOWS.has(wait.kind) || !attempt(state, uid, PASS, ctx)) return ['decision'];
  const tidied = tidy(state, uid, ctx);
  const w: Window = {
    state, uid, ctx, kind: wait.kind, end: projectWindow(state, ctx), tidied, harvested: harvest(tidied, uid, ctx),
  };
  return (Object.keys(REASONS) as ResponseReason[]).filter(reason => REASONS[reason](w));
}
