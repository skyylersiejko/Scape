// Zero WP and FINAL BLOW (the owner's rules for 0 WP, Thu 3 Dec 2026).
//
// The API the rest of the work builds on:
// - The window's state field, `finalBlow: { uid, both }`: validated, encoded and hashed
//   like every other field. A state without it is unchanged.
// - Test 11 of the plan (§4.6): the canFinalBlow / finalBlowPlan table, in both seats.
//   A final blow is an Ignite or a Spike from the hand aimed at the opponent, paid with
//   the striker's WP plus harvested landscapes (+1 WP each); it is lethal when it brings
//   the opponent below 1 WP (Q3 = A). Every plan is then played through the reducer,
//   locally and online, and must leave the opponent below 1.
// - cheapestBlows, the planner beneath it (the answer's paying rule of Q2 = B, a cast
//   limit), and stackDamageTo, the stack's damage by the engine's own resolution.
//
// The rules: tests 1-10 and 12-19 of the plan, in both seats, locally and online
// wherever both apply (from "The rules" on).
import { describe, expect, it } from 'vitest';
import type { GameState, StackEntry } from '../../src/types';
import type { ApplyCtx, GameAction } from '../../src/game/actions/types';
import type { GameEvent } from '../../src/game/events';
import { CARD_DEFS } from '../../src/game/constants';
import { canonicalJson, decodeState, encodeState, validateGameState } from '../../src/game/codec';
import { digest } from '../../src/game/digest';
import { getPlayerState } from '../../src/game/engine';
import {
  FINAL_BLOW_HARVEST_BELOW_1, FINAL_BLOW_NO_RESPONSE, FINAL_BLOW_ONLY, FINAL_BLOW_RACE_ONLY,
  canFinalBlow, cheapestBlows, finalBlowPlan, stackDamageTo, type BlowOptions, type FinalBlowPlan,
} from '../../src/game/finalBlow';
import { computeDeadline, getPending } from '../../src/game/pending';
import { applyAction } from '../../src/game/reducer';
import { prepareMove, stateDigest, toActOf } from '../../src/match/online/moves';
import { replay } from '../../src/match/online/replay';
import type { MatchHead, MoveWrite, ResultClaim } from '../../src/net/contract';
import {
  P1, P2, STRANGER, T0, accepted, card, cid, combatState, deepFreeze, local, online, other, patchPlayer, rejected, run,
  turnState, withStack,
} from './fixtures';

// ─── Positions ──────────────────────────────────────────────────────────────

/** A position, from the point of view of `me`. */
interface Spec {
  wp: number;
  /** `me`'s landscapes in battlefield order: 'x' exhausted, 'u' untapped. */
  lands?: string;
  /** `me`'s hand, by card definition, in hand order. */
  hand: string[];
  /** `me`'s Ignite boost. */
  boost?: number;
  oppWp: number;
  /** Cards already on the stack, bottom first; Ignites and Spikes are aimed at their caster's opponent. */
  stack?: Array<['me' | 'opp', string]>;
  /** Whose final-blow window is open (default `me`), and its `both` (default: the other player is below 1). */
  window?: 'me' | 'opp';
  both?: boolean;
}

/** c1nn for P1, c2nn for P2 (the strict parser wants c<n>), clear of the fixture's own cards. */
const id = (uid: string, n: number) => `c${(uid === P1 ? 1 : 2) * 100 + n}`;
const landId = (uid: string, i: number) => id(uid, 60 + i);
const handId = (uid: string, i: number) => id(uid, 40 + i);
const isBlow = (defId: string) => ['ignite', 'spike'].includes(CARD_DEFS[defId]?.spellType ?? '');

/** The position with `me` holding priority on `turn`'s turn (play1), deep-frozen. A Cancel on the stack takes the card under it. */
function position(spec: Spec, me: string, turn: string = me): GameState {
  const opp = other(me);
  const lands = [...(spec.lands ?? '')].map((k, i) => card(landId(me, i), 'landscape', me, { exhausted: k === 'x' }));
  const hand = spec.hand.map((defId, i) => card(handId(me, i), defId, me));
  const onStack = (spec.stack ?? []).map(([who, defId], i) => {
    const caster = who === 'me' ? me : opp;
    return { caster, card: card(id(caster, 80 + i), defId, caster), entryId: id(caster, 90 + i) };
  });
  const limboOf = (uid: string) => onStack.filter(x => x.caster === uid).map(x => x.card);
  let s = turnState(turn, me);
  s = patchPlayer(s, me, { willPower: spec.wp, battlefield: lands, hand, limbo: limboOf(me), igniteBoost: spec.boost ?? 0 });
  s = patchPlayer(s, opp, { willPower: spec.oppWp, limbo: limboOf(opp) });
  const stack: StackEntry[] = onStack.map((x, i) => ({
    id: x.entryId, cardInstanceId: x.card.id, cardDefId: x.card.defId, playerId: x.caster,
    ...(isBlow(x.card.defId) ? { target: 'opponent' } : {}),
    ...(x.card.defId === 'cancel' ? { target: onStack[i - 1]?.entryId } : {}),
  }));
  const striker = spec.window === 'opp' ? opp : me;
  const strikersOpponentWp = striker === me ? spec.oppWp : spec.wp;
  return deepFreeze({
    ...s,
    stack,
    stackHistoryPlays: stack.map(e => ({ defId: e.cardDefId, playerId: e.playerId })),
    ...(stack.length > 0
      ? { stackPassPriority: { stackOrder: Object.fromEntries(stack.map((e, i) => [e.id, i + 1])), passOrder: {} } }
      : {}),
    finalBlow: { uid: striker, both: spec.both ?? strikersOpponentWp < 1 },
  });
}

/** What a plan should be: indexes into `me`'s landscapes and hand. */
interface Want { harvest: number[]; cast: number[]; damage: number }

/** Table rows as [name, row], so test titles print in full (`%s`; `$name` is cut at 40 characters). */
const titled = <T extends { name: string }>(rows: T[]): Array<[string, T]> => rows.map(row => [row.name, row]);

function wanted(spec: Spec, me: string, want: Want | null): FinalBlowPlan | null {
  if (!want) return null;
  const harvest = want.harvest.map(i => landId(me, i));
  const cast = want.cast.map(i => handId(me, i));
  const castDefIds = want.cast.map(i => spec.hand[i]);
  return {
    uid: me,
    target: other(me),
    harvest,
    cast,
    castDefIds,
    cost: castDefIds.reduce((sum, defId) => sum + (CARD_DEFS[defId].cost ?? 0), 0),
    damage: want.damage,
    actions: [
      ...harvest.map((cardId): GameAction => ({ t: 'sacrificeLandscape', cardId })),
      ...cast.map((cardId): GameAction => ({ t: 'playCard', cardId, target: 'opponent' })),
    ],
  };
}

// ─── The window in the state ────────────────────────────────────────────────

describe('the final-blow window in the state', () => {
  /** A fixture state as decodeState gives it back (rng and nextId filled in). */
  function decoded(): GameState {
    const r = decodeState(encodeState(turnState(P1, P2)));
    if (!r.ok) throw new Error(r.reason);
    return r.state;
  }

  it('guard: a state without a window encodes, decodes and hashes as before; null and undefined are no window', () => {
    const s = decoded();
    expect(encodeState(s)).not.toContain('finalBlow');
    for (const none of [undefined, null]) {
      const t = { ...s, finalBlow: none } as unknown as GameState;
      expect(encodeState(t)).toBe(encodeState(s));
      expect(digest(t)).toBe(digest(s));
      expect(validateGameState(t)).toBeNull();
    }
    const back = decodeState(encodeState(s));
    if (!back.ok) throw new Error(back.reason);
    expect(digest(back.state)).toBe(digest(s));
  });

  it.each([[P1, false], [P2, true]] as const)(
    'guard: a window of %s (both %s) survives encode and decode, and is part of the digest', (uid, both) => {
      const s = decoded();
      const w: GameState = { ...s, finalBlow: { uid, both } };
      expect(canonicalJson(w)).toContain(`"finalBlow":{"both":${both},"uid":"${uid}"}`);
      const back = decodeState(encodeState(w));
      if (!back.ok) throw new Error(back.reason);
      expect(back.state.finalBlow).toEqual({ uid, both });
      expect(digest(back.state)).toBe(digest(w));
      expect(digest(w)).not.toBe(digest(s));
    });

  it('validateGameState checks its shape: an object, a player, a boolean', () => {
    const s = decoded();
    expect(validateGameState({ ...s, finalBlow: { uid: P1, both: false } })).toBeNull();
    expect(validateGameState({ ...s, finalBlow: { uid: P2, both: true } })).toBeNull();
    const bad: Array<[unknown, RegExp]> = [
      ['p1', /^finalBlow: not an object/],
      [[P1, true], /^finalBlow: not an object/],
      [{ uid: STRANGER, both: false }, /^finalBlow\.uid: not a player/],
      [{ both: false }, /^finalBlow\.uid: not a player/],
      [{ uid: P1 }, /^finalBlow\.both: not a boolean/],
      [{ uid: P1, both: 'yes' }, /^finalBlow\.both: not a boolean/],
    ];
    for (const [finalBlow, reason] of bad) {
      const t = { ...s, finalBlow } as unknown as GameState;
      expect(validateGameState(t), JSON.stringify(finalBlow)).toMatch(reason);
      const r = decodeState(encodeState(t));
      expect(r.ok, JSON.stringify(finalBlow)).toBe(false);
    }
  });

  it('a deadline may name the finalBlow wait', () => {
    const s = decoded();
    expect(validateGameState({
      ...s, finalBlow: { uid: P2, both: false }, deadline: { actors: [P2], kind: 'finalBlow', at: 1 },
    })).toBeNull();
  });
});

// ─── Test 11: canFinalBlow / finalBlowPlan ──────────────────────────────────

