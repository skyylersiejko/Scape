// Zero WP and FINAL BLOW (the owner's rules for 0 WP, Thu 3 Dec 2026): the API the
// rest of the work builds on.
//
// - The window's state field, `finalBlow: { uid, both }`: validated, encoded and hashed
//   like every other field. A state without it is unchanged.
// - Test 11 of the plan (§4.6): the canFinalBlow / finalBlowPlan table, in both seats.
//   A final blow is an Ignite or a Spike from the hand aimed at the opponent, paid with
//   the striker's WP plus harvested landscapes (+1 WP each); it is lethal when it brings
//   the opponent below 1 WP (Q3 = A). Every plan is then played through the reducer,
//   locally and online, and must leave the opponent below 1.
// - cheapestBlows, the planner beneath it (the answer's paying rule of Q2 = B, a cast
//   limit), and stackDamageTo, the stack's damage by the engine's own resolution.
import { describe, expect, it } from 'vitest';
import type { GameState, StackEntry } from '../../src/types';
import type { ApplyCtx, GameAction } from '../../src/game/actions/types';
import { CARD_DEFS } from '../../src/game/constants';
import { canonicalJson, decodeState, encodeState, validateGameState } from '../../src/game/codec';
import { digest } from '../../src/game/digest';
import { getPlayerState } from '../../src/game/engine';
import {
  canFinalBlow, cheapestBlows, finalBlowPlan, stackDamageTo, type BlowOptions, type FinalBlowPlan,
} from '../../src/game/finalBlow';
import { applyAction } from '../../src/game/reducer';
import { P1, P2, STRANGER, accepted, card, deepFreeze, local, online, other, patchPlayer, run, turnState } from './fixtures';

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

/** The position with `me` holding priority on `turn`'s turn (play1), deep-frozen. */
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
  const stack: StackEntry[] = onStack.map(x => ({
    id: x.entryId, cardInstanceId: x.card.id, cardDefId: x.card.defId, playerId: x.caster,
    ...(isBlow(x.card.defId) ? { target: 'opponent' } : {}),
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
 * until the stack has resolved. Until the window keeps priority with the striker
 * (zero-WP plan E6), a cast hands priority to the opponent, who passes it back first.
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

  it('a Cancel on the stack counters the card under it, as the engine resolves it', () => {
    expect(stackDamageTo(at([['me', 'spike'], ['opp', 'cancel']]), opp)).toBe(0);
    expect(stackDamageTo(at([['me', 'spike'], ['opp', 'cancel'], ['me', 'ignite']]), opp)).toBe(2);
  });
});
