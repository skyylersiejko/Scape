import type {
  GameState, PlayerGameState, CardInstance, DamageMode, StackEntry, StackPlay, GameConfig,
} from '../types';
import {
  CARD_DEFS, STARTING_HAND_SIZE, STARTING_WILL_POWER,
  buildStandardDeck, DROUGHT_TURNS, FLAME_WAVE_LANDSCAPES, WIN_CONDITION_LANDSCAPES, WIN_CONDITION_FOI_SAC,
} from './constants';
import { nextInt, seedFrom128, shuffleWith } from './rng';
// finalBlow.ts imports this module too. The cycle is safe because neither module calls
// the other while it loads: canFinalBlow runs only inside the win check.
import { canFinalBlow } from './finalBlow';
import { finalBlowStriker, opponentOf } from './pending';
import {
  canAttack, canBlock, damageOf, damagePrevented, inPlay, isLandscape, landless, landscapesOf, powerOf, priceOf, standingLandscapes, studyDamage, studyWorth,
  toughnessLeft,
} from './rules';

// ─── Randomness, ids and the clock ──────────────────────────────────────────
//
// Everything random lives in the state, so the same state and the same calls always
// give the same result (lockstep play replays a match from its seed and action log):
// - `state.rng` is an sfc32 generator (rng.ts). createInitialGameState draws from it directly,
//   everything later through takeShuffle.
// - `state.nextId` counts the ids handed out; new ids are `c${n}`. Card instances and
//   stack entries both take theirs from takeIds.
// - The engine never reads the clock. createInitialGameState takes `opts.now` and falls
//   back to Date.now() only when it is missing.
// Each take* helper returns [value, nextState]; carry nextState forward.

/** A new card instance. Its `id` is the next one of the state's counter (takeIds). */
export function makeInstance(defId: string, id: string): CardInstance {
  return { id, defId, exhausted: false, counters: 0 };
}

/** Takes the next `n` ids (`c${nextId}`, `c${nextId + 1}`, …) and advances `nextId`. */
export function takeIds(state: GameState, n: number): [string[], GameState] {
  if (!Number.isInteger(n) || n < 0) throw new RangeError(`takeIds: n must be a whole number, got ${n}`);
  const first = state.nextId;
  const ids: string[] = [];
  for (let i = 0; i < n; i++) ids.push(`c${first + i}`);
  return [ids, { ...state, nextId: first + n }];
}

/** A shuffled copy of `items` from the state's generator (rng.ts shuffleWith). */
export function takeShuffle<T>(state: GameState, items: readonly T[]): [T[], GameState] {
  const [shuffled, rng] = shuffleWith(state.rng, items);
  return [shuffled, { ...state, rng }];
}

