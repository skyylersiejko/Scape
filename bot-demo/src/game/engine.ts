import type {
  GameState, PlayerGameState, CardInstance, StackEntry, StackPassPriorityState, GameConfig,
} from '../types';
import {
  CARD_DEFS, STARTING_HAND_SIZE, STARTING_WILL_POWER,
  buildStandardDeck, DROUGHT_TURNS, WIN_CONDITION_LANDSCAPES, WIN_CONDITION_FOI_SAC,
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

function makeStackPassPriority(stack: StackEntry[]): StackPassPriorityState {
  const stackOrder: Record<string, number> = {};
  stack.forEach((entry, idx) => {
    stackOrder[entry.id] = idx + 1;
  });
  return { stackOrder, passOrder: {} };
}

// ─── Priority windows ────────────────────────────────────────────────────────
//
// A *priority window* is one round of "each player may act, then pass". It is
// identified by the stack it was opened over: `stackPassPriority.stackOrder` is a
// snapshot of that stack, and `passOrder` records who has already passed inside it.
//
// The same structure serves windows opened over an *empty* stack (`stackOrder: {}`),
// which is how the pre-damage combat gate works — so there is exactly one mechanism
// for "both players passed in succession" rather than one for the stack and a
// separate overloaded boolean for combat.
//
// Any change to the stack (a card played, the stack resolving) invalidates the
// window, which is what makes a late/duplicate pass harmless instead of corrupting
// the gate.

/**
 * True when `state.stackPassPriority` still describes the current stack, i.e. the
 * recorded passes belong to the window we are in right now. Returns false when no
 * window has been opened yet.
 */
export function priorityWindowMatches(state: GameState): boolean {
  const w = state.stackPassPriority;
  if (!w) return false;
  const stack = state.stack ?? [];
  if (stack.length !== Object.keys(w.stackOrder).length) return false;
  return stack.every((entry, idx) => w.stackOrder[entry.id] === idx + 1);
}

/**
 * Open a fresh priority window over the current stack and give priority to `holder`.
 * Passes recorded before are discarded: this starts a new round.
 */
export function beginPriorityWindow(state: GameState, holder: string): GameState {
  return {
    ...state,
    priorityPlayer: holder,
    stackPassPriority: makeStackPassPriority(state.stack ?? []),
  };
}

/**
 * Clear all priority state and hand priority to `uid`. Called at the points where a
 * window genuinely ends: the stack finished resolving, the turn changed, or combat
 * damage was applied.
 */
export function resetPriority(state: GameState, uid: string): GameState {
  return {
    ...state,
    priorityPlayer: uid,
    stackPassPriority: undefined,
  };
}

/**
 * Record that `uid` passed priority in the current window.
 *
 * Idempotent per player: passing twice in the same window records one pass, so a
 * duplicate button press or a stale timer cannot fake the opponent's pass. If the
 * stack changed since the window opened, a fresh window is started first.
 *
 * When only one player has passed, priority moves to the opponent so they get their
 * response window. When both have passed, `bothPassed` is true and `priorityPlayer`
 * is left on the turn player for the caller to resolve the stack.
 */
export function recordPriorityPass(
  state: GameState, uid: string
): { state: GameState; bothPassed: boolean } {
  const window = priorityWindowMatches(state)
    ? state.stackPassPriority!
    : makeStackPassPriority(state.stack ?? []);

  const passOrder = window.passOrder[uid] !== undefined
    ? window.passOrder
    : { ...window.passOrder, [uid]: Object.keys(window.passOrder).length + 1 };

  const oppUid = opponentOf(state, uid);
  const bothPassed = passOrder[uid] !== undefined && passOrder[oppUid] !== undefined;

  return {
    state: {
      ...state,
      priorityPlayer: bothPassed ? state.currentTurn : oppUid,
      stackPassPriority: { ...window, passOrder },
    },
    bothPassed,
  };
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
  return { ...state, cfg: { ...opts.cfg, timers: { ...opts.cfg.timers } } };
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

/** The turn player goes on: to the next phase, in combat to its next step. */
export function advancePhase(state: GameState, uid: string): GameState {
  const to = (step: Partial<GameState>, holder = uid): GameState => resetPriority({ ...state, ...step }, holder);
  switch (state.phase) {
    // Each player draws, the turn player first.
    case 'replenish': return drawCards(drawCards(to({ phase: 'draw' }), uid, 1), opponentOf(state, uid), 1);
    case 'draw': return to({ phase: 'play1' });
    // No combat when the turn player has nobody who can attack.
    case 'play1': return to({ phase: getPlayerState(state, uid).battlefield.some(canAttack) ? 'combat' : 'play2' });
    case 'combat': break;
    case 'play2': return to({ phase: 'end' });
    case 'end': return endTurn(state);
  }
  switch (state.combatStep) {
    // Before the attackers both players may act, the turn player first (actions/priority.ts).
    case 'none': return to({ combatStep: 'pre' });
    case 'pre': return to({ combatStep: 'attackers' });
    // With nothing to block, or nobody to do it, straight to the last answers before the damage.
    // The turn player passes first there, as in any step.
    case 'attackers': return anyBlockPossible(state) ? to({ combatStep: 'blocks' }, opponentOf(state, uid)) : to({ combatStep: 'pre-damage' });
    // Damage that nobody blocks is added up or multiplied, as the attacker chooses.
    case 'pre-damage': return unblockedAttackers(state).some(c => powerOf(c) > 0) && !damagePrevented(state)
      ? { ...state, pendingDamageChoice: true }
      : afterCombatDamage(resolveCombat(state), uid);
    default: return state;
  }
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
 * card can't be played now or be paid for.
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

  if (state.currentTurn !== uid || (state.phase !== 'play1' && state.phase !== 'play2')) return state;
  if (def.type === 'landscape') {
    if (landscapesOf(state, uid).left <= 0) return state;
    const next = setPlayerState(state, uid, { ...ps, hand, battlefield: [...ps.battlefield, { ...card, exhausted: false }], hadLandscape: true });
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

/** Puts `card`, which waits in `uid`'s limbo, on top of the stack: a new round of passes starts. */
function putOnStack(
  state: GameState, uid: string, card: CardInstance, how: Pick<StackEntry, 'target' | 'paid' | 'studied'>,
): GameState {
  const [[id], next] = takeIds(noteCast(state, uid, card.defId), 1);
  const stack: StackEntry[] = [...next.stack, { id, cardInstanceId: card.id, cardDefId: card.defId, playerId: uid, ...how }];
  // In a final-blow window nobody responds to a blow: priority comes back to the
  // striker after every card, its own and the opponent's answer.
  const striker = finalBlowStriker(state);
  return {
    ...beginPriorityWindow({ ...next, stack }, striker ?? opponentOf(state, uid)),
    stackHistoryPlays: [...next.stackHistoryPlays, { defId: card.defId, playerId: uid }],
    // STACK WAR: whoever plays the last of more than four cards.
    ...(stack.length > 4 ? { stackWarPlayer: uid } : {}),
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
  if (!def) {
    return { state: { ...next, priorityPlayer: next.currentTurn }, hit };
  }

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

  return { state: { ...next, priorityPlayer: next.currentTurn }, hit };
}

/**
 * The entries of `stack` that its Cancels will take as it resolves: from the top down, every Cancel
 * not itself taken by a Cancel above it takes the entry it is aimed at (resolveSpellEffect).
 */
function countered(stack: readonly StackEntry[]): ReadonlySet<string> {
  const taken = new Set<string>();
  for (let i = stack.length - 1; i >= 0; i--) {
    const { id, cardDefId, target } = stack[i];
    if (target !== undefined && !taken.has(id) && CARD_DEFS[cardDefId]?.spellType === 'cancel') taken.add(target);
  }
  return taken;
}

/**
 * What an entry of the stack does as the stack resolves, by the same rule as `countered` (resolveSpellEffect):
 * a Cancel above takes it; it is a Cancel and takes the entry it is aimed at; it is a Cancel that finds that
 * entry gone; or it resolves.
 */
export type StackOutcome =
  | { readonly entry: StackEntry; readonly k: 'taken'; readonly by: StackEntry }
  | { readonly entry: StackEntry; readonly k: 'takes'; readonly what: StackEntry }
  | { readonly entry: StackEntry; readonly k: 'idle' }
  | { readonly entry: StackEntry; readonly k: 'resolves' };

/** What each entry of `stack` does as it resolves, the top one first (StackOutcome). A zero or a win can stop it on the way. */
export function stackOutcomes(stack: readonly StackEntry[]): StackOutcome[] {
  const takenBy = new Map<string, StackEntry>();
  const outcomes: StackOutcome[] = [];
  for (let i = stack.length - 1; i >= 0; i--) {
    const entry = stack[i];
    const by = takenBy.get(entry.id);
    if (by) {
      outcomes.push({ entry, k: 'taken', by });
    } else if (CARD_DEFS[entry.cardDefId]?.spellType === 'cancel' && entry.target !== undefined) {
      // Its target lies under it: still there unless a Cancel above took it first.
      const what = stack.find(e => e.id === entry.target);
      if (what && !takenBy.has(what.id)) {
        takenBy.set(what.id, entry);
        outcomes.push({ entry, k: 'takes', what });
      } else {
        outcomes.push({ entry, k: 'idle' });
      }
    } else {
      outcomes.push({ entry, k: 'resolves' });
    }
  }
  return outcomes;
}

/**
 * The damage that the cards of the stack, as it is now, add to each other: an Ignite deals 1 more
 * for every other Ignite that no Cancel will take. (The Double Cancel Spike's 2 more come after the
 * stack, with the ritual: completeStackRitual.)
 */
function addedDamage({ stack }: GameState): (entry: StackEntry) => number {
  // A countered Ignite never resolves, so it adds nothing to the others either.
  const taken = countered(stack);
  const otherIgnites = Math.max(0, stack.filter(e => e.cardDefId === 'ignite' && !taken.has(e.id)).length - 1);
  return ({ cardDefId }) => (cardDefId === 'ignite' ? otherIgnites : 0);
}

/** Resolves the whole stack with no win check and no stack rituals, as in a final-blow window. */
export function resolveInFull(state: GameState): GameState {
  const more = addedDamage(state);
  let next = state;
  while (next.stack.length > 0) next = resolveTop(next, more(next.stack[next.stack.length - 1])).state;
  return next;
}

/**
 * Resolves the whole stack, last in first out, then the stack rituals of its history
 * and STACK WAR.
 *
 * Stop at the first zero, or at a completed win. The win check runs after every entry,
 * the last one included. Damage counts at once. Once the last entry has left the stack
 * empty, a player who paid its last WP and is still below 1 hits zero too,
 * before any stack ritual. When a player hits zero, the win check empties the rest of
 * the stack into the yards and opens that player's final-blow window or ends the game.
 * Everything after it is skipped: the remaining entries (none are left), the stack
 * rituals, STACK WAR, the history clear (the last-card rule needs the history) and the
 * priority reset (a window keeps the striker's priority).
 *
 * A completed win (Grow's tenth landscape) skips the same steps: the entries under
 * the Grow, the stack rituals, STACK WAR, the history clear and the priority reset.
 * Nothing is emptied: the cards under the win stay on the stack, and in limbo,
 * unresolved, as a win completed off the stack (a landscape play, the fifth Field of
 * Imagination use) leaves them.
 *
 * The stack ritual comes only after every card of the stack has resolved (the owner's
 * rule, 24 Dec 2026). Only the Double Cancel Spike deals damage then (its 2 more, at
 * the Spike's target): it is judged like any damage, and a zero or a win it brings
 * skips STACK WAR, the history clear and the priority reset as above. No stack ritual
 * puts a landscape in play or uses Field of Imagination.
 *
 * Inside an open window the stack resolves in full with no zero checks, and
 * then the window is decided (decideFinalBlow), with no stack rituals and no STACK WAR.
 */
export function resolveEntireStack(state: GameState): GameState {
  if (finalBlowStriker(state)) return decideFinalBlow(resolveInFull(state));

  const ritual = findStackRitual(state.stackHistoryPlays);
  const more = addedDamage(state);
  const stackWarPlayer = state.stackWarPlayer;
  // The zero rule acted, or the check set a winner this resolution had not started with.
  const stops = (judged: Judged) => judged.zero || (!!judged.state.winner && !state.winner);

  let next = state;
  while (next.stack.length > 0) {
    const top = resolveTop(next, more(next.stack[next.stack.length - 1]));
    // The hits count at once; the stack's being empty counts once the last entry is gone.
    const judged = judge(top.state, top.hit, true);
    next = judged.state;
    if (stops(judged)) return next;
  }

  // The stack ritual, once every card of the stack has resolved. The Double Cancel Spike's 2 more can
  // bring a player to zero: judged as any damage is.
  if (ritual) {
    const done = completeStackRitual(next, ritual, state);
    const judged = judge(done.state, done.hit, true);
    next = judged.state;
    if (stops(judged)) return next;
  }

  // STACK WAR: if stack had >4 cards, last player who played draws a card
  if (stackWarPlayer) {
    next = notice(drawCards(next, stackWarPlayer, 1), `⚔ STACK WAR: ${stackWarPlayer} draws a card for playing the last card!`);
  }

  // Clear stack history and reset priority tracking after full resolution.
  // The stack is gone, so the window that was open over it is gone too and
  // priority returns to the turn player.
  return resetPriority({ ...next, stackHistoryPlays: [], stackWarPlayer: undefined }, next.currentTurn);
}

/** What the spell of a stack entry does, whose card has left limbo. `more`: the damage that the rest of the stack adds to it. */
function resolveSpellEffect(state: GameState, entry: StackEntry, more: number): Struck {
  const { playerId: uid, target } = entry;
  const def = CARD_DEFS[entry.cardDefId];
  if (!def) return { state, hit: [] };

  let next = state;
  const hit: string[] = [];
  const ps = getPlayerState(state, uid);
  // Action rituals are for one's own turn.
  const ownTurn = state.currentTurn === uid;
  const damageTo = (targetId: string | undefined, damage: number): void => {
    const struck = dealDamageToTarget(next, uid, targetId, damage);
    next = struck.state;
    hit.push(...struck.hit);
  };

  if (def.spellType === 'ignite' || def.spellType === 'spike') {
    const damage = damageOf(def.id) + more;
    const theirs = inPlay(getOpponentState(state, uid));
    const chosen = theirs.find(c => c.id === target);
    // An action ritual: of three beings of one name or more, all but the chosen one are hit.
    const others = theirs.filter(c => c.defId === chosen?.defId && c !== chosen);
    const ritual = chosen !== undefined && others.length >= 2 && ownTurn;
    for (const id of ritual ? others.map(c => c.id) : [target]) damageTo(id, damage);
    if (next !== state) { // it hit something
      if (ritual) next = addLog(next, `${def.name} hit every ${CARD_DEFS[chosen.defId].name} but the chosen one!`);
      if (more > 0 && def.spellType === 'ignite') next = addLog(next, `Ignite deals ${damage}: ${more} more for the other${more > 1 ? 's' : ''} on the stack.`);
    }
  } else if (def.spellType === 'cancel') {
    // It takes the card it was aimed at, wherever that lies on the stack by now. Once that card
    // has left the stack (another Cancel took it), this one does nothing.
    const countered = next.stack.find(e => e.id === target);
    if (countered) {
      const name = CARD_DEFS[countered.cardDefId]?.name ?? 'unknown';
      // Its ritual: with five cards in the yard besides this Cancel, which lies there already
      // (outOfLimbo), it exiles the opponent's yard too.
      const ritual = ownTurn && ps.yard.filter(c => c.id !== entry.cardInstanceId).length >= 5;
      if (ritual) {
        const oppPs = getOpponentState(next, uid);
        next = setPlayerState(next, opponentOf(state, uid), { ...oppPs, yard: [], exile: [...oppPs.exile, ...oppPs.yard] });
      }
      next = outOfLimbo({ ...next, stack: next.stack.filter(e => e !== countered) }, countered);
      const msg = ritual
        ? `🚫 5-YARD RITUAL: Exiled opponent's graveyard & countered ${name}!`
        : `Cancel countered ${name}.`;
      next = ritual ? notice(next, msg) : addLog(next, msg);
    }
  } else if (def.spellType === 'grow') {
    // Its two sentences each count for themselves: a new Ancient also when no landscape is left in the deck.
    next = landscapeFromDeck(next, uid);
    next = setPlayerState(next, uid, { ...getPlayerState(next, uid), needsNewAncient: true });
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
function attackersInPlay(state: GameState): CardInstance[] {
  const ps = getPlayerState(state, state.currentTurn);
  return ps.attackers.flatMap(id => inPlay(ps).filter(c => c.id === id));
}

/**
 * Whether the defender can block any of the attackers: the blocks step is for nothing else. The
 * two Insects of a Nest of Swarm that they haven't used yet count too: they can come for it.
 */
export function anyBlockPossible(state: GameState): boolean {
  const attackers = attackersInPlay(state);
  const { battlefield, ancient } = getPlayerState(state, opponentOf(state, state.currentTurn));
  const blockers = ancient?.defId === 'nest_of_swarm' ? [...battlefield, makeInstance('insect', '')] : battlefield;
  return blockers.some(blocker => attackers.some(attacker => canBlock(blocker, attacker)));
}

/** The turn player's attackers that nobody blocks, in the order of the attack: the damage choice is about them. */
export function unblockedAttackers(state: GameState): CardInstance[] {
  const blocked = new Set(Object.values(getPlayerState(state, opponentOf(state, state.currentTurn)).blockers));
  return attackersInPlay(state).filter(c => !blocked.has(c.id));
}

/**
 * The damage of the combat, all at the same moment: an attacker deals its whole power to each being
 * that blocks it and takes theirs together, and those that nobody blocks hit the defender. Attacking
 * exhausts all but flyers.
 */
function resolveCombat(state: GameState, mode: 'additive' | 'multiplicative' = 'additive'): GameState {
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

  const powers = unblockedAttackers(state).map(deals);
  const damage = powers.length === 0 ? 0 : powers.reduce((a, b) => (mode === 'multiplicative' ? a * b : a + b));
  const struck = getPlayerState(next, defenderUid);
  next = setPlayerState(next, defenderUid, { ...struck, willPower: Math.max(0, struck.willPower - damage), blockers: {} });
  next = setPlayerState(next, attackerUid, { ...getPlayerState(next, attackerUid), attackers: [], blockers: {} });
  return checkWinConditions(addLog(next, 'Combat resolved.'), damage > 0 ? [defenderUid] : []);
}

/**
 * After combat damage, combat is over: play2, with priority back to the attacker. A
 * final-blow window that the damage opened keeps its striker's priority.
 */
function afterCombatDamage(afterDmg: GameState, uid: string): GameState {
  const moved: GameState = { ...afterDmg, combatStep: 'none', phase: 'play2' };
  return finalBlowStriker(afterDmg) ? moved : resetPriority(moved, uid);
}

/** The attacker has chosen how the damage counts that nobody blocks: it is dealt. */
export function chooseCombatDamageMode(state: GameState, uid: string, mode: 'additive' | 'multiplicative'): GameState {
  const withLog = addLog(state, `${uid} chose ${mode} unblocked damage.`);
  const afterDmg = resolveCombat(withLog, mode);
  return afterCombatDamage({ ...afterDmg, pendingDamageChoice: undefined }, uid);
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
  let next = setPlayerState(state, uid, { ...ps, battlefield, yard, willPower });
  next = addLog(next, `${uid} sacrificed a Landscape for 1 WP.`);
  return next;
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

  next = goesOn(addLog(next, `${uid} used Ancient: ${ancientDef.name}.`), uid);
  return checkWinConditions(next, hit);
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
 * `uid` has done something that nobody may answer (an Ancient, Last Breath), and has priority
 * still. In an open window a new round of passes starts: a pass from before it doesn't count.
 */
function goesOn(state: GameState, uid: string): GameState {
  return state.stackPassPriority ? beginPriorityWindow(state, uid) : state;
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
  let next = resetPriority({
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
 * the resolution it happens in (see resolveEntireStack), and a completed win leaves the cards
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
 * first, as a countered card does (outOfLimbo). What was paid is not given back. STACK WAR, the pass
 * window and any held ritual target go with it. The history stays: the last-card rule
 * reads it. `who` hit zero, for the log line, which is written only when there were cards
 * to empty.
 */
function emptyStack(state: GameState, who: string): GameState {
  const entries = state.stack;
  const next: GameState = {
    ...entries.reduceRight(outOfLimbo, state),
    stack: [],
    stackWarPlayer: undefined,
    stackPassPriority: undefined,
    pendingRitualTarget: undefined,
  };
  const n = entries.length;
  const where = entries.some(e => e.studied) ? '' : ' to the yard';
  return n > 0 ? addLog(next, `⚡ ${who} hit 0 WP: the stack is emptied (${n} card${n === 1 ? '' : 's'}${where}).`) : next;
}

/**
 * Opens `striker`'s final-blow window: `both` when its opponent is below 1 too. The striker gets priority with a fresh pass window. A pending combat
 * damage choice is dropped: the window always ends the game, and passPriority would
 * otherwise refuse the decline on the empty stack.
 */
function openFinalBlow(state: GameState, striker: string, both: boolean): GameState {
  const opened: GameState = {
    ...state,
    finalBlow: { uid: striker, both },
    ...(state.pendingDamageChoice !== undefined ? { pendingDamageChoice: undefined } : {}),
  };
  return beginPriorityWindow(addLog(opened, `⚡ ${striker} is at 0 WP and may strike a final blow.`), striker);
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

// Helper: check if a card instance matches a ritual requirement
function matchesRitualEntry(card: CardInstance, req: RitualRequirement): boolean {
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
      const msg = `🔥 ${ritual.name.toUpperCase()}: Ignite charges with +1 bonus damage! Choose a target.`;
      next = addLog(next, `${uid} completed ${ritual.name} ritual — ritual ignite pending!`);
      next = raise({ ...next, pendingRitualTarget: { ritualName: ritual.name, uid, igniteBoost: 1 } }, msg);
      break;
    }
    case 'Flock Control': {
      // Gain control of target being — needs target selection
      const msg = '🦅 FLOCK CONTROL: Sacrifice two flyers — choose an opponent being to gain control of!';
      next = addLog(next, `${uid} completed Flock Control ritual — target selection pending!`);
      next = raise({ ...next, pendingRitualTarget: { ritualName: 'Flock Control', uid } }, msg);
      break;
    }
    case 'Void Cancel': {
      // Exile opponent's yard
      const mine = getPlayerState(next, uid);
      next = noteCast(setPlayerState(next, uid, { ...mine, willPower: mine.willPower - spellCosts(ps.ritualZone) }), uid, 'cancel');
      const oppPs = getOpponentState(next, uid);
      next = setPlayerState(next, oppPs.uid, { ...oppPs, yard: [], exile: [...oppPs.exile, ...oppPs.yard] });
      const voidMsg = '🚫 VOID CANCEL: 5-card yard threshold met — opponent\'s graveyard exiled!';
      next = addLog(next, `${uid} completed Void Cancel — exiled opponent's yard.`);
      next = raise(next, voidMsg);
      // Paid without the stack: whoever has paid their last WP is judged at once, unless cards are on it.
      return checkWinConditions(next);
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
  sequence: Array<{ defId?: string; spellType?: string; isFlyer?: boolean; exactPower?: number }>;
  requiresDifferentPlayers?: boolean; // e.g. grow/grow from different players
}

/** A stack ritual that has been completed. */
interface StackRitual {
  name: string;
  /** Who played its last card. */
  by: string;
  /** That card's place in the history of plays. */
  at: number;
}

function matchesStackEntry(
  entry: { defId: string; playerId: string },
  req: { defId?: string; spellType?: string; isFlyer?: boolean; exactPower?: number }
): boolean {
  const def = CARD_DEFS[entry.defId];
  if (!def) return false;
  if (req.defId !== undefined && entry.defId !== req.defId) return false;
  if (req.spellType !== undefined && def.spellType !== req.spellType) return false;
  if (req.isFlyer !== undefined && !!def.isFlyer !== req.isFlyer) return false;
  if (req.exactPower !== undefined && def.power !== req.exactPower) return false;
  return true;
}

const STACK_RITUAL_DEFS: StackRitualDef[] = [
  {
    name: 'Double Cancel Spike',
    // cancel/cancel/spike → +2 damage from spike (resolveEntireStack)
    sequence: [{ spellType: 'cancel' }, { spellType: 'cancel' }, { spellType: 'spike' }],
  },
  {
    name: 'Power Summon',
    // being power 5 / spike / grow → create a being_two token
    sequence: [{ exactPower: 5 }, { spellType: 'spike' }, { spellType: 'grow' }],
  },
  {
    name: 'Flame Wave',
    // ignite/ignite/grow → destroy target player's non-ancient landscape
    sequence: [{ spellType: 'ignite' }, { spellType: 'ignite' }, { spellType: 'grow' }],
  },
  {
    name: 'Storm Flyer',
    // flyer/cancel/ignite → create a 3/1 flyer token
    sequence: [{ isFlyer: true }, { spellType: 'cancel' }, { spellType: 'ignite' }],
  },
  {
    name: 'Ancient Stasis',
    // grow/grow from different players → negate re-selecting ancient
    sequence: [{ spellType: 'grow' }, { spellType: 'grow' }],
    requiresDifferentPlayers: true,
  },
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

/** The stack ritual that a history of plays completes. */
export function findStackRitual(history: ReadonlyArray<{ defId: string; playerId: string }>): StackRitual | null {
  if (history.length < 2) return null;

  for (const ritual of STACK_RITUAL_DEFS) {
    const seqLen = ritual.sequence.length;
    if (history.length < seqLen) continue;

    // Check every window of the correct length
    for (let start = 0; start <= history.length - seqLen; start++) {
      const window = history.slice(start, start + seqLen);
      const matches = ritual.sequence.every((req, i) => matchesStackEntry(window[i], req));
      if (!matches) continue;

      if (ritual.requiresDifferentPlayers) {
        const players = new Set(window.map(e => e.playerId));
        if (players.size < 2) continue;
      }
      return { name: ritual.name, by: window[seqLen - 1].playerId, at: start + seqLen - 1 };
    }
  }
  return null;
}

/**
 * What the stack ritual `ritual` does, once every card of the stack has resolved: `state` is then,
 * `before` the state the resolution began with (its stack and its history of plays). `hit`: the
 * players its damage reached (the Double Cancel Spike's), for the win check.
 */
function completeStackRitual(state: GameState, ritual: StackRitual, before: GameState): Struck {
  let next = state;
  let hit: string[] = [];
  const history = before.stackHistoryPlays;
  const p1 = state.player1;
  const p2 = state.player2;

  switch (ritual.name) {
    case 'Double Cancel Spike': {
      // No card had left the stack when it began to resolve, so a play's place in the history is
      // its place there: the Spike at `at`, the two Cancels under it.
      const spike = before.stack[ritual.at];
      for (const { playerId, paid } of before.stack.slice(ritual.at - 2, ritual.at).filter(e => e.paid > 0)) {
        const ps = getPlayerState(next, playerId);
        next = addLog(setPlayerState(next, playerId, { ...ps, willPower: ps.willPower + paid }), `${playerId} gets ${paid} WP back: the Spike makes both Cancels free.`);
      }
      // The 2 more are the Spike's: only when it resolved, at its target if that is still there.
      if (spike && !countered(before.stack).has(spike.id)) {
        ({ state: next, hit } = dealDamageToTarget(next, spike.playerId, spike.target, DOUBLE_CANCEL_SPIKE));
      }
      next = notice(next, `⚡ DOUBLE CANCEL SPIKE: both Cancels are free, and the Spike deals ${DOUBLE_CANCEL_SPIKE} more!`);
      break;
    }
    case 'Power Summon': {
      // Create a merfolk (being_2) token for the grow caster
      const growPlays = history.filter(e => CARD_DEFS[e.defId]?.spellType === 'grow');
      if (growPlays.length > 0) {
        const growCaster = growPlays[growPlays.length - 1].playerId;
        const [[tokenId], withId] = takeIds(next, 1);
        next = withId;
        const token = makeInstance('merfolk', tokenId);
        const casterPs = getPlayerState(next, growCaster);
        next = setPlayerState(next, growCaster, { ...casterPs, battlefield: [...casterPs.battlefield, token] });
        const msg = '⭐ POWER SUMMON: A Merfolk token enters the battlefield!';
        next = notice(next, msg);
      }
      break;
    }
    case 'Flame Wave': {
      // Destroy target player's non-ancient landscape
      // Remove the first non-ancient landscape from the opponent of the grow caster
      const growPlaysF = history.filter(e => CARD_DEFS[e.defId]?.spellType === 'grow');
      if (growPlaysF.length > 0) {
        const growCasterF = growPlaysF[growPlaysF.length - 1].playerId;
        const targetUid = growCasterF === p1 ? p2 : p1;
        const targetPs = getPlayerState(next, targetUid);
        const land = inPlay(targetPs).find(isLandscape);
        if (land) next = setPlayerState(next, targetUid, { ...replaceInPlay(targetPs, land.id), yard: [...targetPs.yard, land] });
        const msg = '🔥 FLAME WAVE: Opponent\'s landscape is destroyed!';
        next = notice(next, msg);
      }
      break;
    }
    case 'Storm Flyer': {
      // Create a 3/1 flyer token for the ignite caster
      const ignitePlays = history.filter(e => CARD_DEFS[e.defId]?.spellType === 'ignite');
      if (ignitePlays.length > 0) {
        const igniteCaster = ignitePlays[ignitePlays.length - 1].playerId;
        const [[tokenId], withId] = takeIds(next, 1);
        next = withId;
        const token = makeInstance('flyer_token', tokenId);
        const casterPs = getPlayerState(next, igniteCaster);
        next = setPlayerState(next, igniteCaster, { ...casterPs, battlefield: [...casterPs.battlefield, token] });
        const msg = '⚡ STORM FLYER: A 3/1 flyer token enters the battlefield!';
        next = notice(next, msg);
      }
      break;
    }
    case 'Ancient Stasis': {
      // Negate re-selecting ancients for both players this round
      const ps1 = getPlayerState(next, p1);
      const ps2 = getPlayerState(next, p2);
      next = setPlayerState(next, p1, { ...ps1, needsNewAncient: false });
      next = setPlayerState(next, p2, { ...ps2, needsNewAncient: false });
      const msg = '🌀 ANCIENT STASIS: Both Grow spells cancel — neither player re-selects their Ancient!';
      next = notice(next, msg);
      break;
    }
    case 'Knowledge Draw': {
      // Each player draws a card
      next = drawCards(next, p1, 1);
      next = drawCards(next, p2, 1);
      const msg = '📖 KNOWLEDGE DRAW: Grow + Cancel ritual — each player draws a card!';
      next = notice(next, msg);
      break;
    }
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
  const msg = `🌱 CULTIVATE: ${yardBeingDef.name} summoned from yard (exhausted, cannot attack)!`;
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

  const msg = `📚 STUDY: ${def.name} cast from yard! ${uid} takes ${damage} WP damage (the spell will be exiled).`;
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
  const msg = `🌀 EVOLVE: Landscape transformed into ${wpToSpend}/${t} being! Spent ${wpToSpend} WP.`;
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
  const msg = `🌿 NOURISH: ${CARD_DEFS[being.defId]?.name} sacrificed — Landscape returned to hand!`;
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
  let next: GameState = { ...setPlayerState(state, uid, { ...ps, yard: [], exile, willPower: 1 }), mistTurn: state.turnNumber };
  const msg = '💀 LAST BREATH: The whole yard is exiled, WP set to 1, and nothing deals damage for the rest of this turn!';
  next = notice(next, msg);
  return goesOn(next, uid);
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
  return checkWinConditions(goesOn(addLog(next, `${uid} exiled a Cancel for a new Ancient.`), uid));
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
  // Signal discard-1 via popup — actual discard handled in UI
  const msg = '🌟 ANCIENT SACRIFICE: Drew 3 cards. You must discard 1 card.';
  next = notice(next, msg);
  return next;
}
