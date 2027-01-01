// The rules as scapecg.com tells them, played on the real engine, against Willow and online: its
// page "How to Play" (its rule book, src/rulebook.json in the root of this repository), whose headings
// stand here too, and its page "Cards". What it says of the steps of a turn, of priority and of the rituals
// is quoted word for word, as the titles of the tests that play it (`under`); the last tests hold the quotes
// against the rule book. Against Willow the game is freer than the book in one thing: what needs no priority
// (a landscape given up, two permanents or three cards for one) works while she has it too.
import { afterEach, describe, expect, it, vi } from 'vitest';
import rulebook from '../../../src/rulebook.json';
import type { ActionOf, ApplyCtx, GameAction } from '../../src/game/actions/types';
import { clockView } from '../../src/game/clock';
import { CARD_DEFS } from '../../src/game/constants';
import { createInitialGameState } from '../../src/game/engine';
import { getPending, opponentOf } from '../../src/game/pending';
import { LocalController } from '../../src/match/LocalController';
import { GameClock } from '../../src/match/local/clock';
import { WILLOW_UID } from '../../src/match/local/WillowDriver';
import { onlineGameConfig } from '../../src/net/contract';
import type { CardInstance, GameState } from '../../src/types';
import { chooseNew, resolveAll, resolveTop } from '../lib/stack';
import {
  MODES, P1, P2, card, expectIllegal, game as bareGame, ids, isIllegal, ok, player, viaReducer, type Setup, type Side,
} from './fixtures';

let n = 1000;
const c = (defId: string, patch: Partial<CardInstance> = {}) => card(`c${n++}`, defId, patch);
const many = (k: number, defId: string, patch: Partial<CardInstance> = {}) => Array.from({ length: k }, () => c(defId, patch));
/** A game in which both decks hold some cards, if the setup doesn't say what. */
const game = (setup: Setup = {}): GameState =>
  bareGame({ ...setup, p1: { deck: many(9, 'insect'), ...setup.p1 }, p2: { deck: many(9, 'insect'), ...setup.p2 } });
/** What lies in a zone, by the cards' names. */
const names = (cards: readonly CardInstance[]) => cards.map((x) => x.defId);
const wp = (s: GameState): number[] => [P1, P2].map((u) => player(s, u).willPower);
const hands = (s: GameState): number[] => [P1, P2].map((u) => player(s, u).hand.length);

type Heading = keyof typeof rulebook;
/** The sentences that are quoted here, by their heading. */
const quoted: Partial<Record<Heading, Set<string>>> = {};
/** Quotes what the rule book says under `heading`, for the title of the test that plays it. */
const under = (heading: Heading) => (words: string): string => {
  (quoted[heading] ??= new Set()).add(words);
  return words;
};

/** The steps in which both players may act. */
const STEPS = [
  { phase: 'draw' }, { phase: 'play1' }, { phase: 'combat', combatStep: 'pre' }, { phase: 'combat', combatStep: 'attacked' },
  { phase: 'combat', combatStep: 'pre-damage' }, { phase: 'combat', combatStep: 'after' }, { phase: 'play2' }, { phase: 'end' },
] as const satisfies readonly Setup[];

/** The moves of one kind of game. Each throws when the move is refused. */
function rules(ctx: ApplyCtx) {
  const act = (s: GameState, uid: string, action: GameAction): GameState => ok(viaReducer(s, uid, action, ctx));
  const refused = (s: GameState, uid: string, action: GameAction, why: RegExp) => expectIllegal(viaReducer(s, uid, action, ctx), why);
  /** `uid`, who has priority, passes. */
  const pass = (s: GameState, uid = s.priorityPlayer): GameState => act(s, uid, { t: 'passPriority' });
  /** Both pass over every card until the stack is empty. */
  const settle = (s: GameState): GameState => resolveAll(s, ctx).state;
  /** Every new Ancient that the game waits for is chosen. */
  const chosen = (s: GameState): GameState => chooseNew(s, ctx).state;
  /** A card of the hand onto the stack, once every new Ancient is chosen. If the other player has priority, they pass first. */
  const play = (from: GameState, uid: string, x: CardInstance, target?: string, pay?: ActionOf<'playCard'>['pay']): GameState => {
    const s = chosen(from);
    return act(s.priorityPlayer === uid ? s : pass(s), uid, { t: 'playCard', cardId: x.id, ...(target && { target }), ...(pay && { pay }) });
  };
  /** The same, and both pass. */
  const cast = (s: GameState, uid: string, x: CardInstance, target?: string): GameState => settle(play(s, uid, x, target));
  /** These cards one over the other, each by its player ('top': at the card under it). */
  const stackOf = (order: ReadonlyArray<readonly [who: string, defId: string, aim?: string]>, more: Setup = {}): GameState => {
    const cards = order.map(([, defId]) => c(defId));
    const handOf = (u: string) => cards.filter((_, i) => order[i][0] === u);
    const s = game({
      ...more,
      p1: { deck: many(6, 'landscape'), ...more.p1, hand: handOf(P1) },
      p2: { deck: many(6, 'landscape'), ...more.p2, hand: handOf(P2) },
    });
    return order.reduce((at, [who, defId, aim], i) =>
      play(at, who, cards[i], aim === 'top' ? at.stack.at(-1)!.id : aim, defId === 'wasp' ? { k: 'extraLandscape' } : undefined), s);
  };
  /** Who can cast an Ignite now. For tables at which both players hold one. */
  const able = (s: GameState): string[] => [P1, P2].filter((u) => {
    const ignite = player(s, u).hand.find((x) => x.defId === 'ignite')!;
    return !isIllegal(viaReducer(s, u, { t: 'playCard', cardId: ignite.id, target: 'opponent' }, ctx));
  });
  /** Both may act in this step, the turn player first. They pass, and the next step begins. */
  const bothMayAct = (s: GameState): GameState => {
    expect(able(s)).toEqual([s.currentTurn]);
    const passed = pass(s);
    expect(able(passed)).toEqual([opponentOf(s, s.currentTurn)]);
    return pass(passed);
  };
  /** The turn's next step, with nothing done in this one but passing. */
  const next = (s: GameState): GameState => {
    const step = (x: GameState) => `${x.turnNumber} ${x.phase} ${x.combatStep}`;
    let x = s;
    while (step(x) === step(s) && !x.pendingDamageChoice && !x.winner) x = pass(x);
    return x;
  };
  const until = (s: GameState, there: (x: GameState) => boolean): GameState => {
    let x = s;
    for (let i = 0; i < 12 && !there(x); i++) x = next(x);
    return x;
  };
  /** The turn player ends the turn, and the other player, who may act once more, passes. */
  const endTurn = (s: GameState): GameState => {
    const other = opponentOf(s, s.currentTurn);
    const last = act(s, s.currentTurn, { t: 'endTurn' });
    expect([last.phase, last.currentTurn, last.priorityPlayer, last.winner]).toEqual(['end', s.currentTurn, other, undefined]);
    const over = pass(last);
    if (!over.winner) expect(over.currentTurn).toBe(other);
    return over;
  };
  /** `action` is for P1's own play phases, with nothing on the stack, and refused at any other time. */
  const onlyInMyPlayPhase = (p1: Side, action: GameAction) => {
    const ignite = c('ignite');
    const at = (setup: Setup) => game({ ...setup, p1: { ...p1, hand: [ignite] } });
    for (const step of STEPS) {
      if (step.phase === 'play1' || step.phase === 'play2') act(at(step), P1, action);
      else refused(at(step), P1, action, /only in a main phase/);
    }
    refused(at({ turn: P2, priority: P1 }), P1, action, /only on your own turn/);
    refused(play(at({}), P1, ignite, 'opponent'), P1, action, /not while cards are on the stack/);
  };
  return { act, refused, pass, settle, chosen, play, cast, stackOf, able, bothMayAct, next, until, endTurn, onlyInMyPlayPhase };
}

describe.each(MODES)('START OF GAME, %s', (_mode, ctx) => {
  const { act, until } = rules(ctx);
  const start = () => {
    const s = act(createInitialGameState('r', P1, P2), P1, { t: 'selectAncient', defId: 'misty_isle' });
    return act(s, P2, { t: 'selectAncient', defId: 'smoldering_volcano' });
  };

  it('7 cards, 25 Will-Power and an Ancient of one\'s own choice', () => {
    const s = start();
    expect([P1, P2].map((u) => [player(s, u).hand.length, player(s, u).willPower, player(s, u).ancient?.defId]))
      .toEqual([[7, 25, 'misty_isle'], [7, 25, 'smoldering_volcano']]);
  });

  it('nobody draws on the first turn of the game', () => {
    const s = until(start(), (x) => x.phase === 'play1');
    expect(hands(s)).toEqual([7, 7]);
  });
});