const TABLE: Array<{ name: string; spec: Spec; want: Want | null }> = [
  { name: 'the Spike-first row: 3 WP, Ignite + Spike, opponent at 4 -> the Spike',
    spec: { wp: 3, hand: ['ignite', 'spike'], oppWp: 4 }, want: { harvest: [], cast: [1], damage: 4 } },
  { name: '0 WP, one untapped landscape, an Ignite, opponent at 2 -> harvest it, Ignite',
    spec: { wp: 0, lands: 'u', hand: ['ignite'], oppWp: 2 }, want: { harvest: [0], cast: [0], damage: 2 } },
  { name: 'exhausted landscapes are harvested first, then untapped ones',
    spec: { wp: 0, lands: 'uxux', hand: ['ignite', 'spike'], oppWp: 4 }, want: { harvest: [1, 3, 0], cast: [1], damage: 4 } },
  { name: 'exhausted landscapes only: in battlefield order',
    spec: { wp: 0, lands: 'xxx', hand: ['ignite'], oppWp: 1 }, want: { harvest: [0], cast: [0], damage: 2 } },
  { name: 'negative WP: at -2 an Ignite takes three harvests',
    spec: { wp: -2, lands: 'uuu', hand: ['ignite'], oppWp: 2 }, want: { harvest: [0, 1, 2], cast: [0], damage: 2 } },
  { name: 'negative WP, one landscape short -> none',
    spec: { wp: -2, lands: 'uu', hand: ['ignite'], oppWp: 2 }, want: null },
  { name: 'no landscapes at 0 WP -> none',
    spec: { wp: 0, hand: ['ignite', 'spike'], oppWp: 2 }, want: null },
  { name: 'no castable card: Cancel, Grow, a being and a landscape -> none',
    spec: { wp: 0, lands: 'uuuu', hand: ['cancel', 'grow', 'pondus', 'landscape'], oppWp: 1 }, want: null },
  { name: 'an empty hand -> none',
    spec: { wp: 5, lands: 'uu', hand: [], oppWp: 1 }, want: null },
  { name: 'not enough damage: two Ignites against 5 WP -> none',
    spec: { wp: 0, lands: 'uuuu', hand: ['ignite', 'ignite'], oppWp: 5 }, want: null },
  { name: 'several Ignites: 0 WP, three landscapes, three Ignites, opponent at 6 -> all three',
    spec: { wp: 0, lands: 'uuu', hand: ['ignite', 'ignite', 'ignite'], oppWp: 6 },
    want: { harvest: [0, 1, 2], cast: [0, 1, 2], damage: 6 } },
  { name: 'several cards: a Spike and an Ignite for 6, in hand order',
    spec: { wp: 0, lands: 'uuuu', hand: ['spike', 'grow', 'ignite'], oppWp: 6 },
    want: { harvest: [0, 1, 2, 3], cast: [0, 2], damage: 6 } },
  { name: 'fewer harvests beat fewer cards: at 2 WP two Ignites, not a Spike that needs a harvest',
    spec: { wp: 2, lands: 'u', hand: ['ignite', 'spike', 'ignite'], oppWp: 4 }, want: { harvest: [], cast: [0, 2], damage: 4 } },
  { name: 'fewer cards when the harvests tie: at 5 WP the Spike, not two Ignites',
    spec: { wp: 5, hand: ['ignite', 'ignite', 'spike'], oppWp: 4 }, want: { harvest: [], cast: [2], damage: 4 } },
  { name: 'less WP when harvests and cards tie: at 5 WP against 2, the Ignite',
    spec: { wp: 5, hand: ['spike', 'ignite'], oppWp: 2 }, want: { harvest: [], cast: [1], damage: 2 } },
  { name: 'an opponent already below 1: the cheapest castable blow',
    spec: { wp: 0, lands: 'u', hand: ['spike', 'ignite'], oppWp: 0 }, want: { harvest: [0], cast: [1], damage: 2 } },
  { name: 'an opponent already below 1, nothing payable -> none',
    spec: { wp: 0, hand: ['ignite'], oppWp: 0 }, want: null },
  { name: 'the striker\'s Spike already on the stack counts: opponent at 6, one Ignite more',
    spec: { wp: 0, lands: 'uu', hand: ['ignite'], oppWp: 6, stack: [['me', 'spike']] },
    want: { harvest: [0], cast: [0], damage: 2 } },
  { name: 'a stack that is lethal already: the cheapest card, to be the last on it',
    spec: { wp: 0, lands: 'uuu', hand: ['spike', 'ignite'], oppWp: 4, stack: [['me', 'spike']] },
    want: { harvest: [0], cast: [1], damage: 2 } },
  { name: 'the opponent\'s answer on the stack hits the striker, not the opponent',
    spec: { wp: 0, lands: 'u', hand: ['ignite'], oppWp: 4, stack: [['me', 'ignite'], ['opp', 'ignite']] },
    want: { harvest: [0], cast: [0], damage: 2 } },
  { name: 'Ignite\'s boost comes from the engine: +1 once, so two Ignites make 5',
    spec: { wp: 2, hand: ['ignite', 'ignite'], boost: 1, oppWp: 5 }, want: { harvest: [], cast: [0, 1], damage: 5 } },
  { name: 'Ignite\'s boost does not apply twice: two Ignites against 6 -> none',
    spec: { wp: 2, hand: ['ignite', 'ignite'], boost: 1, oppWp: 6 }, want: null },
  { name: 'Ignite\'s boost: one Ignite for 3',
    spec: { wp: 1, hand: ['ignite'], boost: 1, oppWp: 3 }, want: { harvest: [], cast: [0], damage: 3 } },
  { name: 'a window that opened with both below 1: any castable blow, whatever WP the opponent gained since (E4)',
    spec: { wp: 0, lands: 'u', hand: ['ignite'], oppWp: 5, both: true }, want: { harvest: [0], cast: [0], damage: 2 } },
];

describe.each([P1, P2])('test 11: canFinalBlow and finalBlowPlan, striker %s', (me) => {
  it.each(titled(TABLE))('%s', (_name, { spec, want }) => {
    const s = position(spec, me);
    expect(finalBlowPlan(s, me)).toEqual(wanted(spec, me, want));
    expect(canFinalBlow(s, me)).toBe(want !== null);
  });

  it('the same plan whoever holds priority, in any phase, and before the window opens', () => {
    for (const { spec, want } of TABLE.filter(row => row.spec.both === undefined)) {
      const s = position(spec, me);
      const variants: GameState[] = [
        { ...s, priorityPlayer: other(me) },
        { ...s, currentTurn: other(me) },
        { ...s, phase: 'combat', combatStep: 'blocks' },
        { ...s, finalBlow: undefined },
      ];
      for (const v of variants) expect(finalBlowPlan(deepFreeze(v), me)).toEqual(wanted(spec, me, want));
    }
  });

  it('none in a finished or aborted game, or for a uid that is not a player', () => {
    const s = position(TABLE[1].spec, me);
    expect(finalBlowPlan(s, me)).not.toBeNull();
    expect(finalBlowPlan({ ...s, winner: other(me) }, me)).toBeNull();
    expect(finalBlowPlan({ ...s, aborted: { why: 'desync' } }, me)).toBeNull();
    expect(finalBlowPlan(s, STRANGER)).toBeNull();
    expect(canFinalBlow(s, STRANGER)).toBe(false);
  });
});

// ─── Test 11, played: every plan through the reducer ───────────────────────

/**
 * Dispatches the plan's actions as its striker, then has whoever holds priority pass
 * until the stack has resolved. The window keeps priority with the striker after every
 * cast (zero-WP plan E6), so the pass-back before a cast is only a safeguard.
 */
function playOut(start: GameState, plan: FinalBlowPlan, ctx: ApplyCtx): GameState {
  let s = start;
  const act = (actor: string, action: GameAction) => { s = accepted(run(applyAction, s, actor, action, ctx)); };
  for (const action of plan.actions) {
    if (action.t === 'playCard' && s.priorityPlayer !== plan.uid) act(s.priorityPlayer, { t: 'passPriority' });
    act(plan.uid, action);
  }
  for (let passes = 0; s.stack.length > 0; passes++) {
    if (passes >= 8) throw new Error('the stack did not resolve');
    act(s.priorityPlayer, { t: 'passPriority' });
  }
  return s;
}

describe.each([['local', local], ['online', online]] as const)('test 11 played with the reducer (%s)', (_mode, ctx) => {
  // A window that opened with both below 1 is decided by the last card, not by WP: left out here.
  const lethal = TABLE.filter(row => row.want !== null && row.spec.both === undefined);

  describe.each([P1, P2])('striker %s', (me) => {
    it.each(titled(lethal))('%s: the opponent ends below 1', (_name, { spec }) => {
      for (const turn of [me, other(me)]) {
        const s = position(spec, me, turn);
        const plan = finalBlowPlan(s, me);
        if (!plan) throw new Error('no plan');
        const end = playOut(s, plan, ctx());
        expect(getPlayerState(end, other(me)).willPower, `${turn}'s turn`).toBeLessThan(1);
        expect(getPlayerState(end, me).yard.map(c => c.id)).toEqual(expect.arrayContaining([...plan.harvest, ...plan.cast]));
      }
    });
  });
});

// ─── cheapestBlows: the answer's paying rule (Q2 = B) and the cast limit ────

