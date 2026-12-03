// Shared fixtures for the reducer tests: a deterministic hand-built game, fake
// handlers for the families `reduce-b` owns, and a `run` helper that deep-freezes
// every input and checks the input is untouched afterwards.
import { expect } from 'vitest';
import type { CardInstance, GameState, PlayerGameState, StackEntry } from '../../src/types';
import type { ApplyCtx, ApplyResult, HandlerTable } from '../../src/game/actions/types';
import { buildRegistry } from '../../src/game/actions/registry';
import { turnHandlers } from '../../src/game/actions/turn';
import { priorityHandlers } from '../../src/game/actions/priority';
import { combatHandlers } from '../../src/game/actions/combat';
import { createReducer, type Reducer } from '../../src/game/reducer';
import { isStarted } from '../../src/game/pending';
import {
  getPlayerState, playCard, sacrificeLandscape, selectAncient, useAncient,
} from '../../src/game/engine';

export const P1 = 'p1';
export const P2 = 'p2';
export const STRANGER = 'zz';

export const T0 = 1_000_000;
export const local = (now = T0): ApplyCtx => ({ now, online: false });
export const online = (now = T0): ApplyCtx => ({ now, online: true });

export function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
}

export function card(id: string, defId: string, owner: string, extra: Partial<CardInstance> = {}): CardInstance {
  return { id, defId, exhausted: false, counters: 0, owner, ...extra };
}

function player(uid: string): PlayerGameState {
  return {
    uid,
    willPower: 25,
    hand: [
      card(`${uid}-ign1`, 'ignite', uid), card(`${uid}-ign2`, 'ignite', uid), card(`${uid}-ign3`, 'ignite', uid),
      card(`${uid}-can`, 'cancel', uid), card(`${uid}-ins`, 'insect', uid), card(`${uid}-land`, 'landscape', uid),
    ],
    deck: [
      card(`${uid}-d1`, 'landscape', uid), card(`${uid}-d2`, 'merfolk', uid), card(`${uid}-d3`, 'ignite', uid),
      card(`${uid}-d4`, 'landscape', uid), card(`${uid}-d5`, 'grow', uid),
    ],
    battlefield: [
      card(`${uid}-l1`, 'landscape', uid), card(`${uid}-l2`, 'landscape', uid), card(`${uid}-l3`, 'landscape', uid),
      card(`${uid}-mer`, 'merfolk', uid),
    ],
    limbo: [],
    yard: [],
    exile: [],
    ancient: card(`${uid}-anc`, 'misty_isle', uid),
    attackers: [],
    blockers: {},
    ready: false,
    landscapeCountThisTurn: 0,
    ritualZone: [],
    igniteBoost: 0,
  };
}

/** A started game in P1's play1 with P1 holding priority. */
export function baseState(over: Partial<GameState> = {}): GameState {
  return {
    id: 'reducer-test',
    player1: P1,
    player2: P2,
    currentTurn: P1,
    phase: 'play1',
    combatStep: 'none',
    p1State: player(P1),
    p2State: player(P2),
    stack: [],
    log: ['Game started!'],
    startedAt: 0,
    turnNumber: 3,
    p1LandscapesThisTurn: 0,
    p2LandscapesThisTurn: 0,
    p1ConsecutiveTurnsNoLandscape: 0,
    p2ConsecutiveTurnsNoLandscape: 0,
    p1ConsecutiveTurnsNoSpell: 0,
    p2ConsecutiveTurnsNoSpell: 0,
    p1FieldOfImaginationSacCount: 0,
    p2FieldOfImaginationSacCount: 0,
    priorityPlayer: P1,
    p1TurnCount: 2,
    p2TurnCount: 1,
    p1Rank: 100,
    p2Rank: 100,
    stackHistoryPlays: [],
    seq: 0,
    started: true,
    ...over,
  };
}

export const other = (uid: string) => (uid === P1 ? P2 : P1);

export function patchPlayer(state: GameState, uid: string, patch: Partial<PlayerGameState>): GameState {
  return uid === state.player1
    ? { ...state, p1State: { ...state.p1State, ...patch } }
    : { ...state, p2State: { ...state.p2State, ...patch } };
}

/** `turn`'s turn, `holder` holds priority. */
export function turnState(turn: string, holder: string = turn, over: Partial<GameState> = {}): GameState {
  return baseState({ currentTurn: turn, priorityPlayer: holder, ...over });
}

