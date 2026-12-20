import type {
  GameState, PlayerGameState, CardInstance, StackEntry, StackPassPriorityState, GameConfig,
} from '../types';
import {
  CARD_DEFS, STARTING_HAND_SIZE, STARTING_WILL_POWER,
  buildStandardDeck, WIN_CONDITION_LANDSCAPES, WIN_CONDITION_FOI_SAC,
} from './constants';
import { nextInt, seedFrom128, shuffleWith } from './rng';
// finalBlow.ts imports this module too. The cycle is safe because neither module calls
// the other while it loads: canFinalBlow runs only inside the win check.
import { canFinalBlow } from './finalBlow';
import { finalBlowStriker, opponentOf } from './pending';
import { canAttack, canBlock, damageOf, landscapesOf, powerOf, priceOf, standingLandscapes } from './rules';

// ─── Randomness, ids and the clock ──────────────────────────────────────────
//
// Everything random lives in the state, so the same state and the same calls always
// give the same result (lockstep play replays a match from its seed and action log):
// - `state.rng` is an sfc32 generator (rng.ts). Engine code draws through takeInt and
//   takeShuffle.
// - `state.nextId` counts the ids handed out; new ids are `c${n}`. Card instances and
//   stack entries both take theirs from takeIds.
// - The engine never reads the clock. createInitialGameState takes `opts.now` and falls
//   back to Date.now() only when it is missing.
// Each take* helper returns [value, nextState]; carry nextState forward.

/** A new card instance. Its `id` is the next one of the state's counter (takeIds). */
export function makeInstance(defId: string, owner: string, id: string): CardInstance {
  return { id, defId, exhausted: false, counters: 0, owner };
}

/** Takes the next `n` ids (`c${nextId}`, `c${nextId + 1}`, …) and advances `nextId`. */
export function takeIds(state: GameState, n: number): [string[], GameState] {
  if (!Number.isInteger(n) || n < 0) throw new RangeError(`takeIds: n must be a whole number, got ${n}`);
  const first = state.nextId;
  const ids: string[] = [];
  for (let i = 0; i < n; i++) ids.push(`c${first + i}`);
  return [ids, { ...state, nextId: first + n }];
}

/** A uniform integer in [0, n) from the state's generator (rng.ts nextInt; RangeError for a bad n). */
export function takeInt(state: GameState, n: number): [number, GameState] {
  const [value, rng] = nextInt(state.rng, n);
  return [value, { ...state, rng }];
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
    stackPassedOnce: false,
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
    stackPassedOnce: false,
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
      stackPassedOnce: true,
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
   * the seed comes from crypto.getRandomValues, so local games are as random as before.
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
 */
export function createInitialGameState(
  roomId: string, p1Uid: string, p2Uid: string, p1Rank = 100, p2Rank = 100, opts: CreateGameOptions = {},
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
    const deck = deckDefs.map(defId => makeInstance(defId, uid, `c${nextId++}`));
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
      ready: false,
      landscapeCountThisTurn: 0,
      ritualZone: [],
      igniteBoost: 0,
    };
  };

  const p1State = makePlayerState(p1Uid);
  const p2State = makePlayerState(p2Uid);

  const state: GameState = {
    id: roomId,
    player1: p1Uid,
    player2: p2Uid,
    currentTurn: firstPlayer,
    phase: 'replenish',
    combatStep: 'none',
    p1State,
    p2State,
    stack: [],
    log: ['Game started!'],
    startedAt,
    turnNumber: 1,
    p1LandscapesThisTurn: 0,
    p2LandscapesThisTurn: 0,
    p1ConsecutiveTurnsNoLandscape: 0,
    p2ConsecutiveTurnsNoLandscape: 0,
    p1ConsecutiveTurnsNoSpell: 0,
    p2ConsecutiveTurnsNoSpell: 0,
    p1FieldOfImaginationSacCount: 0,
    p2FieldOfImaginationSacCount: 0,
    priorityPlayer: firstPlayer,
    p1TurnCount: firstPlayer === p1Uid ? 1 : 0,
    p2TurnCount: firstPlayer === p2Uid ? 1 : 0,
    p1Rank,
    p2Rank,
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
  const ancient = makeInstance(ancientDefId, uid, id);
  return setPlayerState(next, uid, { ...ps, ancient });
}

// The moves below don't ask whether they are allowed now (whose turn it is, the phase, priority):
// the handlers in actions/ have, and say why not. What they do check is what only the engine
// knows, like whether a card can be paid for; then they return the state they were given.

/** The turn player goes on: to the next phase, in combat to its next step. */
export function advancePhase(state: GameState, uid: string): GameState {
  const to = (step: Partial<GameState>, holder = uid): GameState => resetPriority({ ...state, ...step }, holder);
  switch (state.phase) {
    case 'replenish': return drawCards(to({ phase: 'draw' }), uid, 1);
    case 'draw': return to({ phase: 'play1' });
    // No combat when the turn player has nobody who can attack.
    case 'play1': return to({ phase: getPlayerState(state, uid).battlefield.some(canAttack) ? 'combat' : 'play2' });
    case 'combat': break;
    case 'play2': return to({ phase: 'end' });
    case 'end': return endTurn(state);
  }
  switch (state.combatStep) {
    case 'none': return to({ combatStep: 'pre' });
    case 'pre': return to({ combatStep: 'attackers' });
    // With nothing to block, or nobody to do it, straight to the last answers before the damage.
    // The turn player passes first there, as in any step.
    case 'attackers': return anyBlockPossible(state) ? to({ combatStep: 'blocks' }, opponentOf(state, uid)) : to({ combatStep: 'pre-damage' });
    // Damage that nobody blocks is added up or multiplied, as the attacker chooses.
    case 'pre-damage': return unblockedAttackers(state).some(c => powerOf(c) > 0)
      ? { ...state, pendingDamageChoice: true }
      : afterCombatDamage(resolveCombat(state), uid);
    default: return state;
  }
}

