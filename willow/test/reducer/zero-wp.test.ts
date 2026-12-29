// Zero WP and FINAL BLOW (the owner's rules for 0 WP, Thu 3 Dec 2026).
//
// The API the rest of the work builds on:
// - The window's state field, `finalBlow: { uid, both }`: hashed like every other field. A
//   state without it is unchanged.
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
//
// Since 27 Dec 2026 the cards of the stack resolve one at a time, each once both players have
// passed. So a player can hit zero with cards left on the stack, and both may act between two
// cards. In an open window two passes still resolve the whole stack.
import { describe, expect, it } from 'vitest';
import type { GameState, StackEntry } from '../../src/types';
import type { ApplyCtx, GameAction } from '../../src/game/actions/types';
import type { GameEvent } from '../../src/game/events';
import { ADDED } from '../../src/game/clock';
import { CARD_DEFS } from '../../src/game/constants';
import { canonicalJson, digest } from '../../src/game/digest';
import { getPlayerState } from '../../src/game/engine';
import {
  FINAL_BLOW_HARVEST_BELOW_1, FINAL_BLOW_NO_RESPONSE, FINAL_BLOW_ONLY, FINAL_BLOW_RACE_ONLY,
  canFinalBlow, cheapestBlows, finalBlowPlan, stackDamageTo, type BlowOptions, type FinalBlowPlan,
} from '../../src/game/finalBlow';
import { getPending } from '../../src/game/pending';
import { applyAction } from '../../src/game/reducer';
import { prepareMove, stateDigest, toActOf } from '../../src/match/online/moves';
import { replay } from '../../src/match/online/replay';
import type { MoveWrite, ResultClaim } from '../../src/net/contract';
import { headOfLog, seatOf } from '../lib/log';
import { playsOf, resolveAll, resolveTop } from '../lib/stack';
import {
  P1, P2, STRANGER, T0, accepted, card, cid, combatState, deepFreeze, local, online, other, patchPlayer, rejected, run,
  turnState, waiting, withStack,
} from './fixtures';

// ─── Positions ──────────────────────────────────────────────────────────────