describe.each(MODES)('PHASES OF TURN, %s', (_mode, ctx) => {
  const says = under('PHASES_OF_TURN');
  const { act, refused, pass, settle, play, cast, able, bothMayAct, until, endTurn } = rules(ctx);
  /** Each player holds an Ignite. */
  const table = (setup: Setup = {}): GameState =>
    game({ ...setup, p1: { hand: [c('ignite')], ...setup.p1 }, p2: { hand: [c('ignite')], ...setup.p2 } });

  it(says('Replenish: your landscapes and beings stand up again.'), () => {
    const tired = () => ({ battlefield: [c('landscape', { exhausted: true }), c('merfolk', { exhausted: true })] });
    const s = endTurn(game({ p1: tired(), p2: tired() }));
    expect([P1, P2].map((u) => player(s, u).battlefield.map((x) => x.exhausted))).toEqual([[true, true], [false, false]]);
  });

  it(says('Nobody can cast anything in this step.'), () => {
    const [ignite, cancel] = [c('ignite'), c('cancel')];
    const s = table({ phase: 'replenish', p1: { hand: [ignite, cancel], yard: many(10, 'insect') } });
    expect(able(s)).toEqual([]);
    const moves: GameAction[] = [
      { t: 'playCard', cardId: ignite.id, target: 'opponent' }, { t: 'exileCancel', cardId: cancel.id }, { t: 'useAncient' }, { t: 'lastBreath' },
    ];
    for (const move of moves) refused(s, P1, move, /not in the replenish phase/);
    expect(pass(s, P1).phase).toBe('draw');
  });

  it(says('Draw: each player draws a card.'), () => {
    const s = until(endTurn(game()), (x) => x.phase === 'draw');
    expect([hands(s), hands(until(s, (x) => x.phase === 'play1'))]).toEqual([[1, 1], [1, 1]]);
  });

  it(says('Then both players may act, the turn player first.'), () => {
    expect(bothMayAct(table({ phase: 'draw' })).phase).toBe('play1');
  });

  describe.each([
    [says('Play: the turn player may play landscapes and beings, only while nothing is on the stack. The phase ends when both players pass in a row with nothing on the stack.'), 'play1', 'play2'],
    [says('Play: a second play phase, like the first.'), 'play2', 'end'],
  ] as const)('%s', (_line, phase, then) => {
    it('the turn player plays them, and nobody else', () => {
      const [land, being, theirs] = [c('landscape'), c('insect'), [c('landscape'), c('insect')]];
      const setup: Setup = { phase, p1: { hand: [land, being] }, p2: { hand: theirs, battlefield: many(2, 'landscape') } };
      const s = cast(act(game(setup), P1, { t: 'playCard', cardId: land.id }), P1, being);
      expect(ids(player(s, P1).battlefield)).toEqual([land.id, being.id]);
      for (const x of theirs) refused(game({ ...setup, priority: P2 }), P2, { t: 'playCard', cardId: x.id }, /only on your own turn/);
    });

    it('neither over a card of the stack, whoever cast it', () => {
      const [land, being, mine, theirs] = [c('landscape'), c('insect'), c('ignite'), c('ignite')];
      const s = game({ phase, p1: { hand: [land, being, mine], battlefield: many(2, 'landscape') }, p2: { hand: [theirs] } });
      for (const over of [play(s, P1, mine, 'opponent'), pass(play(pass(s, P1), P2, theirs, 'opponent'), P2)]) {
        expect([over.priorityPlayer, over.stack.length]).toEqual([P1, 1]);
        for (const x of [land, being]) refused(over, P1, { t: 'playCard', cardId: x.id }, /not while cards are on the stack/);
        const empty = settle(over);
        for (const x of [land, being]) act(empty, P1, { t: 'playCard', cardId: x.id });
      }
    });

    it('both pass in a row and it ends; a pass counts no more once the other player has cast a card', () => {
      expect(bothMayAct(table({ phase })).phase).toBe(then);
      let answered = pass(table({ phase }), P1);
      answered = settle(play(answered, P2, player(answered, P2).hand[0], 'opponent'));
      expect([answered.phase, answered.priorityPlayer]).toEqual([phase, P1]);
      expect(pass(answered, P1).phase).toBe(phase);
      expect(pass(pass(answered, P1), P2).phase).toBe(then);
    });
  });

  it(says('Combat: both may act → attackers are chosen → both may act → blockers are chosen → the attacker says how unblocked damage counts → both may act → damage is dealt → both may act.'), () => {
    const [big, small, guard] = [c('pondus'), c('merfolk'), c('insect')];
    let s = table({ phase: 'combat', combatStep: 'pre', p1: { battlefield: [big, small] }, p2: { battlefield: [guard] } });
    s = bothMayAct(s);
    expect([s.combatStep, able(s)]).toEqual(['attackers', []]);
    s = pass(act(s, P1, { t: 'declareAttackers', cardIds: [big.id, small.id], on: true }), P1);
    expect(s.combatStep).toBe('attacked');
    s = bothMayAct(s);
    expect([s.combatStep, able(s)]).toEqual(['blocks', []]);
    s = act(act(s, P2, { t: 'declareBlockers', pairs: [[guard.id, small.id]] }), P2, { t: 'finishBlocks' });
    expect([s.combatStep, s.pendingDamageChoice, able(s)]).toEqual(['pre-damage', true, []]);
    s = act(s, P1, { t: 'chooseDamageMode', mode: 'additive' });
    expect(wp(s)).toEqual([25, 25]);
    s = bothMayAct(s);
    expect([s.combatStep, wp(s), names(player(s, P2).yard)]).toEqual(['after', [25, 25 - 3], ['insect']]);
    s = bothMayAct(s);
    expect(s.phase).toBe('play2');
  });

  it(says('Nobody can cast anything while the attackers or the blockers are chosen. Whoever chooses may still use the ritual zone, sacrifice landscapes, and discard 3 cards to draw one.'), () => {
    const ignite = c('ignite');
    for (const [combatStep, turn, why] of [['attackers', P1, /not while the attackers are chosen/], ['blocks', P2, /not while the blockers are chosen/]] as const) {
      const s = table({ phase: 'combat', combatStep, turn, priority: P1, p1: { hand: [ignite] } });
      expect(able(s)).toEqual([]);
      refused(s, P1, { t: 'playCard', cardId: ignite.id, target: 'opponent' }, why);
      const two = many(2, 'landscape');
      const stands = { ...s, p1State: { ...player(s, P1), battlefield: two } };
      const zone = two.reduce((at, x) => act(at, P1, { t: 'ritualAdd', cardId: x.id }), stands);
      expect(names(player(act(zone, P1, { t: 'ritualDraw' }), P1).yard)).toEqual(['landscape', 'landscape']);
      expect(wp(act(stands, P1, { t: 'sacrificeLandscape', cardId: two[0].id }))[0]).toBe(wp(stands)[0] + 1);
      const three = many(3, 'insect');
      const held = act({ ...s, p1State: { ...player(s, P1), hand: three } }, P1, { t: 'discardThree', cardIds: [three[0].id, three[1].id, three[2].id] });
      expect([player(held, P1).hand.length, player(held, P1).yard.length]).toEqual([1, 3]);
    }
  });

  it(says('End: both players may act once more. Then the turn passes to the other player.'), () => {
    const s = bothMayAct(table({ phase: 'end' }));
    expect([s.currentTurn, s.turnNumber]).toEqual([P2, 6]);
    // The turn player may end the turn from a play phase: that is their pass in the end step.
    const ended = act(table(), P1, { t: 'endTurn' });
    expect([ended.phase, ended.currentTurn, able(ended)]).toEqual(['end', P1, [P2]]);
    const answered = settle(play(ended, P2, player(ended, P2).hand[0], 'opponent'));
    expect([answered.phase, answered.currentTurn, answered.priorityPlayer]).toEqual(['end', P1, P1]);
    expect(pass(pass(answered, P1), P2).currentTurn).toBe(P2);
  });
});

describe.each(MODES)('DURING PLAY PHASE, %s', (_mode, ctx) => {
  const { act, refused, settle, play, until, endTurn } = rules(ctx);
  /** Turn after turn, with nothing done in them. */
  const turns = (s: GameState, k: number): GameState => {
    let x = s;
    for (let i = 0; i < k; i++) x = endTurn(until(x, (y) => y.phase === 'play1'));
    return x;
  };

  it.each([[1, 1], [2, 2], [3, 3], [5, 3]])('in a player\'s turn %i they may play %i landscapes', (turn, most) => {
    let s = game({ p1: { hand: many(5, 'landscape') }, patch: { p1TurnCount: turn } });
    for (let i = 0; i < most; i++) s = act(s, P1, { t: 'playCard', cardId: player(s, P1).hand[0].id });
    refused(s, P1, { t: 'playCard', cardId: player(s, P1).hand[0].id }, /that card cannot be played now/);
    expect(player(s, P1).battlefield).toHaveLength(most);
  });

  const attacksAtOnce = (defId: string) => {
    const being = c(defId);
    const s = settle(play(
      game({ p1: { hand: [being], battlefield: many(5, 'landscape') } }), P1, being, undefined, defId === 'wasp' ? { k: 'extraLandscape' } : undefined,
    ));
    const attacking = act(until(s, (x) => x.combatStep === 'attackers'), P1, { t: 'declareAttackers', cardIds: [being.id], on: true });
    expect(player(attacking, P1).attackers).toEqual([being.id]);
  };
  it('a being may attack in the turn it is played: an Insect', () => attacksAtOnce('insect'));
  it('... a Wasp too', () => attacksAtOnce('wasp'));

  it('three own turns without a landscape played: one from the deck comes into play, exhausted, at the end step', () => {
    const s = game({ p1: { deck: [...many(9, 'insect'), ...many(3, 'landscape')] } });
    expect(player(turns(s, 4), P1).battlefield).toEqual([]);
    expect(player(turns(s, 5), P1).battlefield.map((x) => [x.defId, x.exhausted])).toEqual([['landscape', true]]);
  });

  it('three own turns without a spell cast: a card more at the next replenish', () => {
    const s = until(turns(game({ p1: { deck: many(30, 'insect') }, p2: { deck: many(30, 'insect') } }), 6), (x) => x.phase === 'play1');
    expect(hands(s)).toEqual([6 + 1, 6]); // the other player's comes in the next turn
  });
});

describe.each(MODES)('COMBAT PHASE, %s', (_mode, ctx) => {
  const says = under('COMBAT_PHASE');
  const { act, refused, pass, settle, play, able, bothMayAct, next } = rules(ctx);
  /** P1 attacks with a Pondus and a Cephalodon, of power 3 and 4. P2 has an Insect, and lets both through. */
  const attack = () => {
    const [pondus, cephalodon, spike] = [c('pondus'), c('cephalodon'), c('spike')];
    let s = game({
      phase: 'combat', combatStep: 'attackers',
      p1: { hand: [c('ignite')], battlefield: [pondus, cephalodon] }, p2: { hand: [c('ignite'), spike], battlefield: [c('insect')] },
    });
    s = next(next(act(s, P1, { t: 'declareAttackers', cardIds: [pondus.id, cephalodon.id], on: true })));
    expect(s.combatStep).toBe('blocks');
    return { s: act(s, P2, { t: 'finishBlocks' }), cephalodon, spike };
  };

  it.each([['added', 'additive', 7], ['multiplied', 'multiplicative', 12]] as const)(
    `${says('After the blocks, the attacking player decides whether the damage of the unblocked beings is added together or multiplied.')} (%s)`,
    (_how, mode, damage) => {
      const { s } = attack();
      refused(s, P2, { t: 'chooseDamageMode', mode }, /only the attacker chooses the damage mode/);
      const chosen = act(s, P1, { t: 'chooseDamageMode', mode });
      expect(wp(chosen)).toEqual([25, 25]);
      expect(wp(bothMayAct(chosen))).toEqual([25, 25 - damage]);
    },
  );

  it(says('Both players may still act before it is dealt.'), () => {
    const { s, cephalodon, spike } = attack();
    const chosen = act(s, P1, { t: 'chooseDamageMode', mode: 'additive' });
    expect(able(chosen)).toEqual([P1]);
    // P2's Spike kills the Cephalodon: only the Pondus is left to deal damage.
    const shot = settle(play(pass(chosen, P1), P2, spike, cephalodon.id));
    expect([shot.combatStep, wp(shot)]).toEqual(['pre-damage', [25, 25 - 3]]);
    expect(wp(bothMayAct(shot))).toEqual([25, 25 - 3 - 3]);
  });

  it('a being that lies in its player\'s ritual zone can come back and block: the blockers are chosen all the same', () => {
    const [attacker, guard] = [c('merfolk'), c('merfolk')];
    const s = game({ phase: 'combat', combatStep: 'attackers', p1: { battlefield: [attacker] }, p2: { willPower: 2, ritualZone: [guard] } });
    const attacked = next(next(act(s, P1, { t: 'declareAttackers', cardIds: [attacker.id], on: true })));
    expect(attacked.combatStep).toBe('blocks');
    const back = act(attacked, P2, { t: 'ritualRemove', cardId: guard.id });
    const blocked = act(act(back, P2, { t: 'declareBlockers', pairs: [[guard.id, attacker.id]] }), P2, { t: 'finishBlocks' });
    expect([blocked.pendingDamageChoice, wp(next(blocked))]).toEqual([undefined, [25, 2]]);
    // With no being anywhere there is nobody to block with.
    const alone = game({ phase: 'combat', combatStep: 'attackers', p1: { battlefield: [attacker] }, p2: { ritualZone: [c('landscape')] } });
    expect(next(next(act(alone, P1, { t: 'declareAttackers', cardIds: [attacker.id], on: true }))).combatStep).toBe('pre-damage');
  });
});