function replenishPhase(state: GameState, uid: string): GameState {
  const ps = getPlayerState(state, uid);
  const refreshed = ps.battlefield.map(c => ({ ...c, exhausted: false, summonedThisTurn: false }));
  return setPlayerState(state, uid, {
    ...ps,
    battlefield: refreshed,
    landscapeCountThisTurn: 0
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
    return addLog(putOnStack(next, uid, card, target), `${uid} cast ${def.name}${aimed} — on stack.`);
  }

  if (state.currentTurn !== uid || (state.phase !== 'play1' && state.phase !== 'play2')) return state;
  if (def.type === 'landscape') {
    if (landscapesOf(state, uid).left <= 0) return state;
    const next = setPlayerState(state, uid, { ...ps, hand, battlefield: [...ps.battlefield, { ...card, exhausted: false }] });
    const counted: GameState = state.player1 === uid
      ? { ...next, p1LandscapesThisTurn: next.p1LandscapesThisTurn + 1 }
      : { ...next, p2LandscapesThisTurn: next.p2LandscapesThisTurn + 1 };
    return checkWinConditions(addLog(counted, `${uid} played a Landscape.`));
  }

  const price = cost + extraLandscapes;
  if (have < price) return state;
  const paying = standingLandscapes(ps).slice(0, price);
  const battlefield = ps.battlefield.map(c => (paying.includes(c) ? { ...c, exhausted: true } : c));
  const next = setPlayerState(state, uid, { ...ps, hand, battlefield, limbo: [...ps.limbo, { ...card, summonedThisTurn: true }] });
  return addLog(putOnStack(next, uid, card), `${uid} played ${def.name} (exhausted ${price} landscape(s)) — on stack.`);
}

/** Puts `card`, which waits in `uid`'s limbo, on top of the stack: a new round of passes starts. */
function putOnStack(state: GameState, uid: string, card: CardInstance, target?: string): GameState {
  const [[id], next] = takeIds(state, 1);
  const stack: StackEntry[] = [...next.stack, { id, cardInstanceId: card.id, cardDefId: card.defId, playerId: uid, target }];
  // In a final-blow window nobody responds to a blow: priority comes back to the
  // striker after every card, its own and the opponent's answer.
  const answers = finalBlowStriker(state) ?? opponentOf(state, uid);
  return {
    ...beginPriorityWindow({ ...next, stack }, answers),
    stackHistoryPlays: [...next.stackHistoryPlays, { defId: card.defId, playerId: uid }],
    // STACK WAR: whoever plays the last of more than four cards.
    ...(stack.length > 4 ? { stackWarPlayer: uid } : {}),
  };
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

/** Resolves the top entry of the stack, with no win check. */
function resolveTop(state: GameState): Struck {
  if (state.stack.length === 0) return { state, hit: [] };

  const stack = [...state.stack];
  const top = stack.pop()!;
  let next = { ...state, stack };
  let hit: string[] = [];

  const def = CARD_DEFS[top.cardDefId];
  if (!def) {
    return { state: { ...next, priorityPlayer: next.currentTurn }, hit };
  }

  const ownerPs = getPlayerState(next, top.playerId);
  const limboIdx = ownerPs.limbo.findIndex(c => c.id === top.cardInstanceId);

  if (def.type === 'being') {
    if (limboIdx !== -1) {
      const limbo = [...ownerPs.limbo];
      const card = limbo.splice(limboIdx, 1)[0];
      const battlefield = [...ownerPs.battlefield, { ...card, summonedThisTurn: true }];
      next = setPlayerState(next, top.playerId, { ...getPlayerState(next, top.playerId), limbo, battlefield });
      next = addLog(next, `${def.name} entered the battlefield.`);
    }
  } else if (def.type === 'spell') {
    if (limboIdx !== -1) {
      const limbo = [...ownerPs.limbo];
      const card = limbo.splice(limboIdx, 1)[0];
      const yard = [...ownerPs.yard, card];
      next = setPlayerState(next, top.playerId, { ...getPlayerState(next, top.playerId), limbo, yard });
    }
    ({ state: next, hit } = resolveSpellEffect(next, top.playerId, top.cardDefId, top.target));
    next = addLog(next, `${def.name} resolved.`);
  }

  return { state: { ...next, priorityPlayer: next.currentTurn }, hit };
}

/** Resolves the top entry of the stack, then runs the win check. */
export function resolveTopOfStack(state: GameState): GameState {
  if (state.stack.length === 0) return state;
  const { state: next, hit } = resolveTop(state);
  return checkWinConditions(next, hit);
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
 * priority reset (a window keeps the striker's priority). After the entries, only the
 * Double Cancel Spike ritual's +2 can still bring a player to zero: one that was at 1 or
 * more until then. That zero is checked after the rituals and skips STACK WAR, the
 * history clear and the priority reset in the same way.
 *
 * A completed win (Grow's tenth landscape) skips the same steps: the entries under
 * the Grow, the stack rituals, STACK WAR, the history clear and the priority reset.
 * Nothing is emptied: the cards under the win stay on the stack, and in limbo,
 * unresolved, as a win completed off the stack (a landscape play, the fifth Field of
 * Imagination use) leaves them. No stack ritual can complete a win (none puts a
 * landscape on the battlefield or uses Field of Imagination); the check after the
 * rituals stops on one all the same.
 *
 * Inside an open window the stack resolves in full with no zero checks, and
 * then the window is decided (decideFinalBlow), with no stack rituals and no STACK WAR.
 */
export function resolveEntireStack(state: GameState): GameState {
  if (finalBlowStriker(state)) {
    let next = state;
    while (next.stack.length > 0) next = resolveTop(next).state;
    return decideFinalBlow(next);
  }

  const historySnapshot = [...state.stackHistoryPlays];
  const stackWarPlayer = state.stackWarPlayer;
  // The zero rule acted, or the check set a winner this resolution had not started with.
  const stops = (judged: Judged) => judged.zero || (!!judged.state.winner && !state.winner);

  let next = state;
  while (next.stack.length > 0) {
    const top = resolveTop(next);
    // The hits count at once; the stack's being empty counts once the last entry is gone.
    const judged = judge(top.state, top.hit, true);
    next = judged.state;
    if (stops(judged)) return next;
  }

  // Check stack rituals using the history from before resolution
  const rituals = stackRituals(next, historySnapshot);
  // Nobody was below 1 after the last entry and nobody had won, or the resolution would
  // have stopped there: only the Double Cancel Spike's hit can make a zero now.
  const judged = judge(rituals.state, rituals.hit, true);
  next = judged.state;
  if (stops(judged)) return next;

  // STACK WAR: if stack had >4 cards, last player who played draws a card
  if (stackWarPlayer) {
    next = drawCards(next, stackWarPlayer, 1);
    const warMsg = `⚔ STACK WAR: ${stackWarPlayer} draws a card for playing the last card!`;
    next = addLog(next, warMsg);
    next = { ...next, pendingRitualPopup: warMsg };
  }

  // Clear stack history and reset priority tracking after full resolution.
  // The stack is gone, so the window that was open over it is gone too and
  // priority returns to the turn player.
  return resetPriority({ ...next, stackHistoryPlays: [], stackWarPlayer: undefined }, next.currentTurn);
}

function resolveSpellEffect(state: GameState, uid: string, spellDefId: string, target?: string): Struck {
  const def = CARD_DEFS[spellDefId];
  if (!def) return { state, hit: [] };

  let next = state;
  const hit: string[] = [];
  const ps = getPlayerState(state, uid);
  const damageTo = (targetId: string | undefined, damage: number): void => {
    const struck = dealDamageToTarget(next, uid, targetId, damage);
    next = struck.state;
    hit.push(...struck.hit);
  };

  if (def.spellType === 'ignite') {
    // Apply any ignite boost from rituals
    const boost = ps.igniteBoost ?? 0;
    const damage = damageOf('ignite') + boost;
    damageTo(target, damage);
    // Reset the boost after use
    if (boost > 0) {
      const psAfter = getPlayerState(next, uid);
      next = setPlayerState(next, uid, { ...psAfter, igniteBoost: 0 });
      next = addLog(next, `Ignite dealt ${damage} damage (ritual boost: +${boost})!`);
    }
  } else if (def.spellType === 'spike') {
    // Check for AoE: if opponent has 3+ beings of the same name, hits all but the chosen one
    const oppPs = getOpponentState(state, uid);
    const beingGroups: Record<string, CardInstance[]> = {};
    for (const c of oppPs.battlefield) {
      if (CARD_DEFS[c.defId]?.type === 'being') {
        beingGroups[c.defId] = beingGroups[c.defId] ?? [];
        beingGroups[c.defId].push(c);
      }
    }
    const tripleGroup = Object.values(beingGroups).find(g => g.length >= 3);
    if (tripleGroup && target && tripleGroup.some(c => c.id === target)) {
      // AoE: deal spike damage to all beings in the group except the target being
      for (const c of tripleGroup) {
        if (c.id !== target) {
          damageTo(c.id, damageOf('spike'));
        }
      }
      next = addLog(next, `Spike AoE ritual: hit all ${CARD_DEFS[tripleGroup[0].defId]?.name ?? 'beings'} except one!`);
    } else {
      damageTo(target, damageOf('spike'));
    }
    // Apply boost (from cancel/cancel/spike stack ritual) if flagged in log (handled in stackRituals)
  } else if (def.spellType === 'cancel') {
    // It takes the card it was aimed at, wherever that lies on the stack by now. Once that card
    // has left the stack (another Cancel took it), this one does nothing.
    const countered = next.stack.find(e => e.id === target);
    if (countered) {
      const name = CARD_DEFS[countered.cardDefId]?.name ?? 'unknown';
      // Its ritual: with five cards in the yard besides this Cancel, which lies there already
      // (resolveTop), it exiles the opponent's yard too.
      const ritual = ps.yard.length > 5;
      if (ritual) {
        const oppPs = getOpponentState(next, uid);
        next = setPlayerState(next, opponentOf(state, uid), { ...oppPs, yard: [], exile: [...oppPs.exile, ...oppPs.yard] });
      }
      next = { ...next, stack: next.stack.filter(e => e !== countered) };
      const ownerPs = getPlayerState(next, countered.playerId);
      const card = ownerPs.limbo.find(c => c.id === countered.cardInstanceId);
      if (card) {
        next = setPlayerState(next, countered.playerId, {
          ...ownerPs, limbo: ownerPs.limbo.filter(c => c !== card), yard: [...ownerPs.yard, card],
        });
      }
      const msg = ritual
        ? `🚫 5-YARD RITUAL: Exiled opponent's graveyard & countered ${name}!`
        : `Cancel countered ${name}.`;
      next = addLog(next, msg);
      if (ritual) next = { ...next, pendingRitualPopup: msg };
    }
  } else if (def.spellType === 'grow') {
    const psGrow = getPlayerState(next, uid);
    const landscapeIdx = psGrow.deck.findIndex(c => CARD_DEFS[c.defId]?.type === 'landscape');
    if (landscapeIdx !== -1) {
      const deck = [...psGrow.deck];
      const lscape = { ...deck.splice(landscapeIdx, 1)[0], exhausted: true };
      const battlefield = [...psGrow.battlefield, lscape];
      next = setPlayerState(next, uid, { ...psGrow, deck, battlefield, needsNewAncient: true });
      // A completed win is decided here, before "Grow resolved." is logged. Zeros
      // wait for the caller's check: the stack, or the Study, has not finished yet.
      next = judge(next, [], false).state;
    }
  }
  return { state: next, hit };
}

/**
 * Damage to `target` from `uid`'s spell or Ancient: the opponent, or a being on either
 * battlefield. `hit` names the opponent when it took more than 0 damage.
 */
function dealDamageToTarget(state: GameState, uid: string, target: string | undefined, damage: number): Struck {
  return { state: applyDamage(state, uid, target, damage), hit: playerHit(state, uid, target, damage) };
}

/** The players dealDamageToTarget damages: the opponent, when aimed at and dealt more than 0. */
function playerHit(state: GameState, uid: string, target: string | undefined, damage: number): string[] {
  const oppUid = opponentOf(state, uid);
  return damage > 0 && (target === 'opponent' || target === oppUid) ? [oppUid] : [];
}

function applyDamage(state: GameState, uid: string, target: string | undefined, damage: number): GameState {
  if (!target) return state;
  const oppUid = opponentOf(state, uid);
  if (target === 'opponent' || target === oppUid) {
    const opp = getOpponentState(state, uid);
    return setPlayerState(state, oppUid, { ...opp, willPower: Math.max(0, opp.willPower - damage) });
  }
  const opp = getOpponentState(state, uid);
  const cardIdx = opp.battlefield.findIndex(c => c.id === target);
  if (cardIdx !== -1) {
    const battlefield = [...opp.battlefield];
    const card = { ...battlefield[cardIdx], counters: battlefield[cardIdx].counters + damage };
    const def = CARD_DEFS[card.defId];
    if (def?.toughness !== undefined && card.counters >= def.toughness) {
      battlefield.splice(cardIdx, 1);
      const yard = [...opp.yard, card];
      return setPlayerState(state, oppUid, { ...opp, battlefield, yard });
    }
    battlefield[cardIdx] = card;
    return setPlayerState(state, oppUid, { ...opp, battlefield });
  }
  const own = getPlayerState(state, uid);
  const ownCardIdx = own.battlefield.findIndex(c => c.id === target);
  if (ownCardIdx !== -1) {
    const battlefield = [...own.battlefield];
    const card = { ...battlefield[ownCardIdx], counters: battlefield[ownCardIdx].counters + damage };
    const def = CARD_DEFS[card.defId];
    if (def?.toughness !== undefined && card.counters >= def.toughness) {
      battlefield.splice(ownCardIdx, 1);
      const yard = [...own.yard, card];
      return setPlayerState(state, uid, { ...own, battlefield, yard });
    }
    battlefield[ownCardIdx] = card;
    return setPlayerState(state, uid, { ...own, battlefield });
  }
  return state;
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

/** The turn player's attackers, in the order of the attack. One that has left the battlefield attacks no more. */
function attackersInPlay(state: GameState): CardInstance[] {
  const { attackers, battlefield } = getPlayerState(state, state.currentTurn);
  return attackers.flatMap(id => battlefield.filter(c => c.id === id));
}

/** Whether the defender can block any of the attackers: the blocks step is for nothing else. */
export function anyBlockPossible(state: GameState): boolean {
  const attackers = attackersInPlay(state);
  const defender = getPlayerState(state, opponentOf(state, state.currentTurn));
  return defender.battlefield.some(blocker => attackers.some(attacker => canBlock(blocker, attacker)));
}

/** The turn player's attackers that nobody blocks, in the order of the attack: the damage choice is about them. */
export function unblockedAttackers(state: GameState): CardInstance[] {
  const blocked = new Set(Object.values(getPlayerState(state, opponentOf(state, state.currentTurn)).blockers));
  return attackersInPlay(state).filter(c => !blocked.has(c.id));
}

function resolveCombat(state: GameState, mode: 'additive' | 'multiplicative' = 'additive'): GameState {
  const attackerUid = state.currentTurn;
  const defenderUid = opponentOf(state, attackerUid);
  const atkPs = getPlayerState(state, attackerUid);
  const defPs = getPlayerState(state, defenderUid);

  let newAtkBattlefield = [...atkPs.battlefield];
  let newDefBattlefield = [...defPs.battlefield];
  let newAtkYard = [...atkPs.yard];
  let newDefYard = [...defPs.yard];
  let defWP = defPs.willPower;

  // Collect unblocked attacker powers for combined damage calculation
  const unblockedPowers: number[] = [];

  for (const atkId of atkPs.attackers) {
    const atkCard = newAtkBattlefield.find(c => c.id === atkId);
    if (!atkCard) continue;
    const atkDef = CARD_DEFS[atkCard.defId];
    if (!atkDef) continue;

    const blockersForThis = Object.entries(defPs.blockers)
      .filter(([, aid]) => aid === atkId)
      .map(([bid]) => bid);

    if (blockersForThis.length === 0) {
      // Collect unblocked power for combined damage later
      unblockedPowers.push(atkDef.power ?? 0);
    } else {
      // Accumulate all blocker damage to the attacker, then apply once
      let totalAtkCounters = atkCard.counters ?? 0;

      for (const blkId of blockersForThis) {
        const blkIdx = newDefBattlefield.findIndex(c => c.id === blkId);
        if (blkIdx === -1) continue;
        const blkCard = newDefBattlefield[blkIdx];
        const blkDef = CARD_DEFS[blkCard.defId];
        if (!blkDef) continue;

        // Each blocker receives the attacker's full power as damage
        const blkCounters = (blkCard.counters ?? 0) + (atkDef.power ?? 0);
        // Accumulate this blocker's power against the attacker
        totalAtkCounters += (blkDef.power ?? 0);

        if (blkDef.toughness !== undefined && blkCounters >= blkDef.toughness) {
          newDefYard.push({ ...blkCard, counters: blkCounters });
          newDefBattlefield.splice(blkIdx, 1);
        } else {
          newDefBattlefield[blkIdx] = { ...blkCard, counters: blkCounters };
        }
      }

      // Apply accumulated blocker damage to the attacker after all blockers resolve
      const atkIdx = newAtkBattlefield.findIndex(c => c.id === atkId);
      if (atkIdx !== -1) {
        if (atkDef.toughness !== undefined && totalAtkCounters >= atkDef.toughness) {
          newAtkYard.push({ ...atkCard, counters: totalAtkCounters });
          newAtkBattlefield.splice(atkIdx, 1);
        } else {
          newAtkBattlefield[atkIdx] = { ...atkCard, counters: totalAtkCounters };
        }
      }
    }
  }

  // Apply unblocked damage using the chosen mode
  let unblockedDamage = 0;
  if (unblockedPowers.length > 0) {
    if (mode === 'multiplicative') {
      unblockedDamage = unblockedPowers.reduce((acc, p) => acc * p, 1);
    } else {
      unblockedDamage = unblockedPowers.reduce((acc, p) => acc + p, 0);
    }
    defWP = Math.max(0, defWP - unblockedDamage);
  }

  newAtkBattlefield = newAtkBattlefield.map(c => {
    if (atkPs.attackers.includes(c.id)) {
      const def = CARD_DEFS[c.defId];
      if (!def?.isFlyer) return { ...c, exhausted: true };
    }
    return c;
  });

  let next = setPlayerState(state, attackerUid, {
    ...atkPs,
    battlefield: newAtkBattlefield,
    yard: newAtkYard,
    attackers: [],
    blockers: {}
  });
  next = setPlayerState(next, defenderUid, {
    ...defPs,
    battlefield: newDefBattlefield,
    yard: newDefYard,
    willPower: defWP,
    blockers: {}
  });
  return checkWinConditions(addLog(next, 'Combat resolved.'), unblockedDamage > 0 ? [defenderUid] : []);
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

export function useAncient(state: GameState, uid: string, target?: string): GameState {
  const ps = getPlayerState(state, uid);
  const ancient = ps.ancient!;
  const ancientDef = CARD_DEFS[ancient.defId];
  const oppUid = opponentOf(state, uid);

  let next = setPlayerState(state, uid, { ...ps, ancient: { ...ancient, exhausted: true } });
  let hit: string[] = [];

  switch (ancientDef.id) {
    case 'nest_of_swarm': {
      const [[id1, id2], withIds] = takeIds(next, 2);
      next = withIds;
      const t1 = makeInstance('insect', uid, id1);
      const t2 = makeInstance('insect', uid, id2);
      const psCur = getPlayerState(next, uid);
      next = setPlayerState(next, uid, {
        ...psCur,
        battlefield: [...psCur.battlefield, t1, t2]
      });
      break;
    }
    case 'misty_isle': {
      next = addLog(next, `${uid} used Misty Isle — damage prevented this turn.`);
      break;
    }
    case 'smoldering_volcano': {
      ({ state: next, hit } = dealDamageToTarget(next, uid, target, damageOf('smoldering_volcano')));
      break;
    }
    case 'cavern_of_the_see': {
      if (target) {
        const oppPs = getPlayerState(next, oppUid);
        const idx = oppPs.hand.findIndex(c => c.id === target);
        if (idx !== -1) {
          const newHand = [...oppPs.hand];
          const recycled = newHand.splice(idx, 1)[0];
          const [newDeck, shuffled] = takeShuffle(next, [...oppPs.deck, recycled]);
          next = setPlayerState(shuffled, oppUid, { ...oppPs, hand: newHand, deck: newDeck });
          next = addLog(next, `${uid} used Cavern of the See — opponent recycled a card.`);
        }
      } else {
        next = addLog(next, `${uid} used Cavern of the See.`);
      }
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

  next = addLog(next, `${uid} used Ancient: ${ancientDef.name}.`);
  // Nobody may respond to an Ancient (the rule book), so its player goes on. Over cards on the
  // stack a new round of passes starts: a pass from before it doesn't count.
  if (next.stack.length > 0) next = beginPriorityWindow(next, uid);
  return checkWinConditions(next, hit);
}

/**
 * The use of Field of Imagination that would complete Imagination (the fifth) needs at
 * least 1 WP. The other uses need none.
 */
export function mayUseFifthImagination(state: GameState, uid: string): boolean {
  const uses = state.player1 === uid ? state.p1FieldOfImaginationSacCount : state.p2FieldOfImaginationSacCount;
  return uses + 1 < WIN_CONDITION_FOI_SAC || getPlayerState(state, uid).willPower >= 1;
}

function endTurn(state: GameState): GameState {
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
  }, nextUid);

  // Clear any lingering attacker/blocker state from both players to prevent
  // stale data from a previous combat round carrying over into the next turn.
  const p1 = state.player1;
  const p2 = state.player2;
  const ps1 = getPlayerState(next, p1);
  const ps2 = getPlayerState(next, p2);
  if (ps1.attackers.length > 0 || Object.keys(ps1.blockers).length > 0) {
    next = setPlayerState(next, p1, { ...ps1, attackers: [], blockers: {} });
  }
  if (ps2.attackers.length > 0 || Object.keys(ps2.blockers).length > 0) {
    next = setPlayerState(next, p2, { ...ps2, attackers: [], blockers: {} });
  }

  // Reset damage (counters) on all beings for both players at end of turn
  const resetDamage = (playerUid: string) => {
    const pps = getPlayerState(next, playerUid);
    const bf = pps.battlefield.map(c => {
      if (CARD_DEFS[c.defId]?.type === 'being' && c.counters > 0) {
        return { ...c, counters: 0 };
      }
      return c;
    });
    next = setPlayerState(next, playerUid, { ...pps, battlefield: bf });
  };
  resetDamage(p1);
  resetDamage(p2);

  next = replenishPhase(next, nextUid);
  // Note: do NOT call drawPhase here — advancePhase(replenish→draw) will handle it.
  // Calling it here would cause a double-draw since the UI auto-advances phases.
  next = addLog(next, `--- Turn ${next.turnNumber}: ${nextUid} ---`);
  return next;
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
  if (completed) {
    const ended: GameState = { ...state, winner: completed.winner, endReason: completed.why };
    return { state: addLog(ended, `${completed.winner} WINS!`), zero: false };
  }

  const zeroUid = players.find(hitZero);
  if (zeroUid === undefined) return { state, zero: false };
  const emptied = emptyStack(state, zeroUid);
  if (canFinalBlow(emptied, zeroUid)) return { state: openFinalBlow(emptied, zeroUid, false), zero: true };
  const winner = opponentOf(state, zeroUid);
  return { state: addLog({ ...emptied, winner, endReason: 'life' }, `${winner} WINS!`), zero: true };
}

/**
 * The seat never decides. A completed win beats being at 0 WP. Ten landscapes, then
 * Imagination, each checked for both players; two players who
 * complete the same one at once are split by FINAL BLOW's rule. Returns the winner and the
 * win it completed (its end reason).
 */
function completedWin(state: GameState): { winner: string; why: 'landscapes' | 'imagination' } | undefined {
  const landscapeWin = (ps: PlayerGameState) =>
    ps.battlefield.filter(c => CARD_DEFS[c.defId]?.type === 'landscape').length >= WIN_CONDITION_LANDSCAPES;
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
 * "The stack is emptied": every card still on it goes from limbo to
 * its owner's yard without resolving, top first, as Cancel moves a countered card. WP
 * already paid is not refunded. STACK WAR, the pass window and any held ritual target go
 * with it. The history stays: the last-card rule reads it. `who` hit zero, for the log
 * line, which is written only when there were cards to empty.
 */
function emptyStack(state: GameState, who: string): GameState {
  const entries = state.stack;
  let next = state;
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    const ps = getPlayerState(next, entry.playerId);
    const idx = ps.limbo.findIndex(c => c.id === entry.cardInstanceId);
    if (idx === -1) continue;
    const limbo = [...ps.limbo];
    const card = limbo.splice(idx, 1)[0];
    next = setPlayerState(next, entry.playerId, { ...ps, limbo, yard: [...ps.yard, card] });
  }
  next = {
    ...next,
    stack: [],
    stackWarPlayer: undefined,
    stackPassedOnce: false,
    stackPassPriority: undefined,
    pendingRitualTarget: undefined,
  };
  const n = entries.length;
  return n > 0 ? addLog(next, `⚡ ${who} hit 0 WP: the stack is emptied (${n} card${n === 1 ? '' : 's'} to the yard).`) : next;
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
  if (state.finalBlow?.both !== true && getPlayerState(state, opponent).willPower >= 1) {
    return addLog({ ...closed, winner: opponent, endReason: 'life' }, `${opponent} WINS!`);
  }
  const winner = lastStackPlayer(state);
  const line = state.stackHistoryPlays.length > 0
    ? `⚡ FINAL BLOW: ${winner} put the last card on the stack and wins!`
    : `⚡ FINAL BLOW: ${winner} wins!`;
  return addLog({ ...closed, winner, endReason: 'finalBlow' }, line);
}

export function sacrificeAncient(state: GameState, uid: string): GameState {
  const ps = getPlayerState(state, uid);
  if (!ps.ancient) return state;
  const yard = [...ps.yard, ps.ancient];
  let next = setPlayerState(state, uid, { ...ps, ancient: null, yard });
  next = addLog(next, `${uid} sacrificed their Ancient.`);
  return next;
}

/** `card` goes from `uid`'s battlefield or hand into their ritual zone. A ritual that it completes happens at once. */
export function addToRitualZone(state: GameState, uid: string, card: CardInstance, from: 'battlefield' | 'hand'): GameState {
  const ps = getPlayerState(state, uid);
  const ritualZone = [...ps.ritualZone, card];
  const next = setPlayerState(state, uid, { ...ps, [from]: ps[from].filter(c => c !== card), ritualZone });
  return processRitual(addLog(next, `${uid} placed ${CARD_DEFS[card.defId].name} in the Ritual Zone (${ritualZone.length} card(s)).`), uid);
}

export function removeFromRitualZone(state: GameState, uid: string, cardId: string): GameState {
  const ps = getPlayerState(state, uid);
  const rzIdx = ps.ritualZone.findIndex(c => c.id === cardId);
  if (rzIdx === -1) return state;
  const ritualZone = [...ps.ritualZone];
  const card = ritualZone.splice(rzIdx, 1)[0];
  // Return the landscape to the battlefield in an unexhausted state (intentional)
  const battlefield = [...ps.battlefield, { ...card, exhausted: false }];
  let next = setPlayerState(state, uid, { ...ps, battlefield, ritualZone });
  next = addLog(next, `${uid} returned a Landscape from the Ritual Zone to the battlefield.`);
  // A tenth landscape back on the battlefield wins at once. Only that return runs the win
  // check: any other one is no moment to judge a player who paid their last WP.
  const isLandscape = (c: CardInstance) => CARD_DEFS[c.defId]?.type === 'landscape';
  if (!isLandscape(card) || battlefield.filter(isLandscape).length < WIN_CONDITION_LANDSCAPES) return next;
  return checkWinConditions(next);
}

// ─── Ritual Sequence Definitions ────────────────────────────────────────────

interface RitualRequirement {
  cardType?: string;
  spellType?: string;
  defId?: string;
  isFlyer?: boolean;
  exactPower?: number;
}

interface ActionRitualDef {
  name: string;
  sequence: RitualRequirement[];
  yardCondition?: (ps: PlayerGameState) => boolean;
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

const ACTION_RITUAL_DEFS: ActionRitualDef[] = [
  {
    name: 'Landscape Draw',
    sequence: [{ cardType: 'landscape' }, { cardType: 'landscape' }],
  },
  {
    name: 'Ignite Surge',
    // landscape/landscape/being_two/ignite → ignite deals +1 damage
    sequence: [
      { cardType: 'landscape' },
      { cardType: 'landscape' },
      { defId: 'merfolk' },
      { cardType: 'spell', spellType: 'ignite' },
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
  },
  {
    name: 'Void Cancel',
    // cancel when yard >= 5 → exile opponent's yard
    sequence: [{ cardType: 'spell', spellType: 'cancel' }],
    yardCondition: (ps: PlayerGameState) => ps.yard.length >= 5,
  },
];

// Return ritual names whose sequence is a prefix-match of the current ritual zone
export function getPartialRitualMatches(rz: CardInstance[]): string[] {
  if (rz.length === 0) return [];
  return ACTION_RITUAL_DEFS
    .filter(r => {
      if (rz.length >= r.sequence.length) return false; // complete (not partial)
      return r.sequence.slice(0, rz.length).every((req, i) => matchesRitualEntry(rz[i], req));
    })
    .map(r => r.name);
}

// Check if a card would be valid as the next card in the ritual zone
export function isCardValidForRitualZone(state: GameState, uid: string, card: CardInstance): boolean {
  const ps = getPlayerState(state, uid);
  const pos = ps.ritualZone.length;
  for (const ritual of ACTION_RITUAL_DEFS) {
    if (pos >= ritual.sequence.length) continue;
    // Current ritual zone must match the first `pos` positions of this ritual
    const prefixMatch = ritual.sequence.slice(0, pos).every((req, i) => matchesRitualEntry(ps.ritualZone[i], req));
    if (!prefixMatch) continue;
    // Card must match position `pos`
    if (matchesRitualEntry(card, ritual.sequence[pos])) return true;
  }
  return false;
}

function processRitual(state: GameState, uid: string): GameState {
  const ps = getPlayerState(state, uid);
  const rz = ps.ritualZone;
  if (rz.length === 0) return state;

  for (const ritual of ACTION_RITUAL_DEFS) {
    if (rz.length < ritual.sequence.length) continue;
    const matches = ritual.sequence.every((req, i) => matchesRitualEntry(rz[i], req));
    if (!matches) continue;
    if (ritual.yardCondition && !ritual.yardCondition(ps)) continue;

    // Ritual fires — consume the used cards from ritual zone
    const usedCards = rz.slice(0, ritual.sequence.length);
    const remaining = rz.slice(ritual.sequence.length);
    const newYard = [...ps.yard, ...usedCards];

    let next = setPlayerState(state, uid, { ...ps, ritualZone: remaining, yard: newYard });

    switch (ritual.name) {
      case 'Landscape Draw': {
        next = drawCards(next, uid, 1);
        const msg = '🌿 LANDSCAPE RITUAL: Sacrificed 2 landscapes, drew 1 card!';
        next = addLog(next, `${uid} completed Landscape Draw ritual.`);
        next = { ...next, pendingRitualPopup: msg };
        break;
      }
      case 'Ignite Surge':
      case 'Primal Ignite': {
        // Fire ignite for 3 damage (2+1 boost) — needs target selection
        const msg = `🔥 ${ritual.name.toUpperCase()}: Ignite charges with +1 bonus damage! Choose a target.`;
        next = addLog(next, `${uid} completed ${ritual.name} ritual — ritual ignite pending!`);
        next = {
          ...next,
          pendingRitualTarget: { ritualName: ritual.name, uid, igniteBoost: 1 },
          pendingRitualPopup: msg,
        };
        break;
      }
      case 'Flock Control': {
        // Gain control of target being — needs target selection
        const msg = '🦅 FLOCK CONTROL: Sacrifice two flyers — choose an opponent being to gain control of!';
        next = addLog(next, `${uid} completed Flock Control ritual — target selection pending!`);
        next = {
          ...next,
          pendingRitualTarget: { ritualName: 'Flock Control', uid },
          pendingRitualPopup: msg,
        };
        break;
      }
      case 'Void Cancel': {
        // Exile opponent's yard
        const oppUid = opponentOf(state, uid);
        const oppPs = getOpponentState(next, uid);
        const exiled = [...oppPs.exile, ...oppPs.yard];
        next = setPlayerState(next, oppUid, { ...oppPs, yard: [], exile: exiled });
        const voidMsg = '🚫 VOID CANCEL: 5-card yard threshold met — opponent\'s graveyard exiled!';
        next = addLog(next, `${uid} completed Void Cancel — exiled opponent's yard.`);
        next = { ...next, pendingRitualPopup: voidMsg };
        break;
      }
    }
    return next;
  }

  return state;
}

// ─── Resolve pending ritual target (ignite / flock control) ─────────────────

export function resolveRitualTarget(state: GameState, uid: string, target: string): GameState {
  const ritual = state.pendingRitualTarget!;
  let next: GameState = { ...state, pendingRitualTarget: undefined };
  let hit: string[] = [];

  if (ritual.ritualName === 'Ignite Surge' || ritual.ritualName === 'Primal Ignite') {
    const boost = ritual.igniteBoost ?? 1;
    const damage = damageOf('ignite') + boost;
    ({ state: next, hit } = dealDamageToTarget(next, uid, target, damage));
    next = addLog(next, `${uid} Ritual Ignite deals ${damage} damage to target!`);
  } else if (ritual.ritualName === 'Flock Control') {
    const oppUid = opponentOf(state, uid);
    const oppPs = getOpponentState(next, uid);
    const cardIdx = oppPs.battlefield.findIndex(c => c.id === target);
    if (cardIdx !== -1) {
      const card = { ...oppPs.battlefield[cardIdx], owner: uid };
      const newOppBf = [...oppPs.battlefield];
      newOppBf.splice(cardIdx, 1);
      next = setPlayerState(next, oppUid, { ...oppPs, battlefield: newOppBf });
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
  sequence: Array<{ defId?: string; spellType?: string; isFlyer?: boolean; exactPower?: number; anyPlayer?: boolean }>;
  requiresDifferentPlayers?: boolean; // e.g. grow/grow from different players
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
    // cancel/cancel/spike → +2 damage from spike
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

/** The stack ritual that a history of plays completes: its name, and who played its last card. */
export function findStackRitual(
  history: ReadonlyArray<{ defId: string; playerId: string }>
): { name: string; by: string } | null {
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
      return { name: ritual.name, by: window[seqLen - 1].playerId };
    }
  }
  return null;
}

/**
 * The stack ritual the resolved stack's history completes, if any. Returns the players
 * its damage hit (the Double Cancel Spike's +2); resolveStack runs the win check.
 */
function stackRituals(
  state: GameState,
  history: Array<{ defId: string; playerId: string }>
): Struck {
  const ritual = findStackRitual(history);
  if (!ritual) return { state, hit: [] };

  let next = state;
  const hit: string[] = [];
  const p1 = state.player1;
  const p2 = state.player2;

  switch (ritual.name) {
    case 'Double Cancel Spike': {
      // +2 spike damage → apply 2 extra damage to whoever spike was targeting
      // We don't know the original target easily, so award +2 WP damage to opponent of spike caster
      const spikePlays = history.filter(e => CARD_DEFS[e.defId]?.spellType === 'spike');
      if (spikePlays.length > 0) {
        const spikeCaster = spikePlays[spikePlays.length - 1].playerId;
        const spikeOpp = spikeCaster === p1 ? p2 : p1;
        const oppPs = getPlayerState(next, spikeOpp);
        next = setPlayerState(next, spikeOpp, { ...oppPs, willPower: Math.max(0, oppPs.willPower - 2) });
        hit.push(spikeOpp);
        const msg = '⚡ DOUBLE CANCEL SPIKE: Spike deals +2 bonus damage!';
        next = addLog(next, msg);
        next = { ...next, pendingRitualPopup: msg };
      }
      break;
    }
    case 'Power Summon': {
      // Create a merfolk (being_2) token for the grow caster
      const growPlays = history.filter(e => CARD_DEFS[e.defId]?.spellType === 'grow');
      if (growPlays.length > 0) {
        const growCaster = growPlays[growPlays.length - 1].playerId;
        const [[tokenId], withId] = takeIds(next, 1);
        next = withId;
        const token = makeInstance('merfolk', growCaster, tokenId);
        const casterPs = getPlayerState(next, growCaster);
        next = setPlayerState(next, growCaster, { ...casterPs, battlefield: [...casterPs.battlefield, token] });
        const msg = '⭐ POWER SUMMON: A Merfolk token enters the battlefield!';
        next = addLog(next, msg);
        next = { ...next, pendingRitualPopup: msg };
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
        const lIdx = targetPs.battlefield.findIndex(c => CARD_DEFS[c.defId]?.type === 'landscape');
        if (lIdx !== -1) {
          const bf = [...targetPs.battlefield];
          const land = bf.splice(lIdx, 1)[0];
          const yard = [...targetPs.yard, land];
          next = setPlayerState(next, targetUid, { ...targetPs, battlefield: bf, yard });
        }
        const msg = '🔥 FLAME WAVE: Opponent\'s landscape is destroyed!';
        next = addLog(next, msg);
        next = { ...next, pendingRitualPopup: msg };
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
        const token = makeInstance('flyer_token', igniteCaster, tokenId);
        const casterPs = getPlayerState(next, igniteCaster);
        next = setPlayerState(next, igniteCaster, { ...casterPs, battlefield: [...casterPs.battlefield, token] });
        const msg = '⚡ STORM FLYER: A 3/1 flyer token enters the battlefield!';
        next = addLog(next, msg);
        next = { ...next, pendingRitualPopup: msg };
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
      next = addLog(next, msg);
      next = { ...next, pendingRitualPopup: msg };
      break;
    }
    case 'Knowledge Draw': {
      // Each player draws a card
      next = drawCards(next, p1, 1);
      next = drawCards(next, p2, 1);
      const msg = '📖 KNOWLEDGE DRAW: Grow + Cancel ritual — each player draws a card!';
      next = addLog(next, msg);
      next = { ...next, pendingRitualPopup: msg };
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

  const summonedBeing: CardInstance = { ...yardBeing, exhausted: true, summonedThisTurn: true, counters: 0 };
  let next = setPlayerState(state, uid, {
    ...ps, battlefield: [...battlefield, summonedBeing], yard: newYard
  });
  const msg = `🌱 CULTIVATE: ${yardBeingDef.name} summoned from yard (exhausted, cannot attack)!`;
  next = addLog(next, msg);
  next = { ...next, pendingRitualPopup: msg };
  return checkWinConditions(next);
}

// STUDY: cast a spell from yard by sacrificing beings/landscapes; player takes double WP damage; exile spell
export function study(
  state: GameState, uid: string, yardSpellId: string, sacrificeIds: string[], target?: string
): GameState {
  const ps = getPlayerState(state, uid);
  const yardIdx = ps.yard.findIndex(c => c.id === yardSpellId);
  if (yardIdx === -1) return state;
  const yardSpell = ps.yard[yardIdx];
  const spellDef = CARD_DEFS[yardSpell.defId];
  if (!spellDef || spellDef.type !== 'spell') return state;

  const spellCost = spellDef.cost ?? 0;

  const sacrificed = sacrificeIds
    .map(id => ps.battlefield.find(c => c.id === id))
    .filter(Boolean) as CardInstance[];
  if (sacrificed.length !== sacrificeIds.length) return state;
  if (sacrificed.length < spellCost) return state;

  const battlefield = ps.battlefield.filter(c => !sacrificeIds.includes(c.id));
  let newYard = [...ps.yard];
  newYard.splice(newYard.findIndex(c => c.id === yardSpellId), 1);
  newYard = [...newYard, ...sacrificed];
  const exile = [...ps.exile, yardSpell];

  // Double WP damage
  const damage = 2 * spellCost;
  const newWP = Math.max(0, ps.willPower - damage);

  let next = setPlayerState(state, uid, {
    ...ps, battlefield, yard: newYard, exile, willPower: newWP
  });

  // Resolve the spell effect
  const effect = resolveSpellEffect(next, uid, yardSpell.defId, target);
  next = effect.state;

  const msg = `📚 STUDY: ${spellDef.name} cast from yard! ${uid} takes ${damage} WP damage (spell exiled).`;
  next = addLog(next, msg);
  next = { ...next, pendingRitualPopup: msg };
  // The damage Study deals its own caster counts as a hit, like the spell's.
  return checkWinConditions(next, [...(damage > 0 ? [uid] : []), ...effect.hit]);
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
  const evolvedCard: CardInstance = {
    ...makeInstance(evolvedDefId, uid, evolvedId),
    exhausted: true,
    summonedThisTurn: true,
  };

  const battlefield = [...ps.battlefield];
  battlefield.splice(lIdx, 1, evolvedCard);
  const t = Math.max(1, wpToSpend - 2);

  let next = setPlayerState(withId, uid, {
    ...ps, battlefield, willPower: ps.willPower - wpToSpend
  });
  const msg = `🌀 EVOLVE: Landscape transformed into ${wpToSpend}/${t} being! Spent ${wpToSpend} WP.`;
  next = addLog(next, msg);
  next = { ...next, pendingRitualPopup: msg };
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
  next = addLog(next, msg);
  next = { ...next, pendingRitualPopup: msg };
  return next;
}

// LAST BREATH: if yard >= 10, exile all yard cards and set WP to 1
export function lastBreath(state: GameState, uid: string): GameState {
  const ps = getPlayerState(state, uid);
  if (ps.yard.length < 10) return state;

  const exile = [...ps.exile, ...ps.yard];
  let next = setPlayerState(state, uid, { ...ps, yard: [], exile, willPower: 1 });
  const msg = '💀 LAST BREATH: Exile your entire yard — WP set to 1. Desperate times!';
  next = addLog(next, msg);
  next = { ...next, pendingRitualPopup: msg };
  return next;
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
  next = addLog(next, msg);
  next = { ...next, pendingRitualPopup: msg };
  return next;
}