/** A position, from the point of view of `me`. */
interface Spec {
  wp: number;
  /** `me`'s landscapes in battlefield order: 'x' exhausted, 'u' untapped. */
  lands?: string;
  /** `me`'s hand, by card definition, in hand order. */
  hand: string[];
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
  const lands = [...(spec.lands ?? '')].map((k, i) => card(landId(me, i), 'landscape', { exhausted: k === 'x' }));
  const hand = spec.hand.map((defId, i) => card(handId(me, i), defId));
  const onStack = (spec.stack ?? []).map(([who, defId], i) => {
    const caster = who === 'me' ? me : opp;
    return { caster, card: card(id(caster, 80 + i), defId), entryId: id(caster, 90 + i) };
  });
  const limboOf = (uid: string) => onStack.filter(x => x.caster === uid).map(x => x.card);
  let s = turnState(turn, me);
  s = patchPlayer(s, me, { willPower: spec.wp, battlefield: lands, hand, limbo: limboOf(me) });
  s = patchPlayer(s, opp, { willPower: spec.oppWp, limbo: limboOf(opp) });
  const stack: StackEntry[] = onStack.map((x, i) => ({
    id: x.entryId, cardInstanceId: x.card.id, cardDefId: x.card.defId, playerId: x.caster, paid: 0,
    ...(isBlow(x.card.defId) ? { target: 'opponent' } : {}),
    ...(x.card.defId === 'cancel' ? { target: onStack[i - 1]?.entryId } : {}),
  }));
  const striker = spec.window === 'opp' ? opp : me;
  const strikersOpponentWp = striker === me ? spec.oppWp : spec.wp;
  return deepFreeze({
    ...s,
    stack,
    stackHistoryPlays: playsOf(stack),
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
  const s = turnState(P1, P2);

  it('guard: null and undefined are no window: a state with one hashes like a state without the field', () => {
    expect(canonicalJson(s)).not.toContain('finalBlow');
    for (const none of [undefined, null]) expect(digest({ ...s, finalBlow: none } as unknown as GameState)).toBe(digest(s));
  });

  it.each([[P1, false], [P2, true]] as const)('guard: a window of %s (both %s) is part of the digest', (uid, both) => {
    const w: GameState = { ...s, finalBlow: { uid, both } };
    expect(canonicalJson(w)).toContain(`"finalBlow":{"both":${both},"uid":"${uid}"}`);
    expect(digest(w)).not.toBe(digest(s));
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
  { name: 'an Ignite counts for every other one: two deal 3 each, against 6 WP',
    spec: { wp: 2, hand: ['ignite', 'ignite'], oppWp: 6 }, want: { harvest: [], cast: [0, 1], damage: 6 } },
  { name: 'not enough damage: two Ignites against 7 WP -> none',
    spec: { wp: 0, lands: 'uuuu', hand: ['ignite', 'ignite'], oppWp: 7 }, want: null },
  { name: 'several Ignites: 0 WP, three landscapes, three Ignites, opponent at 12 -> all three, for 4 each',
    spec: { wp: 0, lands: 'uuu', hand: ['ignite', 'ignite', 'ignite'], oppWp: 12 },
    want: { harvest: [0, 1, 2], cast: [0, 1, 2], damage: 12 } },
  { name: 'several cards: a Spike and an Ignite for 6, in hand order',
    spec: { wp: 0, lands: 'uuuu', hand: ['spike', 'grow', 'ignite'], oppWp: 6 },
    want: { harvest: [0, 1, 2, 3], cast: [0, 2], damage: 6 } },
  { name: 'fewer harvests beat fewer cards: at 2 WP two Ignites, not a Spike that needs a harvest',
    spec: { wp: 2, lands: 'u', hand: ['ignite', 'spike', 'ignite'], oppWp: 4 }, want: { harvest: [], cast: [0, 2], damage: 6 } },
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
  { name: 'the opponent\'s answer on the stack hits the striker, and counts for the striker\'s Ignites: from 3 to twice 4',
    spec: { wp: 0, lands: 'u', hand: ['ignite'], oppWp: 8, stack: [['me', 'ignite'], ['opp', 'ignite']] },
    want: { harvest: [0], cast: [0], damage: 5 } },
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
 * until the stack has resolved: twice, for the stack of a window resolves in full. The
 * window keeps priority with the striker after every cast (zero-WP plan E6), so the
 * pass-back before a cast is only a safeguard.
 */
function playOut(start: GameState, plan: FinalBlowPlan, ctx: ApplyCtx): GameState {
  let s = start;
  const act = (actor: string, action: GameAction) => { s = accepted(run(applyAction, s, actor, action, ctx)); };
  for (const action of plan.actions) {
    if (action.t === 'playCard' && s.priorityPlayer !== plan.uid) act(s.priorityPlayer, { t: 'passPriority' });
    act(plan.uid, action);
  }
  for (let passes = 0; s.stack.length > 0; passes++) {
    if (passes >= 2) throw new Error('the stack did not resolve');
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
    opts: { needed: 0, harvestOnlyBelow1: true, maxCasts: 1 }, want: { harvest: [0, 1], cast: [0], damage: 3 } },
  { name: 'B: at 1 WP no harvest at all, so a Spike is out of reach -> none',
    spec: { wp: 1, lands: 'uu', hand: ['spike'], oppWp: 0, stack: [['opp', 'ignite']], window: 'opp' },
    opts: { needed: 0, harvestOnlyBelow1: true, maxCasts: 1 }, want: null },
  { name: 'maxCasts: three Ignites needed, two allowed -> none',
    spec: { wp: 0, lands: 'uuu', hand: ['ignite', 'ignite', 'ignite'], oppWp: 7 },
    opts: { needed: 7, maxCasts: 2 }, want: null },
  { name: 'maxCasts: three allowed, all three',
    spec: { wp: 0, lands: 'uuu', hand: ['ignite', 'ignite', 'ignite'], oppWp: 7 },
    opts: { needed: 7, maxCasts: 3 }, want: { harvest: [0, 1, 2], cast: [0, 1, 2], damage: 12 } },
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
  const at = (stack: Spec['stack'], oppWp = 9) => position({ wp: 0, hand: [], oppWp, stack }, me);

  it('each player\'s damage from a mixed stack, and none from an empty one or for a stranger', () => {
    const s = at([['me', 'spike'], ['me', 'ignite'], ['opp', 'ignite']]);
    expect(stackDamageTo(s, opp)).toBe(4 + 3);
    expect(stackDamageTo(s, me)).toBe(3);
    expect(stackDamageTo(at([]), opp)).toBe(0);
    expect(stackDamageTo(s, STRANGER)).toBe(0);
  });

  it('the full damage even past 0 WP (the probe keeps WP out of reach of the floor)', () => {
    expect(stackDamageTo(at([['me', 'spike']], 1), opp)).toBe(4);
  });

  it('each Ignite deals 1 more for every other one: two make 6, three 12', () => {
    expect(stackDamageTo(at([['me', 'ignite'], ['me', 'ignite']]), opp)).toBe(6);
    expect(stackDamageTo(at([['me', 'ignite'], ['me', 'ignite'], ['me', 'ignite']]), opp)).toBe(12);
  });

  it('a Cancel on the stack counters the card it was aimed at, as the engine resolves it', () => {
    expect(stackDamageTo(at([['me', 'spike'], ['opp', 'cancel']]), opp)).toBe(0);
    expect(stackDamageTo(at([['me', 'spike'], ['opp', 'cancel'], ['me', 'ignite']]), opp)).toBe(2);
    // The Ignite that it counters adds nothing to the other one.
    expect(stackDamageTo(at([['me', 'ignite'], ['opp', 'cancel'], ['me', 'ignite']]), opp)).toBe(2);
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

/** The game waits from T0 on; online with both players' clocks new. */
const begun = (s: GameState, ctx: ApplyCtx): GameState => (ctx.online ? waiting(s) : s);

/**
 * On `turn`'s turn the opponent, at `casterWp` WP, Ignites `striker` (at 2 WP) and both
 * pass: `striker` hits zero. It can strike: three untapped landscapes and three Ignites in
 * its hand, against the caster's 2 WP.
 */
function struck(striker: string, turn: string, ctx: ApplyCtx, casterWp = 3): GameState {
  const caster = other(striker);
  let s = patchPlayer(patchPlayer(turnState(turn, caster), striker, { willPower: 2 }), caster, { willPower: casterWp });
  s = step(begun(s, ctx), caster, cast(cid(caster, 'ign1'), 'opponent'), ctx);
  s = step(s, caster, PASS, ctx);
  return step(s, striker, PASS, ctx);
}

/** When a window that opened at T0 runs out: against Willow after 30 s; online after 2 s and the 61 s of the turn player, or the 45 s of the other one. */
const windowEnd = (ctx: ApplyCtx, striker: string, turn: string): number => T0 + (!ctx.online ? 30_000 : (striker === turn ? 63_000 : 47_000) + ADDED.blow * 1_000);

/** In its window, `striker` harvests `land` (l1), Ignites the opponent with `ignite` (ign2) and passes: the opponent holds priority. */
function strikeAndPass(
  start: GameState, striker: string, ctx: ApplyCtx, land = cid(striker, 'l1'), ignite = cid(striker, 'ign2'),
): GameState {
  let s = step(start, striker, harvest(land), ctx);
  s = step(s, striker, cast(ignite, 'opponent'), ctx);
  return step(s, striker, PASS, ctx);
}

/** `attacker`'s Merfolk attacks, and the defender blocks nothing: the attacker owes the damage choice. */
function unblocked(attacker: string, attackerWp: number, defenderWp: number, ctx: ApplyCtx): GameState {
  const defender = other(attacker);
  let s = combatState(attacker, 'blocks', defender);
  s = patchPlayer(patchPlayer(s, attacker, { willPower: attackerWp }), defender, { willPower: defenderWp });
  s = step(begun(s, ctx), defender, { t: 'finishBlocks' }, ctx);
  expect([s.pendingDamageChoice, getPending(s)]).toEqual([true, { kind: 'damageChoice', actors: [attacker] }]);
  return s;
}

/** Then the attacker has chosen. That deals nothing yet: both may act before the damage, the attacker first. */
function beforeDamage(attacker: string, attackerWp: number, defenderWp: number, ctx: ApplyCtx): GameState {
  const s = step(unblocked(attacker, attackerWp, defenderWp, ctx), attacker, { t: 'chooseDamageMode', mode: 'additive' }, ctx);
  expect([wp(s, other(attacker)), s.combatStep, getPending(s)])
    .toEqual([defenderWp, 'pre-damage', { kind: 'predamage', actors: [attacker] }]);
  return s;
}

/**
 * `uid`, whose turn it is, forms an Ignite Surge with a second Merfolk and aims it: 3 damage for 1 WP. The
 * ritual zone needs no priority, so this hits also where nobody can cast a card.
 */
function ritualIgnite(start: GameState, uid: string, target: string, ctx: ApplyCtx): GameState {
  const merfolk = card(id(uid, 52), 'merfolk');
  const moves: GameAction[] = [
    ...[cid(uid, 'l1'), cid(uid, 'l2'), cid(uid, 'ign1'), merfolk.id].map((cardId): GameAction => ({ t: 'ritualAdd', cardId })),
    { t: 'ritualForm' }, { t: 'resolveRitualTarget', target },
  ];
  const s = patchPlayer(start, uid, { battlefield: [...getPlayerState(start, uid).battlefield, merfolk] });
  return moves.reduce((at, action) => step(at, uid, action, ctx), s);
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
    // Grow then Cancel make Knowledge Draw and five cards a STACK WAR, once the stack is
    // empty. The opponent's Spike on top brings `me` to 0 first.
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

  it.each(CASES)("test 1: the first of two Ignites leaves %s at 3 WP on %s's turn, and both may act before the second: it brings the zero, or a landscape harvested in between keeps it off", (me, turn) => {
    const opp = other(me);
    const spec: Spec = {
      wp: 6, lands: 'uuu', hand: ['ignite', 'ignite', 'ignite'], oppWp: 6,
      stack: [['me', 'grow'], ['opp', 'spike'], ['opp', 'ignite'], ['opp', 'ignite']],
    };
    const start = deepFreeze({ ...position(spec, me, turn), priorityPlayer: turn, finalBlow: undefined });
    const between = resolveTop(start, mk()).state;
    expect([wp(between, me), between.stack.length, between.winner, between.finalBlow]).toEqual([3, 3, undefined, undefined]);
    expect(getPending(between)).toEqual({ kind: 'stack', actors: [turn] });
    const passedOnce = step(between, turn, PASS, mk());
    expect(getPending(passedOnce)).toEqual({ kind: 'stack', actors: [other(turn)] });

    // The Ignite that has resolved still counts for the second one: 3 damage again.
    const s = step(passedOnce, other(turn), PASS, mk());
    expect([wp(s, me), wp(s, opp)]).toEqual([0, 6]);
    expectWindow(s, me, false);
    expect([getPlayerState(s, me).yard.map(c => c.defId), getPlayerState(s, opp).yard.map(c => c.defId)])
      .toEqual([['grow'], ['ignite', 'ignite', 'spike']]);
    expect(s.log.slice(-3)).toEqual([
      'Ignite resolved.', `⚡ ${me} hit 0 WP: the stack is emptied (2 cards to the yard).`, windowLine(me),
    ]);

    const saved = resolveTop(step(turn === me ? between : passedOnce, me, harvest(landId(me, 0)), mk()), mk()).state;
    expect([wp(saved, me), saved.stack.length, saved.winner, saved.finalBlow]).toEqual([1, 2, undefined, undefined]);
    expect(getPending(saved)).toEqual({ kind: 'stack', actors: [turn] });
  });

  it.each(CASES)("test 2, guard: %s, hit to 0 on %s's turn with no blow to strike, loses at once: life, no window", (striker, turn) => {
    const caster = other(striker);
    let s = patchPlayer(patchPlayer(turnState(turn, caster), striker, { willPower: 2, hand: [] }), caster, { willPower: 3 });
    s = step(s, caster, cast(cid(caster, 'ign1'), 'opponent'), mk());
    s = step(s, caster, PASS, mk());
    const { state, events } = stepWith(s, striker, PASS, mk());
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
    expect(s.deadline).toEqual({
      actors: [striker], kind: 'finalBlow', at: windowEnd(mk(), striker, turn), ...(mk().online && { since: T0, from: T0 + 2_000 }),
    });
    const answers: GameAction[] = [
      harvest(cid(caster, 'l1')), { t: 'ritualAdd', cardId: cid(caster, 'l1') }, { t: 'useAncient' },
      cast(cid(caster, 'ign2'), 'opponent'), PASS, { t: 'advancePhase' }, { t: 'endTurn' },
    ];
    for (const action of answers) expect(refusal(s, caster, action, mk()), JSON.stringify(action)).toBe(NO_RESPONSE);
    const nonBlows: GameAction[] = [
      cast(cid(striker, 'can')), cast(cid(striker, 'ins')), cast(cid(striker, 'land')),
      cast(cid(striker, 'ign2'), striker), cast(cid(striker, 'ign2'), cid(caster, 'mer')),
      { t: 'useAncient' }, { t: 'exileCancel', cardId: cid(striker, 'can') }, { t: 'ritualAdd', cardId: cid(striker, 'l1') },
      { t: 'discardThree', cardIds: [cid(striker, 'can'), cid(striker, 'ins'), cid(striker, 'land')] },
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
    const end = windowEnd(mk(), striker, turn);
    expect(refusal(s, caster, { t: 'claimTimeout' }, mk(end - 1))).toBe('the deadline has not passed');
    const timedOut = stepWith(s, caster, { t: 'claimTimeout' }, mk(end));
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
    s = step(step(s, caster, PASS, mk()), target, PASS, mk());
    expect([wp(s, caster), wp(s, target)]).toEqual([0, 0]);
    expectWindow(s, target, true);
    const end = step(s, target, PASS, mk());
    expect([end.winner, end.endReason, lastLog(end)]).toEqual([caster, 'finalBlow', lastCardLine(caster)]);
  });

  it.each(CASES)("test 8 (Q1): %s pays its last WP on %s's turn; the opponent's ritual add-and-remove and Misty Isle decide nothing, the resolved stack does", (payer, turn) => {
    const opp = other(payer);
    let s = patchPlayer(turnState(turn, payer), payer, { willPower: 1 });
    s = step(s, payer, cast(cid(payer, 'ign1'), 'opponent'), mk());
    expect([wp(s, payer), s.priorityPlayer]).toEqual([0, payer]);
    s = step(s, payer, PASS, mk());
    expect(s.priorityPlayer).toBe(opp);
    s = step(s, opp, { t: 'ritualAdd', cardId: cid(opp, 'l1') }, mk());
    s = step(s, opp, { t: 'ritualRemove', cardId: cid(opp, 'l1') }, mk());
    s = step(s, opp, { t: 'useAncient' }, mk());
    expect([s.winner, s.finalBlow, s.stack.length, wp(s, payer)]).toEqual([undefined, undefined, 1, 0]);
    // Misty Isle began a new round of passes, and keeps the Ignite from hitting. Once the stack has
    // resolved, the payer is below 1 on an empty stack: it hits zero, with no lethal blow.
    s = step(step(s, opp, PASS, mk()), payer, PASS, mk());
    expect([wp(s, opp), s.winner, s.endReason, lastLog(s)]).toEqual([25, opp, 'life', `${opp} WINS!`]);
  });

  it.each(CASES)("test 8 (Q1, E9): %s parks a landscape, pays its last WP on %s's turn and takes the landscape back: nothing is decided", (payer, turn) => {
    let s = patchPlayer(turnState(turn, payer), payer, { willPower: 1 });
    s = step(s, payer, { t: 'ritualAdd', cardId: cid(payer, 'l1') }, mk());
    s = step(s, payer, cast(cid(payer, 'ign1'), 'opponent'), mk());
    s = step(s, payer, { t: 'ritualRemove', cardId: cid(payer, 'l1') }, mk());
    expect([s.winner, s.finalBlow, s.stack.length, wp(s, payer), s.priorityPlayer]).toEqual([undefined, undefined, 1, 0, payer]);
  });

  it.each(CASES)("test 8 (Q1): %s pays its last WP for the second of two Ignites on %s's turn: with one of them left nothing is decided, and it hits zero when the stack is empty, unless it has harvested in between", (payer, turn) => {
    const opp = other(payer);
    let s = patchPlayer(turnState(turn, payer), payer, { willPower: 2 });
    s = step(s, payer, cast(cid(payer, 'ign1'), 'opponent'), mk());
    s = step(s, payer, cast(cid(payer, 'ign2'), 'opponent'), mk());
    expect([wp(s, payer), s.stack.length, s.priorityPlayer]).toEqual([0, 2, payer]);
    s = resolveTop(s, mk()).state;
    expect([wp(s, payer), wp(s, opp), s.stack.length, s.winner, s.finalBlow, s.priorityPlayer])
      .toEqual([0, 25 - 3, 1, undefined, undefined, turn]);

    const lost = resolveTop(s, mk()).state;
    expect([wp(lost, payer), wp(lost, opp), lost.winner, lost.endReason]).toEqual([0, 25 - 3 - 3, opp, 'life']);

    if (turn === opp) s = step(s, opp, PASS, mk());
    const saved = resolveTop(step(s, payer, harvest(cid(payer, 'l1')), mk()), mk()).state;
    expect([wp(saved, payer), wp(saved, opp), saved.stack.length, saved.winner, saved.finalBlow, saved.priorityPlayer])
      .toEqual([1, 25 - 3 - 3, 0, undefined, undefined, turn]);
  });

  it.each(SEATS)("test 9: %s's Merfolk brings the defender to zero once both have passed: its window keeps priority in the step after the damage", (attacker) => {
    const defender = other(attacker);
    let s = step(beforeDamage(attacker, 1, 2, mk()), attacker, PASS, mk());
    expect([wp(s, defender), getPending(s)]).toEqual([2, { kind: 'predamage', actors: [defender] }]);
    s = step(s, defender, PASS, mk());
    expect(wp(s, defender)).toBe(0);
    expectWindow(s, defender, false);
    expect([s.phase, s.combatStep, s.pendingDamageChoice, s.damageMode]).toEqual(['combat', 'after', undefined, undefined]);
    expect(s.log.slice(-2)).toEqual(['Combat resolved.', windowLine(defender)]);
    s = strikeAndPass(s, defender, mk());
    const end = step(s, attacker, PASS, mk());
    expect([wp(end, attacker), end.winner, end.endReason]).toEqual([0, defender, 'finalBlow']);
  });

  it.each(SEATS)("test 12: over the opponent's last-WP Ignite %s studies one with its last 2 WP: both are at zero at once, and the window is the other player's", (caster) => {
    const opp = other(caster);
    let s = patchPlayer(turnState(opp), caster, { willPower: 2, yard: [card(id(caster, 70), 'ignite')] });
    s = step(patchPlayer(s, opp, { willPower: 1 }), opp, cast(cid(opp, 'ign1'), 'opponent'), mk());
    s = step(s, opp, PASS, mk());
    s = step(s, caster, { t: 'study', yardSpellId: id(caster, 70), sacrificeIds: [cid(caster, 'l1')], target: 'opponent' }, mk());
    expect([wp(s, caster), wp(s, opp)]).toEqual([0, 0]);
    expectWindow(s, opp, true);
    const end = step(s, opp, PASS, mk());
    expect([end.winner, end.endReason, lastLog(end)]).toEqual([caster, 'finalBlow', lastCardLine(caster)]);
  });

  it.each(SEATS)('test 15: a window opened by a ritual Ignite while %s, attacking, owes the damage choice: the decline and its timeout default are accepted', (attacker) => {
    const defender = other(attacker);
    const s = ritualIgnite(unblocked(attacker, 2, 2, mk()), attacker, 'opponent', mk());
    expect([wp(s, attacker), wp(s, defender)]).toEqual([1, 0]);
    expectWindow(s, defender, false);
    expect(s.pendingDamageChoice).toBeUndefined();
    const declined = step(s, defender, PASS, mk());
    expect([declined.winner, declined.endReason]).toEqual([attacker, 'life']);
    const { state, events } = stepWith(s, attacker, { t: 'claimTimeout' }, mk(windowEnd(mk(), defender, attacker)));
    expect([state.winner, state.endReason]).toEqual([attacker, 'life']);
    expect(events.filter(e => e.k === 'timeout')).toEqual([{ k: 'timeout', uid: defender, kind: 'finalBlow' }]);
  });

  it.each(SEATS)("test 16: a window opened at pre-damage (%s attacking): the striker's pass on the empty stack declines; no combat damage", (attacker) => {
    const defender = other(attacker);
    let s = step(beforeDamage(attacker, 2, 2, mk()), attacker, cast(cid(attacker, 'ign1'), 'opponent'), mk());
    s = step(step(s, attacker, PASS, mk()), defender, PASS, mk());
    expectWindow(s, defender, false);
    expect([s.phase, s.combatStep]).toEqual(['combat', 'pre-damage']);
    const end = step(s, defender, PASS, mk());
    expect([end.winner, end.endReason, end.phase, end.combatStep, lastLog(end)])
      .toEqual([attacker, 'life', 'combat', 'pre-damage', `${attacker} WINS!`]);
    expect(end.log).not.toContain('Combat resolved.');
  });

  it.each(SEATS)("test 17: %s's Spike, then the Double Cancel Spike's 2 more after the stack, bring the opponent to zero: no STACK WAR draw, the striker holds priority, the history stays", (me) => {
    const opp = other(me);
    // Since version 7 the stack ritual comes after the stack: the Spike deals 4, every other card
    // resolves, and then the ritual's 2 more bring the opponent to zero (6 - 4 - 2).
    const spec: Spec = {
      wp: 1, hand: [], oppWp: 6,
      stack: [['me', 'insect'], ['opp', 'merfolk'], ['opp', 'cancel'], ['me', 'cancel'], ['me', 'spike']],
    };
    const start = deepFreeze({ ...position(spec, me, opp), finalBlow: undefined, stackWarPlayer: me });
    const spiked = step(step(start, me, PASS, mk()), opp, PASS, mk());
    expect([wp(spiked, opp), spiked.stack.length, spiked.winner, spiked.finalBlow]).toEqual([2, 4, undefined, undefined]);
    const s = resolveAll(spiked, mk()).state;
    expect([wp(s, me), wp(s, opp)]).toEqual([1, 0]);
    expect(s.log.slice(-7)).toEqual([
      'Spike resolved.', 'Cancel countered Cancel.', 'Cancel resolved.', 'Merfolk entered the battlefield.', 'Insect entered the battlefield.',
      '⚡ DOUBLE CANCEL SPIKE: both Cancels are free, and the Spike deals 2 more.', windowLine(opp),
    ]);
    expect(s.stack).toEqual([]);
    expectWindow(s, opp, false);
    expect(s.stackWarPlayer).toBeUndefined();
    for (const uid of [me, opp]) {
      const [before, after] = [getPlayerState(start, uid), getPlayerState(s, uid)];
      expect([after.hand, after.deck], uid).toEqual([before.hand, before.deck]);
    }
    // The opponent's Cancel, the third play, was taken by the Cancel above it.
    expect(s.stackHistoryPlays).toEqual(start.stackHistoryPlays.map((play, i) => (i === 2 ? { ...play, takenBy: start.stack[3].id } : play)));
    // A decline: `me`, at 1 WP, wins by life.
    const declined = step(s, opp, PASS, mk());
    expect([declined.winner, declined.endReason, lastLog(declined)]).toEqual([me, 'life', `${me} WINS!`]);
    // A blow: the striker's Ignite takes `me` below 1 and is the last card on the stack.
    const end = step(strikeAndPass(s, opp, mk()), me, PASS, mk());
    expect([wp(end, me), end.winner, end.endReason, lastLog(end)]).toEqual([0, opp, 'finalBlow', lastCardLine(opp)]);
  });

  // A player who paid its last WP hits zero when the last entry leaves the stack empty,
  // before any stack ritual: the one that the history would complete never happens
  // (Knowledge Draw's cards). Since version 7 the Double Cancel Spike is such a ritual too:
  // it comes after the stack, so neither its 2 more nor its free Cancels happen.
  it.each(CASES)("test 17: %s pays its last 3 WP for a Spike over two Cancels on %s's turn: the Spike hits for 4, and the payer hits zero on the empty stack before the Double Cancel Spike; with no blow the opponent wins by life", (payer, turn) => {
    const opp = other(payer);
    // The payer's Ignite, two Cancels of the opponent's at it, then the Spike, which makes both free.
    let s = patchPlayer(turnState(turn, payer), payer, {
      willPower: 4, battlefield: [], hand: [card(id(payer, 49), 'ignite'), card(id(payer, 51), 'spike')],
    });
    s = patchPlayer(s, opp, { willPower: 13, battlefield: [], hand: [card(id(opp, 50), 'cancel'), card(id(opp, 51), 'cancel')] });
    s = step(s, payer, cast(id(payer, 49), 'opponent'), mk());
    const ignited = top(s);
    s = step(s, payer, PASS, mk());
    s = step(s, opp, cast(id(opp, 50), ignited), mk());
    s = step(s, opp, cast(id(opp, 51), ignited), mk());
    expect(wp(s, opp)).toBe(13 - 3 - 3);
    s = step(s, opp, PASS, mk());
    s = step(s, payer, cast(id(payer, 51), 'opponent'), mk());
    // Nothing comes back while the stack is built: the ritual waits for the stack.
    expect([wp(s, payer), wp(s, opp), s.stack.length]).toEqual([0, 13 - 3 - 3, 4]);
    // The Spike hits, and with the Cancels still to come the payer is not judged yet.
    s = resolveTop(s, mk()).state;
    expect([wp(s, payer), wp(s, opp), s.stack.length, s.winner, s.finalBlow]).toEqual([0, 13 - 3 - 3 - 4, 3, undefined, undefined]);
    const { state, events } = resolveAll(s, mk());
    expect([state.winner, state.endReason, state.finalBlow, wp(state, opp)]).toEqual([opp, 'life', undefined, 13 - 3 - 3 - 4]);
    expect(state.log.slice(-5)).toEqual([
      'Spike resolved.', 'Cancel countered Ignite.', 'Cancel resolved.', 'Cancel resolved.', `${opp} WINS!`,
    ]);
    expect(state.log.some(line => line.includes('DOUBLE CANCEL SPIKE'))).toBe(false);
    expect(gameOvers(events)).toEqual([{ k: 'gameOver', winner: opp, why: 'life' }]);
  });

  /** `payer` at 3 WP with one landscape and Grow (plus `alsoInHand`); an Ignite and a landscape on top of its deck. The opponent at 5 WP holds a Cancel. */
  const growPaidThenCancelled = (payer: string, turn: string, alsoInHand: string[]): GameState => {
    const opp = other(payer);
    let s = patchPlayer(turnState(turn, payer), payer, {
      willPower: 3,
      battlefield: [card(id(payer, 60), 'landscape')],
      hand: [card(id(payer, 50), 'grow'), ...alsoInHand.map((defId, i) => card(id(payer, 51 + i), defId))],
      deck: [card(id(payer, 70), 'ignite'), card(id(payer, 71), 'landscape')],
    });
    s = patchPlayer(s, opp, { willPower: 5, battlefield: [], hand: [card(id(opp, 50), 'cancel')] });
    s = step(s, payer, cast(id(payer, 50)), mk());
    s = step(s, payer, PASS, mk());
    s = step(s, opp, cast(id(opp, 50), top(s)), mk());
    expect([wp(s, payer), wp(s, opp), s.stack.length]).toEqual([0, 2, 2]);
    return s;
  };

  it.each(CASES)("test 17: %s pays its last 3 WP for a Grow the opponent Cancels on %s's turn: it hits zero before Knowledge Draw would draw it an Ignite; with no blow the opponent wins by life", (payer, turn) => {
    const opp = other(payer);
    const s = growPaidThenCancelled(payer, turn, []);
    const { state, events } = stepWith(step(s, opp, PASS, mk()), payer, PASS, mk());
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
    const s = step(step(growPaidThenCancelled(payer, turn, ['ignite']), opp, PASS, mk()), payer, PASS, mk());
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

  it.each(CASES)("test 18: %s, hit to zero on %s's turn, strikes with one Ignite of the two it takes: it deals 2, for the Ignite that opened the window is off the stack, and the opponent wins by life", (striker, turn) => {
    const caster = other(striker);
    // Two of them deal 3 each, enough for the caster's 4 WP.
    const s = strikeAndPass(struck(striker, turn, mk(), 5), striker, mk());
    const end = step(s, caster, PASS, mk());
    expect([wp(end, caster), end.winner, end.endReason, lastLog(end)]).toEqual([2, caster, 'life', `${caster} WINS!`]);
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
    s = step(step(s, caster, PASS, mk()), striker, PASS, mk());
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

// Nobody casts while the cards stand up or the attackers or blockers are chosen, and one pass ends
// such a step. A ritual Ignite can open a window there all the same. Online that is in the attackers
// step only: a turn doesn't stop in replenish, and during the blocks the game waits for the defender.
const ONE_PLAYERS = [
  ['local', 'replenish', local], ['local', 'attackers', local], ['local', 'blocks', local], ['online', 'attackers', online],
] as const;

describe.each(ONE_PLAYERS)("test 16 (%s): a window opened in the %s step, which is one player's", (_mode, at, mk) => {
  const start = (turn: string, turnWp: number, otherWp: number): GameState => {
    const s = at === 'replenish' ? turnState(turn, turn, { phase: at }) : combatState(turn, at, at === 'blocks' ? other(turn) : turn);
    return patchPlayer(patchPlayer(s, turn, { willPower: turnWp }), other(turn), { willPower: otherWp });
  };
  const where = (s: GameState) => [s.phase, s.combatStep];

  it.each(SEATS)("%s, whose turn it is, pays its last WP for a ritual Ignite at a being: in its window its pass declines and does not end the step, and its strike wins", (turn) => {
    const opp = other(turn);
    const before = start(turn, 1, 2);
    const s = ritualIgnite(before, turn, cid(opp, 'mer'), mk());
    expect([wp(s, turn), wp(s, opp)]).toEqual([0, 2]);
    expectWindow(s, turn, false);
    const declined = step(s, turn, PASS, mk());
    expect([declined.winner, declined.endReason, lastLog(declined)]).toEqual([opp, 'life', `${opp} WINS!`]);
    const won = step(strikeAndPass(s, turn, mk(), cid(turn, 'l3')), opp, PASS, mk());
    expect([wp(won, opp), won.winner, won.endReason, lastLog(won)]).toEqual([0, turn, 'finalBlow', lastCardLine(turn)]);
    for (const state of [s, declined, won]) expect(where(state)).toEqual(where(before));
  });

  it.each(SEATS)("%s, whose turn it is, hits the opponent to zero with a ritual Ignite: in the opponent's window its pass declines and does not end the step, and its strike wins", (turn) => {
    const opp = other(turn);
    const before = start(turn, 2, 3);
    const s = ritualIgnite(before, turn, 'opponent', mk());
    expect([wp(s, turn), wp(s, opp)]).toEqual([1, 0]);
    expectWindow(s, opp, false);
    const declined = step(s, opp, PASS, mk());
    expect([declined.winner, declined.endReason, lastLog(declined)]).toEqual([turn, 'life', `${turn} WINS!`]);
    const won = step(strikeAndPass(s, opp, mk()), turn, PASS, mk());
    expect([wp(won, turn), won.winner, won.endReason, lastLog(won)]).toEqual([0, opp, 'finalBlow', lastCardLine(opp)]);
    for (const state of [s, declined, won]) expect(where(state)).toEqual(where(before));
  });
});

describe('test 13 (online): a match log through a window', () => {
  it.each(CASES)("%s's window on %s's turn: a replay gives every digest, toAct follows the window, only the deciding move claims", (striker, turn) => {
    const caster = other(striker);
    const start = deepFreeze(waiting(patchPlayer(patchPlayer(turnState(turn, caster), striker, { willPower: 2 }), caster, { willPower: 3 })));
    const moves: Array<[string, GameAction]> = [
      [caster, cast(cid(caster, 'ign1'), 'opponent')],
      [caster, PASS],
      [striker, PASS],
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
    expect(writes.map(w => w.toAct)).toEqual([caster, striker, striker, striker, striker, caster, '']);
    expect(writes.map(w => w.claim)).toEqual([...Array(6).fill(undefined), { w: striker, why: 'game' }]);

    const log = writes.map((w, i): [number, unknown] => [w.seq, { by: seatOf(P1, w.by), a: w.a, at: T0 + i + 1, h: w.h }]);
    const tip = writes[writes.length - 1];
    const head = headOfLog(start, writes, seq => T0 + seq);
    const claim: ResultClaim = { w: striker, why: 'game', by: tip.by, at: T0 + tip.seq, seq: tip.seq, h: tip.h };
    const replayed = replay(start, log, { head, claim });
    expect(replayed.finding).toBeNull();
    expect([replayed.ok, replayed.seq]).toEqual([true, moves.length]);
    expect(replayed.digests).toEqual([stateDigest(start), ...writes.map(w => w.h)]);
    expect(replayed.state).toEqual(s);
    expect([s.winner, s.endReason]).toEqual([striker, 'finalBlow']);
    expect(replay(start, log, { head, claim: { ...claim, w: caster } }).finding?.why).toBe('claim');
  });
});

describe('R4 (online): a player who gave no answer for 150 s has lost, but not in a window: that decides the game', () => {
  /** The caster's Ignite is on the stack and the caster has passed. The striker holds priority, and gave no answer for `idle` ms of being asked before. */
  function idling(striker: string, turn: string, idle: number): GameState {
    const caster = other(striker);
    const s = patchPlayer(patchPlayer(turnState(turn, caster), striker, { willPower: 2 }), caster, { willPower: 3 });
    return deepFreeze(waiting({ ...withStack(s, caster, striker), passedBy: caster }, T0, { [striker]: { idle } }));
  }
  /** What the striker's clock has when it is new. */
  const clock = (striker: string, turn: string) => (striker === turn ? 61_000 : 45_000);

  it.each(CASES)("%s's clock runs out 1 ms before that on %s's turn, and the pass made for it hits it to zero: its window decides, and has a time of its own", (striker, turn) => {
    const caster = other(striker);
    const s = idling(striker, turn, 149_999 - clock(striker, turn));
    const end = T0 + 2_000 + clock(striker, turn);
    const opened = stepWith(s, caster, { t: 'claimTimeout' }, online(end));
    expect(opened.state.timeouts).toEqual({ [striker]: 1 });
    expectWindow(opened.state, striker, false);
    expect(opened.events.filter(e => e.k !== 'log')).toEqual([{ k: 'timeout', uid: striker, kind: 'stack' }]);
    const late = end + ADDED.blow * 1_000;
    expect(opened.state.deadline).toMatchObject({ kind: 'finalBlow', at: late });
    const ended = stepWith(opened.state, caster, { t: 'claimTimeout' }, online(late));
    expect([ended.state.winner, ended.state.endReason]).toEqual([caster, 'life']);
    expect(gameOvers(ended.events)).toEqual([{ k: 'gameOver', winner: caster, why: 'life' }]);
  });

  it.each(CASES)("%s's window on %s's turn: however long it gave no answer, its time there ends it by life", (striker, turn) => {
    const caster = other(striker);
    const s = deepFreeze(waiting(struck(striker, turn, online()), T0, { [striker]: { idle: 600_000 } }));
    const { state, events } = stepWith(s, caster, { t: 'claimTimeout' }, online(windowEnd(online(), striker, turn)));
    expect([state.winner, state.endReason]).toEqual([caster, 'life']);
    expect(gameOvers(events)).toEqual([{ k: 'gameOver', winner: caster, why: 'life' }]);
  });

  it.each(CASES)("%s has the 150 s full on %s's turn before any window is open: it loses at once, and nothing resolves", (striker, turn) => {
    const caster = other(striker);
    const s = idling(striker, turn, 150_000 - clock(striker, turn));
    const { state, events } = stepWith(s, caster, { t: 'claimTimeout' }, online(s.deadline!.at));
    expect([state.winner, state.endReason, state.finalBlow, wp(state, striker), state.stack.length]).toEqual([caster, 'afk', undefined, 2, 1]);
    expect(events).toEqual([{ k: 'timeout', uid: striker, kind: 'stack' }, { k: 'gameOver', winner: caster, why: 'afk' }]);
  });
});

// Timeouts inside a window, and a timeout default that opens one (review of 584d49ab).
// Inside a window the stack waits are ordinary 'stack' waits: the waiting player's claim
// passes for the idle one, and the pass that resolves the window's stack decides it. The
// last pass before the combat damage deals it, also as a default, and can open a window.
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

  it.each(SEATS)("%s, attacking, idles at the damage choice until it gave no answer for 150 s: the defender's claim takes the game, with nothing chosen and no damage dealt", (attacker) => {
    const defender = other(attacker);
    const s = deepFreeze(waiting(unblocked(attacker, 3, 2, online()), T0, { [attacker]: { idle: 89_000 } }));
    const { state, events } = stepWith(s, defender, { t: 'claimTimeout' }, online(T0 + 63_000));
    expect([wp(state, defender), state.damageMode, state.finalBlow, state.winner, state.endReason]).toEqual([2, undefined, undefined, defender, 'afk']);
    expect(events).toEqual([{ k: 'timeout', uid: attacker, kind: 'damageChoice' }, { k: 'gameOver', winner: defender, why: 'afk' }]);
  });

  it.each(SEATS)("%s, attacking, idles at the damage choice, then twice before the damage, for the defender's Ancient begins a new round of passes: the third claim deals the damage, which opens the defender's window and forfeits nothing; the defender's own claim declines", (attacker) => {
    const defender = other(attacker);
    let s = patchPlayer(unblocked(attacker, 3, 2, online()), defender, { ancient: card(cid(defender, 'anc'), 'nest_of_swarm') });
    s = deepFreeze(s);
    for (const count of [1, 2]) {
      // The attacker's whole clock goes with the first claim. What comes after it is claimed at once.
      expect(s.deadline!.at).toBe(T0 + 63_000);
      s = step(s, defender, { t: 'claimTimeout' }, online(T0 + 63_000));
      expect([s.timeouts?.[attacker], wp(s, defender), s.winner]).toEqual([count, 2, undefined]);
    }
    s = step(step(s, defender, { t: 'useAncient' }, online(T0 + 64_000)), defender, PASS, online(T0 + 65_000));
    expect([getPending(s), s.deadline!.at]).toEqual([{ kind: 'predamage', actors: [attacker] }, T0 + 65_000]);
    const opened = stepWith(s, defender, { t: 'claimTimeout' }, online(T0 + 65_000));
    expect(opened.state.timeouts?.[attacker]).toBe(3);
    expectWindow(opened.state, defender, false);
    expect([wp(opened.state, defender), opened.state.phase, opened.state.combatStep, opened.state.damageMode])
      .toEqual([0, 'combat', 'after', undefined]);
    expect(opened.events.filter(e => e.k === 'timeout' || e.k === 'gameOver'))
      .toEqual([{ k: 'timeout', uid: attacker, kind: 'predamage' }]);
    const end = stepWith(opened.state, defender, { t: 'claimTimeout' }, online(T0 + 65_000));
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
// Damage dealt off the stack while cards are still on it: Smoldering Volcano. There only the
// step's report of whom it hit (E1) makes the zero count at once (Q1 = A), so the stack is
// emptied before anything on it resolves. Combat damage waits for an empty stack.
// Then Evolve, judged at once (Settled 1); a Study that drops only one player; Settled 7,
// a last-WP Ignite under the opponent's last-WP Grow; and E2's dropping of a held ritual
// target.

const nineLandscapes = (uid: string) => Array.from({ length: 9 }, (_, i) => card(id(uid, 60 + i), 'landscape'));
const landsOf = (s: GameState, uid: string) =>
  getPlayerState(s, uid).battlefield.filter(c => c.defId === 'landscape').length;
const yardOf = (s: GameState, uid: string) => getPlayerState(s, uid).yard.map(c => c.id);
const emptiedLine = (who: string, n: number) =>
  `⚡ ${who} hit 0 WP: the stack is emptied (${n} card${n === 1 ? '' : 's'} to the yard).`;
const volcano = (uid: string) => card(cid(uid, 'anc'), 'smoldering_volcano');
const AT_OPPONENT = 'opponent';

describe.each(MODES)('E1: a zero dealt off the stack while cards are on it (%s)', (_mode, mk) => {
  it.each(SEATS)("%s pays its last 3 WP for the Grow that would land its tenth landscape; the opponent's Smoldering Volcano hits it to zero: the Grow goes to the yard unresolved, and with no blow the opponent wins by life", (me) => {
    const opp = other(me);
    const grow = id(me, 50);
    let s = patchPlayer(turnState(me), me, { willPower: 3, battlefield: nineLandscapes(me), hand: [card(grow, 'grow')] });
    s = patchPlayer(s, opp, { ancient: volcano(opp) });
    s = step(s, me, cast(grow), mk());
    expect([wp(s, me), s.priorityPlayer, s.stack.length]).toEqual([0, me, 1]);
    s = step(s, me, PASS, mk());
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
    expect([wp(s, opp), s.priorityPlayer, s.stack.length]).toEqual([3, opp, 1]);
    s = step(s, opp, PASS, mk());
    s = step(s, me, { t: 'useAncient', target: AT_OPPONENT }, mk());
    expect([wp(s, me), wp(s, opp)]).toEqual([4, 0]);
    expectWindow(s, opp, false);
    expect([getPlayerState(s, opp).limbo, yardOf(s, opp)]).toEqual([[], [cid(opp, 'ign1')]]);
    expect(s.log.slice(-2)).toEqual([emptiedLine(opp, 1), windowLine(opp)]);
    const end = step(s, opp, PASS, mk());
    expect([end.winner, end.endReason, lastLog(end)]).toEqual([me, 'life', `${me} WINS!`]);
  });

  it.each(SEATS)("%s pays its last WP for an Ignite at the opponent and hits it with Smoldering Volcano before the Ignite resolves: both are below 1; the opponent's window opens with both, and its decline gives the game to the last card", (me) => {
    const opp = other(me);
    let s = patchPlayer(turnState(me), me, { willPower: 1, ancient: volcano(me) });
    s = patchPlayer(s, opp, { willPower: 3 });
    s = step(s, me, cast(cid(me, 'ign1'), AT_OPPONENT), mk());
    expect([wp(s, me), wp(s, opp), s.priorityPlayer, s.stack.length]).toEqual([0, 3, me, 1]);
    s = step(s, me, { t: 'useAncient', target: AT_OPPONENT }, mk());
    // Both below 1, the opponent hit: FINAL BLOW. `me` put the last card on the stack, so the
    // window is the opponent's, with both.
    expect([wp(s, me), wp(s, opp)]).toEqual([0, 0]);
    expectWindow(s, opp, true);
    expect([getPlayerState(s, me).limbo, yardOf(s, me)]).toEqual([[], [cid(me, 'ign1')]]);
    expect(s.log.slice(-2)).toEqual([emptiedLine('Both players', 1), windowLine(opp)]);
    const { state, events } = stepWith(s, opp, PASS, mk());
    expect([state.winner, state.endReason, state.finalBlow, lastLog(state)])
      .toEqual([me, 'finalBlow', undefined, lastCardLine(me)]);
    expect(gameOvers(events)).toEqual([{ k: 'gameOver', winner: me, why: 'finalBlow' }]);
  });
});

// While the damage choice is owed nobody casts or passes, and the damage is dealt only once both have
// passed on an empty stack. So a card cast before it resolves first, and whoever it brings to zero is
// judged then.
describe.each(MODES)('E1 (%s): the combat damage waits for an empty stack', (_mode, mk) => {
  it.each(SEATS)("%s attacks at 1 WP and pays its last WP for an Ignite at the defender, after the damage choice and not before it: the Ignite brings both below 1 before the damage; the defender's window opens with both, and its decline gives the attacker the game by the last card", (attacker) => {
    const defender = other(attacker);
    let s = unblocked(attacker, 1, 2, mk());
    const ignite = cast(cid(attacker, 'ign1'), AT_OPPONENT);
    for (const action of [ignite, PASS]) expect(refusal(s, attacker, action, mk()), action.t).toBe('choose the combat damage mode first');
    s = step(s, attacker, { t: 'chooseDamageMode', mode: 'additive' }, mk());
    s = step(step(s, attacker, ignite, mk()), attacker, PASS, mk());
    expect([wp(s, attacker), wp(s, defender), s.priorityPlayer, s.stack.length]).toEqual([0, 2, defender, 1]);
    s = step(s, defender, PASS, mk());
    // Both below 1, the defender hit: FINAL BLOW. The attacker put the last card on the
    // stack, so the window is the defender's, with both.
    expect([wp(s, attacker), wp(s, defender)]).toEqual([0, 0]);
    expectWindow(s, defender, true);
    expect([s.phase, s.combatStep, s.pendingDamageChoice]).toEqual(['combat', 'pre-damage', undefined]);
    expect([getPlayerState(s, attacker).limbo, yardOf(s, attacker)]).toEqual([[], [cid(attacker, 'ign1')]]);
    expect(s.log.slice(-2)).toEqual(['Ignite resolved.', windowLine(defender)]);
    expect(s.log).not.toContain('Combat resolved.');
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
    ({ t: 'study', yardSpellId: id(uid, 70), sacrificeIds: [cid(uid, 'l1')], target: AT_OPPONENT });
  const studying = (me: string, myWp: number, oppWp: number) =>
    patchPlayer(patchPlayer(turnState(me), me, { willPower: myWp, yard: [card(id(me, 70), 'ignite')] }), other(me), { willPower: oppWp });

  it.each(SEATS)("%s studies an Ignite with its last 2 WP: its own window at once, and the Ignite has left the game unresolved", (me) => {
    const opp = other(me);
    const s = step(studying(me, 2, 4), me, studyIgnite(me), mk());
    expect([wp(s, me), wp(s, opp), getPlayerState(s, me).exile.map(c => c.id)]).toEqual([0, 4, [id(me, 70)]]);
    expectWindow(s, me, false);
    expect(s.log.slice(-2)).toEqual([`⚡ ${me} hit 0 WP: the stack is emptied (1 card).`, windowLine(me)]);
    const end = step(s, me, PASS, mk());
    expect([end.winner, end.endReason]).toEqual([opp, 'life']);
  });

  it.each(SEATS)("%s studies an Ignite that hits the opponent to zero and keeps 4 WP: the opponent's window", (me) => {
    const opp = other(me);
    const s = step(step(step(studying(me, 6, 2), me, studyIgnite(me), mk()), me, PASS, mk()), opp, PASS, mk());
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
    s = patchPlayer(s, opp, { willPower: 3, hand: [card(grow, 'grow'), ...getPlayerState(s, opp).hand] });
    s = step(s, me, cast(cid(me, 'ign1'), AT_OPPONENT), mk());
    s = step(s, me, PASS, mk());
    s = step(s, opp, cast(grow), mk());
    expect([wp(s, me), wp(s, opp), s.stack.length]).toEqual([0, 0, 2]);
    s = step(step(s, opp, PASS, mk()), me, PASS, mk());
    // Both are below 1 with the Ignite still to come, and nobody was hit: nothing is decided yet.
    expect([lastLog(s), wp(s, me), wp(s, opp), s.stack.length, s.winner, s.finalBlow]).toEqual(['Grow resolved.', 0, 0, 1, undefined, undefined]);
    // The Grow's player chooses the new Ancient, at 0 WP too: what they paid is judged when the stack is empty.
    s = step(s, opp, { t: 'reselectAncient', defId: 'misty_isle' }, mk());
    expect([wp(s, me), wp(s, opp), s.stack.length, s.winner, s.finalBlow]).toEqual([0, 0, 1, undefined, undefined]);
    s = step(step(s, turn, PASS, mk()), other(turn), PASS, mk());
    expect(s.log.slice(-4)).toEqual(['Grow resolved.', `${opp} chose a new Ancient: Misty Isle.`, 'Ignite resolved.', windowLine(me)]);
    expectWindow(s, me, true);
    const end = step(s, me, PASS, mk());
    expect([end.winner, end.endReason, lastLog(end)]).toEqual([opp, 'finalBlow', lastCardLine(opp)]);
  });
});

describe.each(MODES)('E2 (%s): a zero drops a held ritual target', (_mode, mk) => {
  const wasps = (uid: string) => [card(id(uid, 55), 'wasp'), card(id(uid, 56), 'wasp')];
  /** `holder` puts its two Wasps in the ritual zone and forms Flock Control: it waits for its target. */
  const flockControl = (s: GameState, holder: string): GameState => {
    const laid = step(step(s, holder, { t: 'ritualAdd', cardId: id(holder, 55) }, mk()), holder, { t: 'ritualAdd', cardId: id(holder, 56) }, mk());
    const t = step(laid, holder, { t: 'ritualForm' }, mk());
    expect(t.pendingRitualTarget).toEqual({ ritualName: 'Flock Control', uid: holder });
    return t;
  };

  it.each(CASES)("%s is hit to zero on %s's turn, whose player's Flock Control waits for its target: the window opens with no ritual target pending", (striker, turn) => {
    const caster = other(striker);
    let s = patchPlayer(turnState(turn, caster), striker, { willPower: 2 });
    s = patchPlayer(s, caster, { willPower: 3 });
    s = patchPlayer(s, turn, { battlefield: [...getPlayerState(s, turn).battlefield, ...wasps(turn)] });
    if (turn === caster) s = flockControl(s, caster);
    s = step(step(s, caster, cast(cid(caster, 'ign1'), AT_OPPONENT), mk()), caster, PASS, mk());
    if (turn === striker) s = flockControl(s, striker);
    s = resolveTop(s, mk()).state;
    expectWindow(s, striker, false);
    expect(s.pendingRitualTarget).toBeUndefined();
  });
});
