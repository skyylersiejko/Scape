// The rules as scapecg.com tells them, played on the real engine, against Willow and online: its
// page "How to Play" (its rule book, src/rulebook.json in the root of this repository), whose headings
// stand here too, and its page "Cards". Two of its rules the game doesn't keep: sacrificing a being
// can't be answered, and online a landscape is given up only while the game waits for its player.
import { describe, expect, it } from 'vitest';
import type { ApplyCtx, GameAction } from '../../src/game/actions/types';
import { createInitialGameState } from '../../src/game/engine';
import { opponentOf } from '../../src/game/pending';
import type { CardInstance, GameState } from '../../src/types';
import { MODES, P1, P2, card, expectIllegal, game as bareGame, ids, ok, player, viaReducer, type Setup } from './fixtures';

let n = 1000;
const c = (defId: string, patch: Partial<CardInstance> = {}) => card(`c${n++}`, defId, patch);
const many = (k: number, defId: string, patch: Partial<CardInstance> = {}) => Array.from({ length: k }, () => c(defId, patch));
/** A game in which both decks hold some cards, if the setup doesn't say what. */
const game = (setup: Setup = {}): GameState =>
  bareGame({ ...setup, p1: { deck: many(9, 'insect'), ...setup.p1 }, p2: { deck: many(9, 'insect'), ...setup.p2 } });
/** What lies in a zone, by the cards' names. */
const names = (cards: readonly CardInstance[]) => cards.map((x) => x.defId);

/** The moves of one kind of game. Each throws when the move is refused. */
function rules(ctx: ApplyCtx) {
  const act = (s: GameState, uid: string, action: GameAction): GameState => ok(viaReducer(s, uid, action, ctx));
  const refused = (s: GameState, uid: string, action: GameAction) => expectIllegal(viaReducer(s, uid, action, ctx));
  /** Both pass until the stack is empty. */
  const settle = (s: GameState): GameState => {
    let x = s;
    for (let i = 0; i < 12 && x.stack.length > 0 && !x.winner; i++) x = act(x, x.priorityPlayer, { t: 'passPriority' });
    return x;
  };
  /** A card of the hand onto the stack, and both pass. */
  const cast = (s: GameState, uid: string, x: CardInstance, target?: string): GameState =>
    settle(act(s, uid, { t: 'playCard', cardId: x.id, ...(target ? { target } : {}) }));
  /** The next phase or step of the turn player. */
  const next = (s: GameState): GameState => {
    if (s.combatStep === 'blocks') return act(s, opponentOf(s, s.currentTurn), { t: 'finishBlocks' });
    // Before the attackers the other player may answer: having priority there, they pass.
    if (s.combatStep === 'pre' && s.priorityPlayer !== s.currentTurn) return act(s, s.priorityPlayer, { t: 'passPriority' });
    if (s.combatStep !== 'pre-damage' || s.pendingDamageChoice) return act(s, s.currentTurn, { t: 'advancePhase' });
    const x = act(s, s.priorityPlayer, { t: 'passPriority' });
    return act(x, opponentOf(x, s.priorityPlayer), { t: 'passPriority' });
  };
  const until = (s: GameState, there: (x: GameState) => boolean): GameState => {
    let x = s;
    for (let i = 0; i < 12 && !there(x); i++) x = next(x);
    return x;
  };
  const endTurn = (s: GameState): GameState => {
    const x = act(s, s.currentTurn, { t: 'endTurn' });
    expect(x.currentTurn).toBe(opponentOf(s, s.currentTurn));
    return x;
  };
  return { act, refused, settle, cast, next, until, endTurn };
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
    expect([player(s, P1).hand.length, player(s, P2).hand.length]).toEqual([7, 7]);
  });
});