const ANSWERS: Array<{ name: string; spec: Spec; opts: BlowOptions; want: Want | null }> = [
  { name: 'B: at 0 WP with three landscapes, one harvest and the Ignite (never above 1 WP)',
    spec: { wp: 0, lands: 'uuu', hand: ['spike', 'ignite'], oppWp: 0, stack: [['opp', 'spike']], window: 'opp' },
    opts: { needed: 0, harvestOnlyBelow1: true, maxCasts: 1 }, want: { harvest: [0], cast: [1], damage: 2 } },
  { name: 'B: at 0 WP holding only a Spike -> none (it would take three harvests)',
    spec: { wp: 0, lands: 'uuu', hand: ['spike'], oppWp: 0, stack: [['opp', 'ignite']], window: 'opp' },
    opts: { needed: 0, harvestOnlyBelow1: true, maxCasts: 1 }, want: null },
  { name: 'without B, the same Spike takes three harvests',
    spec: { wp: 0, lands: 'uuu', hand: ['spike'], oppWp: 0, stack: [['opp', 'ignite']], window: 'opp' },
    opts: { needed: 0, maxCasts: 1 }, want: { harvest: [0, 1, 2], cast: [0], damage: 4 } },
  { name: 'B: at 3 WP no harvest, and the Ignite before the Spike',
    spec: { wp: 3, lands: 'u', hand: ['spike', 'ignite'], oppWp: 0, stack: [['opp', 'spike']], window: 'opp' },
    opts: { needed: 0, harvestOnlyBelow1: true, maxCasts: 1 }, want: { harvest: [], cast: [1], damage: 2 } },
  { name: 'B: at 3 WP with only a Spike, the Spike',
    spec: { wp: 3, lands: 'u', hand: ['spike'], oppWp: 0, stack: [['opp', 'spike']], window: 'opp' },
    opts: { needed: 0, harvestOnlyBelow1: true, maxCasts: 1 }, want: { harvest: [], cast: [0], damage: 4 } },
  { name: 'B: at -1 WP, two harvests bring it to 1',
    spec: { wp: -1, lands: 'uuu', hand: ['ignite'], oppWp: 0, stack: [['opp', 'ignite']], window: 'opp' },
    opts: { needed: 0, harvestOnlyBelow1: true, maxCasts: 1 }, want: { harvest: [0, 1], cast: [0], damage: 2 } },
  { name: 'B: at 1 WP no harvest at all, so a Spike is out of reach -> none',
    spec: { wp: 1, lands: 'uu', hand: ['spike'], oppWp: 0, stack: [['opp', 'ignite']], window: 'opp' },
    opts: { needed: 0, harvestOnlyBelow1: true, maxCasts: 1 }, want: null },
  { name: 'maxCasts: three Ignites needed, two allowed -> none',
    spec: { wp: 0, lands: 'uuu', hand: ['ignite', 'ignite', 'ignite'], oppWp: 6 },
    opts: { needed: 6, maxCasts: 2 }, want: null },
  { name: 'maxCasts: three allowed, all three',
    spec: { wp: 0, lands: 'uuu', hand: ['ignite', 'ignite', 'ignite'], oppWp: 6 },
    opts: { needed: 6, maxCasts: 3 }, want: { harvest: [0, 1, 2], cast: [0, 1, 2], damage: 6 } },
  { name: 'maxCasts 0 -> none',
    spec: { wp: 5, hand: ['ignite'], oppWp: 1 }, opts: { needed: 0, maxCasts: 0 }, want: null },
  { name: 'needed is what the new cards add: 4 more on top of a Spike already there',
    spec: { wp: 3, hand: ['ignite', 'spike'], oppWp: 8, stack: [['me', 'spike']] },
    opts: { needed: 4 }, want: { harvest: [], cast: [1], damage: 4 } },
];

describe.each([P1, P2])('cheapestBlows, caster %s', (me) => {
  it.each(titled(ANSWERS))('%s', (_name, { spec, opts, want }) => {
    expect(cheapestBlows(position(spec, me), me, opts)).toEqual(wanted(spec, me, want));
  });

  it('none in a finished game', () => {
    const s = position(ANSWERS[0].spec, me);
    expect(cheapestBlows(s, me, ANSWERS[0].opts)).not.toBeNull();
    expect(cheapestBlows({ ...s, winner: me }, me, ANSWERS[0].opts)).toBeNull();
    expect(cheapestBlows(s, STRANGER, ANSWERS[0].opts)).toBeNull();
  });
});

// ─── stackDamageTo ──────────────────────────────────────────────────────────

describe.each([P1, P2])('stackDamageTo, the engine\'s resolution on a scratch copy (%s)', (me) => {
  const opp = other(me);
  const at = (stack: Spec['stack'], boost = 0, oppWp = 9) => position({ wp: 0, hand: [], boost, oppWp, stack }, me);

  it('each player\'s damage from a mixed stack, and none from an empty one or for a stranger', () => {
    const s = at([['me', 'spike'], ['me', 'ignite'], ['opp', 'ignite']]);
    expect(stackDamageTo(s, opp)).toBe(6);
    expect(stackDamageTo(s, me)).toBe(2);
    expect(stackDamageTo(at([]), opp)).toBe(0);
    expect(stackDamageTo(s, STRANGER)).toBe(0);
  });

  it('the full damage even past 0 WP (the probe keeps WP out of reach of the floor)', () => {
    expect(stackDamageTo(at([['me', 'spike']], 0, 1), opp)).toBe(4);
  });

  it('Ignite\'s boost once: two boosted Ignites make 5', () => {
    expect(stackDamageTo(at([['me', 'ignite'], ['me', 'ignite']], 1), opp)).toBe(5);
  });

  it('a Cancel on the stack counters the card it was aimed at, as the engine resolves it', () => {
    expect(stackDamageTo(at([['me', 'spike'], ['opp', 'cancel']]), opp)).toBe(0);
    expect(stackDamageTo(at([['me', 'spike'], ['opp', 'cancel'], ['me', 'ignite']]), opp)).toBe(2);
  });
});

// ─── The rules: tests 1-10 and 12-19 of the plan (§4.6) ─────────────────────

const MODES = [['local', local], ['online', online]] as const;
const SEATS = [P1, P2] as const;
/** [striker, turn player]: each seat, on its own turn and on the opponent's. */
const CASES: Array<[string, string]> = SEATS.flatMap(uid => [[uid, uid], [uid, other(uid)]] as Array<[string, string]>);

// A window's refusals, word for word (the screen shows them).
const ONLY_A_BLOW = 'you are below 1 WP: only a final blow';
const NO_RESPONSE = 'nobody can respond to a final blow until its striker passes';
const RACE_ONLY = 'answer a final blow only with an Ignite or Spike at its striker, or pass';
const HARVEST_BELOW_1 = 'during a final blow you may harvest only below 1 WP';

const PASS: GameAction = { t: 'passPriority' };
const cast = (cardId: string, target?: string): GameAction =>
  (target === undefined ? { t: 'playCard', cardId } : { t: 'playCard', cardId, target });
const harvest = (cardId: string): GameAction => ({ t: 'sacrificeLandscape', cardId });
/** The top card of the stack, for a Cancel to take. */
const top = (s: GameState): string => s.stack[s.stack.length - 1].id;

/** `actor`'s action and its events; fails the test when it is refused. */
function stepWith(s: GameState, actor: string, action: GameAction, ctx: ApplyCtx): { state: GameState; events: GameEvent[] } {
  const r = run(applyAction, s, actor, action, ctx);
  if (!r.ok) throw new Error(`${actor} ${JSON.stringify(action)} refused: ${r.reason}`);
  return { state: r.state, events: r.events };
}
const step = (s: GameState, actor: string, action: GameAction, ctx: ApplyCtx): GameState =>
  stepWith(s, actor, action, ctx).state;
/** Why `actor`'s action is refused; fails the test when it is accepted. */
const refusal = (s: GameState, actor: string, action: GameAction, ctx: ApplyCtx): string =>
  rejected(run(applyAction, s, actor, action, ctx));

const wp = (s: GameState, uid: string) => getPlayerState(s, uid).willPower;
const lastLog = (s: GameState) => s.log[s.log.length - 1];
const windowLine = (uid: string) => `⚡ ${uid} is at 0 WP and may strike a final blow.`;
const lastCardLine = (uid: string) => `⚡ FINAL BLOW: ${uid} put the last card on the stack and wins!`;
const gameOvers = (events: GameEvent[]) => events.filter(e => e.k === 'gameOver');

/** `striker`'s window on an empty stack: it holds priority and is the only player to act. */
function expectWindow(s: GameState, striker: string, both: boolean): void {
  expect(s.finalBlow).toEqual({ uid: striker, both });
  expect([s.winner, s.stack.length, s.priorityPlayer, toActOf(s)]).toEqual([undefined, 0, striker, striker]);
  expect(getPending(s)).toEqual({ kind: 'finalBlow', actors: [striker] });
}

/**
 * On `turn`'s turn the opponent, at 3 WP, Ignites `striker` (at 2 WP) and both pass:
 * `striker` hits zero. It can strike: three untapped landscapes and two Ignites left in
 * its hand (ign2, ign3), against the caster's 2 WP.
 */
function struck(striker: string, turn: string, ctx: ApplyCtx): GameState {
  const caster = other(striker);
  let s = patchPlayer(patchPlayer(turnState(turn, caster), striker, { willPower: 2 }), caster, { willPower: 3 });
  s = step(s, caster, cast(cid(caster, 'ign1'), 'opponent'), ctx);
  s = step(s, striker, PASS, ctx);
  return step(s, caster, PASS, ctx);
}

/** In its window, `striker` harvests `land` (l1), Ignites the opponent with `ignite` (ign2) and passes: the opponent holds priority. */
function strikeAndPass(
  start: GameState, striker: string, ctx: ApplyCtx, land = cid(striker, 'l1'), ignite = cid(striker, 'ign2'),
): GameState {
  let s = step(start, striker, harvest(land), ctx);
  s = step(s, striker, cast(ignite, 'opponent'), ctx);
  return step(s, striker, PASS, ctx);
}

describe("a window's refusals", () => {
  it('are the texts finalBlow.ts exports', () => {
    expect([FINAL_BLOW_ONLY, FINAL_BLOW_NO_RESPONSE, FINAL_BLOW_RACE_ONLY, FINAL_BLOW_HARVEST_BELOW_1])
      .toEqual([ONLY_A_BLOW, NO_RESPONSE, RACE_ONLY, HARVEST_BELOW_1]);
  });
});