/** Combat at `step`; the turn player's merfolk attacks from the blocks step on. */
export function combatState(turn: string, step: GameState['combatStep'], holder: string = turn): GameState {
  const s = turnState(turn, holder, { phase: 'combat', combatStep: step });
  if (step === 'blocks' || step === 'pre-damage') return patchPlayer(s, turn, { attackers: [`${turn}-mer`] });
  return s;
}

/** Put `caster`'s first ignite on the stack aimed at the opponent, with `holder` to respond. */
export function withStack(state: GameState, caster: string, holder: string): GameState {
  const ps = getPlayerState(state, caster);
  const ignite = ps.hand.find(c => c.defId === 'ignite')!;
  const entry: StackEntry = {
    id: 'st1', cardInstanceId: ignite.id, cardDefId: 'ignite', playerId: caster, target: 'opponent',
  };
  const s = patchPlayer(state, caster, {
    hand: ps.hand.filter(c => c.id !== ignite.id),
    limbo: [...ps.limbo, ignite],
    willPower: ps.willPower - 1,
  });
  return {
    ...s,
    stack: [...s.stack, entry],
    stackHistoryPlays: [...s.stackHistoryPlays, { defId: 'ignite', playerId: caster }],
    priorityPlayer: holder,
    stackPassedOnce: false,
    stackPassPriority: { stackOrder: { st1: s.stack.length + 1 }, passOrder: {} },
  };
}

/** A game before the Ancient picks. */
export function pregameState(over: Partial<GameState> = {}): GameState {
  const s = baseState({ phase: 'replenish', started: false, ...over });
  return { ...s, p1State: { ...s.p1State, ancient: null }, p2State: { ...s.p2State, ancient: null } };
}

const refuse = (reason: string) => ({ illegal: reason });

/** Minimal stand-ins for the families `reduce-b` owns, built on the engine. */
export const fakeFamilies: Record<string, HandlerTable> = {
  ancients: {
    selectAncient: (s, a, act) => {
      if (isStarted(s)) return refuse('already started');
      if (getPlayerState(s, a).ancient) return refuse('already chosen');
      return selectAncient(s, a, act.defId);
    },
    useAncient: (s, a, act) => {
      const n = useAncient(s, a, act.target);
      return n === s ? refuse('useAncient refused') : n;
    },
  },
  plays: {
    playCard: (s, a, act) => {
      const n = playCard(s, a, act.cardId, act.target);
      return n === s ? refuse('playCard refused') : n;
    },
  },
  sacrifice: {
    sacrificeLandscape: (s, a, act) => {
      const n = sacrificeLandscape(s, a, act.cardId);
      return n === s ? refuse('sacrifice refused') : n;
    },
  },
  discard: {
    // Like reduce-b's: the last discard removes the key.
    discard: (s, a, act) => {
      if (s.pendingDiscard?.uid !== a || !(s.pendingDiscard.n > 0)) return refuse('no discard owed');
      const ps = getPlayerState(s, a);
      const idx = ps.hand.findIndex(c => c.id === act.cardId);
      if (idx < 0) return refuse('not in hand');
      const moved: GameState = patchPlayer(s, a, { hand: ps.hand.filter((_, i) => i !== idx), yard: [...ps.yard, ps.hand[idx]] });
      delete moved.pendingDiscard;
      return moved;
    },
  },
  concede: {
    concede: (s, a) => ({ ...s, winner: other(a) }),
  },
};

/** The reducer over this agent's families plus the fakes above. */
export const fakeReducer: Reducer = createReducer(buildRegistry({
  turn: turnHandlers,
  priority: priorityHandlers,
  combat: combatHandlers,
  ...fakeFamilies,
}));

/**
 * Apply one action with every input deep-frozen, and check the input state is
 * byte-for-byte unchanged afterwards (rejected or not).
 */
export function run(reducer: Reducer, state: GameState, actor: string, action: unknown, ctx: ApplyCtx): ApplyResult {
  deepFreeze(state);
  deepFreeze(action);
  deepFreeze(ctx);
  const before = JSON.stringify(state);
  const result = reducer(state, actor, action, ctx);
  expect(JSON.stringify(state)).toBe(before);
  if (result.ok) expect(result.state.seq).toBe((Number.isFinite(state.seq) ? state.seq : 0) + 1);
  else expect(result.reason).toMatch(/\S/);
  return result;
}

/** The new state of an accepted action; fails the test with the reason otherwise. */
export function accepted(result: ApplyResult): GameState {
  if (!result.ok) throw new Error(`action rejected: ${result.reason}`);
  return result.state;
}

/** The reason of a rejected action; fails the test otherwise. */
export function rejected(result: ApplyResult): string {
  if (result.ok) throw new Error('action was accepted');
  return result.reason;
}