describe.each(MODES)('GENERAL, %s', (mode, ctx) => {
  const says = under('GENERAL');
  const { act, refused, pass, cast, settle, play } = rules(ctx);

  it(says('All non-being spells can be played anytime a player has priority.'), () => {
    for (const step of STEPS) for (const turn of [P1, P2]) for (const defId of ['ignite', 'spike', 'grow']) {
      const [spell, target] = [c(defId), defId === 'grow' ? undefined : 'opponent'];
      const at = (priority: string) => game({ ...step, turn, priority, p1: { hand: [spell] } });
      expect(play(at(P1), P1, spell, target).stack, `${defId}, ${JSON.stringify(step)}`).toHaveLength(1);
      refused(at(P2), P1, { t: 'playCard', cardId: spell.id, ...(target && { target }) }, /you do not hold priority/);
    }
  });

  it(says('As in Magic, you keep priority after you cast a card; when both players pass in a row, only the top card of the stack resolves, and then both may act again, the turn player first.'), () => {
    const [mine, theirs] = [many(3, 'ignite'), many(2, 'spike')];
    const casts = (s: GameState, uid: string, x: CardInstance) => act(s, uid, { t: 'playCard', cardId: x.id, target: 'opponent' });
    // P2's turn. P1 casts two Ignites in a row, and P2's Spike comes over them.
    let s = casts(casts(game({ turn: P2, priority: P1, p1: { hand: mine }, p2: { hand: theirs } }), P1, mine[0]), P1, mine[1]);
    s = casts(pass(s, P1), P2, theirs[0]);
    expect([s.priorityPlayer, wp(s)]).toEqual([P2, [25 - 2, 25 - 3]]);
    s = pass(pass(s, P2), P1);
    expect([s.stack.map((e) => e.cardInstanceId), s.priorityPlayer, wp(s)]).toEqual([[mine[0].id, mine[1].id], P2, [25 - 2 - 4, 25 - 3]]);
    // Both may act again: P2, whose turn it is, and after their pass P1.
    expect(casts(s, P2, theirs[1]).stack).toHaveLength(3);
    expect(casts(pass(s, P2), P1, mine[2]).stack).toHaveLength(3);
    s = pass(pass(s, P2), P1);
    expect([s.stack.map((e) => e.cardInstanceId), s.priorityPlayer, wp(s)]).toEqual([[mine[0].id], P2, [25 - 2 - 4, 25 - 3 - 3]]);
  });

  it(says('Beings and landscapes are played in your own play phase, with nothing on the stack.'), () => {
    const cards = [c('insect'), c('landscape')];
    for (const step of STEPS) for (const turn of [P1, P2]) for (const x of cards) {
      const s = game({ ...step, turn, priority: P1, p1: { hand: cards, battlefield: many(1, 'landscape') } });
      const move = { t: 'playCard', cardId: x.id } as const;
      if (turn === P1 && (step.phase === 'play1' || step.phase === 'play2')) act(s, P1, move);
      else refused(s, P1, move, turn === P1 ? /only in a main phase/ : /only on your own turn/);
    }
  });

  it.each([P1, P2])(`${says('You may sacrifice landscapes whenever you have priority, on either player\'s turn.')} (%s's)`, (turn) => {
    const l = c('landscape');
    const s = act(game({ turn, priority: P1, p1: { battlefield: [l] } }), P1, { t: 'sacrificeLandscape', cardId: l.id });
    expect([player(s, P1).willPower, s.stack.length, s.priorityPlayer]).toEqual([26, 0, P1]);
  });

  it('... while the other player has priority only against Willow: online each move is for the player the game waits for', () => {
    const l = c('landscape');
    const [s, give] = [game({ turn: P2, p1: { battlefield: [l] } }), { t: 'sacrificeLandscape', cardId: l.id } as const];
    if (mode === 'online') refused(s, P1, give, /it is not your turn/);
    else expect(player(act(s, P1, give), P1).willPower).toBe(26);
  });

  it('a landscape can be exhausted for a being and then given up in the same turn', () => {
    const [l, b] = [c('landscape'), c('insect')];
    const s = cast(game({ p1: { hand: [b], battlefield: [l] } }), P1, b);
    expect(player(act(s, P1, { t: 'sacrificeLandscape', cardId: l.id }), P1).willPower).toBe(26);
  });

  describe(says('TWO FOR A CARD: whenever you have priority, on either player\'s turn, put two permanents you control with the same name into your ritual zone (two landscapes, or two beings with the same name). Give both up to draw one card.'), () => {
    it.each(['landscape', 'merfolk'])('two of the name %s', (defId) => {
      const [a, b] = many(2, defId);
      let s = game({ p1: { battlefield: [a, b], deck: many(2, 'insect') } });
      for (const x of [a, b]) s = act(s, P1, { t: 'ritualAdd', cardId: x.id });
      s = act(s, P1, { t: 'ritualDraw' });
      expect([names(player(s, P1).hand), ids(player(s, P1).yard)]).toEqual([['insect'], [a.id, b.id]]);
    });

    it('not two of different names', () => {
      const [a, b] = [c('merfolk'), c('insect')];
      const s = act(game({ p1: { battlefield: [a, b] } }), P1, { t: 'ritualAdd', cardId: a.id });
      refused(s, P1, { t: 'ritualAdd', cardId: b.id }, /that card fits no ritual here/);
      refused(s, P1, { t: 'ritualDraw' }, /does not hold two cards of one name/);
    });

    it('in the other player\'s turn, over a Spike at one of them', () => {
      const [spike, [a, b]] = [c('spike'), many(2, 'merfolk')];
      let s = game({ turn: P2, p1: { battlefield: [a, b] }, p2: { hand: [spike] } });
      s = pass(play(s, P2, spike, a.id), P2);
      for (const x of [a, b]) s = act(s, P1, { t: 'ritualAdd', cardId: x.id });
      expect(ids(player(settle(s), P1).yard)).toEqual([a.id]); // what lies in the ritual zone is in play, so the Spike finds it there
      s = settle(act(s, P1, { t: 'ritualDraw' }));
      expect([player(s, P1).hand.length, ids(player(s, P1).yard)]).toEqual([1, [a.id, b.id]]);
    });
  });

  it.each([P1, P2])(`${says('Whenever you have priority, on either player\'s turn, you may discard 3 cards and draw a card.')} (%s's)`, (turn) => {
    const hand = many(4, 'landscape');
    const s = act(game({ turn, priority: P1, p1: { hand } }), P1, { t: 'discardThree', cardIds: [hand[0].id, hand[1].id, hand[3].id] });
    expect([names(player(s, P1).hand), ids(player(s, P1).yard)]).toEqual([['landscape', 'insect'], [hand[0].id, hand[1].id, hand[3].id]]);
  });

  it('a Cancel may be exiled for its 3 Will-Power and a new Ancient', () => {
    const cancel = c('cancel');
    let s = act(game({ p1: { hand: [cancel], ancient: null } }), P1, { t: 'exileCancel', cardId: cancel.id });
    expect([player(s, P1).willPower, ids(player(s, P1).exile), s.stack]).toEqual([22, [cancel.id], []]);
    s = act(s, P1, { t: 'reselectAncient', defId: 'misty_isle' });
    expect(player(s, P1).ancient?.defId).toBe('misty_isle');
  });

  it('nobody answers an Ancient', () => {
    expect(act(game(), P1, { t: 'useAncient' }).priorityPlayer).toBe(P1);
  });

  it(says('Giving up beings, and every ritual made in the ritual zone, happens at once: it doesn\'t use the stack, and nobody can respond to it.'), () => {
    const [insects, l, ignite, merfolk] = [many(2, 'insect'), many(2, 'landscape'), c('ignite'), c('merfolk')];
    const [being, land] = [c('merfolk'), c('landscape')];
    const s = game({ p1: { hand: [ignite], battlefield: [...insects, ...l, merfolk], yard: [being, land] }, p2: { hand: [c('ignite')] } });
    const lay = (at: GameState, cards: readonly CardInstance[]) => cards.reduce((x, card) => act(x, P1, { t: 'ritualAdd', cardId: card.id }), at);
    for (const done of [
      act(s, P1, { t: 'cultivate', yardBeingId: being.id, sacrificeIds: ids(insects) }),
      act(s, P1, { t: 'nourish', beingId: insects[0].id, yardLandscapeId: land.id }),
      act(lay(s, insects), P1, { t: 'ritualDraw' }),
      act(act(lay(s, [...l, ignite, merfolk]), P1, { t: 'ritualForm' }), P1, { t: 'resolveRitualTarget', target: 'opponent' }),
    ]) {
      expect([done.stack, done.priorityPlayer]).toEqual([[], P1]);
      refused(done, P2, { t: 'playCard', cardId: player(done, P2).hand[0].id, target: 'opponent' }, /you do not hold priority/);
    }
  });
});

describe.each(MODES)('HOW TO WIN, %s', (_mode, ctx) => {
  const { act, cast, endTurn } = rules(ctx);
  const deep = () => ({ deck: many(5, 'insect'), battlefield: many(1, 'landscape') });

  it('the opponent has no landscape in play at their end step, after they have had one', () => {
    const s = (hadLandscape: boolean) => game({ turn: P2, phase: 'play2', p1: deep(), p2: { ...deep(), battlefield: [], hadLandscape } });
    expect(endTurn(s(true))).toMatchObject({ winner: P1, endReason: 'noLandscapes' });
    expect(endTurn(s(false)).winner).toBeUndefined();
  });

  it('... or at the end of one\'s own turn; with none on either side the turn player wins', () => {
    const none = { ...deep(), battlefield: [], hadLandscape: true };
    const over = (p1: Setup['p1'], p2: Setup['p2'], turn = P2) => endTurn(game({ turn, phase: 'play2', p1, p2 }));
    expect(over(none, deep())).toMatchObject({ winner: P2, endReason: 'noLandscapes' });
    expect(over({ ...none, hadLandscape: false }, deep()).winner).toBeUndefined();
    expect(over(none, none)).toMatchObject({ winner: P2, endReason: 'noLandscapes' });
    expect(over(none, none, P1)).toMatchObject({ winner: P1, endReason: 'noLandscapes' });
  });

  it('... after what the turn\'s end brings: a landscape of the deck saves its player, and an empty deck wins first', () => {
    const none = { ...deep(), battlefield: [], hadLandscape: true };
    const over = (p2: Setup['p2'], p1: Setup['p1'] = deep()) => endTurn(game({ turn: P2, phase: 'play2', p1, p2 }));
    expect(over({ ...none, deck: [c('insect'), c('landscape')], turnsWithoutLandscape: 2 }).winner).toBeUndefined();
    expect(over({ ...none, deck: [] })).toMatchObject({ winner: P2, endReason: 'deck' });
    // One that waits in the ritual zone is in play.
    expect(over(deep(), { ...none, ritualZone: many(1, 'landscape') }).winner).toBeUndefined();
  });

  it('the opponent\'s Will-Power is below 1', () => {
    const spike = c('spike');
    const s = game({ p1: { ...deep(), hand: [spike] }, p2: { ...deep(), willPower: 4 } });
    expect(cast(s, P1, spike, 'opponent').winner).toBe(P1);
  });

  it('the tenth landscape comes into play under one\'s control', () => {
    const l = c('landscape');
    expect(act(game({ p1: { hand: [l], battlefield: many(9, 'landscape') } }), P1, { t: 'playCard', cardId: l.id }).winner).toBe(P1);
  });

  it('one\'s turn begins with one of each permanent in play and one of each spell in the yard', () => {
    const battlefield = ['landscape', 'insect', 'merfolk', 'pondus', 'cephalodon', 'shroon', 'wasp'].map((d) => c(d));
    const yard = ['ignite', 'spike', 'grow', 'cancel'].map((d) => c(d));
    const s = (p1: Setup['p1']) => game({ turn: P2, phase: 'play2', p1: { ...deep(), battlefield, yard, ...p1 }, p2: deep() });
    expect(endTurn(s({}))).toMatchObject({ winner: P1, endReason: 'everyKind' });
    expect(endTurn(s({ yard: yard.slice(1) })).winner).toBeUndefined();
    expect(endTurn(s({ battlefield: battlefield.slice(0, 6) })).winner).toBeUndefined();
  });

  it('Field of Imagination for the fifth time', () => {
    const s = game({ p1: { ...deep(), ancient: c('field_of_imagination') }, p2: deep(), patch: { p1FieldOfImaginationSacCount: 4 } });
    expect(act(s, P1, { t: 'useAncient' }).winner).toBe(P1);
  });

  it('no card is left in one\'s deck at one\'s end step', () => {
    const s = game({ phase: 'play2', p1: { ...deep(), deck: [] }, p2: deep() });
    expect(endTurn(s)).toMatchObject({ winner: P1, endReason: 'deck' });
  });
});