/** 16 random bytes from Web Crypto; Math.random only where Web Crypto is missing. */
function randomSeed(): Uint8Array {
  const bytes = new Uint8Array(16);
  const webCrypto = (globalThis as { crypto?: Crypto }).crypto;
  if (webCrypto && typeof webCrypto.getRandomValues === 'function') {
    webCrypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  return bytes;
}

// ─── Priority ────────────────────────────────────────────────────────────────
//
// As in Magic: a player with priority acts or passes. Whoever acts keeps priority, and a new round of
// passes begins. Once both have passed in a row, the top card of the stack resolves, and on an empty
// stack the step ends (actions/priority.ts). After either the turn player has priority first.

/** A new round of passes: `holder` has priority, and a pass from before doesn't count any more. */
export const freshRound = (state: GameState, holder: string): GameState => ({ ...state, priorityPlayer: holder, passedBy: undefined });

/**
 * `uid`, who has priority, passes, and the other player gets it. `bothPassed` when that one had passed
 * before: then the round is over and a new one begins with the turn player, for the caller to resolve the
 * top card of the stack or to begin the next step.
 */
export function recordPriorityPass(state: GameState, uid: string): { state: GameState; bothPassed: boolean } {
  const other = opponentOf(state, uid);
  return state.passedBy === other
    ? { state: freshRound(state, state.currentTurn), bothPassed: true }
    : { state: { ...state, priorityPlayer: other, passedBy: uid }, bothPassed: false };
}

/** Options for createInitialGameState. */
export interface CreateGameOptions {
  /**
   * 128-bit seed: 16 bytes or 32 hex characters (rng.ts seedFrom128; RangeError
   * otherwise). Both clients of an online match pass the same joint seed. Without one
   * the seed comes from crypto.getRandomValues.
   */
  seed?: Uint8Array | string;
  /**
   * Start time in ms, stored as `startedAt` (RangeError if not finite). Without it the
   * engine reads Date.now(): its only clock read.
   */
  now?: number;
  /** Rules configuration both clients share, stored (copied) as `cfg`. Not set when absent. */
  cfg?: GameConfig;
}

/**
 * A new game: shuffled 64-card decks, 7-card hands, 25 WP each, a random first player.
 * Random draws happen in this order: the first player, then p1's deck, then p2's deck.
 * Ids run c0…c63 for p1's cards and c64…c127 for p2's, and
 * the state carries `rng` and `nextId` (128) forward.
 *
 * It begins in the first play phase: nothing is there yet to stand up, and nobody draws in the
 * first turn of a game.
 */
export function createInitialGameState(
  roomId: string, p1Uid: string, p2Uid: string, opts: CreateGameOptions = {},
): GameState {
  const startedAt = opts.now ?? Date.now();
  if (!Number.isFinite(startedAt)) throw new RangeError('createInitialGameState: opts.now must be a finite number');
  let rng = seedFrom128(opts.seed ?? randomSeed());
  let nextId = 0;

  // Randomly determine who goes first
  let coin: number;
  [coin, rng] = nextInt(rng, 2);
  const firstPlayer = coin === 0 ? p1Uid : p2Uid;

  const makePlayerState = (uid: string): PlayerGameState => {
    let deckDefs: string[];
    [deckDefs, rng] = shuffleWith(rng, buildStandardDeck());
    const deck = deckDefs.map(defId => makeInstance(defId, `c${nextId++}`));
    const hand = deck.splice(0, STARTING_HAND_SIZE);
    // ancient starts as null — each player must choose their own before the game begins
    return {
      uid,
      willPower: STARTING_WILL_POWER,
      hand,
      deck,
      battlefield: [],
      limbo: [],
      yard: [],
      exile: [],
      ancient: null,
      attackers: [],
      blockers: {},
      ritualZone: [],
      castThisTurn: [],
      turnsWithoutLandscape: 0,
      turnsWithoutCast: 0,
      hadLandscape: false,
      landscapesPlayed: 0,
    };
  };

  const p1State = makePlayerState(p1Uid);
  const p2State = makePlayerState(p2Uid);

  const state: GameState = {
    id: roomId,
    player1: p1Uid,
    player2: p2Uid,
    currentTurn: firstPlayer,
    phase: 'play1',
    combatStep: 'none',
    p1State,
    p2State,
    stack: [],
    log: ['Game started!'],
    startedAt,
    turnNumber: 1,
    p1LandscapesThisTurn: 0,
    p2LandscapesThisTurn: 0,
    p1FieldOfImaginationSacCount: 0,
    p2FieldOfImaginationSacCount: 0,
    priorityPlayer: firstPlayer,
    p1TurnCount: firstPlayer === p1Uid ? 1 : 0,
    p2TurnCount: firstPlayer === p2Uid ? 1 : 0,
    stackHistoryPlays: [],
    seq: 0,
    rng,
    nextId,
  };
  if (!opts.cfg) return state;
  return { ...state, cfg: { ...opts.cfg, clock: { ...opts.cfg.clock } } };
}

export function getPlayerState(state: GameState, uid: string): PlayerGameState {
  return state.player1 === uid ? state.p1State : state.p2State;
}

export function getOpponentState(state: GameState, uid: string): PlayerGameState {
  return state.player1 === uid ? state.p2State : state.p1State;
}

export function setPlayerState(state: GameState, uid: string, ps: PlayerGameState): GameState {
  if (state.player1 === uid) return { ...state, p1State: ps };
  return { ...state, p2State: ps };
}

export function addLog(state: GameState, msg: string): GameState {
  return { ...state, log: [...(state.log || []).slice(-49), msg] };
}

export function selectAncient(state: GameState, uid: string, ancientDefId: string): GameState {
  const ps = getPlayerState(state, uid);
  // Always create a fresh ancient instance (exhausted: false) so players can use it
  const [[id], next] = takeIds(state, 1);
  const ancient = makeInstance(ancientDefId, id);
  return setPlayerState(next, uid, { ...ps, ancient });
}

// The moves below don't ask whether they are allowed now (whose turn it is, the phase, priority):
// the handlers in actions/ have, and say why not. What they do check is what only the engine
// knows, like whether a card can be paid for; then they return the state they were given.

/** The step is over: the next one begins, with priority to the turn player. */
export function advancePhase(state: GameState): GameState {
  const uid = state.currentTurn;
  const to = (step: Partial<GameState>, holder = uid): GameState => freshRound({ ...state, ...step }, holder);
  const attackers = (): boolean => getPlayerState(state, uid).battlefield.some(canAttack);
  switch (state.phase) {
    // Each player draws, the turn player first.
    case 'replenish': return drawCards(drawCards(to({ phase: 'draw' }), uid, 1), opponentOf(state, uid), 1);
    case 'draw': return to({ phase: 'play1' });
    // No combat when the turn player has nobody who can attack.
    case 'play1': return attackers() ? to({ phase: 'combat', combatStep: 'pre' }) : to({ phase: 'play2' });
    case 'combat': break;
    case 'play2': return to({ phase: 'end' });
    case 'end': return endTurn(state);
  }
  switch (state.combatStep) {
    case 'pre': return attackers() ? to({ combatStep: 'attackers' }) : endCombat(state);
    // Without an attacker there is nothing to block and no damage.
    case 'attackers': return attackersInPlay(state).length > 0 ? to({ combatStep: 'attacked' }) : endCombat(state);
    case 'attacked':
      if (attackersInPlay(state).length === 0) return endCombat(state);
      return anyBlockPossible(state) ? to({ combatStep: 'blocks' }, opponentOf(state, uid)) : beforeDamage(state);
    case 'blocks': return beforeDamage(state);
    case 'pre-damage': return dealCombatDamage(state);
    default: return endCombat(state);
  }
}

/** The blocks are final. The attacker says how the damage counts that nobody blocks, and then both may act before it is dealt. */
function beforeDamage(state: GameState): GameState {
  const chooses = unblockedAttackers(state).some(c => powerOf(c) > 0) && !damagePrevented(state);
  return freshRound({ ...state, combatStep: 'pre-damage', ...(chooses && { pendingDamageChoice: true }) }, state.currentTurn);
}

/** Combat is over, and nobody attacks or blocks any more. */
function endCombat(state: GameState): GameState {
  const calm = [state.player1, state.player2].reduce((at, uid) => setPlayerState(at, uid, { ...getPlayerState(at, uid), attackers: [], blockers: {} }), state);
  return freshRound({ ...calm, phase: 'play2', combatStep: 'none' }, state.currentTurn);
}

/** The player's cards in play stand up again. After three turns without a card cast they draw one. */
function replenishPhase(state: GameState, uid: string): GameState {
  const ps = getPlayerState(state, uid);
  const refreshed = (cards: CardInstance[]) => cards.map(c => ({ ...c, exhausted: false }));
  const idle = ps.turnsWithoutCast >= DROUGHT_TURNS;
  const next = setPlayerState(state, uid, {
    ...ps,
    battlefield: refreshed(ps.battlefield),
    ritualZone: refreshed(ps.ritualZone),
    ...(idle && { turnsWithoutCast: 0 }),
  });
  if (!idle) return next;
  return notice(drawCards(next, uid, 1), `🍃 ${uid} has cast nothing for three turns and draws a card more.`);
}

/** `msg` in the log, and shown to both players. */
function notice(state: GameState, msg: string): GameState {
  return raise(addLog(state, msg), msg);
}

/** Between the messages of one move in `pendingRitualPopup` (ritualMessages). No message has one. */
const MESSAGE_BREAK = '\n';

/**
 * `msg` shown to both players, after any other message that this move has raised: one move can raise
 * several (a Cancel's own ritual, then the stack ritual after the stack), and each is shown, in order.
 */
function raise(state: GameState, msg: string): GameState {
  const before = state.pendingRitualPopup;
  return { ...state, pendingRitualPopup: before === undefined ? msg : `${before}${MESSAGE_BREAK}${msg}` };
}

/** The messages that the last move raised, in the order it raised them (raise). */
export function ritualMessages(state: GameState): string[] {
  return state.pendingRitualPopup === undefined ? [] : state.pendingRitualPopup.split(MESSAGE_BREAK);
}

/** The first landscape of the player's deck comes into play, exhausted. `state` itself when none is left there. */
function landscapeFromDeck(state: GameState, uid: string): GameState {
  const ps = getPlayerState(state, uid);
  const landscape = ps.deck.find(isLandscape);
  if (!landscape) return state;
  return setPlayerState(state, uid, {
    ...ps,
    deck: ps.deck.filter(c => c !== landscape),
    battlefield: [...ps.battlefield, { ...landscape, exhausted: true }],
    hadLandscape: true,
  });
}

export function drawCards(state: GameState, uid: string, count: number): GameState {
  let ps = getPlayerState(state, uid);
  const drawn: CardInstance[] = [];
  const deck = [...ps.deck];
  for (let i = 0; i < count; i++) {
    if (deck.length === 0) break;
    drawn.push(deck.shift()!);
  }
  ps = { ...ps, hand: [...ps.hand, ...drawn], deck };
  let next = setPlayerState(state, uid, ps);
  next = addLog(next, `${uid} drew ${drawn.length} card(s).`);
  return next;
}

/**
 * Plays a card of `uid`'s hand: a landscape comes into play at once, any other card goes onto the
 * stack. `extraLandscapes` is what a Wasp's second price takes on top. `state` itself when the
 * card can't be paid for, or the turn has no landscape left.
 */
export function playCard(state: GameState, uid: string, cardId: string, target?: string, extraLandscapes = 0): GameState {
  const ps = getPlayerState(state, uid);
  const card = ps.hand.find(c => c.id === cardId)!;
  const hand = ps.hand.filter(c => c !== card);
  const def = CARD_DEFS[card.defId];
  const { cost, have } = priceOf(ps, card);

  if (def.type === 'spell') {
    if (have < cost) return state;
    const next = setPlayerState(state, uid, { ...ps, hand, willPower: ps.willPower - cost, limbo: [...ps.limbo, card] });
    const aimed = target && def.spellType !== 'cancel' ? ` → ${target}` : '';
    return addLog(putOnStack(next, uid, card, { target, paid: cost }), `${uid} cast ${def.name}${aimed} — on stack.`);
  }

  if (def.type === 'landscape') {
    if (landscapesOf(state, uid).left <= 0) return state;
    const next = setPlayerState(state, uid, {
      ...ps, hand, battlefield: [...ps.battlefield, { ...card, exhausted: false }], hadLandscape: true, landscapesPlayed: ps.landscapesPlayed + 1,
    });
    const counted: GameState = state.player1 === uid
      ? { ...next, p1LandscapesThisTurn: next.p1LandscapesThisTurn + 1 }
      : { ...next, p2LandscapesThisTurn: next.p2LandscapesThisTurn + 1 };
    return checkWinConditions(addLog(counted, `${uid} played a Landscape.`));
  }

  const price = cost + extraLandscapes;
  if (have < price) return state;
  const paying = standingLandscapes(ps).slice(0, price);
  const battlefield = ps.battlefield.map(c => (paying.includes(c) ? { ...c, exhausted: true } : c));
  const next = setPlayerState(state, uid, { ...ps, hand, battlefield, limbo: [...ps.limbo, card] });
  return addLog(putOnStack(next, uid, card, { paid: 0 }), `${uid} played ${def.name} (exhausted ${price} landscape(s)) — on stack.`);
}

/** Puts `card`, which waits in `uid`'s limbo, on top of the stack: a new round of passes starts, with whoever cast it. */
function putOnStack(
  state: GameState, uid: string, card: CardInstance, how: Pick<StackEntry, 'target' | 'paid' | 'studied'>,
): GameState {
  const [[id], next] = takeIds(noteCast(state, uid, card.defId), 1);
  const stack: StackEntry[] = [...next.stack, { id, cardInstanceId: card.id, cardDefId: card.defId, playerId: uid, ...how }];
  // In a final-blow window priority comes back to the striker after the opponent's answer too.
  return {
    ...freshRound({ ...next, stack }, finalBlowStriker(state) ?? uid),
    stackHistoryPlays: [...next.stackHistoryPlays, { id, defId: card.defId, playerId: uid, paid: how.paid, ...(how.target !== undefined && { target: how.target }) }],
    // STACK WAR: once more than four cards lay on the stack, it is for whoever plays the last one.
    ...(stack.length > 4 || next.stackWarPlayer !== undefined ? { stackWarPlayer: uid } : {}),
  };
}

/** `uid` has cast a card: the next Grow of this turn costs more, and three turns without a card cast begin anew. */
function noteCast(state: GameState, uid: string, defId: string): GameState {
  const ps = getPlayerState(state, uid);
  return setPlayerState(state, uid, { ...ps, castThisTurn: [...ps.castThisTurn, defId], turnsWithoutCast: 0 });
}

/**
 * A state, and the players the step that made it dealt damage to:
 * more than 0 damage to their WP, even if they were already at 0. The win check needs
 * it; it is passed along as a value and never stored, so nothing new reaches the state.
 */
interface Struck {
  state: GameState;
  hit: string[];
}

/** The card of a stack entry that is over, done or not, leaves limbo: for its player's yard, or out of the game when it was studied. */
function outOfLimbo(state: GameState, { cardInstanceId, playerId, studied }: StackEntry): GameState {
  const ps = getPlayerState(state, playerId);
  const card = ps.limbo.find(c => c.id === cardInstanceId);
  if (!card) return state;
  const to = studied ? 'exile' : 'yard';
  return setPlayerState(state, playerId, { ...ps, limbo: ps.limbo.filter(c => c !== card), [to]: [...ps[to], card] });
}

/** Resolves the top entry of the stack, with no win check. `more`: the damage that the rest of the stack adds to it (addedDamage). */
function resolveTop(state: GameState, more: number): Struck {
  const stack = [...state.stack];
  const top = stack.pop()!;
  let next = { ...state, stack };
  let hit: string[] = [];

  const def = CARD_DEFS[top.cardDefId];
  if (!def) return { state: next, hit };

  if (def.type === 'being') {
    const ps = getPlayerState(next, top.playerId);
    const card = ps.limbo.find(c => c.id === top.cardInstanceId);
    if (card) {
      next = setPlayerState(next, top.playerId, { ...ps, limbo: ps.limbo.filter(c => c !== card), battlefield: [...ps.battlefield, card] });
      next = addLog(next, `${def.name} entered the battlefield.`);
    }
  } else if (def.type === 'spell') {
    ({ state: next, hit } = resolveSpellEffect(outOfLimbo(next, top), top, more));
    next = addLog(next, `${def.name} resolved.`);
  }

  return { state: next, hit };
}

/**
 * What the Cancels of `stack` will take as it resolves, each taken entry with the Cancel that takes it: from the
 * top down, every Cancel not itself taken by one above it takes the entry it is aimed at (resolveSpellEffect).
 */
function cancelled(stack: readonly StackEntry[]): ReadonlyMap<string, string> {
  const takenBy = new Map<string, string>();
  for (const { id, cardDefId, target } of [...stack].reverse()) {
    if (target !== undefined && !takenBy.has(id) && !takenBy.has(target) && CARD_DEFS[cardDefId]?.spellType === 'cancel') takenBy.set(target, id);
  }
  return takenBy;
}

/**
 * The plays since the stack was last empty, with what its Cancels will take as it stands: what comes of
 * them when nobody does anything more.
 */
export function foreseenPlays({ stack, stackHistoryPlays }: GameState): StackPlay[] {
  const takenBy = cancelled(stack);
  // One that a Cancel has taken stays taken by that one, whatever is still aimed at it.
  return stackHistoryPlays.map(play => (play.takenBy === undefined && takenBy.has(play.id) ? { ...play, takenBy: takenBy.get(play.id) } : play));
}

/**
 * How much more an Ignite on the stack deals: 1 for every other Ignite of `plays` that no Cancel
 * takes, those that have resolved already included. (The Double Cancel Spike's 2 more come after the
 * stack, with the ritual: completeStackRitual.)
 */
const addedDamage = (plays: ReadonlyArray<{ readonly defId: string; readonly takenBy?: string }>): number =>
  Math.max(0, plays.filter(e => e.defId === 'ignite' && e.takenBy === undefined).length - 1);

/** Resolves the whole stack with no win check and no stack rituals, as in a final-blow window. */
export function resolveInFull(state: GameState): GameState {
  // Only what lies on the stack counts: the plays before the window were taken off it unresolved.
  const taken = cancelled(state.stack);
  const more = addedDamage(state.stack.filter(e => !taken.has(e.id)).map(e => ({ defId: e.cardDefId })));
  let next = state;
  while (next.stack.length > 0) next = resolveTop(next, more).state;
  return next;
}

/** Said as a Grow of an Ancient Stasis resolves over other cards: its landscape has come, and its player isn't asked for an Ancient. */
const STASIS_WAITS = 'No new Ancient yet: Grow, Grow from both players is an Ancient Stasis, unless one of them is cancelled.';

/**
 * Both players have passed over the stack: its top card resolves, and then both may act again before
 * the next one, the turn player first. A Grow does all it says at once: its player chooses the new Ancient
 * before anybody does anything else (askNewAncients). When it was the last card, what the stack brings comes with
 * it (finishStack).
 *
 * The win check runs after every card. Damage counts at once; a player who paid their last WP and is
 * still below 1 hits zero once the stack is empty, before any stack ritual. When a player hits zero, the
 * rest of the stack goes to the yards and that player's final-blow window opens, or the game ends. Then,
 * as after a completed win (Grow's tenth landscape), nothing else happens: the history of plays stays, since
 * the last-card rule needs it, and a window keeps its striker's priority. Under a completed win the
 * cards stay on the stack.
 *
 * Inside an open window the stack resolves in full with no zero checks, and then the window is decided
 * (decideFinalBlow), with no stack rituals and no STACK WAR.
 */
export function resolveStack(state: GameState): GameState {
  if (finalBlowStriker(state)) return decideFinalBlow(resolveInFull(state));
  const top = resolveTop(state, addedDamage(foreseenPlays(state)));
  const { state: next, zero } = judge(top.state, top.hit, true);
  if (zero || next.winner) return next;
  if (next.stack.length === 0) return finishStack(next);
  // The two Grows of an Ancient Stasis wait, since it may still stop them: until the stack is empty, or for the card that
  // breaks the Stasis. Any other Grow brings its Ancient now.
  const held = inStasis(next.stackHistoryPlays);
  const waits = held.has(state.stack[state.stack.length - 1].id);
  return freshRound(askNewAncients(waits ? addLog(next, STASIS_WAITS) : next, held), state.currentTurn);
}

/** Whoever's Grow has resolved now chooses a new Ancient, once for each Grow (StackPlay `asked`), but for the Grows of `held`. */
function askNewAncients(state: GameState, held: ReadonlySet<string> = new Set()): GameState {
  const lying = new Set(state.stack.map(e => e.id));
  const asks = state.stackHistoryPlays.filter(e => e.defId === 'grow' && e.takenBy === undefined && !e.asked && !lying.has(e.id) && !held.has(e.id));
  if (asks.length === 0) return state;
  const asked: GameState = { ...state, stackHistoryPlays: state.stackHistoryPlays.map(e => (asks.includes(e) ? { ...e, asked: true } : e)) };
  return asks.reduce((next, { playerId }) => setPlayerState(next, playerId, { ...getPlayerState(next, playerId), needsNewAncient: true }), asked);
}

/**
 * The stack is empty: its ritual happens, if its cards made one (findStackRitual), then STACK WAR, then
 * whoever's Grow has still to ask for it chooses a new Ancient, but for the Grows that an Ancient Stasis stopped. The next card
 * begins a new history of plays. The Double Cancel Spike's 2 more can bring a player to zero: they are
 * judged as any damage is, and then nothing after them happens.
 */
function finishStack(state: GameState): GameState {
  const ritual = findStackRitual(state, state.stackHistoryPlays);
  let next = state;
  if (ritual) {
    const done = completeStackRitual(next, ritual);
    const judged = judge(done.state, done.hit, true);
    next = judged.state;
    if (judged.zero || next.winner) return next;
  }
  if (next.stackWarPlayer) {
    next = notice(drawCards(next, next.stackWarPlayer, 1), `⚔ STACK WAR: ${next.stackWarPlayer} draws a card for playing the last card.`);
  }
  next = askNewAncients(next, ritual?.name === STASIS.name ? inStasis(next.stackHistoryPlays) : undefined);
  return freshRound({ ...next, stackHistoryPlays: [], stackWarPlayer: undefined }, next.currentTurn);
}

/**
 * THREE OF A NAME, an action ritual: in `uid`'s own turn their Ignite or Spike at one of three beings or more that the
 * opponent has in play with one name hits these: all of them but that one. None at any other target, and in the other turn.
 */
export function threeOfAName(state: GameState, uid: string, target: string | undefined): CardInstance[] {
  const theirs = inPlay(getOpponentState(state, uid));
  const chosen = theirs.find(c => c.id === target);
  const others = theirs.filter(c => c !== chosen && c.defId === chosen?.defId);
  return state.currentTurn === uid && others.length >= 2 ? others : [];
}

/** Why the Ignite or Spike `entry`, resolving in `state`, does not hit what it is aimed at, or undefined when it does (StackPlay `did`). */
export function strayed(state: GameState, { playerId, target }: Pick<StackEntry, 'playerId' | 'target'>): StackPlay['did'] {
  if (damagePrevented(state)) return 'prevented';
  if (target === 'opponent' || target === opponentOf(state, playerId)) return undefined;
  if (![state.p1State, state.p2State].some(ps => inPlay(ps).some(c => c.id === target))) return 'gone';
  return threeOfAName(state, playerId, target).length > 0 ? 'spared' : undefined;
}

/** What the spell of a stack entry does, whose card has left limbo. `more`: the damage that the rest of the stack adds to it. */
function resolveSpellEffect(state: GameState, entry: StackEntry, more: number): Struck {
  const { playerId: uid, target } = entry;
  const def = CARD_DEFS[entry.cardDefId];
  if (!def) return { state, hit: [] };

  let next = state;
  const hit: string[] = [];
  const ps = getPlayerState(state, uid);
  const damageTo = (targetId: string | undefined, damage: number): void => {
    const struck = dealDamageToTarget(next, uid, targetId, damage);
    next = struck.state;
    hit.push(...struck.hit);
  };

  if (def.spellType === 'ignite' || def.spellType === 'spike') {
    const damage = damageOf(def.id) + (def.spellType === 'ignite' ? more : 0);
    const did = strayed(state, entry);
    const others = did === 'spared' ? threeOfAName(state, uid, target) : [];
    for (const id of others.length > 0 ? others.map(c => c.id) : [target]) damageTo(id, damage);
    if (others.length > 0) {
      next = notice(next, `🔥 THREE OF A NAME: the ${CARD_DEFS[others[0].defId].name} aimed at takes no damage, and the ${others.length} others beside it take ${damage} each.`);
    }
    if (more > 0 && def.spellType === 'ignite' && next !== state) next = addLog(next, `Ignite deals ${damage}: ${more} more for the other Ignite${more > 1 ? 's' : ''} of this stack.`);
    if (did) next = { ...next, stackHistoryPlays: next.stackHistoryPlays.map(e => (e.id === entry.id ? { ...e, did } : e)) };
  } else if (def.spellType === 'cancel') {
    // It takes the card it was aimed at, wherever that lies on the stack by now. Once that card
    // has left the stack (another Cancel took it), this one does nothing.
    const countered = next.stack.find(e => e.id === target);
    if (countered) {
      const name = CARD_DEFS[countered.cardDefId]?.name ?? 'unknown';
      // Its ritual: with five cards in the yard besides this Cancel, which lies there already
      // (outOfLimbo), it exiles the opponent's yard too.
      const ritual = state.currentTurn === uid && ps.yard.filter(c => c.id !== entry.cardInstanceId).length >= 5;
      if (ritual) next = exileYard(next, opponentOf(state, uid));
      const stackHistoryPlays = next.stackHistoryPlays.map(e => (e.id === countered.id ? { ...e, takenBy: entry.id } : e));
      next = outOfLimbo({ ...next, stack: next.stack.filter(e => e !== countered), stackHistoryPlays }, countered);
      next = addLog(next, `Cancel countered ${name}.`);
      if (ritual) next = notice(next, voidCancel(opponentOf(state, uid)));
    }
  } else if (def.spellType === 'grow') {
    // Its new Ancient comes next (askNewAncients), also when no landscape is left in the deck.
    next = landscapeFromDeck(next, uid);
    // A completed win is decided here, before "Grow resolved." is logged. Zeros wait for
    // the caller's check: the stack has not finished yet.
    next = judge(next, [], false).state;
  }
  return { state: next, hit };
}

/** `ps` with `by` in the place of their card `id`, which is in play. Without `by` that card has left play. */
function replaceInPlay(ps: PlayerGameState, id: string, by?: CardInstance): PlayerGameState {
  const swap = (cards: CardInstance[]) => cards.flatMap(c => (c.id !== id ? [c] : by ? [by] : []));
  return { ...ps, battlefield: swap(ps.battlefield), ritualZone: swap(ps.ritualZone) };
}

/** The damage to a being of `uid`'s that is in play. At its toughness it dies. */
function hurt(state: GameState, uid: string, being: CardInstance, damage: number): GameState {
  const ps = getPlayerState(state, uid);
  const after = { ...being, counters: being.counters + damage };
  return setPlayerState(state, uid, toughnessLeft(after) > 0
    ? replaceInPlay(ps, being.id, after)
    : { ...replaceInPlay(ps, being.id), yard: [...ps.yard, after] });
}

/**
 * Damage to `target` from `uid`'s spell, Ancient or ritual: the opponent, or a being of
 * either player's. `hit` names the opponent when it took any. A target that is gone by
 * now takes none, and nothing does while damage is prevented: then `state` is the same one.
 */
function dealDamageToTarget(state: GameState, uid: string, target: string | undefined, damage: number): Struck {
  const missed: Struck = { state, hit: [] };
  if (damage <= 0 || damagePrevented(state)) return missed;
  const oppUid = opponentOf(state, uid);
  if (target === 'opponent' || target === oppUid) {
    const opp = getPlayerState(state, oppUid);
    return { state: setPlayerState(state, oppUid, { ...opp, willPower: Math.max(0, opp.willPower - damage) }), hit: [oppUid] };
  }
  for (const side of [oppUid, uid]) {
    const being = inPlay(getPlayerState(state, side)).find(c => c.id === target);
    if (being) return { state: hurt(state, side, being, damage), hit: [] };
  }
  return missed;
}

/** The being attacks, or no longer does. */
export function declareAttacker(state: GameState, uid: string, cardId: string): GameState {
  const ps = getPlayerState(state, uid);
  const card = ps.battlefield.find(c => c.id === cardId);
  if (!card || !canAttack(card)) return state;
  const attackers = ps.attackers.includes(cardId) ? ps.attackers.filter(id => id !== cardId) : [...ps.attackers, cardId];
  return setPlayerState(state, uid, { ...ps, attackers });
}

export function declareBlocker(state: GameState, uid: string, blockerId: string, attackerId: string): GameState {
  const ps = getPlayerState(state, uid);
  const blocker = ps.battlefield.find(c => c.id === blockerId);
  const attacker = attackersInPlay(state).find(c => c.id === attackerId);
  if (!blocker || !attacker || !canBlock(blocker, attacker)) return state;

  const blockers = { ...ps.blockers, [blockerId]: attackerId };
  return setPlayerState(state, uid, { ...ps, blockers });
}

/** `blockerId` of `uid` blocks no more: it stands in its place again. The block of a being that has left play stays: its attacker is blocked. */
export function withdrawBlocker(state: GameState, uid: string, blockerId: string): GameState {
  const ps = getPlayerState(state, uid);
  if (!Object.hasOwn(ps.blockers, blockerId) || !inPlay(ps).some(c => c.id === blockerId)) return state;
  const blockers = Object.fromEntries(Object.entries(ps.blockers).filter(([id]) => id !== blockerId));
  return setPlayerState(state, uid, { ...ps, blockers });
}

/** The turn player's attackers, in the order of the attack. One that has left play attacks no more. */
export function attackersInPlay(state: GameState): CardInstance[] {
  const ps = getPlayerState(state, state.currentTurn);
  return ps.attackers.flatMap(id => inPlay(ps).filter(c => c.id === id));
}

/**
 * Whether one of `blockers` can block any of the attackers: the blocks step is for nothing else. By default the defender's
 * beings in play, one in the ritual zone too: its player can take it back and block with it.
 */
export function anyBlockPossible(state: GameState, blockers = inPlay(getPlayerState(state, opponentOf(state, state.currentTurn)))): boolean {
  const attackers = attackersInPlay(state);
  return blockers.some(blocker => attackers.some(attacker => canBlock(blocker, attacker)));
}

/** The turn player's attackers that nobody blocks, in the order of the attack: the damage choice is about them. */
export function unblockedAttackers(state: GameState): CardInstance[] {
  const blocked = new Set(Object.values(getPlayerState(state, opponentOf(state, state.currentTurn)).blockers));
  return attackersInPlay(state).filter(c => !blocked.has(c.id));
}

/** The damage that the attackers nobody blocks deal the defender, as the attacker has chosen: each its power, added up or multiplied. */
export function comingDamage(state: GameState): number {
  const powers = damagePrevented(state) ? [] : unblockedAttackers(state).map(powerOf);
  return powers.length === 0 ? 0 : powers.reduce((a, b) => (state.damageMode === 'multiplicative' ? a * b : a + b));
}

/**
 * The damage of the combat, all at the same moment: an attacker deals its whole power to each being
 * that blocks it and takes theirs together, and those that nobody blocks hit the defender. Attacking
 * exhausts all but flyers.
 */
function resolveCombat(state: GameState): GameState {
  const attackerUid = state.currentTurn;
  const defenderUid = opponentOf(state, attackerUid);
  const defender = getPlayerState(state, defenderUid);
  const deals = (card: CardInstance): number => (damagePrevented(state) ? 0 : powerOf(card));

  let next = state;
  for (const attacker of attackersInPlay(state)) {
    const blockers = Object.keys(defender.blockers)
      .filter(id => defender.blockers[id] === attacker.id)
      .flatMap(id => inPlay(defender).filter(c => c.id === id));
    for (const blocker of blockers) next = hurt(next, defenderUid, blocker, deals(attacker));
    const tired = attacker.exhausted || !CARD_DEFS[attacker.defId].isFlyer;
    next = hurt(next, attackerUid, { ...attacker, exhausted: tired }, blockers.reduce((sum, c) => sum + deals(c), 0));
  }

  const damage = comingDamage(state);
  const struck = getPlayerState(next, defenderUid);
  next = setPlayerState(next, defenderUid, { ...struck, willPower: Math.max(0, struck.willPower - damage), blockers: {} });
  next = setPlayerState(next, attackerUid, { ...getPlayerState(next, attackerUid), attackers: [], blockers: {} });
  return checkWinConditions(addLog(next, 'Combat resolved.'), damage > 0 ? [defenderUid] : []);
}

/** The damage is dealt, as the attacker has chosen. Both may act once more, unless it opened a final-blow window, which keeps its striker's priority. */
function dealCombatDamage(state: GameState): GameState {
  const dealt: GameState = { ...resolveCombat(state), combatStep: 'after', damageMode: undefined };
  return finalBlowStriker(dealt) ? dealt : freshRound(dealt, state.currentTurn);
}

/** The attacker has chosen how the damage counts that nobody blocks: now both may act before it is dealt. */
export function chooseCombatDamageMode(state: GameState, uid: string, damageMode: DamageMode): GameState {
  return freshRound({ ...addLog(state, `${uid} chose ${damageMode} unblocked damage.`), pendingDamageChoice: undefined, damageMode }, uid);
}

export function sacrificeLandscape(state: GameState, uid: string, cardId: string): GameState {
  const ps = getPlayerState(state, uid);
  const idx = ps.battlefield.findIndex(c => c.id === cardId);
  if (idx === -1) return state;
  const card = ps.battlefield[idx];
  if (CARD_DEFS[card.defId]?.type !== 'landscape') return state;

  const battlefield = [...ps.battlefield];
  battlefield.splice(idx, 1);
  const yard = [...ps.yard, card];
  const willPower = ps.willPower + 1;
  const next = setPlayerState(state, uid, { ...ps, battlefield, yard, willPower });
  // Between two cards of the stack both players can be below 1 WP. Back above that, a win that the other one has completed counts (judge).
  return checkWinConditions(addLog(next, `${uid} sacrificed a Landscape for 1 WP.`));
}

/**
 * The Ancient does what stands on it and leaves the table, for the pile outside the game: a Grow
 * can bring it back. Cavern of the See waits for the card that `uid` chooses then (recycle).
 */
export function useAncient(state: GameState, uid: string, target?: string): GameState {
  const ps = getPlayerState(state, uid);
  const ancientDef = CARD_DEFS[ps.ancient!.defId];

  let next = setPlayerState(state, uid, { ...ps, ancient: null });
  let hit: string[] = [];

  switch (ancientDef.id) {
    case 'nest_of_swarm': {
      const [newIds, withIds] = takeIds(next, 2);
      const swarm = newIds.map(id => makeInstance('insect', id));
      next = setPlayerState(withIds, uid, { ...getPlayerState(next, uid), battlefield: [...ps.battlefield, ...swarm] });
      break;
    }
    case 'misty_isle': {
      next = addLog({ ...next, mistTurn: next.turnNumber }, `${uid} used Misty Isle — damage prevented this turn.`);
      break;
    }
    case 'smoldering_volcano': {
      ({ state: next, hit } = dealDamageToTarget(next, uid, target, damageOf('smoldering_volcano')));
      break;
    }
    case 'cavern_of_the_see': {
      if (getOpponentState(next, uid).hand.length > 0) next = { ...next, pendingRecycle: { uid } };
      break;
    }
    case 'field_of_imagination': {
      const psCur = getPlayerState(next, uid);
      const handSize = psCur.hand.length;
      const [newDeck, shuffled] = takeShuffle(next, [...psCur.deck, ...psCur.hand]);
      next = setPlayerState(shuffled, uid, { ...psCur, hand: [], deck: newDeck });
      next = drawCards(next, uid, handSize);
      const isP1 = state.player1 === uid;
      next = isP1
        ? { ...next, p1FieldOfImaginationSacCount: next.p1FieldOfImaginationSacCount + 1 }
        : { ...next, p2FieldOfImaginationSacCount: next.p2FieldOfImaginationSacCount + 1 };
      break;
    }
  }

  return checkWinConditions(addLog(next, `${uid} used Ancient: ${ancientDef.name}.`), hit);
}

/** The card of the opponent's hand that `uid` chose with Cavern of the See goes into their deck, which is shuffled, and they draw one for it. */
export function recycle(state: GameState, uid: string, cardId: string): GameState {
  const opp = getOpponentState(state, uid);
  const card = opp.hand.find(c => c.id === cardId);
  if (!card) return state;
  const [deck, shuffled] = takeShuffle(state, [...opp.deck, card]);
  const next = setPlayerState(shuffled, opp.uid, { ...opp, hand: opp.hand.filter(c => c !== card), deck });
  return { ...drawCards(addLog(next, `${opp.uid} recycles a card.`), opp.uid, 1), pendingRecycle: undefined };
}

/**
 * The use of Field of Imagination that would complete Imagination (the fifth) needs at
 * least 1 WP. The other uses need none.
 */
export function mayUseFifthImagination(state: GameState, uid: string): boolean {
  const uses = state.player1 === uid ? state.p1FieldOfImaginationSacCount : state.p2FieldOfImaginationSacCount;
  return uses + 1 < WIN_CONDITION_FOI_SAC || getPlayerState(state, uid).willPower >= 1;
}

/** The kinds of cards that a deck holds: the landscape, the six beings and the four spells. */
const DECK_KINDS = [...new Set(buildStandardDeck())];

/** Whether a player has one of each permanent of the deck in play and one of each of its spells in the yard. */
const hasEveryKind = (ps: PlayerGameState): boolean => DECK_KINDS.every(defId =>
  (CARD_DEFS[defId].type === 'spell' ? ps.yard : inPlay(ps)).some(c => c.defId === defId));

/** The game is over, and why (`endReason`). */
const wins = (state: GameState, winner: string, endReason: string): GameState =>
  addLog({ ...state, winner, endReason }, `${winner} WINS!`);

/**
 * What the turn player's end step brings, when it is over. After three turns of theirs without a
 * landscape played one comes from their deck, exhausted. Then an empty deck wins them the game. And
 * whoever has had a landscape and has none in play loses it, in anybody's turn (the owner, 26 Dec
 * 2026); when that is so for both, the turn player wins.
 */
function endStep(state: GameState): GameState {
  const uid = state.currentTurn;
  const ps = getPlayerState(state, uid);
  const without = landscapesOf(state, uid).played > 0 ? 0 : ps.turnsWithoutLandscape + 1;
  const turnsWithoutCast = ps.castThisTurn.length > 0 ? 0 : ps.turnsWithoutCast + 1;
  let next = setPlayerState(state, uid, { ...ps, turnsWithoutLandscape: without, turnsWithoutCast });
  const helped = without >= DROUGHT_TURNS ? landscapeFromDeck(next, uid) : next;
  if (helped !== next) {
    next = setPlayerState(helped, uid, { ...getPlayerState(helped, uid), turnsWithoutLandscape: 0 });
    next = judge(notice(next, `🌱 ${uid} has played no landscape for three turns: one comes from the deck, exhausted.`), [], false).state;
  }
  if (next.winner) return next;
  const foe = opponentOf(next, uid);
  if (getPlayerState(next, uid).deck.length === 0) return wins(next, uid, 'deck');
  if (landless(getPlayerState(next, foe))) return wins(next, uid, 'noLandscapes');
  return landless(getPlayerState(next, uid)) ? wins(next, foe, 'noLandscapes') : next;
}

/** The turn goes to the other player, unless its end decides the game. Their own begins: it can win them the game, and their cards stand up. */
function endTurn(before: GameState): GameState {
  const state = endStep(before);
  if (state.winner) return state;
  const nextUid = opponentOf(state, state.currentTurn);
  let next = freshRound({
    ...state,
    ...(state.player1 === nextUid
      ? { p1TurnCount: state.p1TurnCount + 1, p1LandscapesThisTurn: 0 }
      : { p2TurnCount: state.p2TurnCount + 1, p2LandscapesThisTurn: 0 }),
    currentTurn: nextUid,
    phase: 'replenish',
    combatStep: 'none',
    turnNumber: state.turnNumber + 1,
    // A ritual's target is chosen in the turn of the ritual, or not at all.
    pendingRitualTarget: undefined,
  }, nextUid);

  // For both players: no attack and no block lasts into the next turn, nor does the damage on a being.
  const healed = (cards: CardInstance[]) => cards.map(c => (c.counters > 0 ? { ...c, counters: 0 } : c));
  for (const uid of [state.player1, state.player2]) {
    const ps = getPlayerState(next, uid);
    next = setPlayerState(next, uid, {
      ...ps, attackers: [], blockers: {}, castThisTurn: [], battlefield: healed(ps.battlefield), ritualZone: healed(ps.ritualZone),
    });
  }

  next = addLog(next, `--- Turn ${next.turnNumber}: ${nextUid} ---`);
  return hasEveryKind(getPlayerState(next, nextUid)) ? wins(next, nextUid, 'everyKind') : replenishPhase(next, nextUid);
}

/** The player who put the last card on the stack in this round of plays, else the turn player. */
function lastStackPlayer(state: GameState): string {
  return state.stackHistoryPlays.length > 0
    ? state.stackHistoryPlays[state.stackHistoryPlays.length - 1].playerId
    : state.currentTurn;
}

/**
 * The win check after a step of play. `hit` names the players the step dealt damage to.
 * See judge.
 */
function checkWinConditions(state: GameState, hit: readonly string[] = []): GameState {
  return judge(state, hit, true).state;
}

/** A checked state; `zero` when the zero rule acted: it emptied the stack and opened a window or ended the game. */
interface Judged {
  state: GameState;
  zero: boolean;
}

/**
 * The win check.
 *
 * A player hits zero now when they are below 1 WP and either this step damaged them
 * (`hit`; even if they were already at 0), or the stack is empty. Paying your last WP
 * is not hitting zero: the payer is judged once the stack has resolved, when its last
 * entry leaves it empty (before any stack ritual), or at once for a payment that does
 * not use the stack (Evolve). `settled` is false only inside a step that has not
 * finished (Grow's own check, which decides a completed win at once): the empty stack
 * then does not count yet, and zeros wait for the check that ends the step, which
 * knows whom the step hit.
 *
 * In order:
 * 1. A winner exists, or a final-blow window is open: nothing changes (a window is
 *    decided at its end, by decideFinalBlow).
 * 2. Both players below 1 (completed wins do not count): if nobody hit zero now, wait.
 *    Otherwise FINAL BLOW: the stack is emptied and priority switches to the player who
 *    did not put the last card on the stack (lastStackPlayer). That player gets a window
 *    if it can strike; otherwise the last card's player wins.
 * 3. Completed wins: ten landscapes, then Imagination, checked for both players; a tie
 *    goes to the last card.
 * 4. One player hit zero now: the stack is emptied, and that player gets a window if it
 *    can strike (canFinalBlow); otherwise the other player wins.
 *
 * A decision sets `winner` and `endReason` together, as decideFinalBlow does: 'finalBlow'
 * (step 2), 'landscapes' or 'imagination' (step 3), 'life' (step 4). Every decision stops
 * the resolution it happens in (see resolveStack), and a completed win leaves the cards
 * under it on the stack. The reason can't be read from the final state: a player who paid
 * their last WP for those cards stands at 0 there, and may have won.
 */
function judge(state: GameState, hit: readonly string[], settled: boolean): Judged {
  if (state.winner || finalBlowStriker(state)) return { state, zero: false };
  const below = (uid: string) => getPlayerState(state, uid).willPower < 1;
  const stackEmpty = settled && state.stack.length === 0;
  const hitZero = (uid: string) => below(uid) && (stackEmpty || hit.includes(uid));
  const players = [state.player1, state.player2];

  if (players.every(below)) {
    if (!players.some(hitZero)) return { state, zero: false };
    const last = lastStackPlayer(state);
    const holder = opponentOf(state, last);
    const emptied = emptyStack(state, 'Both players');
    if (canFinalBlow(emptied, holder)) return { state: openFinalBlow(emptied, holder, true), zero: true };
    const ended: GameState = { ...emptied, winner: last, endReason: 'finalBlow' };
    return { state: addLog(ended, `⚡ FINAL BLOW: Both players at 0 WP! ${last} wins!`), zero: true };
  }

  const completed = completedWin(state);
  if (completed) return { state: wins(state, completed.winner, completed.why), zero: false };

  const zeroUid = players.find(hitZero);
  if (zeroUid === undefined) return { state, zero: false };
  const emptied = emptyStack(state, zeroUid);
  if (canFinalBlow(emptied, zeroUid)) return { state: openFinalBlow(emptied, zeroUid, false), zero: true };
  return { state: wins(emptied, opponentOf(state, zeroUid), 'life'), zero: true };
}

/**
 * The seat never decides. A completed win beats being at 0 WP. Ten landscapes, then
 * Imagination, each checked for both players; two players who
 * complete the same one at once are split by FINAL BLOW's rule. Returns the winner and the
 * win it completed (its end reason).
 */
function completedWin(state: GameState): { winner: string; why: 'landscapes' | 'imagination' } | undefined {
  const landscapeWin = (ps: PlayerGameState) => inPlay(ps).filter(isLandscape).length >= WIN_CONDITION_LANDSCAPES;
  const completedWins: Array<[boolean, boolean, 'landscapes' | 'imagination']> = [
    [landscapeWin(state.p1State), landscapeWin(state.p2State), 'landscapes'],
    [state.p1FieldOfImaginationSacCount >= WIN_CONDITION_FOI_SAC, state.p2FieldOfImaginationSacCount >= WIN_CONDITION_FOI_SAC, 'imagination'],
  ];
  for (const [byP1, byP2, why] of completedWins) {
    if (byP1 && byP2) return { winner: lastStackPlayer(state), why };
    if (byP1) return { winner: state.player1, why };
    if (byP2) return { winner: state.player2, why };
  }
  return undefined;
}

/**
 * "The stack is emptied": every card still on it leaves limbo without resolving, top
 * first, as a countered card does (outOfLimbo). What was paid is not given back. STACK WAR
 * and any held ritual target go with it. The history stays: the last-card rule
 * reads it. `who` hit zero, for the log line, which is written only when there were cards
 * to empty.
 */
function emptyStack(state: GameState, who: string): GameState {
  const entries = state.stack;
  const next: GameState = {
    ...entries.reduceRight(outOfLimbo, state),
    stack: [],
    stackWarPlayer: undefined,
    pendingRitualTarget: undefined,
  };
  const n = entries.length;
  const where = entries.some(e => e.studied) ? '' : ' to the yard';
  return n > 0 ? addLog(next, `⚡ ${who} hit 0 WP: the stack is emptied (${n} card${n === 1 ? '' : 's'}${where}).`) : next;
}

/**
 * Opens `striker`'s final-blow window: `both` when its opponent is below 1 too. The striker gets priority, and nobody has
 * passed yet. A pending combat damage choice is dropped: the window always ends the game, and passPriority would
 * otherwise refuse the decline on the empty stack.
 */
function openFinalBlow(state: GameState, striker: string, both: boolean): GameState {
  const opened: GameState = {
    ...state,
    finalBlow: { uid: striker, both },
    ...(state.pendingDamageChoice !== undefined ? { pendingDamageChoice: undefined } : {}),
  };
  return freshRound(addLog(opened, `⚡ ${striker} is at 0 WP and may strike a final blow.`), striker);
}

/**
 * Decides an open final-blow window: on the striker's decline (passPriority on the
 * window's empty stack), or once the window's stack has resolved.
 *
 * - The striker's opponent is at 1 WP or more, and was not below 1 when the window opened
 *   (`both` false): the opponent wins ('life', "X WINS!").
 * - Otherwise the player who put the last card on the stack wins ('finalBlow', a line
 *   starting "⚡ FINAL BLOW:"), whatever WP that opponent has gained since.
 *
 * The striker's own WP never counts. Sets `winner` and `endReason` and closes the
 * window. Returns `state` unchanged when no window is open or the game is over.
 */
export function decideFinalBlow(state: GameState): GameState {
  const striker = finalBlowStriker(state);
  if (!striker || state.winner) return state;
  const opponent = opponentOf(state, striker);
  const closed: GameState = { ...state, finalBlow: undefined, stackWarPlayer: undefined };
  if (state.finalBlow?.both !== true && getPlayerState(state, opponent).willPower >= 1) return wins(closed, opponent, 'life');
  const winner = lastStackPlayer(state);
  const line = state.stackHistoryPlays.length > 0
    ? `⚡ FINAL BLOW: ${winner} put the last card on the stack and wins!`
    : `⚡ FINAL BLOW: ${winner} wins!`;
  return addLog({ ...closed, winner, endReason: 'finalBlow' }, line);
}

/** Where a card of the ritual zone lay before: only a spell comes from the hand. */
const placeBefore = (card: CardInstance): 'hand' | 'battlefield' => (CARD_DEFS[card.defId]?.type === 'spell' ? 'hand' : 'battlefield');

/** `card` goes from `uid`'s battlefield or hand into their ritual zone. A ritual that it completes waits there until it is formed (formRitual). */
export function addToRitualZone(state: GameState, uid: string, card: CardInstance): GameState {
  const ps = getPlayerState(state, uid);
  const from = placeBefore(card);
  const ritualZone = [...ps.ritualZone, card];
  const next = setPlayerState(state, uid, { ...ps, [from]: ps[from].filter(c => c !== card), ritualZone });
  return addLog(next, `${uid} placed ${CARD_DEFS[card.defId].name} in the Ritual Zone (${ritualZone.length} card(s)).`);
}

/** A card of `uid`'s ritual zone goes back where it came from, as it is. */
export function removeFromRitualZone(state: GameState, uid: string, cardId: string): GameState {
  const ps = getPlayerState(state, uid);
  const card = ps.ritualZone.find(c => c.id === cardId);
  if (!card) return state;
  const to = placeBefore(card);
  const next = setPlayerState(state, uid, { ...ps, ritualZone: ps.ritualZone.filter(c => c !== card), [to]: [...ps[to], card] });
  return addLog(next, `${uid} took ${CARD_DEFS[card.defId]?.name ?? 'a card'} back from the Ritual Zone.`);
}

// ─── Ritual Sequence Definitions ────────────────────────────────────────────

/** A place of a ritual, and what the card there must be. */
export interface RitualRequirement {
  cardType?: string;
  spellType?: string;
  defId?: string;
  isFlyer?: boolean;
  exactPower?: number;
}

interface ActionRitualDef {
  name: string;
  sequence: RitualRequirement[];
  /** Besides its cards, what it takes to happen. Without that they only lie there. */
  condition?: (state: GameState, uid: string) => boolean;
  /** Its cards are the beginning of longer rituals too, so it waits until it is asked for. */
  waits?: boolean;
}

/** Whether a card, or a play of the stack, is what a ritual asks for at that place. */
function matchesRitualEntry(card: { readonly defId: string }, req: RitualRequirement): boolean {
  const def = CARD_DEFS[card.defId];
  if (!def) return false;
  if (req.defId !== undefined && card.defId !== req.defId) return false;
  if (req.cardType !== undefined && def.type !== req.cardType) return false;
  if (req.spellType !== undefined && def.spellType !== req.spellType) return false;
  if (req.isFlyer !== undefined && !!def.isFlyer !== req.isFlyer) return false;
  if (req.exactPower !== undefined && def.power !== req.exactPower) return false;
  return true;
}

/** The rituals of a player's own turn. */
const ACTION_RITUAL_DEFS: ActionRitualDef[] = [
  {
    name: 'Ignite Surge',
    // landscape/landscape/ignite/being_two → ignite deals +1 damage
    sequence: [
      { cardType: 'landscape' },
      { cardType: 'landscape' },
      { cardType: 'spell', spellType: 'ignite' },
      { defId: 'merfolk' },
    ],
  },
  {
    name: 'Primal Ignite',
    // landscape/landscape/being_one/being_one/ignite → ignite deals +1 damage
    sequence: [
      { cardType: 'landscape' },
      { cardType: 'landscape' },
      { defId: 'insect' },
      { defId: 'insect' },
      { cardType: 'spell', spellType: 'ignite' },
    ],
  },
  {
    name: 'Flock Control',
    // two flyers → gain control of target being, draw a card
    sequence: [
      { cardType: 'being', isFlyer: true },
      { cardType: 'being', isFlyer: true },
    ],
    condition: (state, uid) => inPlay(getOpponentState(state, uid)).some(c => !isLandscape(c)),
  },
  {
    name: 'Void Cancel',
    // cancel when yard >= 5 → exile opponent's yard
    sequence: [{ cardType: 'spell', spellType: 'cancel' }],
    condition: (state, uid) => getPlayerState(state, uid).yard.length >= 5,
  },
];

/** The name of two permanents of one name in the ritual zone, which are given up for a card. */
export const TWO_FOR_A_CARD = 'Two for a Card';

/** Two permanents of the name of `first`, in anybody's turn: given up for a card when they are asked for (ritualDraw). */
const twoOf = (first: CardInstance): ActionRitualDef[] => (CARD_DEFS[first.defId]?.type === 'spell' ? []
  : [{ name: TWO_FOR_A_CARD, sequence: [{ defId: first.defId }, { defId: first.defId }], waits: true }]);

/** The rituals of `uid` that the cards of `zone`, in this order, make up or begin. In the other player's turn only two of a name. */
function ritualsOf(state: GameState, uid: string, zone: readonly CardInstance[]): ActionRitualDef[] {
  if (zone.length === 0) return [];
  return [...(state.currentTurn === uid ? ACTION_RITUAL_DEFS : []), ...twoOf(zone[0])]
    .filter(({ sequence }) => zone.length <= sequence.length && zone.every((c, i) => matchesRitualEntry(c, sequence[i])));
}

/** The names of the rituals that `uid`'s ritual zone has begun and not finished. */
export function getPartialRitualMatches(state: GameState, uid: string): string[] {
  return ritualProgress(state, uid).map(({ name }) => name);
}

/** A ritual on its way in the ritual zone: `have` of its `of` cards lie there, and `next` is the place to fill next. */
export interface RitualOnTheWay {
  name: string;
  have: number;
  of: number;
  next: RitualRequirement;
}

/** The rituals that `uid`'s ritual zone has begun and not finished, and how far each has come. */
export function ritualProgress(state: GameState, uid: string): RitualOnTheWay[] {
  const zone = getPlayerState(state, uid).ritualZone;
  return ritualsOf(state, uid, zone).filter(({ sequence }) => sequence.length > zone.length)
    .map(({ name, sequence }) => ({ name, have: zone.length, of: sequence.length, next: sequence[zone.length] }));
}

/** Whether `card` fits the next place in `uid`'s ritual zone. */
export const isCardValidForRitualZone = (state: GameState, uid: string, card: CardInstance): boolean =>
  ritualsOf(state, uid, [...getPlayerState(state, uid).ritualZone, card]).length > 0;

/**
 * The rituals that the cards of `uid`'s ritual zone, the player's cards in play and the spells in their
 * hand can finish now: the condition met, the spells paid for. Each with the cards of `spare` that can
 * go into the zone next towards it. Two of a name count only once they are begun: any two permanents of
 * one name make them, so they could always be formed.
 */
function ritualPaths(state: GameState, uid: string): { spare: CardInstance[]; paths: Array<{ name: string; next: ReadonlySet<CardInstance> }> } {
  const ps = getPlayerState(state, uid);
  const zone = ps.ritualZone;
  const spare = [...ps.battlefield, ...ps.hand.filter(c => CARD_DEFS[c.defId]?.type === 'spell')];
  const rituals = zone.length > 0 ? ritualsOf(state, uid, zone) : state.currentTurn === uid ? ACTION_RITUAL_DEFS : [];
  /** Distinct cards of `from` for the places `rest`, in order, that the player can pay for; null when there are none. */
  const fill = (rest: readonly RitualRequirement[], from: readonly CardInstance[], taken: readonly CardInstance[]): CardInstance[] | null => {
    if (rest.length === 0) return spellCosts([...zone, ...taken]) <= ps.willPower ? [...taken] : null;
    for (const card of from) {
      if (!matchesRitualEntry(card, rest[0])) continue;
      const found = fill(rest.slice(1), from.filter(c => c !== card), [...taken, card]);
      if (found) return found;
    }
    return null;
  };
  const paths: Array<{ name: string; next: ReadonlySet<CardInstance> }> = [];
  for (const { name, sequence, condition } of rituals) {
    const rest = sequence.slice(zone.length);
    if (rest.length === 0 || (condition && !condition(state, uid))) continue;
    const next = new Set(spare.filter(card => matchesRitualEntry(card, rest[0]) && fill(rest.slice(1), spare.filter(c => c !== card), [card])));
    if (next.size > 0) paths.push({ name, next });
  }
  return { spare, paths };
}

/** The cards that `uid` can put into the ritual zone next, towards a ritual that they can finish now (ritualPaths). */
export function ritualChances(state: GameState, uid: string): CardInstance[] {
  const { spare, paths } = ritualPaths(state, uid);
  return spare.filter(c => paths.some(({ next }) => next.has(c)));
}

/** The names of the rituals of the ritual zone that `uid` can finish now (ritualPaths). */
export const formableRituals = (state: GameState, uid: string): string[] => ritualPaths(state, uid).paths.map(({ name }) => name);

/** The ritual that the cards of `uid`'s ritual zone make up, with `and` as the next one. */
function completeRitual(state: GameState, uid: string, and?: CardInstance): ActionRitualDef | undefined {
  const { ritualZone } = getPlayerState(state, uid);
  const zone = and ? [...ritualZone, and] : ritualZone;
  return ritualsOf(state, uid, zone).find(({ sequence, condition }) => sequence.length === zone.length && (!condition || condition(state, uid)));
}

/** What the spells among `cards` cost: in a ritual as much as from the hand. */
const spellCosts = (cards: readonly CardInstance[]): number =>
  cards.reduce((sum, { defId }) => sum + (CARD_DEFS[defId]?.type === 'spell' ? CARD_DEFS[defId].cost ?? 0 : 0), 0);

/** The WP it takes to put `card` into `uid`'s ritual zone: what the spells of the ritual cost that it completes, else none. */
export function ritualPrice(state: GameState, uid: string, card: CardInstance): number {
  return completeRitual(state, uid, card) ? spellCosts([...getPlayerState(state, uid).ritualZone, card]) : 0;
}

/** VOID CANCEL's message: `uid`'s yard has been exiled (exileYard), by a Cancel in the ritual zone or by one that countered a card. */
const voidCancel = (uid: string): string => `🚫 VOID CANCEL: ${uid} loses the whole yard: it is exiled.`;

/** `uid`'s whole yard leaves the game. */
function exileYard(state: GameState, uid: string): GameState {
  const ps = getPlayerState(state, uid);
  return setPlayerState(state, uid, { ...ps, yard: [], exile: [...ps.exile, ...ps.yard] });
}

/** `uid`'s ritual zone has been used: its cards are in the yard. */
function spendRitualZone(state: GameState, uid: string): GameState {
  const ps = getPlayerState(state, uid);
  return setPlayerState(state, uid, { ...ps, ritualZone: [], yard: [...ps.yard, ...ps.ritualZone] });
}

/** The two permanents of one name in `uid`'s ritual zone are given up for a card. `state` itself when it holds anything else. */
export function ritualDraw(state: GameState, uid: string): GameState {
  const [one, two, more] = getPlayerState(state, uid).ritualZone;
  if (!two || more || one.defId !== two.defId) return state;
  return notice(drawCards(spendRitualZone(state, uid), uid, 1), `🌿 TWO FOR A CARD: ${uid} gave up two of the same name (${CARD_DEFS[one.defId].name}) and drew a card.`);
}

/** Whether `card`, put into `uid`'s ritual zone next, completes a ritual that is then formed with ritualForm (readyRitual). */
export function completesRitual(state: GameState, uid: string, card: CardInstance): boolean {
  const ritual = completeRitual(state, uid, card);
  return !!ritual && !ritual.waits;
}

/**
 * The ritual that the cards of `uid`'s ritual zone make up and that is formed with ritualForm (formRitual): its name, and
 * what its spells cost. None when they make up none, or only two of one name, which are given up with ritualDraw.
 */
export function readyRitual(state: GameState, uid: string): { name: string; cost: number } | undefined {
  const ritual = completeRitual(state, uid);
  return ritual && !ritual.waits ? { name: ritual.name, cost: spellCosts(getPlayerState(state, uid).ritualZone) } : undefined;
}

/** The ritual that `uid`'s ritual zone makes up (readyRitual) happens: they formed it. `state` itself when there is none. */
export function formRitual(state: GameState, uid: string): GameState {
  const ps = getPlayerState(state, uid);
  const ritual = completeRitual(state, uid);
  if (!ritual || ritual.waits) return state;

  let next = spendRitualZone(state, uid);
  switch (ritual.name) {
    case 'Ignite Surge':
    case 'Primal Ignite': {
      // Its Ignite is cast, and paid for, when its target is chosen (resolveRitualTarget).
      const igniteBoost = 1;
      next = { ...next, pendingRitualTarget: { ritualName: ritual.name, uid, igniteBoost } };
      next = notice(next, `🔥 ${ritual.name.toUpperCase()}: ${uid} chooses a target for an Ignite that deals ${damageOf('ignite') + igniteBoost}.`);
      break;
    }
    case 'Flock Control':
      next = notice({ ...next, pendingRitualTarget: { ritualName: 'Flock Control', uid } }, `🦅 FLOCK CONTROL: ${uid} chooses which being of the other side to take.`);
      break;
    case 'Void Cancel': {
      const mine = getPlayerState(next, uid);
      next = noteCast(setPlayerState(next, uid, { ...mine, willPower: mine.willPower - spellCosts(ps.ritualZone) }), uid, 'cancel');
      const foe = opponentOf(state, uid);
      // Paid without the stack: whoever has paid their last WP is judged at once, unless cards are on it.
      return checkWinConditions(notice(exileYard(next, foe), voidCancel(foe)));
    }
  }
  return next;
}

// ─── Resolve pending ritual target (ignite / flock control) ─────────────────

/** The ritual that `state` holds for `uid` is aimed at `target`. `state` itself when they can't pay for its Ignite. */
export function resolveRitualTarget(state: GameState, uid: string, target: string): GameState {
  const ritual = state.pendingRitualTarget!;
  let next: GameState = { ...state, pendingRitualTarget: undefined };
  let hit: string[] = [];

  if (ritual.ritualName === 'Ignite Surge' || ritual.ritualName === 'Primal Ignite') {
    const ps = getPlayerState(next, uid);
    const willPower = ps.willPower - (CARD_DEFS.ignite.cost ?? 0);
    if (willPower < 0) return state;
    next = noteCast(setPlayerState(next, uid, { ...ps, willPower }), uid, 'ignite');
    const boost = ritual.igniteBoost ?? 1;
    const damage = damageOf('ignite') + boost;
    const struck = dealDamageToTarget(next, uid, target, damage);
    if (struck.state !== next) next = addLog(struck.state, `${uid} Ritual Ignite deals ${damage} damage to target!`);
    hit = struck.hit;
  } else if (ritual.ritualName === 'Flock Control') {
    const oppUid = opponentOf(state, uid);
    const oppPs = getOpponentState(next, uid);
    const card = inPlay(oppPs).find(c => c.id === target);
    if (card) {
      next = setPlayerState(next, oppUid, replaceInPlay(oppPs, card.id));
      const myPs = getPlayerState(next, uid);
      next = setPlayerState(next, uid, { ...myPs, battlefield: [...myPs.battlefield, card] });
      next = drawCards(next, uid, 1);
      next = addLog(next, `${uid} gained control of ${CARD_DEFS[card.defId]?.name ?? 'being'} and drew a card!`);
    }
  }
  return checkWinConditions(next, hit);
}

// ─── Stack Ritual Detection ──────────────────────────────────────────────────

interface StackRitualDef {
  name: string;
  sequence: RitualRequirement[];
  /** Grow and Grow of two players, and only while neither has been asked for the new Ancient that the ritual stops. */
  stopsAncients?: boolean;
  /** Whether it can happen in `state` when `by` has played its last card. Without one it always can. */
  condition?: (state: GameState, by: string) => boolean;
}

/** What a stack ritual reads of a play. */
type RitualPlay = Pick<StackPlay, 'defId' | 'playerId'> & Partial<StackPlay>;

/** A stack ritual that has been completed. */
interface StackRitual<P extends RitualPlay = StackPlay> {
  name: string;
  /** Who played its last card. */
  by: string;
  /** That card's place in the history of plays. */
  at: number;
  /** Its cards, in their order. */
  plays: readonly P[];
}

/** Grow, Grow of two players: neither of the two brings a new Ancient. */
const STASIS: StackRitualDef = { name: 'Ancient Stasis', sequence: [{ spellType: 'grow' }, { spellType: 'grow' }], stopsAncients: true };

const STACK_RITUAL_DEFS: StackRitualDef[] = [
  {
    name: 'Double Cancel Spike',
    // cancel/cancel/spike → +2 damage from spike, and both cancels are free
    sequence: [{ spellType: 'cancel' }, { spellType: 'cancel' }, { spellType: 'spike' }],
  },
  {
    name: 'Power Summon',
    // being power 5 / spike / grow → create a being_two token
    sequence: [{ exactPower: 5 }, { spellType: 'spike' }, { spellType: 'grow' }],
  },
  {
    name: 'Flame Wave',
    // ignite/ignite/grow → destroy target player's non-ancient landscape, but not before that player has played their third:
    // on the first turns it took the only one, and the game with it
    sequence: [{ spellType: 'ignite' }, { spellType: 'ignite' }, { spellType: 'grow' }],
    condition: (state, by) => getOpponentState(state, by).landscapesPlayed >= FLAME_WAVE_LANDSCAPES,
  },
  {
    name: 'Storm Flyer',
    // flyer/cancel/ignite → create a 3/1 flyer token
    sequence: [{ isFlyer: true }, { spellType: 'cancel' }, { spellType: 'ignite' }],
  },
  STASIS,
  {
    name: 'Knowledge Draw',
    // grow/cancel → each player draws a card
    sequence: [{ spellType: 'grow' }, { spellType: 'cancel' }],
  },
];

/**
 * The rituals that have cards of their own, in their order, for the rule book's lookup (ui/rulesLookup.ts):
 * those of the ritual zone in the player's own turn ('turn'), and those of the stack ('stack'). Two of a
 * name (TWO_FOR_A_CARD) are any two permanents of one name.
 */
export const RITUAL_RECIPES: ReadonlyArray<{ readonly name: string; readonly where: 'turn' | 'stack'; readonly cards: readonly RitualRequirement[] }> = [
  ...ACTION_RITUAL_DEFS.map(({ name, sequence }) => ({ name, where: 'turn' as const, cards: sequence })),
  ...STACK_RITUAL_DEFS.map(({ name, sequence }) => ({ name, where: 'stack' as const, cards: sequence })),
];

/** The damage that Cancel, Cancel and Spike add, after the stack, at the Spike's target. */
const DOUBLE_CANCEL_SPIKE = 2;

/** The first time that `plays` complete one stack ritual (findStackRitual). Its `condition` is findStackRitual's to give, as `can`. */
function completedIn<P extends RitualPlay>(plays: readonly P[], { name, sequence, stopsAncients }: StackRitualDef, can?: (by: string) => boolean): StackRitual<P> | null {
  for (let start = 0; start + sequence.length <= plays.length; start++) {
    const its = plays.slice(start, start + sequence.length);
    if (!sequence.every((req, i) => matchesRitualEntry(its[i], req))) continue;
    if (stopsAncients && (new Set(its.map(e => e.playerId)).size < 2 || its.some(e => e.asked))) continue;
    if (its.some(e => e.takenBy !== undefined && !its.some(({ id }) => id === e.takenBy))) continue;
    const at = start + sequence.length - 1;
    if (can && !can(plays[at].playerId)) continue;
    return { name, by: plays[at].playerId, at, plays: its };
  }
  return null;
}

/** The two Grows of `plays` that lie in an Ancient Stasis: of three in turns only the first two, so the third brings its Ancient. */
const inStasis = (plays: readonly StackPlay[]): ReadonlySet<string> => new Set(completedIn(plays, STASIS)?.plays.map(e => e.id));

/**
 * The stack ritual that `plays` complete, the first in the list's order: its cards one right after the
 * other, by either player, and each of them done. A card that a Cancel took is not done, and breaks the
 * ritual, unless that Cancel is a card of the same ritual (the owner's rule, 27 Dec 2026): Grow, Cancel
 * draws also when the Cancel takes that Grow, but Grow, Grow is broken by a Cancel on either. Nor does a Grow that has
 * brought its new Ancient already count for Grow, Grow: there is nothing left to stop. And a ritual that `state` doesn't
 * allow yet (Flame Wave, StackRitualDef `condition`) is none: the next one in the list may happen instead.
 */
export function findStackRitual<P extends RitualPlay>(state: GameState, plays: readonly P[]): StackRitual<P> | null {
  for (const def of STACK_RITUAL_DEFS) {
    const done = completedIn(plays, def, by => !def.condition || def.condition(state, by));
    if (done) return done;
  }
  return null;
}

/**
 * What the stack ritual `ritual` does, once the stack is empty. `hit`: the players its damage reached
 * (the Double Cancel Spike's), for the win check.
 */
function completeStackRitual(state: GameState, ritual: StackRitual): Struck {
  let next = state;
  let hit: string[] = [];
  const { by, plays } = ritual;
  /** A being made of nothing, for whoever played the last card. */
  const token = (defId: string): GameState => {
    const [[id], withId] = takeIds(next, 1);
    const ps = getPlayerState(withId, by);
    return setPlayerState(withId, by, { ...ps, battlefield: [...ps.battlefield, makeInstance(defId, id)] });
  };

  switch (ritual.name) {
    case 'Double Cancel Spike': {
      const [spike] = plays.slice(-1);
      for (const { playerId, paid } of plays.slice(0, -1).filter(e => e.paid > 0)) {
        const ps = getPlayerState(next, playerId);
        next = addLog(setPlayerState(next, playerId, { ...ps, willPower: ps.willPower + paid }), `${playerId} gets ${paid} WP back: the Spike makes both Cancels free.`);
      }
      // The 2 more are the Spike's, at its target if that is still there.
      const struck = dealDamageToTarget(next, spike.playerId, spike.target, DOUBLE_CANCEL_SPIKE);
      ({ hit } = struck);
      next = notice(struck.state, `⚡ DOUBLE CANCEL SPIKE: both Cancels are free${struck.state === next ? '' : `, and the Spike deals ${DOUBLE_CANCEL_SPIKE} more`}.`);
      break;
    }
    case 'Power Summon':
      next = notice(token('merfolk'), `⭐ POWER SUMMON: ${by} gets a 2/2 Merfolk.`);
      break;
    case 'Flame Wave': {
      // The first landscape in play of the other player of whoever cast the Grow.
      const foe = opponentOf(next, by);
      const ps = getPlayerState(next, foe);
      const land = inPlay(ps).find(isLandscape);
      if (land) next = setPlayerState(next, foe, { ...replaceInPlay(ps, land.id), yard: [...ps.yard, land] });
      next = notice(next, `🔥 FLAME WAVE: ${foe} ${land ? 'loses a landscape' : 'has no landscape to lose'}.`);
      break;
    }
    case 'Storm Flyer':
      next = notice(token('flyer_token'), `⚡ STORM FLYER: ${by} gets a 3/1 flyer.`);
      break;
    case STASIS.name:
      // What it stops comes after it: finishStack.
      next = notice(next, '🌀 ANCIENT STASIS: a Grow from each player, so neither of the two brings a new Ancient.');
      break;
    case 'Knowledge Draw':
      next = drawCards(drawCards(next, state.player1, 1), state.player2, 1);
      next = notice(next, '📖 KNOWLEDGE DRAW: each player draws a card.');
      break;
  }

  return { state: next, hit };
}

// ─── Global Ritual Actions ───────────────────────────────────────────────────

// CULTIVATE: sacrifice beings with total power equal to a yard being to summon it exhausted
export function cultivate(
  state: GameState, uid: string, yardBeingId: string, sacrificeIds: string[]
): GameState {
  const ps = getPlayerState(state, uid);
  const yardIdx = ps.yard.findIndex(c => c.id === yardBeingId);
  if (yardIdx === -1) return state;
  const yardBeing = ps.yard[yardIdx];
  const yardBeingDef = CARD_DEFS[yardBeing.defId];
  if (!yardBeingDef || yardBeingDef.type !== 'being') return state;

  const targetPower = yardBeingDef.power ?? 0;

  const sacrificed = sacrificeIds
    .map(id => ps.battlefield.find(c => c.id === id))
    .filter(Boolean) as CardInstance[];
  if (sacrificed.length !== sacrificeIds.length) return state;
  if (!sacrificed.every(c => CARD_DEFS[c.defId]?.type === 'being')) return state;

  // Total sacrificed power must equal the yard being's power
  const sacrificedPower = sacrificed.reduce((s, c) => s + (CARD_DEFS[c.defId]?.power ?? 0), 0);
  if (sacrificedPower !== targetPower) return state;

  const battlefield = ps.battlefield.filter(c => !sacrificeIds.includes(c.id));
  let newYard = [...ps.yard];
  newYard.splice(newYard.findIndex(c => c.id === yardBeingId), 1);
  newYard = [...newYard, ...sacrificed];

  const summonedBeing: CardInstance = { ...yardBeing, exhausted: true, counters: 0 };
  let next = setPlayerState(state, uid, {
    ...ps, battlefield: [...battlefield, summonedBeing], yard: newYard
  });
  const msg = `🌱 CULTIVATE: ${uid} gets ${yardBeingDef.name} back from the yard, exhausted.`;
  next = notice(next, msg);
  return checkWinConditions(next);
}

/**
 * STUDY: a spell of the yard is cast, onto the stack like one from the hand. Its price: cards in
 * play that are worth its cost together (studyWorth), and twice that cost in damage to its caster,
 * at once. It leaves the game when it leaves the stack. `state` itself when the price doesn't fit.
 */
export function study(
  state: GameState, uid: string, yardSpellId: string, sacrificeIds: string[], target?: string
): GameState {
  const ps = getPlayerState(state, uid);
  const spell = ps.yard.find(c => c.id === yardSpellId);
  const def = spell && CARD_DEFS[spell.defId];
  if (!spell || def?.type !== 'spell') return state;

  const cost = def.cost ?? 0;
  const given = ps.battlefield.filter(c => sacrificeIds.includes(c.id));
  if (given.length !== sacrificeIds.length) return state;
  if (given.reduce((sum, c) => sum + studyWorth(c), 0) !== cost) return state;

  const damage = studyDamage(state, spell);
  let next = setPlayerState(state, uid, {
    ...ps,
    battlefield: ps.battlefield.filter(c => !given.includes(c)),
    yard: [...ps.yard.filter(c => c !== spell), ...given],
    limbo: [...ps.limbo, spell],
    willPower: Math.max(0, ps.willPower - damage),
  });
  next = putOnStack(next, uid, spell, { target, paid: ps.willPower - getPlayerState(next, uid).willPower, studied: true });

  const msg = `📚 STUDY: ${uid} takes ${damage || 'no'} damage for casting ${def.name} from the yard. The card leaves the game afterwards.`;
  next = notice(next, msg);
  return checkWinConditions(next, damage > 0 ? [uid] : []);
}

// EVOLVE: spend WP ≤ landscape count, transform one landscape into a WP/WP-2 being
export function evolve(
  state: GameState, uid: string, wpToSpend: number, landscapeId: string
): GameState {
  const ps = getPlayerState(state, uid);
  const landscapes = ps.battlefield.filter(c => CARD_DEFS[c.defId]?.type === 'landscape');
  if (wpToSpend > landscapes.length) return state;
  if (wpToSpend > ps.willPower) return state;

  const lIdx = ps.battlefield.findIndex(c => c.id === landscapeId);
  if (lIdx === -1) return state;
  if (CARD_DEFS[ps.battlefield[lIdx].defId]?.type !== 'landscape') return state;

  const evolvedDefId = `evolved_${wpToSpend}`;
  const [[evolvedId], withId] = takeIds(state, 1);
  const evolvedCard: CardInstance = { ...makeInstance(evolvedDefId, evolvedId), exhausted: true };

  const battlefield = [...ps.battlefield];
  battlefield.splice(lIdx, 1, evolvedCard);
  const t = Math.max(1, wpToSpend - 2);

  let next = setPlayerState(withId, uid, {
    ...ps, battlefield, willPower: ps.willPower - wpToSpend
  });
  const msg = `🌀 EVOLVE: ${uid} pays ${wpToSpend} WP, and a landscape becomes a ${wpToSpend}/${t} being.`;
  next = notice(next, msg);
  return checkWinConditions(next);
}

// NOURISH: sacrifice a being to return a landscape from yard to hand
export function nourish(
  state: GameState, uid: string, sacrificeBeingId: string, yardLandscapeId: string
): GameState {
  const ps = getPlayerState(state, uid);
  const bfIdx = ps.battlefield.findIndex(c => c.id === sacrificeBeingId);
  if (bfIdx === -1) return state;
  const being = ps.battlefield[bfIdx];
  if (CARD_DEFS[being.defId]?.type !== 'being') return state;

  const yardIdx = ps.yard.findIndex(c => c.id === yardLandscapeId);
  if (yardIdx === -1) return state;
  const landscape = ps.yard[yardIdx];
  if (CARD_DEFS[landscape.defId]?.type !== 'landscape') return state;

  const battlefield = [...ps.battlefield];
  battlefield.splice(bfIdx, 1);
  const newYard = [...ps.yard];
  newYard.splice(yardIdx, 1);
  const yardWithBeing = [...newYard, being];
  const hand = [...ps.hand, landscape];

  let next = setPlayerState(state, uid, {
    ...ps, battlefield, yard: yardWithBeing, hand
  });
  const msg = `🌿 NOURISH: ${uid} gives up ${CARD_DEFS[being.defId]?.name} for a landscape from the yard.`;
  next = notice(next, msg);
  return next;
}

/**
 * LAST BREATH: with ten cards or more in the yard all of them leave the game, WP become 1, and from
 * now until the turn ends nothing deals damage, to anybody (as after Misty Isle): not what lies on
 * the stack, nor the combat. What was dealt before stays, and what is paid is no damage.
 */
export function lastBreath(state: GameState, uid: string): GameState {
  const ps = getPlayerState(state, uid);
  if (ps.yard.length < 10) return state;

  const exile = [...ps.exile, ...ps.yard];
  const next: GameState = { ...setPlayerState(state, uid, { ...ps, yard: [], exile, willPower: 1 }), mistTurn: state.turnNumber };
  const msg = `💀 LAST BREATH: ${uid} has 1 WP now and no yard: it is exiled. Nothing deals damage for the rest of this turn.`;
  return checkWinConditions(notice(next, msg)); // as after a landscape given up
}

/** Three cards of the hand for a new one, at any time. `state` itself when they aren't three cards of it. */
export function discardThree(state: GameState, uid: string, cardIds: readonly string[]): GameState {
  const ps = getPlayerState(state, uid);
  const given = ps.hand.filter(c => cardIds.includes(c.id));
  if (given.length !== 3) return state;
  const next = setPlayerState(state, uid, { ...ps, hand: ps.hand.filter(c => !given.includes(c)), yard: [...ps.yard, ...given] });
  return drawCards(addLog(next, `${uid} discarded three cards for a new one.`), uid, 1);
}

/**
 * A Cancel of the hand leaves the game, for its cost, and `uid` chooses a new Ancient. It doesn't go
 * on the stack, and nobody may answer it. `state` itself when it can't be paid for or is no Cancel.
 */
export function exileCancel(state: GameState, uid: string, cardId: string): GameState {
  const ps = getPlayerState(state, uid);
  const cancel = ps.hand.find(c => c.id === cardId && c.defId === 'cancel');
  if (!cancel) return state;
  const { cost, have } = priceOf(ps, cancel);
  if (have < cost) return state;
  const next = setPlayerState(state, uid, {
    ...ps, hand: ps.hand.filter(c => c !== cancel), exile: [...ps.exile, cancel], willPower: ps.willPower - cost, needsNewAncient: true,
  });
  return checkWinConditions(addLog(next, `${uid} exiled a Cancel for a new Ancient.`));
}

// SAC ANCIENT + 2 LANDSCAPES: draw 3 cards, discard 1
export function sacAncientAndLandscapes(
  state: GameState, uid: string, landscapeIds: string[]
): GameState {
  const ps = getPlayerState(state, uid);
  if (!ps.ancient) return state;

  const lands = landscapeIds
    .map(id => ps.battlefield.find(c => c.id === id))
    .filter(Boolean) as CardInstance[];
  if (lands.length < landscapeIds.length) return state;
  if (!lands.every(c => CARD_DEFS[c.defId]?.type === 'landscape')) return state;

  const battlefield = ps.battlefield.filter(c => !landscapeIds.includes(c.id));
  const newYard = [...ps.yard, ps.ancient, ...lands];

  let next = setPlayerState(state, uid, {
    ...ps, battlefield, yard: newYard, ancient: null
  });
  next = drawCards(next, uid, 3);
  const msg = `🌟 ANCIENT SACRIFICE: ${uid} draws three cards, then one card goes to the yard.`;
  next = notice(next, msg);
  return next;
}
