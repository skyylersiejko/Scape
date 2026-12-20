// Willow's final-blow decisions (the owner's rules for 0 WP, Thu 3 Dec 2026; zero-WP
// plan 4.5 W2, W3, W5):
//
// - chooseFinalBlow (W2): Willow is the striker and holds priority in its own window.
//   On the window's empty stack it strikes with its cheapest lethal blow, or declines.
//   After the human answers, it adds one more blow so that its card is last again.
// - answerFinalBlow (W3): Willow is the striker's opponent and holds priority over the
//   striker's blows. It answers only when those blows would bring it below 1 WP; the
//   answer is one Ignite at the striker if it can pay for one, else a Spike, under
//   Q2 = B's paying rule (harvest only while below 1 WP).
//
// The positions are built by hand: the window (`state.finalBlow`), the stack, who holds
// priority. The engine's window logic is not on this branch, so nothing here opens or
// decides a window by itself. Where the row says how the game ends, the decision is then
// played through the reducer, locally and online, in both seats and on either player's
// turn: Willow's actions must be accepted, and once every later priority holder passes,
// Willow must win for the row's reason. Those rows are the ones whose ending is the same
// under today's engine and under the window's own decision (plan 4.0).
//
// Titles that start with "guard" pass on the null stubs as well: there the decision is
// to pass, which the stubs return for everything.
import { describe, expect, it, vi } from 'vitest';
import type { GameState, StackEntry } from '../../src/types';
import type { ApplyCtx, GameAction } from '../../src/game/actions/types';
import { answerFinalBlow, chooseFinalBlow } from '../../src/game/ai';
import { CARD_DEFS } from '../../src/game/constants';
import { getPlayerState } from '../../src/game/engine';
import { finalBlowPlan, type FinalBlowPlan } from '../../src/game/finalBlow';
import { applyAction } from '../../src/game/reducer';
import { P1, P2, STRANGER, accepted, card, deepFreeze, local, online, other, patchPlayer, run, turnState } from '../reducer/fixtures';

// ─── Positions ──────────────────────────────────────────────────────────────

type Who = 'willow' | 'human';

interface Side {
  wp: number;
  /** Landscapes in battlefield order: 'x' exhausted, 'u' untapped. */
  lands?: string;
  /** The hand, by card definition, in hand order. */
  hand?: string[];
}

interface Pos {
  /** Whose final-blow window is open. */
  striker: Who;
  /** The window opened with the striker's opponent below 1 as well. Default false. */
  both?: boolean;
  willow: Side;
  human: Side;
  /** Cards on the stack, bottom first, each aimed at its caster's opponent. */
  stack?: Array<[Who, string]>;
  /** Who has already passed since the last card was played. Default nobody. */
  passed?: Who;
  /** Who holds priority. Default Willow. */
  holder?: Who;
}

/** Willow's window. Willow holds priority: the window just opened, the human answered, or Willow just cast. */
const strike = (p: Omit<Pos, 'striker'>): Pos => ({ striker: 'willow', ...p });
/** The human's window. The human passed over its blows, so Willow holds priority. */
const answer = (p: Omit<Pos, 'striker'>): Pos => ({ striker: 'human', passed: 'human', ...p });

/** c1nn for P1, c2nn for P2 (the strict parser wants c<n>), clear of the fixture's own cards. */
const id = (uid: string, n: number) => `c${(uid === P1 ? 1 : 2) * 100 + n}`;
const handId = (uid: string, i: number) => id(uid, 40 + i);
const landId = (uid: string, i: number) => id(uid, 60 + i);