describe.each(MODES)('the zero rule and FINAL BLOW (%s)', (_mode, mk) => {
  it.each(SEATS)('test 1, %s: a zero mid-stack empties the rest into the yards, with no stack ritual and no STACK WAR', (me) => {
    const opp = other(me);
    // Grow then Cancel make Knowledge Draw and five cards a STACK WAR, once the stack has
    // resolved. The opponent's Spike on top brings `me` to 0 first.
    const spec: Spec = {
      wp: 1, lands: 'uuu', hand: ['ignite', 'ignite', 'ignite'], oppWp: 6,
      stack: [['me', 'grow'], ['opp', 'cancel'], ['me', 'insect'], ['opp', 'merfolk'], ['opp', 'spike']],
    };
    const start = deepFreeze({ ...position(spec, me), finalBlow: undefined, stackWarPlayer: opp });
    const s = step(step(start, me, PASS, mk()), opp, PASS, mk());
    expect([wp(s, me), wp(s, opp)]).toEqual([0, 6]);
    expect(getPlayerState(s, me).yard.map(c => c.defId)).toEqual(['insect', 'grow']);
    expect(getPlayerState(s, opp).yard.map(c => c.defId)).toEqual(['spike', 'merfolk', 'cancel']);
    for (const uid of [me, opp]) {
      const [before, after] = [getPlayerState(start, uid), getPlayerState(s, uid)];
      expect(after.limbo, uid).toEqual([]);
      // No being entered play and nobody drew: no Knowledge Draw, no STACK WAR card.
      expect([after.battlefield, after.hand, after.deck], uid).toEqual([before.battlefield, before.hand, before.deck]);
    }
    expect(s.stackWarPlayer).toBeUndefined();
    // The history stays: the last-card rule reads it.
    expect(s.stackHistoryPlays).toEqual(start.stackHistoryPlays);
    expect(s.log.slice(-3)).toEqual([
      'Spike resolved.', `⚡ ${me} hit 0 WP: the stack is emptied (4 cards to the yard).`, windowLine(me),
    ]);
    expectWindow(s, me, false);
  });

  it.each(CASES)("test 2, guard: %s, hit to 0 on %s's turn with no blow to strike, loses at once: life, no window", (striker, turn) => {
    const caster = other(striker);
    let s = patchPlayer(patchPlayer(turnState(turn, caster), striker, { willPower: 2, hand: [] }), caster, { willPower: 3 });
    s = step(s, caster, cast(cid(caster, 'ign1'), 'opponent'), mk());
    s = step(s, striker, PASS, mk());
    const { state, events } = stepWith(s, caster, PASS, mk());
    expect([wp(state, striker), state.winner, state.endReason, state.finalBlow]).toEqual([0, caster, 'life', undefined]);
    expect(lastLog(state)).toBe(`${caster} WINS!`);
    expect(gameOvers(events)).toEqual([{ k: 'gameOver', winner: caster, why: 'life' }]);
    expect(getPending(state)).toBeNull();
  });

  it.each(CASES)("test 3: %s hits zero on %s's turn: its window; nobody else acts, and it may only strike", (striker, turn) => {
    const caster = other(striker);
    const s = struck(striker, turn, mk());
    expectWindow(s, striker, false);
    expect([wp(s, striker), wp(s, caster), lastLog(s)]).toEqual([0, 2, windowLine(striker)]);
    expect(s.deadline).toEqual({ actors: [striker], kind: 'finalBlow', at: T0 + 30_000 });
    const answers: GameAction[] = [
      harvest(cid(caster, 'l1')), { t: 'ritualAdd', cardId: cid(caster, 'l1') }, { t: 'useAncient' },
      cast(cid(caster, 'ign2'), 'opponent'), PASS, { t: 'advancePhase' }, { t: 'endTurn' },
    ];
    for (const action of answers) expect(refusal(s, caster, action, mk()), JSON.stringify(action)).toBe(NO_RESPONSE);
    const nonBlows: GameAction[] = [
      cast(cid(striker, 'can')), cast(cid(striker, 'ins')), cast(cid(striker, 'land')),
      cast(cid(striker, 'ign2'), striker), cast(cid(striker, 'ign2'), cid(caster, 'mer')),
      { t: 'useAncient' }, { t: 'sacrificeAncient' }, { t: 'ritualAdd', cardId: cid(striker, 'l1') },
      { t: 'advancePhase' }, { t: 'endTurn' },
    ];
    for (const action of nonBlows) expect(refusal(s, striker, action, mk()), JSON.stringify(action)).toBe(ONLY_A_BLOW);
  });

  it.each(CASES)("test 4: %s strikes on %s's turn and keeps priority; both pass: the striker wins by finalBlow", (striker, turn) => {
    const caster = other(striker);
    let s = step(struck(striker, turn, mk()), striker, harvest(cid(striker, 'l1')), mk());
    expectWindow(s, striker, false);
    expect(wp(s, striker)).toBe(1);
    s = step(s, striker, cast(cid(striker, 'ign2'), 'opponent'), mk());
    // Nobody responds to a blow: the striker keeps priority (E6).
    expect([wp(s, striker), s.priorityPlayer, getPending(s)]).toEqual([0, striker, { kind: 'stack', actors: [striker] }]);
    s = step(s, striker, PASS, mk());
    expect(getPending(s)).toEqual({ kind: 'stack', actors: [caster] });
    const { state, events } = stepWith(s, caster, PASS, mk());
    expect([wp(state, caster), state.winner, state.endReason, state.finalBlow]).toEqual([0, striker, 'finalBlow', undefined]);
    expect(lastLog(state)).toBe(lastCardLine(striker));
    expect(gameOvers(events)).toEqual([{ k: 'gameOver', winner: striker, why: 'finalBlow' }]);
    expect([toActOf(state), getPending(state), state.deadline]).toEqual(['', null, null]);
  });

  it.each(CASES)("test 5 (Q2): %s strikes on %s's turn; the opponent answers with an Ignite, and its last card wins", (striker, turn) => {
    const caster = other(striker);
    let s = strikeAndPass(struck(striker, turn, mk()), striker, mk());
    s = step(s, caster, cast(cid(caster, 'ign2'), striker), mk());
    // The answer hands priority back to the striker (E6).
    expect(getPending(s)).toEqual({ kind: 'stack', actors: [striker] });
    s = step(s, striker, PASS, mk());
    const end = step(s, caster, PASS, mk());
    expect([wp(end, striker), wp(end, caster), end.winner, end.endReason]).toEqual([0, 0, caster, 'finalBlow']);
    expect(lastLog(end)).toBe(lastCardLine(caster));
  });

  it.each(CASES)("test 6: %s declines on %s's turn, or lets its time run out: the opponent wins by life", (striker, turn) => {
    const caster = other(striker);
    const s = struck(striker, turn, mk());
    const declined = stepWith(s, striker, PASS, mk());
    expect([declined.state.winner, declined.state.endReason, declined.state.finalBlow]).toEqual([caster, 'life', undefined]);
    expect(declined.events).toEqual([
      { k: 'log', lines: [`${caster} WINS!`] },
      { k: 'gameOver', winner: caster, why: 'life' },
    ]);
    expect(refusal(s, caster, { t: 'claimTimeout' }, mk(T0 + 29_999))).toBe('the deadline has not passed');
    const timedOut = stepWith(s, caster, { t: 'claimTimeout' }, mk(T0 + 30_000));
    expect([timedOut.state.winner, timedOut.state.endReason, timedOut.state.finalBlow]).toEqual([caster, 'life', undefined]);
    expect(timedOut.events).toEqual([
      { k: 'log', lines: [`${caster} WINS!`] },
      { k: 'timeout', uid: striker, kind: 'finalBlow' },
      { k: 'gameOver', winner: caster, why: 'life' },
    ]);
  });

  it.each(CASES)("test 7: %s Ignites with its last WP on %s's turn and both are below 1: the other player's window; a decline gives the last card the game", (caster, turn) => {
    const target = other(caster);
    let s = patchPlayer(patchPlayer(turnState(turn, caster), caster, { willPower: 1 }), target, { willPower: 2 });
    s = step(s, caster, cast(cid(caster, 'ign1'), 'opponent'), mk());
    s = step(step(s, target, PASS, mk()), caster, PASS, mk());
    expect([wp(s, caster), wp(s, target)]).toEqual([0, 0]);
    expectWindow(s, target, true);
    const end = step(s, target, PASS, mk());
    expect([end.winner, end.endReason, lastLog(end)]).toEqual([caster, 'finalBlow', lastCardLine(caster)]);
  });

  it.each(CASES)("test 8 (Q1): %s pays its last WP on %s's turn; the opponent's ritual add-and-remove and Misty Isle decide nothing, the resolved stack does", (payer, turn) => {
    const opp = other(payer);
    let s = patchPlayer(turnState(turn, payer), payer, { willPower: 1 });
    s = step(s, payer, cast(cid(payer, 'ign1'), 'opponent'), mk());
    expect([wp(s, payer), s.priorityPlayer]).toEqual([0, opp]);
    s = step(s, opp, { t: 'ritualAdd', cardId: cid(opp, 'l1') }, mk());
    s = step(s, opp, { t: 'ritualRemove', cardId: cid(opp, 'l1') }, mk());
    s = step(s, opp, { t: 'useAncient' }, mk());
    expect([s.winner, s.finalBlow, s.stack.length, wp(s, payer)]).toEqual([undefined, undefined, 1, 0]);
    // Once the stack has resolved, the payer is below 1 on an empty stack: it hits zero,
    // with no lethal blow (two Ignites against 23 WP).
    s = step(step(s, opp, PASS, mk()), payer, PASS, mk());
    expect([wp(s, opp), s.winner, s.endReason, lastLog(s)]).toEqual([23, opp, 'life', `${opp} WINS!`]);
  });

  it.each(CASES)("test 8 (Q1, E9): %s parks a landscape, pays its last WP on %s's turn and takes the landscape back: nothing is decided", (payer, turn) => {
    const opp = other(payer);
    let s = patchPlayer(turnState(turn, payer), payer, { willPower: 1 });
    s = step(s, payer, { t: 'ritualAdd', cardId: cid(payer, 'l1') }, mk());
    s = step(s, payer, cast(cid(payer, 'ign1'), 'opponent'), mk());
    s = step(s, opp, PASS, mk());
    s = step(s, payer, { t: 'ritualRemove', cardId: cid(payer, 'l1') }, mk());
    expect([s.winner, s.finalBlow, s.stack.length, wp(s, payer), s.priorityPlayer]).toEqual([undefined, undefined, 1, 0, payer]);
  });

  it.each(SEATS)("test 9: %s's Merfolk brings the defender to zero: its window survives the end of combat", (attacker) => {
    const defender = other(attacker);
    let s = patchPlayer(patchPlayer(combatState(attacker, 'pre-damage'), attacker, { willPower: 1 }), defender, { willPower: 2 });
    s = step(step(s, attacker, PASS, mk()), defender, PASS, mk());
    expect(getPending(s)).toEqual({ kind: 'damageChoice', actors: [attacker] });
    s = step(s, attacker, { t: 'chooseDamageMode', mode: 'additive' }, mk());
    expect(wp(s, defender)).toBe(0);
    expectWindow(s, defender, false);
    expect([s.phase, s.combatStep, s.pendingDamageChoice, lastLog(s)]).toEqual(['play2', 'none', undefined, windowLine(defender)]);
    s = strikeAndPass(s, defender, mk());
    const end = step(s, attacker, PASS, mk());
    expect([wp(end, attacker), end.winner, end.endReason]).toEqual([0, defender, 'finalBlow']);
  });

  it.each(SEATS)("test 12: %s studies an Ignite that puts both players at zero: the other player's window", (caster) => {
    const opp = other(caster);
    let s = patchPlayer(turnState(caster), caster, { willPower: 2, yard: [card(id(caster, 70), 'ignite', caster)] });
    s = patchPlayer(s, opp, { willPower: 2 });
    s = step(s, caster, { t: 'study', yardSpellId: id(caster, 70), sacrificeIds: [cid(caster, 'mer')], target: 'opponent' }, mk());
    expect([wp(s, caster), wp(s, opp)]).toEqual([0, 0]);
    expectWindow(s, opp, true);
    const end = step(s, opp, PASS, mk());
    expect([end.winner, end.endReason, lastLog(end)]).toEqual([caster, 'finalBlow', `⚡ FINAL BLOW: ${caster} wins!`]);
  });

  it.each(SEATS)('test 15: a window opened while %s, attacking, owes the damage choice: the decline and its timeout default are accepted', (attacker) => {
    const defender = other(attacker);
    let s = patchPlayer(patchPlayer(combatState(attacker, 'pre-damage'), attacker, { willPower: 2 }), defender, { willPower: 2 });
    s = step(step(s, attacker, PASS, mk()), defender, PASS, mk());
    expect([s.pendingDamageChoice, getPending(s)]).toEqual([true, { kind: 'damageChoice', actors: [attacker] }]);
    s = step(s, attacker, cast(cid(attacker, 'ign1'), 'opponent'), mk());
    s = step(step(s, defender, PASS, mk()), attacker, PASS, mk());
    expectWindow(s, defender, false);
    expect(s.pendingDamageChoice).toBeUndefined();
    const declined = step(s, defender, PASS, mk());
    expect([declined.winner, declined.endReason]).toEqual([attacker, 'life']);
    const { state, events } = stepWith(s, attacker, { t: 'claimTimeout' }, mk(T0 + 30_000));
    expect([state.winner, state.endReason]).toEqual([attacker, 'life']);
    expect(events.filter(e => e.k === 'timeout')).toEqual([{ k: 'timeout', uid: defender, kind: 'finalBlow' }]);
  });

  it.each(SEATS)("test 16: a window opened at pre-damage (%s attacking): the striker's pass on the empty stack declines; no combat damage", (attacker) => {
    const defender = other(attacker);
    let s = patchPlayer(patchPlayer(combatState(attacker, 'pre-damage'), attacker, { willPower: 2 }), defender, { willPower: 2 });
    s = step(s, attacker, cast(cid(attacker, 'ign1'), 'opponent'), mk());
    s = step(step(s, defender, PASS, mk()), attacker, PASS, mk());
    expectWindow(s, defender, false);
    expect([s.phase, s.combatStep]).toEqual(['combat', 'pre-damage']);
    const end = step(s, defender, PASS, mk());
    expect([end.winner, end.endReason, end.phase, end.combatStep, lastLog(end)])
      .toEqual([attacker, 'life', 'combat', 'pre-damage', `${attacker} WINS!`]);
    expect(end.log).not.toContain('Combat resolved.');
  });

  it.each(SEATS)("test 16: a window opened at blocks (%s attacking, and striking): its pass declines; it does not end the blocks step", (attacker) => {
    const defender = other(attacker);
    let s = patchPlayer(patchPlayer(combatState(attacker, 'blocks', defender), attacker, { willPower: 2 }), defender, { willPower: 2 });
    s = step(s, defender, cast(cid(defender, 'ign1'), 'opponent'), mk());
    s = step(step(s, attacker, PASS, mk()), defender, PASS, mk());
    expectWindow(s, attacker, false);
    expect([s.phase, s.combatStep]).toEqual(['combat', 'blocks']);
    const end = step(s, attacker, PASS, mk());
    expect([end.winner, end.endReason, end.phase, end.combatStep, lastLog(end)])
      .toEqual([defender, 'life', 'combat', 'blocks', `${defender} WINS!`]);
  });

  it.each(SEATS)("test 17: %s's Spike and the Double Cancel Spike's +2 bring the opponent to zero: no STACK WAR draw, the striker holds priority, the history stays", (me) => {
    const opp = other(me);
    // `me` keeps 1 WP: a player below 1 on the emptied stack would hit zero before any
    // stack ritual. So nobody is below 1 after the last entry, and only the ritual's +2
    // brings the opponent to zero (6 - 4 - 2).
    const spec: Spec = {
      wp: 1, hand: [], oppWp: 6,
      stack: [['me', 'insect'], ['opp', 'merfolk'], ['opp', 'cancel'], ['me', 'cancel'], ['me', 'spike']],
    };
    const start = deepFreeze({ ...position(spec, me, opp), finalBlow: undefined, stackWarPlayer: me });
    const s = step(step(start, me, PASS, mk()), opp, PASS, mk());
    expect([wp(s, me), wp(s, opp)]).toEqual([1, 0]);
    expect(s.log.slice(-2)).toEqual(['⚡ DOUBLE CANCEL SPIKE: Spike deals +2 bonus damage!', windowLine(opp)]);
    expectWindow(s, opp, false);
    expect(s.stackWarPlayer).toBeUndefined();
    for (const uid of [me, opp]) {
      const [before, after] = [getPlayerState(start, uid), getPlayerState(s, uid)];
      expect([after.hand, after.deck], uid).toEqual([before.hand, before.deck]);
    }
    expect(s.stackHistoryPlays).toEqual(start.stackHistoryPlays);
    // A decline: `me`, at 1 WP, wins by life.
    const declined = step(s, opp, PASS, mk());
    expect([declined.winner, declined.endReason, lastLog(declined)]).toEqual([me, 'life', `${me} WINS!`]);
    // A blow: the striker's Ignite takes `me` below 1 and is the last card on the stack.
    const end = step(strikeAndPass(s, opp, mk()), me, PASS, mk());
    expect([wp(end, me), end.winner, end.endReason, lastLog(end)]).toEqual([0, opp, 'finalBlow', lastCardLine(opp)]);
  });

  // A player who paid its last WP hits zero when the last entry leaves the stack empty,
  // before any stack ritual (Q1 = A, E3; review of 584d49ab). The rituals the history
  // would complete never fire: the Double Cancel Spike's +2, Knowledge Draw's cards.
  it.each(CASES)("test 17: %s pays its last 3 WP for a Spike over two Cancels on %s's turn: it hits zero on the emptied stack, before the Double Cancel Spike's +2; with no blow the opponent wins by life", (payer, turn) => {
    const opp = other(payer);
    // The payer's Ignite, the opponent's Cancel on it, the payer's on that one, then the Spike.
    let s = patchPlayer(turnState(turn, payer), payer, {
      willPower: 7, battlefield: [],
      hand: [card(id(payer, 49), 'ignite', payer), card(id(payer, 50), 'cancel', payer), card(id(payer, 51), 'spike', payer)],
    });
    s = patchPlayer(s, opp, { willPower: 11, battlefield: [], hand: [card(id(opp, 50), 'cancel', opp)] });
    s = step(s, payer, cast(id(payer, 49), 'opponent'), mk());
    s = step(s, opp, cast(id(opp, 50), top(s)), mk());
    s = step(s, payer, cast(id(payer, 50), top(s)), mk());
    s = step(s, opp, PASS, mk());
    s = step(s, payer, cast(id(payer, 51), 'opponent'), mk());
    expect([wp(s, payer), wp(s, opp), s.stack.length]).toEqual([0, 8, 4]);
    const { state, events } = stepWith(step(s, opp, PASS, mk()), payer, PASS, mk());
    expect([state.winner, state.endReason, state.finalBlow, wp(state, opp)]).toEqual([opp, 'life', undefined, 2]);
    expect(state.log.slice(-4)).toEqual(['Cancel countered Cancel.', 'Cancel resolved.', 'Ignite resolved.', `${opp} WINS!`]);
    expect(state.log).not.toContain('⚡ DOUBLE CANCEL SPIKE: Spike deals +2 bonus damage!');
    expect(gameOvers(events)).toEqual([{ k: 'gameOver', winner: opp, why: 'life' }]);
  });

  /** `payer` at 3 WP with one landscape and Grow (plus `alsoInHand`); an Ignite and a landscape on top of its deck. The opponent at 5 WP holds a Cancel. */
  const growPaidThenCancelled = (payer: string, turn: string, alsoInHand: string[]): GameState => {
    const opp = other(payer);
    let s = patchPlayer(turnState(turn, payer), payer, {
      willPower: 3,
      battlefield: [card(id(payer, 60), 'landscape', payer)],
      hand: [card(id(payer, 50), 'grow', payer), ...alsoInHand.map((defId, i) => card(id(payer, 51 + i), defId, payer))],
      deck: [card(id(payer, 70), 'ignite', payer), card(id(payer, 71), 'landscape', payer)],
    });
    s = patchPlayer(s, opp, { willPower: 5, battlefield: [], hand: [card(id(opp, 50), 'cancel', opp)] });
    s = step(s, payer, cast(id(payer, 50)), mk());
    s = step(s, opp, cast(id(opp, 50), top(s)), mk());
    expect([wp(s, payer), wp(s, opp), s.stack.length]).toEqual([0, 2, 2]);
    return s;
  };

  it.each(CASES)("test 17: %s pays its last 3 WP for a Grow the opponent Cancels on %s's turn: it hits zero before Knowledge Draw would draw it an Ignite; with no blow the opponent wins by life", (payer, turn) => {
    const opp = other(payer);
    const s = growPaidThenCancelled(payer, turn, []);
    const { state, events } = stepWith(step(s, payer, PASS, mk()), opp, PASS, mk());
    expect([state.winner, state.endReason, state.finalBlow]).toEqual([opp, 'life', undefined]);
    expect(state.log.slice(-3)).toEqual(['Cancel countered Grow.', 'Cancel resolved.', `${opp} WINS!`]);
    for (const uid of [payer, opp]) {
      expect([getPlayerState(state, uid).hand, getPlayerState(state, uid).deck], uid)
        .toEqual([getPlayerState(s, uid).hand, getPlayerState(s, uid).deck]);
    }
    expect(gameOvers(events)).toEqual([{ k: 'gameOver', winner: opp, why: 'life' }]);
  });

  it.each(CASES)("test 17: %s pays its last 3 WP for a Grow the opponent Cancels on %s's turn, holding an Ignite: its window opens on the emptied stack, and Knowledge Draw never fires", (payer, turn) => {
    const opp = other(payer);
    const s = step(step(growPaidThenCancelled(payer, turn, ['ignite']), payer, PASS, mk()), opp, PASS, mk());
    expectWindow(s, payer, false);
    expect(s.log.slice(-3)).toEqual(['Cancel countered Grow.', 'Cancel resolved.', windowLine(payer)]);
    expect([getPlayerState(s, payer).hand.map(c => c.defId), getPlayerState(s, payer).deck.length]).toEqual([['ignite'], 2]);
    const end = step(strikeAndPass(s, payer, mk(), id(payer, 60), id(payer, 51)), opp, PASS, mk());
    expect([wp(end, opp), end.winner, end.endReason, lastLog(end)]).toEqual([0, payer, 'finalBlow', lastCardLine(payer)]);
  });

  it.each(SEATS)("test 18: %s's window opened with both below 1: an opponent back at 5 WP still loses to the last card", (me) => {
    const opp = other(me);
    for (const both of [true, false]) {
      let s = position({ wp: 0, lands: 'u', hand: ['ignite'], oppWp: 5, both }, me);
      s = step(s, me, harvest(landId(me, 0)), mk());
      s = step(s, me, cast(handId(me, 0), 'opponent'), mk());
      const end = step(step(s, me, PASS, mk()), opp, PASS, mk());
      expect(wp(end, opp), `both ${both}`).toBe(3);
      expect([end.winner, end.endReason, lastLog(end)], `both ${both}`)
        .toEqual(both ? [me, 'finalBlow', lastCardLine(me)] : [opp, 'life', `${opp} WINS!`]);
    }
  });

  it.each(CASES)("test 19 (Q2 = B): holding priority in %s's window on %s's turn, the opponent may only race", (striker, turn) => {
    const caster = other(striker);
    const s = strikeAndPass(struck(striker, turn, mk()), striker, mk());
    expect([wp(s, caster), getPending(s)]).toEqual([2, { kind: 'stack', actors: [caster] }]);
    const refused: Array<[GameAction, string]> = [
      [cast(cid(caster, 'can')), RACE_ONLY],
      [{ t: 'useAncient' }, RACE_ONLY],
      [cast(cid(caster, 'land')), RACE_ONLY],
      [cast(cid(caster, 'ins')), RACE_ONLY],
      [cast(cid(caster, 'ign2'), cid(striker, 'mer')), RACE_ONLY],
      [{ t: 'ritualAdd', cardId: cid(caster, 'l1') }, RACE_ONLY],
      [{ t: 'advancePhase' }, RACE_ONLY],
      [harvest(cid(caster, 'l1')), HARVEST_BELOW_1],
    ];
    for (const [action, reason] of refused) expect(refusal(s, caster, action, mk()), JSON.stringify(action)).toBe(reason);
    expect(refusal(s, striker, PASS, mk())).toBe('you do not hold priority');
    expect(getPending(step(s, caster, cast(cid(caster, 'ign2'), striker), mk()))).toEqual({ kind: 'stack', actors: [striker] });
  });

  it.each(CASES)("test 19 (Q2 = B): in %s's window opened with both below 1 on %s's turn, the opponent harvests from 0, once, and races", (striker, turn) => {
    const caster = other(striker);
    let s = patchPlayer(patchPlayer(turnState(turn, caster), caster, { willPower: 1 }), striker, { willPower: 2 });
    s = step(s, caster, cast(cid(caster, 'ign1'), 'opponent'), mk());
    s = step(step(s, striker, PASS, mk()), caster, PASS, mk());
    expectWindow(s, striker, true);
    s = strikeAndPass(s, striker, mk());
    s = step(s, caster, harvest(cid(caster, 'l1')), mk());
    expect(wp(s, caster)).toBe(1);
    expect(refusal(s, caster, harvest(cid(caster, 'l2')), mk())).toBe(HARVEST_BELOW_1);
    s = step(s, caster, cast(cid(caster, 'ign2'), 'opponent'), mk());
    const end = step(step(s, striker, PASS, mk()), caster, PASS, mk());
    expect([wp(end, striker), wp(end, caster), end.winner, end.endReason, lastLog(end)])
      .toEqual([0, 0, caster, 'finalBlow', lastCardLine(caster)]);
  });
});