describe.each(MODES)('PHASES, %s', (_mode, ctx) => {
  const { act, refused, settle, until, endTurn } = rules(ctx);
  /** Turn after turn, with nothing done in them. */
  const turns = (s: GameState, k: number): GameState => {
    let x = s;
    for (let i = 0; i < k; i++) x = endTurn(until(x, (y) => y.phase === 'play1'));
    return x;
  };

  it('Replenish: landscapes and beings stand up', () => {
    const s = endTurn(game({ p2: { battlefield: [c('landscape', { exhausted: true }), c('merfolk', { exhausted: true })] } }));
    expect(player(s, P2).battlefield.map((x) => x.exhausted)).toEqual([false, false]);
  });

  it('Draw: each player draws a card', () => {
    const s = until(endTurn(game()), (x) => x.phase === 'play1');
    expect([player(s, P1).hand.length, player(s, P2).hand.length]).toEqual([1, 1]);
  });

  it.each([[1, 1], [2, 2], [3, 3], [5, 3]])('Play: in a player\'s turn %i they may play %i landscapes', (turn, most) => {
    let s = game({ p1: { hand: many(5, 'landscape') }, patch: { p1TurnCount: turn } });
    for (let i = 0; i < most; i++) s = act(s, P1, { t: 'playCard', cardId: player(s, P1).hand[0].id });
    refused(s, P1, { t: 'playCard', cardId: player(s, P1).hand[0].id });
    expect(player(s, P1).battlefield).toHaveLength(most);
  });

  const attacksAtOnce = (defId: string) => {
    const being = c(defId);
    const pay = defId === 'wasp' ? { pay: { k: 'extraLandscape' as const } } : {};
    let s = game({ p1: { hand: [being], battlefield: many(5, 'landscape') } });
    s = until(settle(act(s, P1, { t: 'playCard', cardId: being.id, ...pay })), (x) => x.combatStep === 'attackers');
    expect(player(act(s, P1, { t: 'declareAttackers', cardIds: [being.id], on: true }), P1).attackers).toEqual([being.id]);
  };
  it('Combat: a being may attack in the turn it is played: an Insect', () => attacksAtOnce('insect'));
  it('... a Wasp too', () => attacksAtOnce('wasp'));

  it('three own turns without a landscape played: one from the deck comes into play, exhausted, at the end step', () => {
    const s = game({ p1: { deck: [...many(9, 'insect'), ...many(3, 'landscape')] } });
    expect(player(turns(s, 4), P1).battlefield).toEqual([]);
    expect(player(turns(s, 5), P1).battlefield.map((x) => [x.defId, x.exhausted])).toEqual([['landscape', true]]);
  });

  it('three own turns without a spell cast: a card more at the next replenish', () => {
    const s = until(turns(game({ p1: { deck: many(30, 'insect') }, p2: { deck: many(30, 'insect') } }), 6), (x) => x.phase === 'play1');
    expect([player(s, P1).hand.length, player(s, P2).hand.length]).toEqual([6 + 1, 6]); // the other player's comes in the next turn
  });

  it.each([['added', 'additive', 7], ['multiplied', 'multiplicative', 12]] as const)('Combat: the damage of unblocked beings is %s, as the attacker decides', (_how, mode, damage) => {
    const [a, b] = [c('pondus'), c('cephalodon')];
    let s = game({ phase: 'combat', combatStep: 'attackers', p1: { battlefield: [a, b] } });
    s = until(act(s, P1, { t: 'declareAttackers', cardIds: [a.id, b.id], on: true }), (x) => !!x.pendingDamageChoice);
    expect(player(act(s, P1, { t: 'chooseDamageMode', mode }), P2).willPower).toBe(25 - damage);
  });
});