describe.each(MODES)('CASTING, %s', (_mode, ctx) => {
  const says = under('CASTING');
  const { act, refused, cast, chosen, play, settle, until, endTurn, stackOf } = rules(ctx);

  it.each([['insect', 1], ['merfolk', 2], ['pondus', 3], ['cephalodon', 4], ['shroon', 5]])('%s: %i landscapes', (defId, cost) => {
    const being = c(defId);
    const withLands = (k: number) => game({ p1: { hand: [being], battlefield: many(k, 'landscape') } });
    refused(withLands(cost - 1), P1, { t: 'playCard', cardId: being.id }, /that card cannot be played now/);
    expect(player(act(withLands(cost), P1, { t: 'playCard', cardId: being.id }), P1).battlefield.filter((x) => x.exhausted)).toHaveLength(cost);
  });

  it('a Wasp: three landscapes, or two and a discarded card, or two and one given up', () => {
    const [wasp, other] = [c('wasp'), c('insect')];
    const withLands = (k: number) => game({ p1: { hand: [wasp, other], battlefield: many(k, 'landscape') } });
    refused(withLands(3), P1, { t: 'playCard', cardId: wasp.id }, /Wasp needs its alternate cost/);
    const three = act(withLands(3), P1, { t: 'playCard', cardId: wasp.id, pay: { k: 'extraLandscape' } });
    expect(player(three, P1).battlefield.filter((x) => x.exhausted)).toHaveLength(3);
    const two = act(withLands(2), P1, { t: 'playCard', cardId: wasp.id, pay: { k: 'discard', cardId: other.id } });
    expect([player(two, P1).battlefield.filter((x) => x.exhausted).length, ids(player(two, P1).yard)]).toEqual([2, [other.id]]);
    // One that has been exhausted can be given up in the same turn, so two are enough. It brings no Will-Power.
    for (const k of [2, 3]) {
      const s = act(withLands(k), P1, { t: 'playCard', cardId: wasp.id, pay: { k: 'sacrificeLandscape' } });
      expect([player(s, P1).battlefield.map((x) => x.exhausted), names(player(s, P1).yard), player(s, P1).willPower])
        .toEqual([k === 2 ? [true] : [true, false], ['landscape'], 25]);
    }
    refused(withLands(1), P1, { t: 'playCard', cardId: wasp.id, pay: { k: 'sacrificeLandscape' } }, /that card cannot be played now/);
  });

  it.each([['ignite', 1], ['spike', 3], ['grow', 3]])('%s: %i Will-Power', (defId, cost) => {
    const spell = c(defId);
    const s = act(game({ p1: { hand: [spell] } }), P1, { t: 'playCard', cardId: spell.id, ...(defId === 'grow' ? {} : { target: 'opponent' }) });
    expect(player(s, P1).willPower).toBe(25 - cost);
  });

  it('cancel: 3 Will-Power', () => {
    const [cancel, theirs] = [c('cancel'), c('ignite')];
    const s = play(game({ turn: P2, p1: { hand: [cancel] }, p2: { hand: [theirs] } }), P2, theirs, 'opponent');
    expect(player(play(s, P1, cancel, s.stack[0].id), P1).willPower).toBe(22);
  });

  it('the second Grow of a turn costs twice as much, the third three times, for each player by themselves', () => {
    const [a, b, d, theirs, later] = many(5, 'grow');
    const own = { hand: [a, b, d, later], deck: many(9, 'landscape'), willPower: 40 };
    let s = cast(cast(game({ p1: own, p2: { hand: [theirs] } }), P1, a), P1, b);
    expect(player(s, P1).willPower).toBe(40 - 3 - 6);
    s = play(play(s, P1, d), P2, theirs);
    expect(wp(s)).toEqual([40 - 3 - 6 - 9, 25 - 3]);
    s = until(endTurn(chosen(settle(s))), (x) => x.phase === 'play1');
    s = until(endTurn(s), (x) => x.phase === 'play1');
    expect(player(play(s, P1, later), P1).willPower).toBe(40 - 3 - 6 - 9 - 3);
  });

  it.each([P1, P2])(`${says('When a Grow resolves, its landscape comes into play, and then whoever cast it chooses a new Ancient, before the next card of the stack resolves.')} (%s's turn)`, (turn) => {
    const [ignite, grow] = [c('ignite'), c('grow')];
    const [lower, upper] = [{ hand: [ignite] }, { hand: [grow], deck: many(3, 'landscape') }];
    for (const grower of [P1, P2]) {
      const other = opponentOf(game(), grower);
      const table = grower === P1 ? { p1: upper, p2: lower } : { p1: lower, p2: upper };
      let s = resolveTop(play(play(game({ turn, ...table }), other, ignite, 'opponent'), grower, grow), ctx).state;
      expect([names(player(s, grower).battlefield), s.stack.length, getPending(s)]).toEqual([['landscape'], 1, { kind: 'newAncient', actors: [grower] }]);
      for (const u of [P1, P2]) refused(s, u, { t: 'passPriority' }, /new Ancient first/);
      s = act(s, grower, { t: 'reselectAncient', defId: 'nest_of_swarm' });
      expect([player(s, grower).ancient?.defId, player(s, grower).willPower, s.stack.length]).toEqual(['nest_of_swarm', 22, 1]);
      expect(player(settle(s), grower).willPower).toBe(20);
    }
  });

  it(says('The choice waits only while that Grow is part of the stack ritual Grow, Grow, which may still stop it.'), () => {
    // Over P1's Insect: P2's Grow resolves on top of P1's, and nobody is asked. P2's Cancel at P1's Grow ends the ritual, and P2 chooses.
    const [insect, mine, theirs, cancel] = [c('insect'), c('grow'), c('grow'), c('cancel')];
    let s = game({ p1: { hand: [insect, mine], battlefield: many(1, 'landscape') }, p2: { hand: [theirs, cancel] } });
    s = resolveTop(play(play(play(s, P1, insect), P1, mine), P2, theirs), ctx).state;
    expect([s.stack.length, getPending(s)?.kind]).toEqual([2, 'stack']);
    s = resolveTop(play(s, P2, cancel, s.stack[1].id), ctx).state;
    expect([s.stack.length, getPending(s)]).toEqual([1, { kind: 'newAncient', actors: [P2] }]);
  });

  it(says('An Ignite deals 2 damage, and 1 more for each other Ignite that either player has cast since the stack was last empty and that no Cancel takes.'), () => {
    // P2's Ignite counts for P1's, which has a Cancel over it: that one takes P2's.
    const at = [[P2, 'ignite', 'opponent'], [P1, 'ignite', 'opponent']] as const;
    expect(wp(settle(stackOf(at)))).toEqual([25 - 1 - 3, 25 - 1 - 3]);
    const [theirs, mine, cancel] = [c('ignite'), c('ignite'), c('cancel')];
    let s = play(game({ turn: P2, p1: { hand: [mine, cancel] }, p2: { hand: [theirs] } }), P2, theirs, 'opponent');
    const aimed = s.stack[0].id;
    s = play(play(s, P1, mine, 'opponent'), P1, cancel, aimed);
    expect(wp(settle(s))).toEqual([25 - 1 - 3, 25 - 1 - 2]);
    // One that has resolved still counts, as long as the stack has not been empty.
    const [grow, first, second] = [c('grow'), c('ignite'), c('ignite')];
    s = play(play(game({ p1: { hand: [grow, first, second] } }), P1, grow), P1, first, 'opponent');
    s = resolveTop(s, ctx).state;
    expect([s.stack.length, wp(s)]).toEqual([1, [25 - 3 - 1, 25 - 2]]);
    expect(wp(settle(play(s, P1, second, 'opponent')))).toEqual([25 - 3 - 1 - 1, 25 - 2 - 3]);
  });

  it.each([[1, [2]], [2, [3, 3]], [3, [4, 4, 4]]])('%i Ignite(s) on the stack deal %j, whoever cast them', (count, damage) => {
    const ignites = many(count, 'ignite');
    const own = ignites.filter((_, i) => i % 2 === 0);
    let s = game({ p1: { hand: own }, p2: { hand: ignites.filter((x) => !own.includes(x)) } });
    for (const x of ignites) s = play(s, own.includes(x) ? P1 : P2, x, 'opponent');
    s = settle(s);
    const total = (cards: readonly unknown[]) => cards.length * damage[0];
    expect([player(s, P2).willPower, player(s, P1).willPower])
      .toEqual([25 - total(own) - (count - own.length), 25 - total(ignites.slice(own.length)) - own.length]);
  });

  it.each([['ignite', 2], ['spike', 4]])('%s: %i damage to any target, a being of one\'s own too', (defId, damage) => {
    const [spell, own, theirs] = [c(defId), c('shroon'), c('shroon')];
    const s = game({ p1: { hand: [spell], battlefield: [own] }, p2: { battlefield: [theirs] } });
    expect(player(cast(s, P1, spell, 'opponent'), P2).willPower).toBe(25 - damage);
    expect(player(cast(s, P1, spell, theirs.id), P2).battlefield[0].counters).toBe(damage);
    expect(player(cast(s, P1, spell, own.id), P1).battlefield[0].counters).toBe(damage);
  });
});

describe.each(MODES)('RITUAL, %s', (_mode, ctx) => {
  const says = under('RITUAL');
  const { act, refused, settle, play, stackOf } = rules(ctx);

  it(says('A stack ritual happens by itself when its cards are put on the stack one right after the other, in the order shown, by either player.'), () => {
    // Grow, Cancel: each player draws a card.
    for (const [a, b] of [[P1, P1], [P1, P2], [P2, P1], [P2, P2]]) expect(hands(settle(stackOf([[a, 'grow'], [b, 'cancel', 'top']]))), `${a}, ${b}`).toEqual([1, 1]);
    const landscape = { p1: { battlefield: many(1, 'landscape') } };
    expect(hands(settle(stackOf([[P1, 'insect'], [P2, 'cancel', 'top'], [P1, 'grow']], landscape)))).toEqual([0, 0]);
    expect(hands(settle(stackOf([[P1, 'grow'], [P1, 'ignite', 'opponent'], [P2, 'cancel', 'top']])))).toEqual([0, 0]);
  });

  it(says('It happens after the last card of the stack has resolved.'), () => {
    let s = stackOf([[P1, 'insect'], [P1, 'grow'], [P2, 'cancel', 'top']], { p1: { battlefield: many(1, 'landscape') } });
    s = resolveTop(s, ctx).state;
    expect([names(player(s, P1).yard), s.stack.map((e) => e.cardDefId), hands(s)]).toEqual([['grow'], ['insect'], [0, 0]]);
    s = resolveTop(s, ctx).state;
    expect([names(player(s, P1).battlefield), s.stack, hands(s)]).toEqual([['landscape', 'insect'], [], [1, 1]]);
  });

  it(says('A countered card breaks the ritual, unless the Cancel that countered it is part of the same ritual.'), () => {
    // Ignite, Ignite, Grow: P2 keeps both landscapes when P2 counters the upper Ignite.
    const [a, b, grow, cancel] = [c('ignite'), c('ignite'), c('grow'), c('cancel')];
    let s = game({ p1: { hand: [a, b, grow] }, p2: { hand: [cancel], battlefield: many(2, 'landscape') } });
    s = play(play(s, P1, a, 'opponent'), P1, b, 'opponent');
    const aimed = s.stack[1].id;
    s = play(s, P1, grow);
    expect(player(settle(s), P2).battlefield).toHaveLength(1);
    expect(player(settle(play(s, P2, cancel, aimed)), P2).battlefield).toHaveLength(2);
    // A flyer, Cancel, Ignite: that Cancel may take the flyer.
    const storm = settle(stackOf([[P1, 'wasp'], [P2, 'cancel', 'top'], [P1, 'ignite', 'opponent']], { p1: { battlefield: many(3, 'landscape') } }));
    expect([names(player(storm, P1).yard), names(player(storm, P1).battlefield).at(-1)]).toEqual([['ignite', 'wasp'], 'flyer_token']);
  });

  it(says('One stack makes at most one ritual: the first in the list of stack rituals, and if that one was made twice, the earlier one.'), () => {
    // Ignite, Ignite, Grow, and one more Grow of the other player's. P2's landscape is destroyed (their Grow brings one),
    // and both still choose a new Ancient: Grow, Grow comes later in the list.
    const [land, ...order] = [c('landscape'), [P1, 'ignite', 'opponent'], [P1, 'ignite', 'opponent'], [P1, 'grow'], [P2, 'grow']] as const;
    const s = settle(stackOf(order, { p2: { battlefield: [land] } }));
    expect([names(player(s, P2).battlefield), ids(player(s, P2).yard).includes(land.id)]).toEqual([['landscape'], true]);
    expect([P1, P2].map((u) => player(s, u).needsNewAncient)).toEqual([true, true]);
    // The same ritual by P1 and then by P2: P2 alone loses a landscape. Each has got one from their Grow.
    const wave = (u: string) => [[u, 'ignite', 'opponent'], [u, 'ignite', 'opponent'], [u, 'grow']] as const;
    const twice = settle(stackOf([...wave(P1), ...wave(P2)], { p1: { battlefield: many(2, 'landscape') }, p2: { battlefield: many(2, 'landscape') } }));
    expect([P1, P2].map((u) => player(twice, u).battlefield.length)).toEqual([3, 2]);
  });

  it(says('An action ritual works only on your own turn.'), () => {
    const [l, ignite, wasps] = [many(2, 'landscape'), c('ignite'), many(2, 'wasp')];
    const theirTurn = (p1: Side) => game({ turn: P2, priority: P1, p1, p2: { battlefield: [c('shroon')] } });
    let s = theirTurn({ battlefield: [], ritualZone: l, hand: [ignite] });
    refused(s, P1, { t: 'ritualAdd', cardId: ignite.id }, /in the other turn only two permanents of one name go there/);
    // Two flyers of one name are only two of one name there, for a card.
    s = theirTurn({ battlefield: wasps });
    for (const w of wasps) s = act(s, P1, { t: 'ritualAdd', cardId: w.id });
    expect(s.pendingRitualTarget).toBeUndefined();
    refused(s, P1, { t: 'ritualForm' }, /make up no ritual yet/);
    expect(names(player(act(s, P1, { t: 'ritualDraw' }), P1).hand)).toEqual(['insect']);
  });
});