describe('test 10 (local): advancing the phase over a stack that brings a player to zero', () => {
  it.each(CASES)("%s hits zero when %s, the turn player, advances from play1 or from the end step: the phase and the turn stay", (striker, turn) => {
    const caster = other(striker);
    for (const phase of ['play1', 'end'] as const) {
      let s = patchPlayer(patchPlayer(turnState(turn, caster, { phase }), striker, { willPower: 2 }), caster, { willPower: 3 });
      s = step(s, caster, cast(cid(caster, 'ign1'), 'opponent'), local());
      const advanced = step(s, turn, { t: 'advancePhase' }, local());
      expectWindow(advanced, striker, false);
      expect([advanced.phase, advanced.currentTurn, advanced.turnNumber], phase).toEqual([phase, turn, s.turnNumber]);
    }
  });
});

describe('test 13 (online): a match log through a window', () => {
  it.each(CASES)("%s's window on %s's turn: a replay gives every digest, toAct follows the window, only the deciding move claims", (striker, turn) => {
    const caster = other(striker);
    const start = deepFreeze(patchPlayer(patchPlayer(turnState(turn, caster), striker, { willPower: 2 }), caster, { willPower: 3 }));
    const moves: Array<[string, GameAction]> = [
      [caster, cast(cid(caster, 'ign1'), 'opponent')],
      [striker, PASS],
      [caster, PASS],
      [striker, harvest(cid(striker, 'l1'))],
      [striker, cast(cid(striker, 'ign2'), 'opponent')],
      [striker, PASS],
      [caster, PASS],
    ];
    let s = start;
    const writes: MoveWrite[] = [];
    moves.forEach(([by, action], i) => {
      const r = prepareMove(s, by, action, { mid: 'MzeroWpFinalBlowLog1', seq: i + 1, now: T0 + i + 1 });
      if (!r.ok) throw new Error(`move ${i + 1}: ${r.reason}`);
      writes.push(r.write);
      s = r.next;
    });
    expect(writes.map(w => w.toAct)).toEqual([striker, caster, striker, striker, striker, caster, '']);
    expect(writes.map(w => w.claim)).toEqual([...Array(6).fill(undefined), { w: striker, why: 'game' }]);

    const log = writes.map((w, i): [number, unknown] => [w.seq, { n: w.seq, by: w.by, t: w.t, a: w.a, at: T0 + i + 1, h: w.h }]);
    const tip = writes[writes.length - 1];
    const head: MatchHead = { seq: tip.seq, by: tip.by, at: T0 + tip.seq, toAct: tip.toAct, h: tip.h, na: 0, nb: 0, ws: T0 };
    const claim: ResultClaim = { w: striker, why: 'game', by: tip.by, at: T0 + tip.seq, seq: tip.seq, h: tip.h };
    const replayed = replay(start, log, { startAt: T0, head, claim });
    expect(replayed.finding).toBeNull();
    expect([replayed.ok, replayed.seq]).toEqual([true, moves.length]);
    expect(replayed.digests).toEqual([stateDigest(start), ...writes.map(w => w.h)]);
    expect(replayed.state).toEqual(s);
    expect([s.winner, s.endReason]).toEqual([striker, 'finalBlow']);
    expect(replay(start, log, { startAt: T0, head, claim: { ...claim, w: caster } }).finding?.why).toBe('claim');
  });
});