/** The position with Willow as `W`, on `turn`'s turn (play1), deep-frozen. */
function position(pos: Pos, W: string, turn: string = W): GameState {
  const uidOf = (who: Who) => (who === 'willow' ? W : other(W));
  const onStack = (pos.stack ?? []).map(([who, defId], i) => {
    const caster = uidOf(who);
    return { caster, card: card(id(caster, 70 + i), defId), entryId: id(caster, 90 + i) };
  });
  let s = turnState(turn, uidOf(pos.holder ?? 'willow'));
  for (const who of ['willow', 'human'] as const) {
    const uid = uidOf(who);
    const side = pos[who];
    s = patchPlayer(s, uid, {
      willPower: side.wp,
      battlefield: [...(side.lands ?? '')].map((k, i) => card(landId(uid, i), 'landscape', { exhausted: k === 'x' })),
      hand: (side.hand ?? []).map((defId, i) => card(handId(uid, i), defId)),
      limbo: onStack.filter(x => x.caster === uid).map(x => x.card),
    });
  }
  const stack: StackEntry[] = onStack.map(x => ({
    id: x.entryId, cardInstanceId: x.card.id, cardDefId: x.card.defId, playerId: x.caster, paid: 0, target: 'opponent',
  }));
  return deepFreeze({
    ...s,
    stack,
    stackHistoryPlays: stack.map(e => ({ defId: e.cardDefId, playerId: e.playerId })),

    stackPassPriority: {
      stackOrder: Object.fromEntries(stack.map((e, i) => [e.id, i + 1])),
      passOrder: pos.passed ? { [uidOf(pos.passed)]: 1 } : {},
    },
    finalBlow: { uid: uidOf(pos.striker), both: pos.both ?? false },
  });
}

/** Willow's plan, as indexes into its landscapes and hand. */
interface Want { harvest: number[]; cast: number[]; damage: number }

interface Row {
  name: string;
  pos: Pos;
  /** Willow's plan; null to pass. */
  want: Want | null;
  /**
   * When Willow plays the plan (passes, for null) and every later priority holder passes:
   * Willow wins, for this reason. Only where today's engine and the window's decision
   * (plan 4.0) end the game the same way.
   */
  wins?: 'finalBlow' | 'life';
}