describe.each(MODES)('PLAYER RITUALS, %s', (_mode, ctx) => {
  const says = under('PLAYER_RITUALS');
  const { act, refused, pass, settle, play, cast, until, endTurn, onlyInMyPlayPhase } = rules(ctx);

  it(says('CULTIVATE: in your play phase, with nothing on the stack, give up beings you control whose power adds up to exactly the power of a being in your yard.'), () => {
    const [a, b, more, back] = [c('merfolk'), c('insect'), c('insect'), c('pondus')];
    const mine = { battlefield: [a, b, more], yard: [back] };
    const give = (...given: CardInstance[]) => ({ t: 'cultivate', yardBeingId: back.id, sacrificeIds: ids(given) } as const);
    const s = act(game({ p1: mine }), P1, give(a, b));
    expect([ids(player(s, P1).battlefield), ids(player(s, P1).yard)]).toEqual([[more.id, back.id], [a.id, b.id]]);
    for (const given of [[a], [a, b, more]]) refused(game({ p1: mine }), P1, give(...given), /those beings cannot cultivate that yard being/);
    onlyInMyPlayPhase(mine, give(a, b));
  });

  it(says('That being comes into play under your control, exhausted, so it can\'t attack this turn.'), () => {
    const [a, back, other] = [c('pondus'), c('pondus'), c('insect')];
    let s = act(game({ p1: { battlefield: [a, other], yard: [back] } }), P1, { t: 'cultivate', yardBeingId: back.id, sacrificeIds: [a.id] });
    expect(player(s, P1).battlefield.map((x) => [x.id, x.exhausted])).toEqual([[other.id, false], [back.id, true]]);
    s = until(s, (x) => x.combatStep === 'attackers');
    refused(s, P1, { t: 'declareAttackers', cardIds: [back.id], on: true }, /no attacker changed/);
  });

  describe('Study', () => {
    const spike = c('spike');
    const study = (price: CardInstance[]) => ({ t: 'study', yardSpellId: spike.id, sacrificeIds: ids(price), target: 'opponent' } as const);

    it(says('STUDY: whenever you have priority, cast a spell from your yard.'), () => {
      const [price, theirs] = [many(3, 'landscape'), c('ignite')];
      // Over a card of the other player, in their turn.
      const s = play(game({ turn: P2, p1: { battlefield: price, yard: [spike] }, p2: { hand: [theirs] } }), P2, theirs, 'opponent');
      refused(s, P1, study(price), /you do not hold priority/);
      expect(act(pass(s, P2), P1, study(price)).stack.map((e) => e.cardInstanceId)).toEqual([theirs.id, spike.id]);
    });

    it.each<[string, string[], boolean]>([
      ['three landscapes', ['landscape', 'landscape', 'landscape'], true], ['a Pondus', ['pondus'], true],
      ['a Merfolk and a landscape', ['merfolk', 'landscape'], true], ['not two landscapes', ['landscape', 'landscape'], false],
      ['nor a Cephalodon', ['cephalodon'], false],
    ])(`${says('Give up beings (each counts its power) and landscapes (each counts 1) that add up to exactly the spell\'s cost.')} (a Spike: %s)`, (_what, defs, fits) => {
      const price = defs.map((d) => c(d));
      const s = game({ p1: { battlefield: price, yard: [spike] } });
      if (fits) expect(player(act(s, P1, study(price)), P1)).toMatchObject({ battlefield: [], yard: price });
      else refused(s, P1, study(price), /that spell cannot be studied with those sacrifices/);
    });

    it(says('You take twice that cost as damage at once. The spell goes on the stack and leaves the game afterwards.'), () => {
      const price = many(3, 'landscape');
      const s = act(game({ p1: { battlefield: price, yard: [spike] } }), P1, study(price));
      expect([wp(s), s.stack.map((e) => e.cardInstanceId)]).toEqual([[25 - 6, 25], [spike.id]]);
      const done = settle(s);
      expect([wp(done), ids(player(done, P1).exile), ids(player(done, P1).yard)]).toEqual([[25 - 6, 25 - 4], [spike.id], ids(price)]);
    });
  });

  it(says('EVOLVE: in your play phase, with nothing on the stack, pay Will-Power up to the number of landscapes you control.'), () => {
    const l = many(4, 'landscape');
    const evolve = (paid: number) => ({ t: 'evolve', wp: paid, landscapeId: l[0].id } as const);
    expect(player(act(game({ p1: { battlefield: l } }), P1, evolve(4)), P1).willPower).toBe(21);
    refused(game({ p1: { battlefield: l } }), P1, evolve(5), /that landscape cannot evolve for that WP/);
    onlyInMyPlayPhase({ battlefield: l }, evolve(4));
  });

  it.each([[1, 1], [2, 1], [3, 1], [4, 2], [5, 3]])(
    `${says('One of your landscapes becomes a being with that much power and 2 less toughness (at least 1). It comes exhausted.')} (%i/%i)`,
    (power, toughness) => {
      const l = many(5, 'landscape');
      const [being, ...rest] = player(act(game({ p1: { battlefield: l } }), P1, { t: 'evolve', wp: power, landscapeId: l[0].id }), P1).battlefield;
      expect(CARD_DEFS[being.defId]).toMatchObject({ type: 'being', power, toughness });
      expect([being.exhausted, ids(rest)]).toEqual([true, ids(l.slice(1))]);
    },
  );

  it(says('NOURISH: in your play phase, with nothing on the stack, give up a being you control to take a landscape from your yard back into your hand.'), () => {
    const [b, l] = [c('insect'), c('landscape')];
    const [mine, nourish] = [{ battlefield: [b], yard: [l] }, { t: 'nourish', beingId: b.id, yardLandscapeId: l.id } as const];
    const s = act(game({ p1: mine }), P1, nourish);
    expect([ids(player(s, P1).hand), ids(player(s, P1).yard)]).toEqual([[l.id], [b.id]]);
    onlyInMyPlayPhase(mine, nourish);
  });

  describe('Final Blow', () => {
    const [ignite, answer, grow] = [c('ignite'), c('ignite'), c('grow')];
    /** P1's Spike brings P2 to 0. It leaves P1 `left` Will-Power. P2 holds `hand`, and has `lands` landscapes. */
    const struck = (left: number, hand: CardInstance[] = [ignite], lands = 1): GameState => {
      const spike = c('spike');
      const table = { p1: { willPower: 3 + left, hand: [spike, answer, grow] }, p2: { willPower: 4, hand, battlefield: many(lands, 'landscape') } };
      return cast(game(table), P1, spike, 'opponent');
    };
    /** P2 has given up the landscape and cast the Ignite with it. */
    const blow = (left: number): GameState => {
      const s = struck(left);
      return play(act(s, P2, { t: 'sacrificeLandscape', cardId: player(s, P2).battlefield[0].id }), P2, ignite, 'opponent');
    };

    it(says('FINAL BLOW: a player hits zero when damage brings them below 1 Will-Power, or when they have paid their last Will-Power and the stack is empty.'), () => {
      expect(struck(3)).toMatchObject({ winner: P1, endReason: 'life', p2State: { willPower: 0 } });
      // P1 pays the last Will-Power for the upper of two Ignites at a being: they lose once the lower one has resolved too.
      const [being, mine] = [c('shroon'), many(2, 'ignite')];
      let s = game({ p1: { willPower: 2, hand: mine }, p2: { battlefield: [being] } });
      for (const x of mine) s = play(s, P1, x, being.id);
      s = resolveTop(s, ctx).state;
      expect([wp(s), s.stack.length, s.winner]).toEqual([[0, 25], 1, undefined]);
      expect(resolveTop(s, ctx).state).toMatchObject({ winner: P2, endReason: 'life' });
    });

    it(says('The cards still on the stack then go to the yard without resolving.'), () => {
      const [lower, spike] = [c('ignite'), c('spike')];
      let s = game({ p1: { willPower: 9, hand: [lower, spike] }, p2: { willPower: 4, hand: [] } });
      s = resolveTop(play(play(s, P1, lower, 'opponent'), P1, spike, 'opponent'), ctx).state;
      expect([s.winner, s.stack, ids(player(s, P1).yard), wp(s)]).toEqual([P1, [], [spike.id, lower.id], [9 - 1 - 3, 0]]);
      expect(s.log.filter((line) => line === 'Ignite resolved.')).toEqual([]);
    });

    it(says('That player gets one last chance if the Ignites and Spikes in their hand can bring the other player below 1 too.'), () => {
      const s = struck(2);
      expect([wp(s), s.winner, s.finalBlow, s.priorityPlayer]).toEqual([[2, 0], undefined, { uid: P2, both: false }, P2]);
      expect(struck(3)).toMatchObject({ winner: P1, endReason: 'life' }); // the Ignite deals 2
      expect(struck(2, [c('cancel'), c('grow')])).toMatchObject({ winner: P1, endReason: 'life' });
      // Two Ignites together deal 6.
      expect(struck(6, many(2, 'ignite'), 2).finalBlow).toEqual({ uid: P2, both: false });
      expect(struck(7, many(2, 'ignite'), 2)).toMatchObject({ winner: P1, endReason: 'life' });
    });

    it(says('They may give up landscapes to pay for them, and nobody can answer until they pass.'), () => {
      refused(struck(2), P2, { t: 'playCard', cardId: ignite.id, target: 'opponent' }, /that card cannot be played now/);
      expect([blow(2).stack.map((e) => e.cardInstanceId), names(player(blow(2), P2).yard)]).toEqual([[ignite.id], ['landscape']]);
      refused(blow(2), P1, { t: 'playCard', cardId: answer.id, target: 'opponent' }, /nobody can respond to a final blow until its striker passes/);
    });

    it(says('Then the other player may answer with an Ignite or a Spike, and after an answer the first player may strike again.'), () => {
      const [first, second] = many(2, 'ignite');
      let s = struck(2, [first, second], 2);
      for (const l of player(s, P2).battlefield) s = act(s, P2, { t: 'sacrificeLandscape', cardId: l.id });
      s = pass(play(s, P2, first, 'opponent'), P2);
      refused(s, P1, { t: 'playCard', cardId: grow.id }, /answer a final blow only with an Ignite or Spike/);
      s = play(s, P1, answer, 'opponent');
      expect([s.stack.map((e) => e.cardInstanceId), s.priorityPlayer]).toEqual([[first.id, answer.id], P2]);
      expect(settle(play(s, P2, second, 'opponent')).winner).toBe(P2);
      expect(settle(s).winner).toBe(P1);
    });

    it(says('When both have passed, all of it resolves.'), () => {
      const s = pass(pass(play(pass(blow(2), P2), P1, answer, 'opponent'), P2), P1);
      expect([s.stack, s.winner, s.log.filter((line) => line === 'Ignite resolved.').length]).toEqual([[], P1, 2]);
    });

    it(says('If the other player ends below 1, whoever put the last card on the stack wins. If not, the other player wins.'), () => {
      expect(settle(blow(2))).toMatchObject({ winner: P2, endReason: 'finalBlow', p1State: { willPower: 0 } });
      expect(settle(play(pass(blow(2), P2), P1, answer, 'opponent'))).toMatchObject({ winner: P1, endReason: 'finalBlow', p1State: { willPower: 0 } });
      // P2 passes without a blow.
      expect(pass(struck(2), P2)).toMatchObject({ winner: P1, endReason: 'life', p1State: { willPower: 2 } });
    });

    it(says('If both players are already below 1, the chance goes to the player who did not put the last card on the stack, and then only the last card counts.'), () => {
      // P1 has paid the last Will-Power for the Spike that brings P2 to 0.
      const s = struck(0);
      expect([wp(s), s.winner, s.finalBlow]).toEqual([[0, 0], undefined, { uid: P2, both: true }]);
      expect(settle(blow(0)).winner).toBe(P2);
      expect(pass(s, P2).winner).toBe(P1);
    });
  });

  describe('Last Breath', () => {
    it(says('LAST BREATH: whenever you have priority and ten or more cards in your yard, exile your whole yard and set your Will-Power to 1.'), () => {
      const s = act(game({ p1: { yard: many(11, 'insect'), willPower: 9 } }), P1, { t: 'lastBreath' });
      expect([player(s, P1).yard.length, player(s, P1).exile.length, player(s, P1).willPower]).toEqual([0, 11, 1]);
      refused(game({ p1: { yard: many(9, 'insect') } }), P1, { t: 'lastBreath' }, /Last Breath needs ten cards in your yard/);
      refused(game({ priority: P2, p1: { yard: many(10, 'insect') } }), P1, { t: 'lastBreath' }, /you do not hold priority/);
    });

    it('... over the stack too, where it saves whoever has paid their last Will-Power', () => {
      const spike = c('spike');
      let s = play(game({ p1: { hand: [spike], yard: many(10, 'insect'), willPower: 3 } }), P1, spike, 'opponent');
      expect(player(s, P1).willPower).toBe(0);
      s = settle(act(s, P1, { t: 'lastBreath' }));
      expect([s.winner, wp(s)]).toEqual([undefined, [1, 25]]);
    });

    it(says('Nothing deals damage to anybody for the rest of that turn, including cards already on the stack.'), () => {
      const [spike, ignite, later] = [c('spike'), c('ignite'), c('ignite')];
      let s = game({ turn: P2, p1: { yard: many(10, 'insect'), willPower: 2, hand: [ignite] }, p2: { hand: [spike, later] } });
      s = settle(act(pass(play(s, P2, spike, 'opponent'), P2), P1, { t: 'lastBreath' }));
      expect(wp(s)).toEqual([1, 25 - 3]);
      expect(wp(cast(s, P2, later, 'opponent'))).toEqual([1, 25 - 3 - 1]);
      // In the next turn an Ignite deals 2 again.
      const mine = c('merfolk');
      const next = until(endTurn({ ...s, p2State: { ...player(s, P2), battlefield: [mine] } }), (x) => x.phase === 'play1');
      expect(ids(player(cast({ ...next, p1State: { ...player(next, P1), willPower: 9 } }, P1, ignite, mine.id), P2).yard)).toContain(mine.id);
    });

    it(says('What you pay is not damage.'), () => {
      const ignite = c('ignite');
      const s = play(act(game({ p1: { yard: many(10, 'insect'), hand: [ignite] } }), P1, { t: 'lastBreath' }), P1, ignite, 'opponent');
      expect(wp(s)).toEqual([0, 25]);
      expect(settle(s)).toMatchObject({ winner: P2, endReason: 'life' });
    });
  });

  describe(says('STACK WAR: once five or more cards have been on the stack at the same time, whoever casts the last card before the stack is empty draws a card when everything has resolved.'), () => {
    /** The Ignites that these players cast at each other, one over the other. */
    const ignitesOf = (casters: string[]) => casters.map((who) => ({ who, x: c('ignite') }));
    const table = (all: ReturnType<typeof ignitesOf>) => {
      const side = (u: string) => ({ willPower: 90, hand: all.filter(({ who }) => who === u).map(({ x }) => x) });
      return game({ p1: side(P1), p2: side(P2) });
    };
    const pile = (s: GameState, all: ReturnType<typeof ignitesOf>) => all.reduce((at, { who, x }) => play(at, who, x, 'opponent'), s);

    it('five Ignites at once', () => {
      const all = ignitesOf([P1, P2, P1, P2, P1]);
      let s = pile(table(all), all);
      while (s.stack.length > 0) {
        expect(hands(s)).toEqual([0, 0]);
        s = resolveTop(s, ctx).state;
      }
      expect(hands(s)).toEqual([1, 0]);
    });

    it('a card cast once some of the five have resolved is the last one then', () => {
      const all = ignitesOf([P1, P2, P1, P2, P1, P2]);
      let s = pile(table(all), all.slice(0, 5));
      while (s.stack.length > 1) s = resolveTop(s, ctx).state;
      expect(hands(settle(pile(s, all.slice(5))))).toEqual([0, 1]);
    });

    it('not four, nor five of which four were there at once', () => {
      const all = ignitesOf([P1, P2, P1, P2, P1]);
      const four = pile(table(all), all.slice(0, 4));
      expect(hands(settle(four))).toEqual([1, 0]); // the fifth Ignite is still in P1's hand
      expect(hands(settle(pile(resolveTop(four, ctx).state, all.slice(4))))).toEqual([0, 0]);
    });
  });
});