describe('R4 (online): the AFK forfeit leaves a window to decide the game', () => {
  it.each(CASES)("%s, timed out twice, hits zero on %s's turn through its third timeout: no AFK forfeit; its window decides", (striker, turn) => {
    const caster = other(striker);
    // The caster's Ignite is on the stack and the caster has passed; the striker holds priority and idles.
    let s = patchPlayer(patchPlayer(turnState(turn, caster), striker, { willPower: 2 }), caster, { willPower: 3 });
    s = withStack(s, caster, striker);
    s = { ...s, timeouts: { [striker]: 2 }, stackPassedOnce: true, stackPassPriority: { ...s.stackPassPriority!, passOrder: { [caster]: 1 } } };
    s = deepFreeze({ ...s, deadline: computeDeadline(s, { now: T0, online: true }) });
    const opened = stepWith(s, caster, { t: 'claimTimeout' }, online(T0 + 30_000));
    expect(opened.state.timeouts?.[striker]).toBe(3);
    expectWindow(opened.state, striker, false);
    expect(opened.events.filter(e => e.k !== 'log')).toEqual([{ k: 'timeout', uid: striker, kind: 'stack' }]);
    const ended = stepWith(opened.state, caster, { t: 'claimTimeout' }, online(T0 + 60_000));
    expect([ended.state.winner, ended.state.endReason]).toEqual([caster, 'life']);
    expect(gameOvers(ended.events)).toEqual([{ k: 'gameOver', winner: caster, why: 'life' }]);
  });
});