/** The plan a row expects, for Willow as `W`. */
function planOf(row: Row, W: string): FinalBlowPlan | null {
  const want = row.want;
  if (!want) return null;
  const hand = row.pos.willow.hand ?? [];
  const harvest = want.harvest.map(i => landId(W, i));
  const cast = want.cast.map(i => handId(W, i));
  const castDefIds = want.cast.map(i => hand[i]);
  return {
    uid: W,
    target: other(W),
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

/** Table rows as [name, row], so test titles print in full (`%s`; `$name` is cut at 40 characters). */
const titled = (rows: Row[]): Array<[string, Row]> => rows.map(row => [row.name, row]);

// ─── W2: Willow strikes ─────────────────────────────────────────────────────

const STRIKES: Row[] = [
  // The window's empty stack: strike with the cheapest lethal blow, or decline.
  { name: 'an Ignite: at 0 WP, harvest a landscape and Ignite the human at 2',
    pos: strike({ willow: { wp: 0, lands: 'u', hand: ['ignite'] }, human: { wp: 2 } }),
    want: { harvest: [0], cast: [0], damage: 2 }, wins: 'finalBlow' },
  { name: 'a Spike: at 0 WP, harvest three and Spike the human at 4 (an Ignite is not enough)',
    pos: strike({ willow: { wp: 0, lands: 'uuu', hand: ['ignite', 'spike'] }, human: { wp: 4 } }),
    want: { harvest: [0, 1, 2], cast: [1], damage: 4 }, wins: 'finalBlow' },
  { name: 'the cheapest lethal blow: against 2 WP the Ignite and one harvest, not the Spike',
    pos: strike({ willow: { wp: 0, lands: 'uuu', hand: ['spike', 'ignite'] }, human: { wp: 2 } }),
    want: { harvest: [0], cast: [1], damage: 2 }, wins: 'finalBlow' },
  { name: 'harvests: exhausted landscapes first, then untapped ones, each in battlefield order',
    pos: strike({ willow: { wp: 0, lands: 'uxux', hand: ['spike'] }, human: { wp: 3 } }),
    want: { harvest: [1, 3, 0], cast: [0], damage: 4 }, wins: 'finalBlow' },
  { name: 'several cards: two Ignites for 3 each',
    pos: strike({ willow: { wp: 0, lands: 'uu', hand: ['ignite', 'cancel', 'ignite'] }, human: { wp: 6 } }),
    want: { harvest: [0, 1], cast: [0, 2], damage: 6 }, wins: 'finalBlow' },
  { name: 'several cards: a Spike and an Ignite for 6, in hand order',
    pos: strike({ willow: { wp: 0, lands: 'uuuu', hand: ['spike', 'grow', 'ignite'] }, human: { wp: 6 } }),
    want: { harvest: [0, 1, 2, 3], cast: [0, 2], damage: 6 }, wins: 'finalBlow' },
  { name: 'negative WP: at -1, two harvests pay for the Ignite',
    pos: strike({ willow: { wp: -1, lands: 'uu', hand: ['ignite'] }, human: { wp: 1 } }),
    want: { harvest: [0, 1], cast: [0], damage: 2 }, wins: 'finalBlow' },
  { name: 'both below 1 when the window opened: any castable blow, whatever WP the human has since (the last card decides)',
    pos: strike({ both: true, willow: { wp: 0, lands: 'u', hand: ['spike', 'ignite'] }, human: { wp: 3 } }),
    want: { harvest: [0], cast: [1], damage: 2 } },
  { name: 'guard: not lethal: one Ignite against 3 WP -> decline',
    pos: strike({ willow: { wp: 0, lands: 'uuu', hand: ['ignite'] }, human: { wp: 3 } }), want: null },
  { name: 'guard: not lethal: two Ignites against 7 WP -> decline',
    pos: strike({ willow: { wp: 0, lands: 'uuuu', hand: ['ignite', 'ignite'] }, human: { wp: 7 } }), want: null },
  { name: 'guard: no castable blow: Cancel, Grow, a being and a landscape -> decline',
    pos: strike({ willow: { wp: 0, lands: 'uuuu', hand: ['cancel', 'grow', 'pondus', 'landscape'] }, human: { wp: 1 } }),
    want: null },
  { name: 'guard: no landscape to harvest at 0 WP -> decline',
    pos: strike({ willow: { wp: 0, hand: ['ignite', 'spike'] }, human: { wp: 1 } }), want: null },
  { name: 'guard: negative WP, one landscape short -> decline',
    pos: strike({ willow: { wp: -2, lands: 'uu', hand: ['ignite'] }, human: { wp: 1 } }), want: null },
  { name: 'guard: an empty hand -> decline',
    pos: strike({ willow: { wp: 0, lands: 'uuu' }, human: { wp: 1 } }), want: null },

  // The human answered Willow's blow: one more blow, so that Willow's card is last again.
  { name: 'the human answered: one more Ignite, so that Willow\'s card is last',
    pos: strike({ willow: { wp: 0, lands: 'u', hand: ['ignite'] }, human: { wp: 1 },
      stack: [['willow', 'ignite'], ['human', 'ignite']] }),
    want: { harvest: [0], cast: [0], damage: 2 * 4 - 3 }, wins: 'finalBlow' },
  { name: 'the human answered: the Ignite, not the Spike that needs two more harvests',
    pos: strike({ willow: { wp: 0, lands: 'uuu', hand: ['spike', 'ignite'] }, human: { wp: 0 },
      stack: [['willow', 'spike'], ['human', 'ignite']] }),
    want: { harvest: [0], cast: [1], damage: 3 }, wins: 'finalBlow' },
  { name: 'the human answered a second time: one more Ignite again',
    pos: strike({ willow: { wp: 0, lands: 'xu', hand: ['ignite'] }, human: { wp: 0 },
      stack: [['willow', 'ignite'], ['human', 'ignite'], ['willow', 'ignite'], ['human', 'ignite']] }),
    want: { harvest: [0], cast: [0], damage: 3 * 6 - 2 * 5 }, wins: 'finalBlow' },
  { name: 'both below 1 when the window opened, the human answered: one more blow',
    pos: strike({ both: true, willow: { wp: 0, lands: 'u', hand: ['ignite'] }, human: { wp: 1 },
      stack: [['willow', 'ignite'], ['human', 'ignite']] }),
    want: { harvest: [0], cast: [0], damage: 2 * 4 - 3 } },
  { name: 'guard: the human answered and Willow cannot pay for another blow -> pass',
    pos: strike({ willow: { wp: 0, hand: ['ignite'] }, human: { wp: 1 },
      stack: [['willow', 'ignite'], ['human', 'ignite']] }), want: null },
  { name: 'guard: the human answered and Willow holds no blow -> pass',
    pos: strike({ willow: { wp: 0, lands: 'uuu', hand: ['cancel'] }, human: { wp: 1 },
      stack: [['willow', 'ignite'], ['human', 'ignite']] }), want: null },

  // Willow's own blow on top: priority came back to Willow after its cast.
  { name: 'guard: Willow\'s own lethal blow on top -> pass, no card spent',
    pos: strike({ willow: { wp: 0, lands: 'uuu', hand: ['ignite', 'spike'] }, human: { wp: 2 },
      stack: [['willow', 'ignite']] }), want: null, wins: 'finalBlow' },
  { name: 'guard: Willow\'s own lethal blows on top after an exchange -> pass',
    pos: strike({ willow: { wp: 0, lands: 'uu', hand: ['ignite'] }, human: { wp: 0 },
      stack: [['willow', 'ignite'], ['human', 'ignite'], ['willow', 'ignite']] }), want: null, wins: 'finalBlow' },
  { name: 'guard: Willow\'s own blow on top in a window that opened with both below 1 -> pass',
    pos: strike({ both: true, willow: { wp: 0, lands: 'uu', hand: ['ignite'] }, human: { wp: 3 },
      stack: [['willow', 'ignite']] }), want: null },
  { name: 'Willow\'s own blow on top but short of lethal (a plan played in part): the rest of a lethal blow',
    pos: strike({ willow: { wp: 0, lands: 'u', hand: ['ignite'] }, human: { wp: 4 },
      stack: [['willow', 'ignite']] }),
    want: { harvest: [0], cast: [0], damage: 2 * 3 - 2 }, wins: 'finalBlow' },
  { name: 'guard: Willow\'s own blow on top, short of lethal, nothing to pay with -> pass',
    pos: strike({ willow: { wp: 0, hand: ['ignite'] }, human: { wp: 4 },
      stack: [['willow', 'ignite']] }), want: null },
];

// ─── W3: Willow answers ─────────────────────────────────────────────────────

const ANSWERS: Row[] = [
  // Lethal to Willow: answer with one card at the striker.
  { name: 'the human\'s Ignite would take Willow from 2 to 0: an Ignite back at the human',
    pos: answer({ willow: { wp: 2, hand: ['ignite'] }, human: { wp: 0 }, stack: [['human', 'ignite']] }),
    want: { harvest: [], cast: [0], damage: 3 }, wins: 'finalBlow' },
  { name: 'the Ignite before the Spike when Willow can pay for both',
    pos: answer({ willow: { wp: 3, hand: ['spike', 'ignite'] }, human: { wp: 0 }, stack: [['human', 'spike']] }),
    want: { harvest: [], cast: [1], damage: 2 }, wins: 'finalBlow' },
  { name: 'a Spike when Willow holds no Ignite and has 3 WP',
    pos: answer({ willow: { wp: 3, hand: ['cancel', 'spike'] }, human: { wp: 0 }, stack: [['human', 'spike']] }),
    want: { harvest: [], cast: [1], damage: 4 }, wins: 'finalBlow' },
  { name: 'every blow counts: two Ignites take Willow from 6 to 0',
    pos: answer({ willow: { wp: 6, hand: ['ignite'] }, human: { wp: 0 }, stack: [['human', 'ignite'], ['human', 'ignite']] }),
    want: { harvest: [], cast: [0], damage: 4 }, wins: 'finalBlow' },
  { name: 'every blow counts: a Spike and an Ignite take Willow from 6 to 0',
    pos: answer({ willow: { wp: 6, hand: ['spike', 'ignite'] }, human: { wp: 0 }, stack: [['human', 'spike'], ['human', 'ignite']] }),
    want: { harvest: [], cast: [1], damage: 3 }, wins: 'finalBlow' },
  { name: 'guard: not lethal: one Ignite leaves Willow at 1 -> pass, Willow wins by life',
    pos: answer({ willow: { wp: 3, hand: ['ignite', 'spike'] }, human: { wp: 0 }, stack: [['human', 'ignite']] }),
    want: null, wins: 'life' },
  { name: 'guard: not lethal: two Ignites leave Willow at 1 -> pass',
    pos: answer({ willow: { wp: 7, lands: 'uu', hand: ['ignite'] }, human: { wp: 0 }, stack: [['human', 'ignite'], ['human', 'ignite']] }),
    want: null, wins: 'life' },
  { name: 'guard: not lethal: a Spike leaves Willow at 2 -> pass',
    pos: answer({ willow: { wp: 6, hand: ['ignite'] }, human: { wp: 0 }, stack: [['human', 'spike']] }),
    want: null, wins: 'life' },

  // Q2 = B's paying rule: harvest only while below 1 WP.
  { name: 'B at 0 WP: one harvest, then the Ignite (never above 1 WP)',
    pos: answer({ willow: { wp: 0, lands: 'uuu', hand: ['spike', 'ignite'] }, human: { wp: 0 },
      stack: [['human', 'ignite'], ['willow', 'ignite'], ['human', 'ignite']] }),
    want: { harvest: [0], cast: [1], damage: 2 * 5 - 4 }, wins: 'finalBlow' },
  { name: 'B at 0 WP: an exhausted landscape first',
    pos: answer({ willow: { wp: 0, lands: 'uxu', hand: ['ignite'] }, human: { wp: 0 },
      stack: [['human', 'ignite'], ['willow', 'ignite'], ['human', 'ignite']] }),
    want: { harvest: [1], cast: [0], damage: 2 * 5 - 4 }, wins: 'finalBlow' },
  { name: 'guard: B at 0 WP holding only a Spike: no answer, harvests stop at 1 WP',
    pos: answer({ willow: { wp: 0, lands: 'uuu', hand: ['spike'] }, human: { wp: 0 },
      stack: [['human', 'ignite'], ['willow', 'ignite'], ['human', 'ignite']] }), want: null },
  { name: 'guard: B at 0 WP with no landscape: no answer',
    pos: answer({ willow: { wp: 0, hand: ['ignite'] }, human: { wp: 0 },
      stack: [['human', 'ignite'], ['willow', 'ignite'], ['human', 'ignite']] }), want: null },
  { name: 'B at 1 WP: the Ignite from WP, no harvest even with landscapes',
    pos: answer({ willow: { wp: 1, lands: 'uu', hand: ['ignite'] }, human: { wp: 0 }, stack: [['human', 'ignite']] }),
    want: { harvest: [], cast: [0], damage: 3 }, wins: 'finalBlow' },
  { name: 'guard: B at 1 WP holding only a Spike: no answer, even with three landscapes',
    pos: answer({ willow: { wp: 1, lands: 'uuu', hand: ['spike'] }, human: { wp: 0 }, stack: [['human', 'ignite']] }),
    want: null },
  { name: 'guard: B at 2 WP holding only a Spike: no answer, no harvest at 1 WP or more',
    pos: answer({ willow: { wp: 2, lands: 'uuu', hand: ['spike'] }, human: { wp: 0 }, stack: [['human', 'spike']] }),
    want: null },
  { name: 'B at -1 WP: two harvests bring Willow to 1, then the Ignite',
    pos: answer({ willow: { wp: -1, lands: 'uuu', hand: ['ignite'] }, human: { wp: 0 }, stack: [['human', 'ignite']] }),
    want: { harvest: [0, 1], cast: [0], damage: 3 }, wins: 'finalBlow' },
  { name: 'guard: B at -2 WP with two landscapes: no answer',
    pos: answer({ willow: { wp: -2, lands: 'uu', hand: ['ignite'] }, human: { wp: 0 }, stack: [['human', 'ignite']] }),
    want: null },

  // The human added another blow after Willow's answer and passed again.
  { name: 'the human struck again after Willow\'s answer: Willow answers again',
    pos: answer({ willow: { wp: 1, hand: ['ignite'] }, human: { wp: 0 },
      stack: [['human', 'ignite'], ['willow', 'ignite'], ['human', 'ignite']] }),
    want: { harvest: [], cast: [0], damage: 2 * 5 - 4 }, wins: 'finalBlow' },
  { name: 'the human struck again after Willow paid its last WP: one harvest, then answer again',
    pos: answer({ willow: { wp: 0, lands: 'u', hand: ['ignite'] }, human: { wp: 0 },
      stack: [['human', 'spike'], ['willow', 'ignite'], ['human', 'ignite']] }),
    want: { harvest: [0], cast: [0], damage: 2 * 4 - 3 }, wins: 'finalBlow' },
  { name: 'guard: the human struck again and Willow holds no blow: pass',
    pos: answer({ willow: { wp: 1, lands: 'u', hand: ['grow'] }, human: { wp: 0 },
      stack: [['human', 'ignite'], ['willow', 'ignite'], ['human', 'ignite']] }), want: null },

  // Willow's own answer on top: the human passed without another blow.
  { name: 'guard: Willow\'s answer is the last card -> pass, Willow wins',
    pos: answer({ willow: { wp: 1, lands: 'u', hand: ['ignite'] }, human: { wp: 0 },
      stack: [['human', 'ignite'], ['willow', 'ignite']] }), want: null, wins: 'finalBlow' },

  // A window that opened with Willow below 1 as well (`both`): the last card decides.
  { name: 'both below 1 when the window opened, Willow at 0: one harvest, then the Ignite',
    pos: answer({ both: true, willow: { wp: 0, lands: 'uu', hand: ['ignite'] }, human: { wp: 0 },
      stack: [['human', 'ignite']] }),
    want: { harvest: [0], cast: [0], damage: 3 } },
  { name: 'both below 1 when the window opened: answer even if Willow would end at 1 or more',
    pos: answer({ both: true, willow: { wp: 3, hand: ['ignite'] }, human: { wp: 0 },
      stack: [['human', 'ignite']] }),
    want: { harvest: [], cast: [0], damage: 3 } },
];

// ─── The decisions ──────────────────────────────────────────────────────────

describe.each([P1, P2])('W2: chooseFinalBlow, Willow as %s and the striker', (W) => {
  it.each(titled(STRIKES))('%s', (_name, row) => {
    expect(chooseFinalBlow(position(row.pos, W), W)).toEqual(planOf(row, W));
  });

  it('on the window\'s empty stack it is finalBlowPlan', () => {
    for (const row of STRIKES.filter(r => (r.pos.stack ?? []).length === 0)) {
      const s = position(row.pos, W);
      expect(chooseFinalBlow(s, W), row.name).toEqual(finalBlowPlan(s, W));
    }
  });
});

describe.each([P1, P2])('W3: answerFinalBlow, Willow as %s and the striker\'s opponent', (W) => {
  it.each(titled(ANSWERS))('%s', (_name, row) => {
    expect(answerFinalBlow(position(row.pos, W), W)).toEqual(planOf(row, W));
  });
});

const DECISIONS = [
  ['chooseFinalBlow', STRIKES, chooseFinalBlow],
  ['answerFinalBlow', ANSWERS, answerFinalBlow],
] as const;

describe.each([P1, P2])('the same decision anywhere, pure and deterministic (Willow as %s)', (W) => {
  it.each(DECISIONS)('%s: the same on either player\'s turn and in any phase', (_name, rows, decide) => {
    for (const row of rows) {
      const s = position(row.pos, W);
      const variants: GameState[] = [
        position(row.pos, W, other(W)),
        { ...s, phase: 'play2' },
        { ...s, phase: 'combat', combatStep: 'blocks' },
        { ...s, phase: 'combat', combatStep: 'pre-damage' },
      ];
      for (const v of variants) expect(decide(deepFreeze(v), W), row.name).toEqual(planOf(row, W));
    }
  });

  it.each(DECISIONS)(
    '%s: a frozen state, a fresh copy and a second call agree; the input is unchanged; no clock or randomness',
    (_name, rows, decide) => {
      const random = vi.spyOn(Math, 'random');
      const now = vi.spyOn(Date, 'now');
      const seen: Array<{ name: string; want: FinalBlowPlan | null; got: unknown[]; unchanged: boolean }> = [];
      let calls: number[];
      try {
        for (const row of rows) {
          const s = position(row.pos, W);
          const before = JSON.stringify(s);
          const got = [decide(s, W), decide(structuredClone(s), W), decide(s, W)];
          seen.push({ name: row.name, want: planOf(row, W), got, unchanged: JSON.stringify(s) === before });
        }
        calls = [random.mock.calls.length, now.mock.calls.length];
      } finally {
        random.mockRestore();
        now.mockRestore();
      }
      expect(calls).toEqual([0, 0]);
      for (const { name, want, got, unchanged } of seen) {
        expect(unchanged, name).toBe(true);
        for (const result of got) expect(result, name).toEqual(want);
      }
    });
});

// ─── Only in the window, only with priority ─────────────────────────────────

describe.each([P1, P2])('when Willow decides at all (Willow as %s)', (W) => {
  const H = other(W);
  // Willow's window on its empty stack, and the human's window with its blow on the stack.
  const striking = position(strike({ willow: { wp: 0, lands: 'u', hand: ['ignite'] }, human: { wp: 2 } }), W);
  const answering = position(answer({ willow: { wp: 2, hand: ['ignite'] }, human: { wp: 0 }, stack: [['human', 'ignite']] }), W);
  // Willow's window, the human's answer on top: the shape of an answer, but Willow is the striker.
  const struckBack = position(strike({ willow: { wp: 0, lands: 'u', hand: ['ignite'] }, human: { wp: 1 },
    stack: [['willow', 'ignite'], ['human', 'ignite']] }), W);

  it('these positions have a decision, so the nulls below are not vacuous', () => {
    expect(chooseFinalBlow(striking, W)).not.toBeNull();
    expect(chooseFinalBlow(struckBack, W)).not.toBeNull();
    expect(answerFinalBlow(answering, W)).not.toBeNull();
  });

  it('guard: no window open -> null from both, though a lethal blow exists', () => {
    expect(finalBlowPlan({ ...striking, finalBlow: undefined }, W)).not.toBeNull();
    expect(chooseFinalBlow({ ...striking, finalBlow: undefined }, W)).toBeNull();
    expect(chooseFinalBlow({ ...striking, finalBlow: null } as unknown as GameState, W)).toBeNull();
    expect(answerFinalBlow({ ...answering, finalBlow: undefined }, W)).toBeNull();
  });

  it('guard: chooseFinalBlow only in Willow\'s own window, answerFinalBlow only in the human\'s', () => {
    expect(chooseFinalBlow(answering, W)).toBeNull();
    expect(answerFinalBlow(striking, W)).toBeNull();
    expect(answerFinalBlow(struckBack, W)).toBeNull();
  });

  it('guard: null while the human holds priority', () => {
    for (const s of [striking, struckBack]) expect(chooseFinalBlow({ ...s, priorityPlayer: H }, W)).toBeNull();
    expect(answerFinalBlow({ ...answering, priorityPlayer: H }, W)).toBeNull();
  });

  it('guard: answerFinalBlow is null on an empty stack: there is no blow to answer', () => {
    expect(answerFinalBlow({ ...answering, stack: [] }, W)).toBeNull();
  });

  it('guard: null once the game is over or aborted', () => {
    for (const end of [{ winner: W }, { winner: H }, { aborted: { why: 'desync' } }]) {
      expect(chooseFinalBlow({ ...striking, ...end }, W)).toBeNull();
      expect(chooseFinalBlow({ ...struckBack, ...end }, W)).toBeNull();
      expect(answerFinalBlow({ ...answering, ...end }, W)).toBeNull();
    }
  });

  it('guard: null for the other player, for a uid that is not a player, and for a window naming none', () => {
    expect(chooseFinalBlow(striking, H)).toBeNull();
    expect(answerFinalBlow(answering, H)).toBeNull();
    for (const s of [striking, struckBack, answering]) {
      expect(chooseFinalBlow({ ...s, priorityPlayer: STRANGER }, STRANGER)).toBeNull();
      expect(answerFinalBlow({ ...s, priorityPlayer: STRANGER }, STRANGER)).toBeNull();
    }
    expect(chooseFinalBlow({ ...striking, finalBlow: { uid: STRANGER, both: false } }, W)).toBeNull();
    expect(answerFinalBlow({ ...answering, finalBlow: { uid: STRANGER, both: false } }, W)).toBeNull();
  });
});

// ─── Played through the reducer ─────────────────────────────────────────────

/**
 * Willow plays `plan` (nothing, for null), then whoever holds priority passes until the
 * stack has resolved. Every move must be accepted. Until the window keeps priority with
 * the striker (plan E6), a cast hands priority to the human, who passes it back before
 * Willow's next cast; once E6 lands, that never happens.
 */
function playOut(start: GameState, plan: FinalBlowPlan | null, W: string, ctx: ApplyCtx): GameState {
  let s = start;
  const act = (actor: string, action: GameAction) => { s = accepted(run(applyAction, s, actor, action, ctx)); };
  for (const action of plan?.actions ?? []) {
    if (action.t === 'playCard' && s.priorityPlayer !== W) act(s.priorityPlayer, { t: 'passPriority' });
    act(W, action);
  }
  for (let passes = 0; s.stack.length > 0 && !s.winner; passes++) {
    if (passes >= 8) throw new Error('the stack did not resolve');
    act(s.priorityPlayer, { t: 'passPriority' });
  }
  return s;
}

describe.each([['local', local], ['online', online]] as const)('played with the reducer (%s)', (_mode, ctx) => {
  describe.each([P1, P2])('Willow as %s', (W) => {
    it.each(DECISIONS)('%s: Willow\'s moves are accepted, and Willow wins once everyone passes', (_name, rows, decide) => {
      const played = rows.filter(row => row.wins !== undefined);
      expect(played.length).toBeGreaterThan(0);
      for (const row of played) {
        for (const turn of [W, other(W)]) {
          const s = position(row.pos, W, turn);
          const plan = decide(s, W);
          expect(plan, row.name).toEqual(planOf(row, W));
          const end = playOut(s, plan, W, ctx());
          const where = `${row.name} (${turn}'s turn)`;
          expect(end.winner, where).toBe(W);
          expect(end.endReason, where).toBe(row.wins);
          if (plan) {
            const yard = getPlayerState(end, W).yard.map(c => c.id);
            expect(yard, where).toEqual(expect.arrayContaining([...plan.harvest, ...plan.cast]));
          }
        }
      }
    });
  });
});