describe.each(MODES)('STACK RITUALS, %s', (_mode, ctx) => {
  const says = under('STACK_RITUALS');
  const { settle, play, stackOf } = rules(ctx);
  const DOUBLE_CANCEL = [[P2, 'ignite', 'opponent'], [P1, 'cancel', 'top'], [P2, 'cancel', 'top']] as const;

  describe(says('Cancel, Cancel, Spike: once the stack is empty, whoever cast the Cancels gets the Will-Power for them back, and the Spike deals 2 more damage to what it was aimed at.'), () => {
    it('at the other player', () => {
      const s = stackOf([...DOUBLE_CANCEL, [P1, 'spike', 'opponent']], { turn: P2 });
      expect(wp(s)).toEqual([25 - 3 - 3, 25 - 1 - 3]);
      // The Cancels are free now: P1 has paid for the Spike and takes their Ignite, P2 has paid for that and takes the Spike.
      expect(wp(settle(s))).toEqual([25 - 3 - 2, 25 - 1 - 4 - 2]);
    });

    it('at a being', () => {
      const being = c('shroon');
      const s = settle(stackOf([...DOUBLE_CANCEL, [P1, 'spike', being.id]], { turn: P2, p2: { battlefield: [being] } }));
      expect([player(s, P2).willPower, ids(player(s, P2).yard)]).toEqual([25 - 1, expect.arrayContaining([being.id])]);
    });

    it(says('A player who is below 1 Will-Power by then hits zero first and gets nothing back.'), () => {
      const being = c('shroon');
      const s = settle(stackOf([...DOUBLE_CANCEL, [P1, 'spike', being.id]], { turn: P2, p1: { willPower: 6 }, p2: { battlefield: [being] } }));
      expect([s.winner, s.endReason, wp(s)]).toEqual([P2, 'life', [0, 25 - 1 - 3]]);
    });
  });

  it.each([P1, P2])(`${says('Shroon (power 5), Spike, Grow: whoever cast the Grow gets a 2/2 Merfolk.')} (%s)`, (by) => {
    const s = settle(stackOf([[P1, 'shroon'], [P1, 'spike', 'opponent'], [by, 'grow']], { p1: { battlefield: many(5, 'landscape') } }));
    expect([P1, P2].map((u) => names(player(s, u).battlefield).includes('merfolk'))).toEqual([by === P1, by === P2]);
    expect(CARD_DEFS.merfolk).toMatchObject({ power: 2, toughness: 2 });
  });

  it.each([P1, P2])(`${says('Ignite, Ignite, Grow: the opponent of whoever cast the Grow loses a landscape, the first one they have in play.')} (%s)`, (by) => {
    const [ours, theirs] = [many(2, 'landscape'), many(2, 'landscape')];
    const s = settle(stackOf([[P1, 'ignite', 'opponent'], [P1, 'ignite', 'opponent'], [by, 'grow']], { p1: { battlefield: ours }, p2: { battlefield: theirs } }));
    // Whoever cast the Grow has got one from it.
    expect([P1, P2].map((u) => player(s, u).battlefield.length)).toEqual(by === P1 ? [3, 1] : [1, 3]);
    expect(ids(player(s, by === P1 ? P2 : P1).battlefield)).toEqual([(by === P1 ? theirs : ours)[1].id]);
  });

  it.each([2, 3])(`${says('It works only once that opponent has played three landscapes from their hand in this game.')} (%i played)`, (landscapesPlayed) => {
    // What its caster has played makes no difference.
    const s = settle(stackOf([[P1, 'ignite', 'opponent'], [P1, 'ignite', 'opponent'], [P1, 'grow']], { p1: { landscapesPlayed: 0 }, p2: { battlefield: many(1, 'landscape'), landscapesPlayed } }));
    expect(player(s, P2).battlefield.length).toBe(landscapesPlayed === 3 ? 0 : 1);
  });

  it(says('Landscapes that come from the deck do not count.'), () => {
    const grown = settle(stackOf([[P2, 'grow']], { p2: { landscapesPlayed: 2 } }));
    expect([names(player(grown, P2).battlefield), player(grown, P2).landscapesPlayed]).toEqual([['landscape'], 2]);
  });

  it.each([P1, P2])(`${says('A flyer, Cancel, Ignite: whoever cast the Ignite gets a 3/1 flyer.')} (%s)`, (by) => {
    const s = settle(stackOf([[P1, 'wasp'], [P2, 'cancel', 'top'], [by, 'ignite', 'opponent']], { p1: { battlefield: many(3, 'landscape') } }));
    expect([P1, P2].map((u) => names(player(s, u).battlefield).includes('flyer_token'))).toEqual([by === P1, by === P2]);
    expect(CARD_DEFS.flyer_token).toMatchObject({ power: 3, toughness: 1, isFlyer: true });
  });

  it(says('Grow, Grow, one from each player, before either has brought its new Ancient: neither of the two brings one. Both still bring their landscape.'), () => {
    const chooses = (s: GameState) => [P1, P2].map((u) => !!player(s, u).needsNewAncient);
    const s = settle(stackOf([[P1, 'grow'], [P2, 'grow']]));
    expect([chooses(s), [P1, P2].map((u) => names(player(s, u).battlefield))]).toEqual([[false, false], [['landscape'], ['landscape']]]);
    expect(chooses(settle(stackOf([[P1, 'grow'], [P1, 'grow']])))).toEqual([true, false]);
    // Over an Insect: P2's Grow is cast once P1's has resolved, and P1 has chosen by then.
    const [insect, mine, theirs] = [c('insect'), c('grow'), c('grow')];
    let late = game({ p1: { hand: [insect, mine], battlefield: many(1, 'landscape'), deck: many(3, 'landscape') }, p2: { hand: [theirs], deck: many(3, 'landscape') } });
    late = resolveTop(play(play(late, P1, insect), P1, mine), ctx).state;
    expect([chooses(late), late.stack.length]).toEqual([[true, false], 1]);
    late = resolveTop(play(late, P2, theirs), ctx).state;
    expect([chooses(late), late.stack.length]).toEqual([[false, true], 1]);
  });

  it(says('Grow, Cancel: each player draws a card, also when the Cancel counters that Grow.'), () => {
    expect(hands(settle(stackOf([[P1, 'grow'], [P2, 'cancel', 'top']])))).toEqual([1, 1]);
    // The Cancel at the Insect under the Grow: P1 gets the landscape too.
    const [insect, grow, cancel] = [c('insect'), c('grow'), c('cancel')];
    let s = game({ p1: { hand: [insect, grow], battlefield: many(1, 'landscape'), deck: many(3, 'landscape') }, p2: { hand: [cancel] } });
    s = play(play(s, P1, insect), P1, grow);
    s = settle(play(s, P2, cancel, s.stack[0].id));
    expect([hands(s), names(player(s, P1).battlefield)]).toEqual([[1, 1], ['landscape', 'landscape']]);
  });
});