// Timeouts inside a window, and a timeout default that opens one (review of 584d49ab).
// Inside a window the stack waits are ordinary 'stack' waits: the waiting player's claim
// passes for the idle one, and the pass that resolves the window's stack decides it. A
// damage choice's default can open a window, which the AFK forfeit leaves alone (R4).
describe('timeouts in and into a window (online)', () => {
  it.each(CASES)("%s's window on %s's turn: the striker idles over its blow, then the opponent over the striker's pass; each claim passes for the idle player, and the last one decides the window", (striker, turn) => {
    const caster = other(striker);
    let s = step(struck(striker, turn, online()), striker, harvest(cid(striker, 'l1')), online());
    s = step(s, striker, cast(cid(striker, 'ign2'), 'opponent'), online());
    expect([getPending(s), s.deadline?.kind]).toEqual([{ kind: 'stack', actors: [striker] }, 'stack']);
    const due = s.deadline!.at;
    expect(refusal(s, caster, { t: 'claimTimeout' }, online(due - 1))).toBe('the deadline has not passed');
    const passed = stepWith(s, caster, { t: 'claimTimeout' }, online(due));
    s = passed.state;
    expect([getPending(s), s.timeouts?.[striker], s.winner]).toEqual([{ kind: 'stack', actors: [caster] }, 1, undefined]);
    expect(passed.events.filter(e => e.k === 'timeout')).toEqual([{ k: 'timeout', uid: striker, kind: 'stack' }]);
    const r = prepareMove(s, striker, { t: 'claimTimeout' }, { mid: 'MzeroWpStackTimeout1', seq: s.seq + 1, now: s.deadline!.at });
    if (!r.ok) throw new Error(r.reason);
    expect([wp(r.next, caster), r.next.winner, r.next.endReason, r.next.finalBlow]).toEqual([0, striker, 'finalBlow', undefined]);
    expect([r.write.toAct, r.write.claim]).toEqual(['', { w: striker, why: 'game' }]);
  });

  it.each(SEATS)("%s, attacking with two timeouts, idles at the damage choice: the defender's claim deals the damage, which opens the defender's window and forfeits nothing; the defender's own claim declines", (attacker) => {
    const defender = other(attacker);
    let s = patchPlayer(patchPlayer(combatState(attacker, 'pre-damage'), attacker, { willPower: 3 }), defender, { willPower: 2 });
    s = step(step(s, attacker, PASS, online()), defender, PASS, online());
    expect(getPending(s)).toEqual({ kind: 'damageChoice', actors: [attacker] });
    s = deepFreeze({ ...s, timeouts: { [attacker]: 2 } });
    const opened = stepWith(s, defender, { t: 'claimTimeout' }, online(s.deadline!.at));
    expect(opened.state.timeouts?.[attacker]).toBe(3);
    expectWindow(opened.state, defender, false);
    expect([wp(opened.state, defender), opened.state.phase, opened.state.combatStep, opened.state.pendingDamageChoice])
      .toEqual([0, 'play2', 'none', undefined]);
    expect(opened.events.filter(e => e.k === 'timeout' || e.k === 'gameOver'))
      .toEqual([{ k: 'timeout', uid: attacker, kind: 'damageChoice' }]);
    const end = stepWith(opened.state, defender, { t: 'claimTimeout' }, online(T0));
    expect([end.state.winner, end.state.endReason]).toEqual([attacker, 'life']);
    expect(gameOvers(end.events)).toEqual([{ k: 'gameOver', winner: attacker, why: 'life' }]);
  });
});

describe('test 14 (online): a window ends with either player\'s abandon claim or concession', () => {
  it.each(CASES)("%s's window on %s's turn", (striker, turn) => {
    const caster = other(striker);
    const s = struck(striker, turn, online());
    const endings: Array<[string, GameAction, string, string]> = [
      [striker, { t: 'claimAbandon' }, striker, 'abandon'],
      [caster, { t: 'claimAbandon' }, caster, 'abandon'],
      [striker, { t: 'concede' }, caster, 'concede'],
      [caster, { t: 'concede' }, striker, 'concede'],
    ];
    for (const [actor, action, winner, why] of endings) {
      const { state, events } = stepWith(s, actor, action, online());
      expect([state.winner, state.endReason, state.finalBlow, toActOf(state)], `${actor} ${action.t}`)
        .toEqual([winner, why, undefined, '']);
      expect(gameOvers(events)).toEqual([{ k: 'gameOver', winner, why }]);
      const r = prepareMove(s, actor, action, { mid: 'MzeroWpFinalBlowEnd1', seq: s.seq + 1, now: T0 });
      if (!r.ok) throw new Error(r.reason);
      expect([r.write.toAct, r.write.claim]).toEqual(['', { w: winner, why }]);
    }
  });
});

// ─── Zeros the tests above did not reach (review of 9edd67d5) ───────────────
//
// Damage dealt off the stack while cards are still on it: Smoldering Volcano, and local
// combat damage over a live stack. There only the step's report of whom it hit (E1) makes
// the zero count at once (Q1 = A), so the stack is emptied before anything on it resolves.
// Then Evolve, judged at once (Settled 1); a Study that drops only one player; Settled 7,
// a last-WP Ignite under the opponent's last-WP Grow; and E2's dropping of a held ritual
// target.

const nineLandscapes = (uid: string) => Array.from({ length: 9 }, (_, i) => card(id(uid, 60 + i), 'landscape', uid));
const landsOf = (s: GameState, uid: string) =>
  getPlayerState(s, uid).battlefield.filter(c => c.defId === 'landscape').length;
const yardOf = (s: GameState, uid: string) => getPlayerState(s, uid).yard.map(c => c.id);
const emptiedLine = (who: string, n: number) =>
  `⚡ ${who} hit 0 WP: the stack is emptied (${n} card${n === 1 ? '' : 's'} to the yard).`;
const volcano = (uid: string) => card(cid(uid, 'anc'), 'smoldering_volcano', uid);
const AT_OPPONENT = 'opponent';

describe.each(MODES)('E1: a zero dealt off the stack while cards are on it (%s)', (_mode, mk) => {
  it.each(SEATS)("%s pays its last 3 WP for the Grow that would land its tenth landscape; the opponent's Smoldering Volcano hits it to zero: the Grow goes to the yard unresolved, and with no blow the opponent wins by life", (me) => {
    const opp = other(me);
    const grow = id(me, 50);
    let s = patchPlayer(turnState(me), me, { willPower: 3, battlefield: nineLandscapes(me), hand: [card(grow, 'grow', me)] });
    s = patchPlayer(s, opp, { ancient: volcano(opp) });
    s = step(s, me, cast(grow), mk());
    expect([wp(s, me), s.priorityPlayer, s.stack.length]).toEqual([0, opp, 1]);
    const { state, events } = stepWith(s, opp, { t: 'useAncient', target: AT_OPPONENT }, mk());
    expect([state.winner, state.endReason, state.finalBlow, state.stack]).toEqual([opp, 'life', undefined, []]);
    expect([landsOf(state, me), getPlayerState(state, me).limbo, yardOf(state, me)]).toEqual([9, [], [grow]]);
    expect(state.log.slice(-3)).toEqual([`${opp} used Ancient: Smoldering Volcano.`, emptiedLine(me, 1), `${opp} WINS!`]);
    expect(gameOvers(events)).toEqual([{ k: 'gameOver', winner: opp, why: 'life' }]);
  });

  it.each(SEATS)("%s answers the opponent's Ignite with Smoldering Volcano and hits it to zero: the Ignite goes to the yard unresolved, and the opponent's window opens", (me) => {
    const opp = other(me);
    let s = patchPlayer(turnState(opp), me, { willPower: 4, ancient: volcano(me) });
    s = patchPlayer(s, opp, { willPower: 4 });
    s = step(s, opp, cast(cid(opp, 'ign1'), AT_OPPONENT), mk());
    expect([wp(s, opp), s.priorityPlayer, s.stack.length]).toEqual([3, me, 1]);
    s = step(s, me, { t: 'useAncient', target: AT_OPPONENT }, mk());
    expect([wp(s, me), wp(s, opp)]).toEqual([4, 0]);
    expectWindow(s, opp, false);
    expect([getPlayerState(s, opp).limbo, yardOf(s, opp)]).toEqual([[], [cid(opp, 'ign1')]]);
    expect(s.log.slice(-2)).toEqual([emptiedLine(opp, 1), windowLine(opp)]);
    const end = step(s, opp, PASS, mk());
    expect([end.winner, end.endReason, lastLog(end)]).toEqual([me, 'life', `${me} WINS!`]);
  });
});