describe.each(MODES)('GENERAL, %s', (mode, ctx) => {
  const { act, refused, cast, settle } = rules(ctx);

  it('a landscape may be given up at any time for 1 Will-Power, without the stack', () => {
    const l = c('landscape');
    const s = act(game({ p1: { battlefield: [l] } }), P1, { t: 'sacrificeLandscape', cardId: l.id });
    expect([player(s, P1).willPower, s.stack.length, s.priorityPlayer]).toEqual([26, 0, P1]);
  });

  it('... while the other player has priority only against Willow: online each move is for the player the game waits for', () => {
    const l = c('landscape');
    const [s, give] = [game({ turn: P2, p1: { battlefield: [l] } }), { t: 'sacrificeLandscape', cardId: l.id } as const];
    if (mode === 'online') refused(s, P1, give);
    else expect(player(act(s, P1, give), P1).willPower).toBe(26);
  });

  it('a landscape can be exhausted for a being and then given up in the same turn', () => {
    const [l, b] = [c('landscape'), c('insect')];
    const s = cast(game({ p1: { hand: [b], battlefield: [l] } }), P1, b);
    expect(player(act(s, P1, { t: 'sacrificeLandscape', cardId: l.id }), P1).willPower).toBe(26);
  });

  const twoForACard = (defId: string) => {
    const [a, b] = many(2, defId);
    let s = game({ p1: { battlefield: [a, b], deck: many(2, 'insect') } });
    for (const x of [a, b]) s = act(s, P1, { t: 'ritualAdd', cardId: x.id });
    s = act(s, P1, { t: 'ritualDraw' });
    expect([names(player(s, P1).hand), ids(player(s, P1).yard)]).toEqual([['insect'], [a.id, b.id]]);
  };
  it('two permanents of one kind may be given up for a card: two landscapes', () => twoForACard('landscape'));
  it('... two beings of one name', () => twoForACard('merfolk'));

  it('... at any time with priority: in the other player\'s turn, over a Spike at one of them', () => {
    const [spike, [a, b]] = [c('spike'), many(2, 'merfolk')];
    let s = game({ turn: P2, p1: { battlefield: [a, b] }, p2: { hand: [spike] } });
    s = act(s, P2, { t: 'playCard', cardId: spike.id, target: a.id });
    for (const x of [a, b]) s = act(s, P1, { t: 'ritualAdd', cardId: x.id });
    expect(ids(player(settle(s), P1).yard)).toEqual([a.id]); // what lies in the ritual zone is in play, so the Spike finds it there
    s = settle(act(s, P1, { t: 'ritualDraw' }));
    expect([player(s, P1).hand.length, ids(player(s, P1).yard)]).toEqual([1, [a.id, b.id]]);
  });

  it('three cards of the hand may be discarded for one', () => {
    const hand = many(4, 'landscape');
    const s = act(game({ p1: { hand } }), P1, { t: 'discardThree', cardIds: [hand[0].id, hand[1].id, hand[3].id] });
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

  it('more than four cards on the stack, a Stack War: whoever put the last one there draws', () => {
    const [mine, theirs] = [many(3, 'ignite'), many(2, 'ignite')];
    let s = game({ p1: { hand: mine, deck: many(3, 'insect') }, p2: { hand: theirs, deck: many(3, 'insect') } });
    for (const x of [mine[0], theirs[0], mine[1], theirs[1], mine[2]]) {
      s = act(s, theirs.includes(x) ? P2 : P1, { t: 'playCard', cardId: x.id, target: 'opponent' });
    }
    s = settle(s);
    expect([player(s, P1).hand.length, player(s, P2).hand.length]).toEqual([1, 0]);
  });
});

describe.each(MODES)('HOW TO WIN, %s', (_mode, ctx) => {
  const { act, cast } = rules(ctx);
  const deep = () => ({ deck: many(5, 'insect'), battlefield: many(1, 'landscape') });

  it('the opponent has no landscape in play at their end step, after they have had one', () => {
    const s = (hadLandscape: boolean) => game({ turn: P2, phase: 'play2', p1: deep(), p2: { ...deep(), battlefield: [], hadLandscape } });
    expect(act(s(true), P2, { t: 'endTurn' })).toMatchObject({ winner: P1, endReason: 'noLandscapes' });
    expect(act(s(false), P2, { t: 'endTurn' }).winner).toBeUndefined();
  });

  it('... or at the end of one\'s own turn; with none on either side the turn player wins', () => {
    const none = { ...deep(), battlefield: [], hadLandscape: true };
    const over = (p1: Setup['p1'], p2: Setup['p2'], turn = P2) => act(game({ turn, phase: 'play2', p1, p2 }), turn, { t: 'endTurn' });
    expect(over(none, deep())).toMatchObject({ winner: P2, endReason: 'noLandscapes' });
    expect(over({ ...none, hadLandscape: false }, deep()).winner).toBeUndefined();
    expect(over(none, none)).toMatchObject({ winner: P2, endReason: 'noLandscapes' });
    expect(over(none, none, P1)).toMatchObject({ winner: P1, endReason: 'noLandscapes' });
  });

  it('... after what the turn\'s end brings: a landscape of the deck saves its player, and an empty deck wins first', () => {
    const none = { ...deep(), battlefield: [], hadLandscape: true };
    const over = (p2: Setup['p2'], p1: Setup['p1'] = deep()) => act(game({ turn: P2, phase: 'play2', p1, p2 }), P2, { t: 'endTurn' });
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
    expect(act(s({}), P2, { t: 'endTurn' })).toMatchObject({ winner: P1, endReason: 'everyKind' });
    expect(act(s({ yard: yard.slice(1) }), P2, { t: 'endTurn' }).winner).toBeUndefined();
    expect(act(s({ battlefield: battlefield.slice(0, 6) }), P2, { t: 'endTurn' }).winner).toBeUndefined();
  });

  it('Field of Imagination for the fifth time', () => {
    const s = game({ p1: { ...deep(), ancient: c('field_of_imagination') }, p2: deep(), patch: { p1FieldOfImaginationSacCount: 4 } });
    expect(act(s, P1, { t: 'useAncient' }).winner).toBe(P1);
  });

  it('no card is left in one\'s deck at one\'s end step', () => {
    const s = game({ phase: 'play2', p1: { ...deep(), deck: [] }, p2: deep() });
    expect(act(s, P1, { t: 'endTurn' })).toMatchObject({ winner: P1, endReason: 'deck' });
  });
});

describe.each(MODES)('CASTING, %s', (_mode, ctx) => {
  const { act, refused, cast, settle, until, endTurn } = rules(ctx);

  it.each([['insect', 1], ['merfolk', 2], ['pondus', 3], ['cephalodon', 4], ['shroon', 5]])('%s: %i landscapes', (defId, cost) => {
    const being = c(defId);
    const withLands = (k: number) => game({ p1: { hand: [being], battlefield: many(k, 'landscape') } });
    refused(withLands(cost - 1), P1, { t: 'playCard', cardId: being.id });
    expect(player(act(withLands(cost), P1, { t: 'playCard', cardId: being.id }), P1).battlefield.filter((x) => x.exhausted)).toHaveLength(cost);
  });

  it('a Wasp: three landscapes, or two and a discarded card, or two and one given up', () => {
    const [wasp, other] = [c('wasp'), c('insect')];
    const withLands = (k: number) => game({ p1: { hand: [wasp, other], battlefield: many(k, 'landscape') } });
    refused(withLands(3), P1, { t: 'playCard', cardId: wasp.id });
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
    refused(withLands(1), P1, { t: 'playCard', cardId: wasp.id, pay: { k: 'sacrificeLandscape' } });
  });

  it.each([['ignite', 1], ['spike', 3], ['grow', 3]])('%s: %i Will-Power', (defId, cost) => {
    const spell = c(defId);
    const s = act(game({ p1: { hand: [spell] } }), P1, { t: 'playCard', cardId: spell.id, ...(defId === 'grow' ? {} : { target: 'opponent' }) });
    expect(player(s, P1).willPower).toBe(25 - cost);
  });

  it('cancel: 3 Will-Power', () => {
    const [cancel, theirs] = [c('cancel'), c('ignite')];
    const s = act(game({ turn: P2, p1: { hand: [cancel] }, p2: { hand: [theirs] } }), P2, { t: 'playCard', cardId: theirs.id, target: 'opponent' });
    expect(player(act(s, P1, { t: 'playCard', cardId: cancel.id, target: s.stack[0].id }), P1).willPower).toBe(22);
  });

  it('the second Grow of a turn costs twice as much, the third three times, for each player by themselves', () => {
    const [a, b, d, theirs, later] = many(5, 'grow');
    const own = { hand: [a, b, d, later], deck: many(9, 'landscape'), willPower: 40 };
    let s = cast(cast(game({ p1: own, p2: { hand: [theirs] } }), P1, a), P1, b);
    expect(player(s, P1).willPower).toBe(40 - 3 - 6);
    s = act(act(s, P1, { t: 'playCard', cardId: d.id }), P2, { t: 'playCard', cardId: theirs.id });
    expect([player(s, P1).willPower, player(s, P2).willPower]).toEqual([40 - 3 - 6 - 9, 25 - 3]);
    s = until(endTurn(settle(s)), (x) => x.phase === 'play1');
    s = act(act(s, P2, { t: 'passPriority' }), P2, { t: 'endTurn' });
    expect(player(act(until(s, (x) => x.phase === 'play1'), P1, { t: 'playCard', cardId: later.id }), P1).willPower).toBe(40 - 3 - 6 - 9 - 3);
  });

  it.each([[1, [2]], [2, [3, 3]], [3, [4, 4, 4]]])('%i Ignite(s) on the stack deal %j, whoever cast them', (count, damage) => {
    const ignites = many(count, 'ignite');
    const own = ignites.filter((_, i) => i % 2 === 0);
    let s = game({ p1: { hand: own }, p2: { hand: ignites.filter((x) => !own.includes(x)) } });
    for (const x of ignites) s = act(s, own.includes(x) ? P1 : P2, { t: 'playCard', cardId: x.id, target: 'opponent' });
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

describe.each(MODES)('PLAYER RITUALS, %s', (_mode, ctx) => {
  const { act, refused, settle } = rules(ctx);

  it('Cultivate: beings whose powers add up to that of a being in the yard bring it back, exhausted', () => {
    const [a, b, back] = [c('merfolk'), c('insect'), c('pondus')];
    const s = act(game({ p1: { battlefield: [a, b], yard: [back] } }), P1, { t: 'cultivate', yardBeingId: back.id, sacrificeIds: [a.id, b.id] });
    expect(player(s, P1).battlefield.map((x) => [x.id, x.exhausted])).toEqual([[back.id, true]]);
  });

  it.each([['three landscapes', () => many(3, 'landscape')], ['a being of power 3', () => [c('pondus')]]])('Study: %s cast a Spike from the yard, which costs twice its Will-Power in damage and leaves the game', (_what, make) => {
    const [spike, price] = [c('spike'), make()];
    const s = act(game({ p1: { battlefield: price, yard: [spike] } }), P1, { t: 'study', yardSpellId: spike.id, sacrificeIds: ids(price), target: 'opponent' });
    expect([player(s, P1).willPower, s.stack.map((e) => e.cardInstanceId)]).toEqual([25 - 6, [spike.id]]);
    const done = settle(s);
    expect([player(done, P2).willPower, ids(player(done, P1).exile)]).toEqual([25 - 4, [spike.id]]);
  });

  it('... at any time with priority, as every spell: over a card of the other player in their turn', () => {
    const [spike, price, theirs] = [c('spike'), many(3, 'landscape'), c('ignite')];
    let s = game({ turn: P2, p1: { battlefield: price, yard: [spike] }, p2: { hand: [theirs] } });
    s = act(s, P2, { t: 'playCard', cardId: theirs.id, target: 'opponent' });
    s = act(s, P1, { t: 'study', yardSpellId: spike.id, sacrificeIds: ids(price), target: 'opponent' });
    expect(s.stack.map((e) => e.cardInstanceId)).toEqual([theirs.id, spike.id]);
  });

  it('Evolve: X Will-Power make a landscape a being X/X-2, with at least X landscapes in play', () => {
    const l = many(4, 'landscape');
    const s = act(game({ p1: { battlefield: l } }), P1, { t: 'evolve', wp: 4, landscapeId: l[0].id });
    expect([player(s, P1).willPower, player(s, P1).battlefield[0].defId]).toEqual([21, 'evolved_4']);
    refused(game({ p1: { battlefield: l } }), P1, { t: 'evolve', wp: 5, landscapeId: l[0].id });
  });

  it('Nourish: a being given up brings a landscape from the yard into the hand', () => {
    const [b, l] = [c('insect'), c('landscape')];
    const s = act(game({ p1: { battlefield: [b], yard: [l] } }), P1, { t: 'nourish', beingId: b.id, yardLandscapeId: l.id });
    expect(ids(player(s, P1).hand)).toEqual([l.id]);
  });

  it('Last Breath: ten cards of the yard leave the game, and Will-Power becomes 1', () => {
    const s = act(game({ p1: { yard: many(10, 'insect'), willPower: 9 } }), P1, { t: 'lastBreath' });
    expect([player(s, P1).yard.length, player(s, P1).exile.length, player(s, P1).willPower]).toEqual([0, 10, 1]);
  });

  it('... over the stack too, where it saves whoever has paid their last Will-Power', () => {
    const spike = c('spike');
    let s = act(game({ p1: { hand: [spike], yard: many(10, 'insect'), willPower: 3 } }), P1, { t: 'playCard', cardId: spike.id, target: 'opponent' });
    s = act(s, P2, { t: 'passPriority' });
    expect(player(s, P1).willPower).toBe(0);
    expect(player(act(s, P1, { t: 'lastBreath' }), P1).willPower).toBe(1);
  });
});

describe.each(MODES)('STACK RITUALS, %s', (_mode, ctx) => {
  const { act, settle } = rules(ctx);
  /** Casts these cards one over the other, each by its player ('top': at the card under it), and resolves the stack. */
  const stackOf = (order: ReadonlyArray<readonly [who: string, defId: string, aim?: string]>, more: Setup = {}): GameState => {
    const cards = order.map(([, defId]) => c(defId));
    const handOf = (u: string) => cards.filter((_, i) => order[i][0] === u);
    let s = game({
      ...more,
      p1: { deck: many(6, 'landscape'), ...more.p1, hand: handOf(P1) },
      p2: { deck: many(6, 'landscape'), ...more.p2, hand: handOf(P2) },
    });
    order.forEach(([who, defId, aim], i) => {
      while (s.priorityPlayer !== who) s = act(s, s.priorityPlayer, { t: 'passPriority' });
      const target = aim === 'top' ? s.stack.at(-1)!.id : aim;
      s = act(s, who, {
        t: 'playCard', cardId: cards[i].id, ...(target ? { target } : {}), ...(defId === 'wasp' ? { pay: { k: 'extraLandscape' } } : {}),
      });
    });
    return settle(s);
  };
  const DOUBLE_CANCEL = [[P2, 'ignite', 'opponent'], [P1, 'cancel', 'top'], [P2, 'cancel', 'top']] as const;

  it('Cancel/Cancel/Spike: the Spike deals 2 more, and the Cancels cost nothing', () => {
    const s = stackOf([...DOUBLE_CANCEL, [P1, 'spike', 'opponent']], { turn: P2 });
    expect(player(s, P2).willPower).toBe(25 - 1 - 4 - 2); // their Ignite, and the Spike
    expect(player(s, P1).willPower).toBe(25 - 3 - 2); // the Spike, and their Ignite
  });

  it('... to what the Spike is aimed at: a being', () => {
    const being = c('shroon');
    const s = stackOf([...DOUBLE_CANCEL, [P1, 'spike', being.id]], { turn: P2, p2: { battlefield: [being] } });
    expect([player(s, P2).willPower, ids(player(s, P2).yard)]).toEqual([25 - 1, expect.arrayContaining([being.id])]);
  });

  it('a being of power 5/Spike/Grow: a being of power 2', () => {
    const s = stackOf([[P1, 'shroon'], [P1, 'spike', 'opponent'], [P1, 'grow']], { p1: { battlefield: many(5, 'landscape') } });
    expect(names(player(s, P1).battlefield)).toContain('merfolk');
  });

  it('Ignite/Ignite/Grow: a landscape of the other player is destroyed', () => {
    const s = stackOf([[P1, 'ignite', 'opponent'], [P1, 'ignite', 'opponent'], [P1, 'grow']], { p2: { battlefield: many(2, 'landscape') } });
    expect(player(s, P2).battlefield).toHaveLength(1);
  });

  it('a flyer/Cancel/Ignite: a 3/1 flyer', () => {
    const s = stackOf([[P1, 'wasp'], [P2, 'cancel', 'top'], [P1, 'ignite', 'opponent']], { p1: { battlefield: many(3, 'landscape') } });
    expect(names(player(s, P1).battlefield)).toContain('flyer_token');
  });

  it('Grow/Grow by different players: nobody chooses a new Ancient', () => {
    const s = stackOf([[P1, 'grow'], [P2, 'grow']]);
    expect([!!player(s, P1).needsNewAncient, !!player(s, P2).needsNewAncient]).toEqual([false, false]);
  });

  it('Grow/Cancel: each player draws', () => {
    const s = stackOf([[P1, 'grow'], [P2, 'cancel', 'top']]);
    expect([player(s, P1).hand.length, player(s, P2).hand.length]).toEqual([1, 1]);
  });
});

describe.each(MODES)('ACTION RITUALS, %s', (_mode, ctx) => {
  const { act, refused, cast, settle } = rules(ctx);

  it.each([['landscape/landscape/Ignite/a being of power 2', ['landscape', 'landscape', 'ignite', 'merfolk']],
    ['landscape/landscape/two beings of power 1/Ignite', ['landscape', 'landscape', 'insect', 'insect', 'ignite']],
  ])('%s: the Ignite deals 3', (_name, order) => {
    const cards = order.map((d) => c(d));
    const [spells, rest] = [cards.filter((x) => x.defId === 'ignite'), cards.filter((x) => x.defId !== 'ignite')];
    let s = game({ p1: { hand: spells, battlefield: rest } });
    for (const x of cards) s = act(s, P1, { t: 'ritualAdd', cardId: x.id });
    s = act(s, P1, { t: 'ritualForm' });
    s = act(s, P1, { t: 'resolveRitualTarget', target: 'opponent' });
    expect([player(s, P2).willPower, player(s, P1).willPower, player(s, P1).yard.length]).toEqual([22, 24, cards.length]);
  });

  it('an Ancient and two landscapes: draw three, discard one', () => {
    const l = many(2, 'landscape');
    let s = act(game({ p1: { battlefield: l, deck: many(4, 'insect') } }), P1, { t: 'sacAncientAndLandscapes', landscapeIds: [l[0].id, l[1].id] });
    s = act(s, P1, { t: 'discard', cardId: player(s, P1).hand[0].id });
    expect([player(s, P1).hand.length, player(s, P1).ancient]).toEqual([2, null]);
  });

  const allButOne = (defId: string) => {
    const [spell, three] = [c(defId), many(3, 'insect')];
    const s = cast(game({ p1: { hand: [spell] }, p2: { battlefield: three } }), P1, spell, three[0].id);
    expect(ids(player(s, P2).battlefield)).toEqual([three[0].id]);
  };
  it('three beings of one name and a Spike: it hits all of them but the chosen one', () => allButOne('spike'));
  it('... or an Ignite', () => allButOne('ignite'));

  it('two flyers: control of a being of the opponent, and a card', () => {
    const [wasps, theirs] = [many(2, 'wasp'), c('shroon')];
    let s = game({ p1: { battlefield: wasps, deck: many(2, 'insect') }, p2: { battlefield: [theirs] } });
    for (const w of wasps) s = act(s, P1, { t: 'ritualAdd', cardId: w.id });
    s = act(s, P1, { t: 'ritualForm' });
    s = act(s, P1, { t: 'resolveRitualTarget', target: theirs.id });
    expect([ids(player(s, P1).battlefield), player(s, P1).hand.length]).toEqual([[theirs.id], 1]);
  });

  it('a Cancel with five cards in one\'s yard: the other yard leaves the game, for the 3 Will-Power of the Cancel', () => {
    const cancel = c('cancel');
    const s = act(act(game({ p1: { hand: [cancel], yard: many(5, 'insect') }, p2: { yard: many(2, 'insect') } }), P1, { t: 'ritualAdd', cardId: cancel.id }), P1, { t: 'ritualForm' });
    expect([player(s, P2).yard.length, player(s, P2).exile.length, player(s, P1).willPower]).toEqual([0, 2, 22]);
  });

  it('only in one\'s own turn: in the ritual zone, where two flyers are two of one name for a card', () => {
    const [l, ignite, wasps] = [many(2, 'landscape'), c('ignite'), many(2, 'wasp')];
    const theirTurn = (p1: Setup['p1']) => game({ turn: P2, priority: P1, p1, p2: { battlefield: [c('shroon')] } });
    let s = theirTurn({ battlefield: [], ritualZone: l, hand: [ignite] });
    refused(s, P1, { t: 'ritualAdd', cardId: ignite.id });
    s = theirTurn({ battlefield: wasps });
    for (const w of wasps) s = act(s, P1, { t: 'ritualAdd', cardId: w.id });
    expect(s.pendingRitualTarget).toBeUndefined();
    refused(s, P1, { t: 'ritualForm' });
    expect(names(player(act(s, P1, { t: 'ritualDraw' }), P1).hand)).toEqual(['insect']);
  });

  it('... so a Cancel in the other player\'s turn leaves their yard alone', () => {
    const [theirs, cancel] = [c('ignite'), c('cancel')];
    const s = act(game({ turn: P2, p1: { hand: [cancel], yard: many(6, 'insect') }, p2: { hand: [theirs], yard: many(2, 'insect') } }), P2, { t: 'playCard', cardId: theirs.id, target: 'opponent' });
    expect(player(cast(s, P1, cancel, s.stack[0].id), P2).yard).toHaveLength(3); // their two cards and the cancelled Ignite
  });

  it('... and a Spike at one of three in the other player\'s turn hits that one only', () => {
    const [spike, three] = [c('spike'), many(3, 'insect')];
    const s = cast(game({ turn: P2, priority: P1, p1: { hand: [spike] }, p2: { battlefield: three } }), P1, spike, three[0].id);
    expect(ids(player(s, P2).battlefield)).toEqual([three[1].id, three[2].id]);
  });

  it('a card taken back out of the ritual zone is where it was, as it was', () => {
    const [cancel, l, b] = [c('cancel'), c('landscape', { exhausted: true }), c('insect')];
    const lay = (s: GameState, x: CardInstance) => act(act(s, P1, { t: 'ritualAdd', cardId: x.id }), P1, { t: 'ritualRemove', cardId: x.id });
    const s = lay(lay(game({ p1: { hand: [cancel], battlefield: [l, b] } }), cancel), l);
    expect([ids(player(s, P1).hand), player(s, P1).battlefield.find((x) => x.id === l.id)?.exhausted]).toEqual([[cancel.id], true]);
    expect(settle(s)).toEqual(s);
  });
});

describe.each(MODES)('the page CARDS, %s', (_mode, ctx) => {
  const { act, refused, cast, next, until } = rules(ctx);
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
    refused(looked, P1, { t: 'advancePhase' }); // who has looked has to choose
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

  it('an Ancient at any time: in the other player\'s play phase, with priority', () => {
    const s = game({ turn: P2, priority: P1, p1: { ancient: c('smoldering_volcano') } });
    expect(player(act(s, P1, { t: 'useAncient', target: 'opponent' }), P2).willPower).toBe(22);
  });

  it.each<[string, Setup]>([
    ['in combat, before the attack', { phase: 'combat', combatStep: 'attackers' }],
    ['in combat, before the damage', { phase: 'combat', combatStep: 'pre-damage' }],
    ['in the end step', { phase: 'end' }],
  ])('... %s', (_where, setup) => {
    expect(player(act(withAncient('smoldering_volcano', setup), P1, { t: 'useAncient', target: 'opponent' }), P2).willPower).toBe(22);
  });

  it('a Wasp attacks without being exhausted, and only a flyer can block it', () => {
    const [wasp, theirs] = [c('wasp'), c('shroon')];
    let s = game({ phase: 'combat', combatStep: 'attackers', p1: { battlefield: [wasp] }, p2: { battlefield: [theirs] } });
    s = next(act(s, P1, { t: 'declareAttackers', cardIds: [wasp.id], on: true }));
    expect(s.combatStep).toBe('pre-damage'); // nobody can block it, so there is no blocks step
    s = act(until(s, (x) => !!x.pendingDamageChoice), P1, { t: 'chooseDamageMode', mode: 'additive' });
    expect(player(s, P1).battlefield[0].exhausted).toBe(false);
  });

  it('Grow: a landscape from one\'s deck into play, exhausted, and a new Ancient', () => {
    const grow = c('grow');
    const s = cast(game({ p1: { hand: [grow], deck: many(3, 'landscape') } }), P1, grow);
    expect([player(s, P1).battlefield.map((x) => x.exhausted), player(s, P1).needsNewAncient]).toEqual([[true], true]);
  });
});