describe.each(MODES)('ACTION RITUALS, %s', (_mode, ctx) => {
  const says = under('ACTION_RITUALS');
  const { act, refused, pass, play, cast, settle, onlyInMyPlayPhase } = rules(ctx);

  describe.each([
    [says('On your turn, put two landscapes you control, an Ignite from your hand and a Merfolk you control into your ritual zone, in this order. Pay for the Ignite: it deals 3 damage instead of 2 to any target. All four cards go to your yard.'),
      ['landscape', 'landscape', 'ignite', 'merfolk']],
    [says('On your turn, put two landscapes and two Insects you control and an Ignite from your hand into your ritual zone, in this order. Pay for the Ignite: it deals 3 damage instead of 2 to any target. All five cards go to your yard.'),
      ['landscape', 'landscape', 'insect', 'insect', 'ignite']],
  ])('%s', (_line, order) => {
    const cards = order.map((d) => c(d));
    const [spells, rest] = [cards.filter((x) => x.defId === 'ignite'), cards.filter((x) => x.defId !== 'ignite')];
    const theirs = c('shroon');
    const table = () => game({ p1: { hand: spells, battlefield: rest }, p2: { battlefield: [theirs] } });
    const lay = (s: GameState, x: CardInstance) => act(s, P1, { t: 'ritualAdd', cardId: x.id });

    it('3 damage, to the other player or to a being', () => {
      const formed = act(cards.reduce(lay, table()), P1, { t: 'ritualForm' });
      const s = act(formed, P1, { t: 'resolveRitualTarget', target: 'opponent' });
      expect([wp(s), ids(player(s, P1).yard)]).toEqual([[25 - 1, 25 - 3], ids(cards)]);
      expect(player(act(formed, P1, { t: 'resolveRitualTarget', target: theirs.id }), P2).battlefield[0].counters).toBe(3);
    });

    it('not in another order', () => {
      refused(lay(table(), cards[0]), P1, { t: 'ritualAdd', cardId: spells[0].id }, /that card fits no ritual here/);
    });
  });

  it(says('In your play phase, with nothing on the stack, give up your Ancient and two landscapes you control. Draw three cards, then discard one.'), () => {
    const l = many(2, 'landscape');
    const give: GameAction = { t: 'sacAncientAndLandscapes', landscapeIds: [l[0].id, l[1].id] };
    let s = act(game({ p1: { battlefield: l, deck: many(4, 'insect') } }), P1, give);
    expect([hands(s), player(s, P1).ancient, player(s, P1).battlefield]).toEqual([[3, 0], null, []]);
    refused(s, P1, { t: 'advancePhase' }, /discard a card first/);
    s = act(s, P1, { t: 'discard', cardId: player(s, P1).hand[0].id });
    expect([hands(s), s.pendingDiscard]).toEqual([[2, 0], undefined]);
    onlyInMyPlayPhase({ battlefield: l }, give);
  });

  describe(says('When your opponent has three or more beings with the same name in play, for example three Insects, cast an Ignite or a Spike at one of them on your own turn. The one you aim at takes no damage. Every other being of your opponent\'s with that name takes the full damage.'), () => {
    const damageOn = (s: GameState, u: string) => player(s, u).battlefield.map((x) => x.counters);

    it.each([['ignite', 2], ['spike', 4]])('%s at the second of three Shroons: the other two take %i, and nothing else does', (defId, damage) => {
      const [spell, three] = [c(defId), many(3, 'shroon')];
      const s = cast(game({ p1: { hand: [spell] }, p2: { battlefield: [...three, c('cephalodon')] } }), P1, spell, three[1].id);
      expect(damageOn(s, P2)).toEqual([damage, 0, damage, 0]);
    });

    it.each(['ignite', 'spike'])('%s at the first of three Insects: the other two die', (defId) => {
      const [spell, three] = [c(defId), many(3, 'insect')];
      const s = cast(game({ p1: { hand: [spell] }, p2: { battlefield: three } }), P1, spell, three[0].id);
      expect(ids(player(s, P2).battlefield)).toEqual([three[0].id]);
    });

    it('... in the other player\'s turn it hits that one only', () => {
      const [spike, three] = [c('spike'), many(3, 'insect')];
      const s = cast(game({ turn: P2, priority: P1, p1: { hand: [spike] }, p2: { battlefield: three } }), P1, spike, three[0].id);
      expect(ids(player(s, P2).battlefield)).toEqual([three[1].id, three[2].id]);
    });

    it(says('You need no being of your own: only your opponent\'s beings count.'), () => {
      const [spike, mine] = [c('spike'), many(2, 'shroon')];
      const at = (theirs: CardInstance[], own: CardInstance[] = mine) => cast(game({ p1: { hand: [spike], battlefield: own }, p2: { battlefield: theirs } }), P1, spike, theirs[0].id);
      expect(damageOn(at(many(3, 'shroon'), []), P2)).toEqual([0, 4, 4]);
      // Two of mine and two of theirs are not three.
      expect(damageOn(at(many(2, 'shroon')), P2)).toEqual([4, 0]);
    });

    it(says('They are counted when the spell resolves: if fewer than three are left by then, only the one you aimed at is hit.'), () => {
      const [spike, three] = [c('spike'), many(3, 'shroon')];
      const s = pass(play(game({ p1: { hand: [spike] }, p2: { battlefield: three } }), P1, spike, three[0].id), P1);
      expect(damageOn(settle(s), P2)).toEqual([0, 4, 4]);
      // P2 gives up the other two for a card in answer.
      let answered = three.slice(1).reduce((at, x) => act(at, P2, { t: 'ritualAdd', cardId: x.id }), s);
      answered = act(answered, P2, { t: 'ritualDraw' });
      expect(damageOn(settle(answered), P2)).toEqual([4]);
      // One Insect was there when the Ignite was cast, and three are when it resolves.
      const [ignite, one] = [c('ignite'), c('insect')];
      const nest = pass(play(game({ p1: { hand: [ignite] }, p2: { battlefield: [one], ancient: c('nest_of_swarm') } }), P1, ignite, one.id), P1);
      expect(ids(player(settle(act(nest, P2, { t: 'useAncient' })), P2).battlefield)).toEqual([one.id]);
    });

    it(says('With three or more it always works this way, so you can\'t hit just one of them.'), () => {
      const [spike, three] = [c('spike'), many(3, 'shroon')];
      const at = (x: CardInstance) => damageOn(cast(game({ p1: { hand: [spike] }, p2: { battlefield: three } }), P1, spike, x.id), P2);
      expect(three.map(at)).toEqual([[0, 4, 4], [4, 0, 4], [4, 4, 0]]);
    });

    it(says('Your own beings are never hit.'), () => {
      const [spike, mine] = [c('spike'), many(3, 'shroon')];
      const s = cast(game({ p1: { hand: [spike], battlefield: mine }, p2: { battlefield: many(3, 'shroon') } }), P1, spike, mine[0].id);
      expect([P1, P2].map((u) => damageOn(s, u))).toEqual([[4, 0, 0], [0, 0, 0]]); // but for one that you aim at yourself
      const theirs = many(3, 'shroon');
      const t = cast(game({ p1: { hand: [spike], battlefield: mine }, p2: { battlefield: theirs } }), P1, spike, theirs[0].id);
      expect([P1, P2].map((u) => damageOn(t, u))).toEqual([[0, 0, 0], [0, 4, 4]]);
    });
  });

  it(says('On your turn, put two flyers you control into your ritual zone. Both go to your yard. You take control of a being of your choice that your opponent controls, and draw a card.'), () => {
    const [wasps, theirs] = [many(2, 'wasp'), [c('insect'), c('shroon')]];
    let s = game({ p1: { battlefield: wasps, deck: many(2, 'insect') }, p2: { battlefield: theirs } });
    for (const w of wasps) s = act(s, P1, { t: 'ritualAdd', cardId: w.id });
    s = act(s, P1, { t: 'ritualForm' });
    s = act(s, P1, { t: 'resolveRitualTarget', target: theirs[1].id });
    expect([ids(player(s, P1).battlefield), ids(player(s, P2).battlefield), ids(player(s, P1).yard), hands(s)])
      .toEqual([[theirs[1].id], [theirs[0].id], ids(wasps), [1, 0]]);
  });

  it(says('On your turn, with five or more cards in your yard, put a Cancel from your hand into your ritual zone and pay for it: your opponent\'s whole yard is exiled.'), () => {
    const cancel = c('cancel');
    const laid = (cards: number) =>
      act(game({ p1: { hand: [cancel], yard: many(cards, 'insect') }, p2: { yard: many(2, 'insect') } }), P1, { t: 'ritualAdd', cardId: cancel.id });
    const s = act(laid(5), P1, { t: 'ritualForm' });
    expect([player(s, P2).yard.length, player(s, P2).exile.length, player(s, P1).willPower]).toEqual([0, 2, 22]);
    refused(laid(4), P1, { t: 'ritualForm' }, /make up no ritual yet/);
  });

  it.each([['your own', P1, 5, true], ['your own, with four cards', P1, 4, false], ['the other player\'s', P2, 6, false]] as const)(
    `${says('A Cancel you cast on the stack on your turn does this too, besides countering its target.')} (in %s)`,
    (_whose, turn, cards, exiles) => {
      const [theirs, cancel, old] = [c('ignite'), c('cancel'), many(2, 'insect')];
      let s = game({ turn, priority: P2, p1: { hand: [cancel], yard: many(cards, 'insect') }, p2: { hand: [theirs], yard: old } });
      s = play(s, P2, theirs, 'opponent');
      s = cast(s, P1, cancel, s.stack[0].id);
      expect([player(s, P1).willPower, ids(player(s, P2).yard), ids(player(s, P2).exile)])
        .toEqual([25 - 3, exiles ? [theirs.id] : [...ids(old), theirs.id], exiles ? ids(old) : []]);
    },
  );

  it('a card taken back out of the ritual zone is where it was, as it was', () => {
    const [cancel, l, b] = [c('cancel'), c('landscape', { exhausted: true }), c('insect')];
    const lay = (s: GameState, x: CardInstance) => act(act(s, P1, { t: 'ritualAdd', cardId: x.id }), P1, { t: 'ritualRemove', cardId: x.id });
    const s = lay(lay(game({ p1: { hand: [cancel], battlefield: [l, b] } }), cancel), l);
    expect([ids(player(s, P1).hand), player(s, P1).battlefield.find((x) => x.id === l.id)?.exhausted]).toEqual([[cancel.id], true]);
    expect(settle(s)).toEqual(s);
  });
});