describe('E1 (local): combat damage dealt while cards are on the stack', () => {
  it.each(SEATS)('%s attacks; the defender pays its last 3 WP for a Grow at blocks, the blocks step ends over it, and combat damage hits the defender to zero: the Grow goes to the yard unresolved, and with no blow the attacker wins by life', (attacker) => {
    const defender = other(attacker);
    const grow = id(defender, 50);
    let s = patchPlayer(combatState(attacker, 'blocks', defender), defender, {
      willPower: 3, battlefield: nineLandscapes(defender), hand: [card(grow, 'grow', defender)],
    });
    s = step(s, defender, cast(grow), local());
    s = step(s, attacker, { t: 'finishBlocks' }, local());
    s = step(s, attacker, { t: 'advancePhase' }, local());
    expect([wp(s, defender), s.stack.length, s.pendingDamageChoice]).toEqual([0, 1, true]);
    const { state, events } = stepWith(s, attacker, { t: 'chooseDamageMode', mode: 'additive' }, local());
    expect([state.winner, state.endReason, state.finalBlow, state.stack]).toEqual([attacker, 'life', undefined, []]);
    expect([landsOf(state, defender), getPlayerState(state, defender).limbo, yardOf(state, defender)]).toEqual([9, [], [grow]]);
    expect(state.log.slice(-3)).toEqual(['Combat resolved.', emptiedLine(defender, 1), `${attacker} WINS!`]);
    expect(gameOvers(events)).toEqual([{ k: 'gameOver', winner: attacker, why: 'life' }]);
  });

  it.each(SEATS)("%s attacks; the defender Ignites it at pre-damage, the attacker advances over the Ignite, and combat damage hits the defender to zero: the Ignite goes to the yard unresolved, and the defender's window opens in play2", (attacker) => {
    const defender = other(attacker);
    let s = patchPlayer(patchPlayer(combatState(attacker, 'pre-damage', defender), attacker, { willPower: 4 }), defender, { willPower: 2 });
    s = step(s, defender, cast(cid(defender, 'ign1'), AT_OPPONENT), local());
    s = step(s, attacker, { t: 'advancePhase' }, local());
    expect([wp(s, defender), s.stack.length, s.pendingDamageChoice]).toEqual([1, 1, true]);
    s = step(s, attacker, { t: 'chooseDamageMode', mode: 'additive' }, local());
    expect([wp(s, attacker), wp(s, defender)]).toEqual([4, 0]);
    expectWindow(s, defender, false);
    expect([s.phase, s.combatStep, s.pendingDamageChoice]).toEqual(['play2', 'none', undefined]);
    expect([getPlayerState(s, defender).limbo, yardOf(s, defender)]).toEqual([[], [cid(defender, 'ign1')]]);
    expect(s.log.slice(-3)).toEqual(['Combat resolved.', emptiedLine(defender, 1), windowLine(defender)]);
  });
});

// Combat damage over a live stack is reached online too (review of fe9901a6): the
// attacker holds priority during its own damage choice (A3), may cast, and once the
// defender has passed may choose the damage with its card still on the stack.
describe.each(MODES)('E1 (%s): combat damage over a live stack, reached through the damage choice', (_mode, mk) => {
  it.each(SEATS)("%s attacks at 1 WP, pays its last WP for an Ignite at the defender during the damage choice, then deals the damage: both are below 1; the defender's window opens with both, and its decline gives the attacker the game by the last card", (attacker) => {
    const defender = other(attacker);
    let s = patchPlayer(patchPlayer(combatState(attacker, 'pre-damage'), attacker, { willPower: 1 }), defender, { willPower: 2 });
    s = step(step(s, attacker, PASS, mk()), defender, PASS, mk());
    expect(getPending(s)).toEqual({ kind: 'damageChoice', actors: [attacker] });
    s = step(s, attacker, cast(cid(attacker, 'ign1'), AT_OPPONENT), mk());
    s = step(s, defender, PASS, mk());
    expect([wp(s, attacker), wp(s, defender), s.priorityPlayer, s.stack.length, s.pendingDamageChoice])
      .toEqual([0, 2, attacker, 1, true]);
    s = step(s, attacker, { t: 'chooseDamageMode', mode: 'additive' }, mk());
    // Both below 1, the defender hit: FINAL BLOW. The attacker put the last card on the
    // stack, so the window is the defender's, with both.
    expect([wp(s, attacker), wp(s, defender)]).toEqual([0, 0]);
    expectWindow(s, defender, true);
    expect([s.phase, s.combatStep, s.pendingDamageChoice]).toEqual(['play2', 'none', undefined]);
    expect([getPlayerState(s, attacker).limbo, yardOf(s, attacker)]).toEqual([[], [cid(attacker, 'ign1')]]);
    expect(s.log.slice(-2)).toEqual([emptiedLine('Both players', 1), windowLine(defender)]);
    const { state, events } = stepWith(s, defender, PASS, mk());
    expect([state.winner, state.endReason, state.finalBlow, lastLog(state)])
      .toEqual([attacker, 'finalBlow', undefined, lastCardLine(attacker)]);
    expect(gameOvers(events)).toEqual([{ k: 'gameOver', winner: attacker, why: 'finalBlow' }]);
  });
});

describe.each(MODES)('Settled 1: Evolve is judged at once (%s)', (_mode, mk) => {
  const evolveL1 = (uid: string): GameAction => ({ t: 'evolve', wp: 2, landscapeId: cid(uid, 'l1') });

  it.each(SEATS)('%s evolves a landscape with its last 2 WP and can still strike: its window opens at once, and a decline gives the opponent the game by life', (me) => {
    const opp = other(me);
    let s = patchPlayer(patchPlayer(turnState(me), me, { willPower: 2 }), opp, { willPower: 4 });
    s = step(s, me, evolveL1(me), mk());
    expect([wp(s, me), wp(s, opp), landsOf(s, me)]).toEqual([0, 4, 2]);
    expectWindow(s, me, false);
    expect(lastLog(s)).toBe(windowLine(me));
    const end = step(s, me, PASS, mk());
    expect([end.winner, end.endReason, lastLog(end)]).toEqual([opp, 'life', `${opp} WINS!`]);
  });

  it.each(SEATS)('guard: %s evolves a landscape with its last 2 WP and holds no blow: it loses at once by life, with no window', (me) => {
    const opp = other(me);
    const s = patchPlayer(turnState(me), me, { willPower: 2, hand: [] });
    const { state, events } = stepWith(s, me, evolveL1(me), mk());
    expect([wp(state, me), state.winner, state.endReason, state.finalBlow, lastLog(state)])
      .toEqual([0, opp, 'life', undefined, `${opp} WINS!`]);
    expect(gameOvers(events)).toEqual([{ k: 'gameOver', winner: opp, why: 'life' }]);
  });
});

describe.each(MODES)('a Study that drops only one player below 1 (%s)', (_mode, mk) => {
  const studyIgnite = (uid: string): GameAction =>
    ({ t: 'study', yardSpellId: id(uid, 70), sacrificeIds: [cid(uid, 'mer')], target: AT_OPPONENT });
  const studying = (me: string, myWp: number, oppWp: number) =>
    patchPlayer(patchPlayer(turnState(me), me, { willPower: myWp, yard: [card(id(me, 70), 'ignite', me)] }), other(me), { willPower: oppWp });

  it.each(SEATS)("%s studies an Ignite with its last 2 WP and leaves the opponent at 4: the student's own window", (me) => {
    const opp = other(me);
    const s = step(studying(me, 2, 6), me, studyIgnite(me), mk());
    expect([wp(s, me), wp(s, opp)]).toEqual([0, 4]);
    expectWindow(s, me, false);
    const end = step(s, me, PASS, mk());
    expect([end.winner, end.endReason]).toEqual([opp, 'life']);
  });

  it.each(SEATS)("%s studies an Ignite that hits the opponent to zero and keeps 4 WP: the opponent's window", (me) => {
    const opp = other(me);
    const s = step(studying(me, 6, 2), me, studyIgnite(me), mk());
    expect([wp(s, me), wp(s, opp)]).toEqual([4, 0]);
    expectWindow(s, opp, false);
    const end = step(s, opp, PASS, mk());
    expect([end.winner, end.endReason]).toEqual([me, 'life']);
  });
});

describe.each(MODES)('Settled 7 (%s): both below 1, the window goes to the player who did not put the last card', (_mode, mk) => {
  it.each(CASES)("%s's last-WP Ignite under the opponent's last-WP Grow, on %s's turn: the Grow resolves, then the Ignite hits the opponent to zero; the window is the Ignite caster's, and a decline gives the Grow's player the game", (me, turn) => {
    const opp = other(me);
    const grow = id(opp, 50);
    let s = patchPlayer(turnState(turn, me), me, { willPower: 1 });
    s = patchPlayer(s, opp, { willPower: 3, hand: [card(grow, 'grow', opp), ...getPlayerState(s, opp).hand] });
    s = step(s, me, cast(cid(me, 'ign1'), AT_OPPONENT), mk());
    s = step(s, opp, cast(grow), mk());
    expect([wp(s, me), wp(s, opp), s.stack.length]).toEqual([0, 0, 2]);
    s = step(step(s, me, PASS, mk()), opp, PASS, mk());
    expect(s.log.slice(-3)).toEqual(['Grow resolved.', 'Ignite resolved.', windowLine(me)]);
    expectWindow(s, me, true);
    const end = step(s, me, PASS, mk());
    expect([end.winner, end.endReason, lastLog(end)]).toEqual([opp, 'finalBlow', lastCardLine(opp)]);
  });
});

describe.each(MODES)('E2 (%s): a zero drops a held ritual target', (_mode, mk) => {
  const wasps = (uid: string) => [card(id(uid, 55), 'wasp', uid), card(id(uid, 56), 'wasp', uid)];
  /** `holder` puts its two Wasps in the ritual zone: Flock Control fires and waits for its target. */
  const flockControl = (s: GameState, holder: string): GameState => {
    const t = step(step(s, holder, { t: 'ritualAdd', cardId: id(holder, 55) }, mk()), holder, { t: 'ritualAdd', cardId: id(holder, 56) }, mk());
    expect(t.pendingRitualTarget).toEqual({ ritualName: 'Flock Control', uid: holder });
    return t;
  };

  it.each(CASES)("%s is hit to zero on %s's turn while one player's Flock Control waits for its target: the window opens with no ritual target pending", (striker, turn) => {
    const caster = other(striker);
    for (const holder of [striker, caster]) {
      let s = patchPlayer(turnState(turn, caster), striker, { willPower: 2 });
      s = patchPlayer(s, caster, { willPower: 3 });
      s = patchPlayer(s, holder, { battlefield: [...getPlayerState(s, holder).battlefield, ...wasps(holder)] });
      if (holder === caster) s = flockControl(s, caster);
      s = step(s, caster, cast(cid(caster, 'ign1'), AT_OPPONENT), mk());
      if (holder === striker) s = flockControl(s, striker);
      s = step(step(s, striker, PASS, mk()), caster, PASS, mk());
      expectWindow(s, striker, false);
      expect(s.pendingRitualTarget, `${holder}'s ritual target`).toBeUndefined();
    }
  });
});