describe.each(MODES)('the page CARDS, %s', (_mode, ctx) => {
  const { act, refused, pass, cast, next } = rules(ctx);
  const withAncient = (defId: string, more: Setup = {}) => game({ ...more, p1: { deck: many(9, 'insect'), ...more.p1, ancient: c(defId) } });

  it('Nest of Swarm: two 1/1 Insects', () => {
    expect(names(player(act(withAncient('nest_of_swarm'), P1, { t: 'useAncient' }), P1).battlefield)).toEqual(['insect', 'insect']);
  });

  it('Smoldering Volcano: 3 damage to any target', () => {
    const own = c('shroon');
    const s = withAncient('smoldering_volcano', { p1: { battlefield: [own] } });
    expect(player(act(s, P1, { t: 'useAncient', target: 'opponent' }), P2).willPower).toBe(22);
    expect(player(act(s, P1, { t: 'useAncient', target: own.id }), P1).battlefield[0].counters).toBe(3);
  });

  it('Cavern of the See: a card that one chooses of the other hand goes into their deck, and they draw one for it', () => {
    const hand = many(3, 'insect');
    const looked = act(withAncient('cavern_of_the_see', { p2: { hand, deck: many(9, 'landscape') } }), P1, { t: 'useAncient' });
    refused(looked, P1, { t: 'advancePhase' }, /choose a card of the opponent's hand first/); // who has looked has to choose
    const s = act(looked, P1, { t: 'recycle', cardId: hand[0].id });
    expect([player(s, P2).hand.length, player(s, P2).deck.length, player(s, P1).ancient]).toEqual([3, 9, null]);
  });

  it('Field of Imagination: one\'s hand goes into the deck, and one draws as many', () => {
    const s = act(withAncient('field_of_imagination', { p1: { hand: many(4, 'landscape') } }), P1, { t: 'useAncient' });
    expect([player(s, P1).hand.length, player(s, P1).deck.length]).toEqual([4, 9]);
  });

  it('Misty Isle: nothing deals damage until the turn ends', () => {
    const spike = c('spike');
    const s = act(withAncient('misty_isle', { p1: { hand: [spike] } }), P1, { t: 'useAncient' });
    expect(player(cast(s, P1, spike, 'opponent'), P2).willPower).toBe(25);
  });

  it.each(['nest_of_swarm', 'smoldering_volcano', 'misty_isle', 'field_of_imagination'])('an Ancient is given up to use it, and leaves the game: %s', (defId) => {
    const s = act(withAncient(defId), P1, { t: 'useAncient', ...(defId === 'smoldering_volcano' ? { target: 'opponent' } : {}) });
    expect([player(s, P1).ancient, player(s, P1).yard, player(s, P1).exile]).toEqual([null, [], []]);
  });

  const named = STEPS.map((step) => ['combatStep' in step ? `combat, ${step.combatStep}` : step.phase, step] as const);
  it.each(named)('an Ancient at any time with priority, in either player\'s turn: %s', (_name, step) => {
    for (const turn of [P1, P2]) {
      const s = withAncient('smoldering_volcano', { ...step, turn, priority: P1 });
      expect(player(act(s, P1, { t: 'useAncient', target: 'opponent' }), P2).willPower).toBe(22);
    }
  });

  it.each([
    ['attackers', P1, /not while the attackers are chosen/], ['blocks', P2, /not while the blockers are chosen/],
  ] as const)('... but not in the step %s, in which nobody has priority', (combatStep, turn, why) => {
    refused(withAncient('smoldering_volcano', { phase: 'combat', combatStep, turn, priority: P1 }), P1, { t: 'useAncient', target: 'opponent' }, why);
  });

  it('a Wasp attacks without being exhausted, and only a flyer can block it', () => {
    const [wasp, theirs] = [c('wasp'), c('shroon')];
    const attack = (blockers: CardInstance[]) => {
      const s = game({ phase: 'combat', combatStep: 'attackers', p1: { battlefield: [wasp] }, p2: { battlefield: blockers } });
      return next(next(act(s, P1, { t: 'declareAttackers', cardIds: [wasp.id], on: true })));
    };
    expect(attack([theirs, c('wasp')]).combatStep).toBe('blocks');
    let s = attack([theirs]);
    expect([s.combatStep, s.pendingDamageChoice]).toEqual(['pre-damage', true]); // nobody can block it, so there is no blocks step
    s = pass(pass(act(s, P1, { t: 'chooseDamageMode', mode: 'additive' })));
    expect([player(s, P2).willPower, player(s, P1).battlefield[0].exhausted]).toEqual([25 - 2, false]);
  });

  it('Grow: a landscape from one\'s deck into play, exhausted, and a new Ancient', () => {
    const grow = c('grow');
    const s = cast(game({ p1: { hand: [grow], deck: many(3, 'landscape') } }), P1, grow);
    expect([player(s, P1).battlefield.map((x) => x.exhausted), player(s, P1).needsNewAncient]).toEqual([[true], true]);
  });
});

// Times here are in seconds. Somebody's time for the turn runs from 2 seconds after the game began to wait for them.
describe('TIME IN ONLINE GAMES', () => {
  const says = under('TIME_IN_ONLINE_GAMES');
  const START = 1_700_000_000_000;
  const SEED = '00112233445566778899aabbccddeeff';
  afterEach(() => { vi.useRealTimers(); });

  /** An online game that has just begun, in my turn. The test moves its time. */
  function online(edit: (s: GameState, me: string) => GameState = (s) => s) {
    let now = START;
    let s = createInitialGameState('r', P1, P2, { seed: SEED, now, cfg: onlineGameConfig() });
    const act = (uid: string, action: GameAction): void => { s = ok(viaReducer(s, uid, action, { now, online: true })); };
    for (const uid of [P1, P2]) act(uid, { t: 'selectAncient', defId: 'misty_isle' });
    const me = s.currentTurn;
    const other = opponentOf(s, me);
    s = edit(s, me);
    const asked = (): string | undefined => getPending(s)?.actors[0];
    const clocks = () => [me, other].map((uid) => clockView(s, uid, now)!);
    return {
      me, other, act, asked,
      now: (): GameState => s,
      over: () => [s.winner, s.endReason],
      wait: (seconds: number): void => { now += seconds * 1000; },
      /** Whoever is asked passes after `seconds`. */
      pass: (seconds = 0): void => {
        now += seconds * 1000;
        act(asked()!, { t: 'passPriority' });
      },
      /** Whoever is asked lets their time run out, and their own game says so. How long that takes. */
      runOut: (): number => {
        const took = s.deadline!.at - now;
        now += took;
        act(asked()!, { t: 'claimTimeout' });
        return took / 1000;
      },
      /** What is left for the game and for the turn, how often there is extra time, and the rope: mine first. */
      game: () => clocks().map((c) => c.game / 1000),
      turn: () => clocks().map((c) => c.turn / 1000),
      extra: () => clocks().map((c) => c.extra),
      rope: () => clocks().map((c) => c.rope !== null),
    };
  }

  it(says('Each player has a game clock: 15 minutes for the whole game. It runs only while the game waits for you. At zero you lose.'), () => {
    const t = online();
    let [mine, theirs] = [0, 0];
    while (!t.now().winner) {
      expect(t.game()).toEqual([15 * 60 - mine, 15 * 60 - theirs]);
      if (t.asked() === t.other) {
        t.pass(3);
        theirs += 3;
      } else if (mine < 15 * 60 - 10) {
        t.pass(10);
        mine += 10;
      } else {
        expect(t.runOut()).toBe(10);
      }
    }
    expect(t.over()).toEqual([t.other, 'time']);
  });

  it(says("You also have about a minute for each turn of yours, and 45 seconds in the other player's turn."), () => {
    const t = online();
    expect(t.turn()).toEqual([61, 45]);
    // The time that is used stays used until the turn ends, whoever is asked in between. Then both have all of it again.
    t.pass(2 + 10);
    expect(t.turn()).toEqual([51, 45]);
    t.wait(2 + 5);
    expect(t.turn()).toEqual([51, 40]);
    t.pass();
    t.pass(2 + 8);
    expect(t.turn()[0]).toBe(43);
    while (t.now().currentTurn === t.me) t.pass();
    expect(t.turn()).toEqual([45, 61]);
  });

  it(says('The cards you play give you more time, and so does combat.'), () => {
    const [land, insect] = [c('landscape'), c('insect')];
    const t = online((s, me) => {
      const mine = { ...player(s, me), hand: [land, insect], battlefield: [c('landscape')] };
      return me === P1 ? { ...s, p1State: mine } : { ...s, p2State: mine };
    });
    t.act(t.me, { t: 'playCard', cardId: land.id });
    expect(t.turn()).toEqual([61 + 7, 45]);
    t.act(t.me, { t: 'playCard', cardId: insect.id });
    expect(t.turn()).toEqual([61 + 7 + 7, 45]);
    while (t.now().combatStep !== 'attackers') t.pass();
    expect(t.turn()).toEqual([61 + 7 + 7 + 20, 45]);
  });

  it(says('In the last 30 seconds you see the rope.'), () => {
    const t = online();
    t.wait(2 + 61 - 30);
    expect([t.turn()[0], t.rope()]).toEqual([30, [false, false]]);
    t.wait(1);
    expect([t.turn()[0], t.rope()]).toEqual([29, [true, false]]);
    t.wait(29);
    expect([t.turn()[0], t.rope()]).toEqual([0, [true, false]]);
  });

  it(says('Three turns of yours that end before the rope shows give you 30 seconds of extra time.'), () => {
    /** How often I have extra time after each of my first four turns. In the `slow` one I see the rope. */
    const after = (slow?: number): number[] => {
      const t = online();
      return [1, 2, 3, 4].map((turn) => {
        t.pass(turn === slow ? 2 + 32 : 3);
        while (t.now().currentTurn === t.me) t.pass(3);
        const extra = t.extra()[0];
        while (t.now().currentTurn === t.other) t.pass(3);
        return extra;
      });
    };
    expect(after()).toEqual([0, 0, 1, 1]);
    expect(after(2)).toEqual([0, 0, 0, 1]);
  });

  // That the board shows an hourglass for each: test/screens/board-clocks.test.ts.
  it(says('You can keep up to four of these: the hourglasses beside your game clock show how many you have. One is used by itself when your time for the turn runs out.'), () => {
    const t = online();
    const after: number[] = [];
    for (let turn = 1; turn <= 30; turn++) {
      const { currentTurn } = t.now();
      while (t.now().currentTurn === currentTurn) t.pass(3);
      if (currentTurn === t.me) after.push(t.extra()[0]);
    }
    expect(after).toEqual([0, 0, 1, 1, 1, 2, 2, 2, 3, 3, 3, 4, 4, 4, 4]);
    expect([t.asked(), t.turn()[0]]).toEqual([t.me, 61]);
    t.wait(2 + 61 + 10);
    expect([t.turn()[0], t.extra()[0]]).toEqual([30 - 10, 3]);
    t.pass();
    expect([t.turn()[0], t.extra()[0]]).toEqual([30 - 10, 3]);
  });

  it(says('When your time for the turn is up and you have no extra time left, the game passes for you. If you have a new Ancient to choose then, you keep the one you have.'), () => {
    const t = online();
    expect(t.runOut()).toBe(2 + 61);
    expect(t.asked()).toBe(t.other);
    // Whatever else it asks me in this turn, it answers at once. In the next one I have time again.
    let answers = 0;
    while (t.now().currentTurn === t.me) {
      if (t.asked() === t.other) t.pass();
      else {
        expect(t.runOut()).toBe(0);
        answers++;
      }
    }
    expect([answers, t.over(), t.turn()]).toEqual([2, [undefined, undefined], [45, 61]]);
    const grown = online((s, me) => ({ ...s, [me === P1 ? 'p1State' : 'p2State']: { ...player(s, me), needsNewAncient: true } }));
    expect(getPending(grown.now())).toEqual({ kind: 'newAncient', actors: [grown.me] });
    expect(grown.runOut()).toBe(2 + 61);
    expect([player(grown.now(), grown.me).ancient?.defId, getPending(grown.now())?.kind]).toEqual(['misty_isle', 'main']);
  });

  it(says('If the game has waited 150 seconds for you and you have not answered at all, you lose when your time for the turn runs out.'), () => {
    /** I let my time run out again and again, but for one answer where `answer` says so. How long the game waited for me until I lost, and since that answer. */
    const away = (answer: (s: GameState) => boolean): number[] => {
      const t = online();
      let [waited, answered] = [0, 0];
      while (!t.now().winner) {
        if (t.asked() === t.other) t.pass();
        else if (answered === 0 && answer(t.now())) {
          t.pass();
          answered = waited;
        } else waited += t.runOut();
      }
      expect(t.over()).toEqual([t.other, 'afk']);
      return [waited, waited - answered];
    };
    // My turn, the other player's with the time that its second play phase adds, and mine again: 121 of 150 seconds at the end of the second.
    const [mine, theirs] = [2 + 61, 2 + 45 + 2 + 15];
    expect(away(() => false)).toEqual([mine + theirs + mine, mine + theirs + mine]);
    // One answer in the other player's turn, and it counts from there.
    expect(away((s) => s.turnNumber === 2)).toEqual([mine + theirs + mine + 2 + 45, theirs + mine + 2 + 45]);
  });

  it(says('Against Willow there is no game clock: you have 30 seconds for each decision, and you can pause.'), () => {
    vi.useFakeTimers({ now: START });
    const ctl = new LocalController(createInitialGameState('r', P1, WILLOW_UID, { seed: SEED, now: START }), P1);
    const driver = ctl.startWillow(new GameClock());
    ctl.actNow({ t: 'selectAncient', defId: 'misty_isle' });
    /** The game goes on until I have something to decide: a minute at most. */
    const decision = (): GameState => {
      const mine = () => driver.countdown?.actors[0] === P1;
      for (let i = 0; i < 1_200 && !mine(); i++) vi.advanceTimersByTime(50);
      expect(mine()).toBe(true);
      return ctl.state;
    };
    const left = () => (driver.countdown!.at - Date.now()) / 1000;
    let s = decision();
    expect(left()).toBe(30);
    vi.advanceTimersByTime(10_000);
    driver.pause();
    vi.advanceTimersByTime(60 * 60_000);
    driver.resume();
    expect([ctl.state === s, left()]).toEqual([true, 20]);
    // My time runs out again and again, and the game goes on.
    for (let i = 0; i < 6; i++) {
      vi.advanceTimersByTime(left() * 1000);
      expect(ctl.state).not.toBe(s);
      s = decision();
      expect(left()).toBe(30);
    }
    expect([s.clocks, s.winner]).toEqual([undefined, undefined]);
  });
});

describe('the rule book', () => {
  it('holds every sentence that is quoted here, word for word, under its heading', () => {
    for (const [heading, quotes] of Object.entries(quoted)) {
      for (const words of quotes) expect(rulebook[heading as Heading].filter((line) => line.includes(words)), words).toHaveLength(1);
    }
  });

  /** Of the other headings some lines are quoted, and the rest is played above in other words. */
  const WHOLE = ['PHASES_OF_TURN', 'COMBAT_PHASE', 'RITUAL', 'PLAYER_RITUALS', 'STACK_RITUALS', 'ACTION_RITUALS', 'TIME_IN_ONLINE_GAMES'] as const;
  it.each(WHOLE)('every sentence of %s is quoted, so that none of them is there unplayed', (heading) => {
    const unquoted = rulebook[heading].map((line) => [...(quoted[heading] ?? [])].reduce((rest, words) => rest.replace(words, ''), line).trim());
    expect(unquoted.filter((rest) => rest !== '')).toEqual([]);
  });
});
