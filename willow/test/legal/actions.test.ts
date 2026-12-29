// What a player can do: enumerateActions, legalActions, legalActionsForCard and
// hasNonPassAction. The reducer says what is legal; these tests check that legal.ts misses
// none of it, for every kind of action, against a brute-force list on real states.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GameState, PlayerGameState } from '../../src/types';
import { encodeAction } from '../../src/game/actions/parse';
import { ACTION_FAMILIES, type ActionType, type GameAction, type Uid } from '../../src/game/actions/types';
import { CARD_DEFS } from '../../src/game/constants';
import { getPlayerState } from '../../src/game/engine';
import { canDo, enumerateActions, hasNonPassAction, legalActions, legalActionsForCard, legalOf, whyIllegal, type LegalCtx } from '../../src/game/legal';
import { getPending, opponentOf } from '../../src/game/pending';
import { applyAction } from '../../src/game/reducer';
import { P1, STRANGER, accepted, deepFreeze, other } from '../reducer/fixtures';
import { everyAction, meanings } from './brute';
import { NOW, playGame } from './games';
import { LOCAL, ONLINE, SEATS, cardsOf, idOf, position, times, type Spec } from './positions';

const legal = (s: GameState, uid: Uid, ctx: LegalCtx = ONLINE): GameAction[] => legalActions(s, uid, ctx).map(x => x.action);
const sheet = (s: GameState, uid: Uid, cardId: string, ctx: LegalCtx = ONLINE): GameAction[] =>
  legalActionsForCard(s, uid, cardId, ctx).map(x => x.action);
const step = (s: GameState, uid: Uid, ...actions: GameAction[]): GameState =>
  actions.reduce((at, action) => accepted(applyAction(at, uid, action, ONLINE)), s);

/** A position in which `me` can do each kind of action. A new kind without one does not compile. */
const EXAMPLES: Record<ActionType, Spec> = {
  passPriority: {},
  finishBlocks: { at: 'blocks', opp: { field: ['pondus'] }, attackers: ['pondus'] },
  advancePhase: { turn: 'me' },
  endTurn: { turn: 'me' },
  playCard: { turn: 'me', me: { hand: ['landscape'] } },
  useAncient: { me: { ancient: 'smoldering_volcano' }, opp: { field: ['pondus', 'landscape'] } },
  declareAttackers: { turn: 'me', at: 'attackers', me: { field: ['merfolk', 'wasp'] } },
  declareBlockers: { at: 'blocks', me: { field: ['merfolk', 'wasp'] }, opp: { field: ['pondus', 'insect'] }, attackers: ['pondus', 'insect'] },
  withdrawBlockers: { at: 'blocks', me: { field: ['merfolk', 'wasp'] }, opp: { field: ['pondus', 'insect'] }, attackers: ['pondus', 'insect'], blocks: [['merfolk', 'pondus']] },
  chooseDamageMode: { turn: 'me', at: 'pre-damage', me: { field: ['pondus'] }, attackers: ['pondus'], over: { pendingDamageChoice: true } },
  sacrificeLandscape: { me: { field: ['landscape'] } },
  recycle: { recycle: 'me', opp: { hand: ['ignite', 'merfolk'] } },
  exileCancel: { me: { hand: ['cancel'] } },
  ritualAdd: { me: { field: ['landscape'], hand: ['cancel'] } },
  ritualRemove: { me: { zone: ['landscape'] } },
  ritualDraw: { me: { zone: ['landscape', 'landscape'] } },
  ritualForm: { turn: 'me', me: { zone: ['cancel'], yard: times(5, 'insect') } },
  resolveRitualTarget: { turn: 'me', ritualOf: 'me', opp: { field: ['pondus', 'landscape'] } },
  cancelRitualTarget: { turn: 'me', ritualOf: 'me' },
  cultivate: { turn: 'me', me: { field: ['insect', 'insect', 'insect', 'merfolk'], yard: ['merfolk', 'pondus'] } },
  study: { turn: 'me', me: { field: ['landscape', 'landscape', 'merfolk', 'landscape*'], yard: ['ignite', 'spike', 'grow'] }, opp: { field: ['pondus'] } },
  evolve: { turn: 'me', me: { wp: 5, field: ['landscape'] } },
  nourish: { turn: 'me', me: { field: ['merfolk', 'insect'], yard: ['landscape', 'landscape'] } },
  lastBreath: { turn: 'me', me: { yard: times(10, 'insect') } },
  sacAncientAndLandscapes: { turn: 'me', me: { ancient: 'misty_isle', field: ['landscape', 'landscape', 'landscape*', 'landscape*'] } },
  reselectAncient: { me: { needsNewAncient: true } },
  selectAncient: { over: { started: false } },
  discard: { discard: 'me', me: { hand: ['ignite', 'merfolk'] } },
  discardThree: { me: { hand: ['ignite', 'merfolk', 'insect', 'landscape'] } },
  concede: {},
  claimTimeout: {},
  claimAbandon: {},
};

/**
 * Real states from the mid-game on, at most `n` for every kind of wait; those inside a
 * final-blow window, or with a ritual or two of a name ready in the ritual zone, count as kinds of their own. From each game the middle state of a kind
 * and the last one, then `n` of them all, evenly spread over the games. Forty games of each
 * style, or as many as it takes to see the rare ones: both waits of a final blow, a ritual that is
 * ready, and the card that is owed after an Ancient and two landscapes were given up.
 */
function realStates(n: number): Map<string, GameState[]> {
  const ready = (s: GameState, uid = getPending(s)!.actors[0]) =>
    getPlayerState(s, uid).ritualZone.length > 0 && (canDo(s, uid, 'ritualForm', NOW) || canDo(s, uid, 'ritualDraw', NOW));
  const kindOf = (s: GameState) => `${getPending(s)!.kind}${s.finalBlow ? ' in a final blow' : ''}${ready(s) ? ' with a ritual ready' : ''}`;
  const found = new Map<string, GameState[]>();
  const rare = ['finalBlow in a final blow', 'stack in a final blow', 'discard', ...['main', 'respond', 'stack', 'blocks', 'predamage'].map(wait => `${wait} with a ritual ready`)];
  for (let seed = 1; seed <= 40 || (seed <= 400 && !rare.every(kind => found.has(kind))); seed++) {
    for (const style of ['natural', 'wild'] as const) {
      const states = playGame(seed, style).filter(s => s.turnNumber >= 8 && !s.winner);
      for (const kind of new Set(states.map(kindOf))) {
        const waits = states.filter(s => kindOf(s) === kind);
        found.set(kind, [...(found.get(kind) ?? []), ...new Set([waits[waits.length >> 1], waits[waits.length - 1]])]);
      }
    }
  }
  for (const [kind, all] of found) found.set(kind, all.filter((_, i) => Math.floor((i * n) / all.length) !== Math.floor(((i - 1) * n) / all.length)));
  return found;
}

/** What `uid` may do, by brute force, that legalActions() does not list (see meanings). */
function missed(s: GameState, uid: Uid, ctx: LegalCtx): string[] {
  const listed = new Set(legal(s, uid, ctx).flatMap(a => meanings(a, s, uid)));
  return everyAction(s, uid).filter(a => applyAction(s, uid, a, ctx).ok).flatMap(a => meanings(a, s, uid)).filter(m => !listed.has(m));
}

describe.each(SEATS)('what %s can do', (_, me) => {
  it.each(Object.keys(EXAMPLES) as ActionType[])('%s is listed where it is legal', t => {
    expect(legal(position(EXAMPLES[t], me), me).map(a => a.t)).toContain(t);
  });

  it('comes with the state the reducer makes of it', () => {
    const s = position(EXAMPLES.study, me);
    for (const { action, next } of legalActions(s, me, ONLINE)) expect(next).toEqual(accepted(applyAction(s, me, action, ONLINE)));
  });

  it('includes what is open at any time: passing, sacrifices, the ritual zone and leaving', () => {
    const s = position({ me: { field: ['landscape', 'merfolk'] } }, me);
    const [cardId, being] = [idOf(s, me, 'landscape'), idOf(s, me, 'merfolk')];
    const leaving: GameAction[] = [{ t: 'concede' }, { t: 'claimTimeout' }, { t: 'claimAbandon' }];
    expect(legal(s, me)).toEqual([
      { t: 'passPriority' }, { t: 'sacrificeLandscape', cardId }, { t: 'ritualAdd', cardId }, { t: 'ritualAdd', cardId: being }, ...leaving,
    ]);
    // Online the player the game does not wait on can only leave (or claim a timeout that is due).
    expect(legal(s, other(me))).toEqual([{ t: 'concede' }, { t: 'claimAbandon' }]);
  });

  it('includes every way to pay for a Wasp', () => {
    const s = position({ turn: 'me', me: { field: times(3, 'landscape'), hand: ['wasp', 'ignite', 'merfolk'] } }, me);
    const wasp: GameAction = { t: 'playCard', cardId: idOf(s, me, 'wasp') };
    expect(legal(s, me).filter(a => a.t === 'playCard' && a.cardId === wasp.cardId)).toEqual([
      { ...wasp, pay: { k: 'extraLandscape' } },
      { ...wasp, pay: { k: 'sacrificeLandscape' } },
      { ...wasp, pay: { k: 'discard', cardId: idOf(s, me, 'ignite') } },
      { ...wasp, pay: { k: 'discard', cardId: idOf(s, me, 'merfolk') } },
    ]);
  });

  it('tries a card it has never heard of with every target', () => {
    CARD_DEFS.zap = { id: 'zap', name: 'Zap', type: 'spell', cost: 1, description: '' };
    try {
      const s = position({ me: { hand: ['zap'], field: ['merfolk', 'landscape'] }, opp: { hand: ['grow'], field: ['pondus', 'landscape'] } }, me);
      const targets = enumerateActions(s, me).flatMap(a => (a.t === 'playCard' ? [a.target] : []));
      expect(new Set(targets)).toEqual(new Set([undefined, 'opponent', idOf(s, other(me), 'pondus'), idOf(s, me, 'merfolk'), idOf(s, other(me), 'grow')]));
    } finally {
      delete CARD_DEFS.zap;
    }
  });

  it('inside a final-blow window is only what the window allows', () => {
    const mine = { hand: ['ignite', 'cancel'], field: ['landscape', 'wasp'], zone: ['landscape'], ancient: 'smoldering_volcano' };
    const moves = (s: GameState) => legal(s, me).filter(a => !['concede', 'claimTimeout', 'claimAbandon'].includes(a.t));
    // The striker, at 0 WP: harvest for a blow, or decline.
    const striking = position({ turn: 'me', me: { ...mine, wp: 0 }, opp: { wp: 2 }, over: { finalBlow: { uid: me, both: false } } }, me);
    expect(moves(striking)).toEqual([{ t: 'passPriority' }, { t: 'sacrificeLandscape', cardId: idOf(striking, me, 'landscape') }]);
    // Its opponent, once it holds priority: race with a blow, and harvest only below 1 WP.
    const answering = (wp: number) => position({ me: { ...mine, wp }, opp: { wp: 0 }, stack: [['opp', 'ignite']], over: { finalBlow: { uid: other(me), both: true } } }, me);
    expect(moves(answering(1))).toEqual([{ t: 'passPriority' }, { t: 'playCard', cardId: idOf(answering(1), me, 'ignite'), target: 'opponent' }]);
    expect(moves(answering(0))).toEqual([{ t: 'passPriority' }, { t: 'sacrificeLandscape', cardId: idOf(answering(0), me, 'landscape') }]);
  });

  it('is nothing for a stranger, or once the game is over', () => {
    const s = position(EXAMPLES.playCard, me);
    expect(enumerateActions(s, STRANGER)).toEqual([]);
    expect(legal(s, STRANGER)).toEqual([]);
    expect(legal({ ...s, winner: me }, me)).toEqual([]);
  });

  it('misses nothing that brute force finds in the positions above, online and locally', () => {
    for (const [t, spec] of Object.entries(EXAMPLES)) {
      const s = position(spec, me);
      for (const uid of [me, other(me)]) {
        for (const ctx of [ONLINE, LOCAL]) expect(missed(s, uid, ctx), `${t}: ${uid}, ${ctx.online ? 'online' : 'locally'}`).toEqual([]);
      }
    }
  });
});

describe('in real games', () => {
  const sample = realStates(40);
  const states = [...sample.values()].flat().map(deepFreeze);
  const toAct = (s: GameState): Uid => getPending(s)!.actors[0];

  it('the sample has every wait of a running game, and nearly every move', () => {
    expect([...sample.keys()].sort()).toEqual([
      'blocks', 'blocks with a ritual ready', 'damageChoice', 'damageChoice with a ritual ready', 'discard', 'finalBlow in a final blow',
      'main', 'main with a ritual ready', 'newAncient', 'predamage', 'predamage with a ritual ready', 'recycle', 'respond', 'respond with a ritual ready',
      'stack', 'stack in a final blow', 'stack with a ritual ready',
    ]);
    const moves = new Set(states.flatMap(s => legal(s, toAct(s), NOW).map(a => a.t)));
    // The Ancient pick comes before a game, and no game here forms a ritual that asks for a target: those are in EXAMPLES.
    expect(Object.values(ACTION_FAMILIES).flat().filter(t => !moves.has(t))).toEqual(['selectAncient', 'resolveRitualTarget', 'cancelRitualTarget']);
  });

  it('nothing legal is missed, by the player the game waits on or, locally, by either', { timeout: 60_000 }, () => {
    for (const s of states) {
      const where = `turn ${s.turnNumber}, ${getPending(s)!.kind}`;
      expect(missed(s, toAct(s), NOW), where).toEqual([]);
      for (const uid of [s.player1, s.player2]) expect(missed(s, uid, { ...NOW, online: false }), `${where}, locally`).toEqual([]);
    }
  });

  it('asked for one kind of move it lists the same ones, and only a move it leaves out has a reason', () => {
    for (const s of states) {
      const uid = toAct(s);
      const tried = enumerateActions(s, uid);
      const all = legal(s, uid, NOW);
      for (const t of new Set(tried.map(a => a.t))) {
        const those = all.filter(a => a.t === t);
        expect(legalOf(s, uid, t, NOW)).toEqual(those);
        expect(canDo(s, uid, t, NOW)).toBe(those.length > 0);
      }
      expect(tried.filter(a => whyIllegal(s, uid, a, NOW) === null)).toEqual(all);
    }
    expect([legalOf(states[0], STRANGER, 'concede', NOW), canDo(states[0], STRANGER, 'concede', NOW)]).toEqual([[], false]);
  });

  it('nothing is tried twice', () => {
    for (const s of states) {
      const tried = enumerateActions(s, toAct(s)).map(encodeAction);
      expect(new Set(tried).size).toBe(tried.length);
    }
  });

  it('what one card can do is what legalActions() lists about it, for every card', () => {
    for (const s of states) {
      const uid = toAct(s);
      const me = getPlayerState(s, uid);
      const all = legal(s, uid, NOW);
      for (const { id } of cardsOf(me)) expect(sheet(s, uid, id, NOW)).toEqual(all.filter(a => cardsIn(a, me).includes(id)));
      for (const { id } of cardsOf(getPlayerState(s, opponentOf(s, uid)))) expect(sheet(s, uid, id, NOW)).toEqual([]);
    }
  });

  it('no card is left out, however many copies of it there are', { timeout: 60_000 }, () => {
    for (const s of states.filter(x => getPending(x)!.kind === 'main')) {
      const uid = toAct(s);
      const me = getPlayerState(s, uid);
      const listed = new Set(legal(s, uid, NOW).flatMap(a => cardsIn(a, me).map(id => `${a.t} ${id}`)));
      const found = everyAction(s, uid).filter(a => applyAction(s, uid, a, NOW).ok).flatMap(a => cardsIn(a, me).map(id => `${a.t} ${id}`));
      expect(found.filter(x => !listed.has(x))).toEqual([]);
    }
  });
});

/** The cards of `me` that `a` is about: those it names, except as a target or as the discard that pays for a Wasp. */
function cardsIn(a: GameAction, me: PlayerGameState): string[] {
  if (a.t === 'declareAttackers' && a.cardIds.length > 1) return [];
  const named = JSON.stringify({ ...a, target: undefined, pay: undefined });
  const ancient = a.t === 'useAncient' || a.t === 'sacAncientAndLandscapes' ? [me.ancient!.id] : [];
  const zone = a.t === 'ritualDraw' || a.t === 'ritualForm' ? me.ritualZone.map(c => c.id) : [];
  return [...ancient, ...zone, ...cardsOf(me).map(c => c.id).filter(id => named.includes(`"${id}"`))];
}

describe.each(SEATS)('the action sheet of %s', (_, me) => {
  const field = ['landscape', 'merfolk', 'wasp'];

  it('a landscape: sacrifice it, or add it to the ritual zone', () => {
    const s = position({ me: { field } }, me);
    const cardId = idOf(s, me, 'landscape');
    expect(sheet(s, me, cardId)).toEqual([{ t: 'sacrificeLandscape', cardId }, { t: 'ritualAdd', cardId }]);
  });

  it('a being: attack, and take it back; or the ritual zone', () => {
    const s = position({ turn: 'me', at: 'attackers', me: { field } }, me);
    const id = idOf(s, me, 'merfolk');
    const park: GameAction = { t: 'ritualAdd', cardId: id };
    expect(sheet(s, me, id)).toEqual([{ t: 'declareAttackers', cardIds: [id], on: true }, park]);
    expect(sheet(position({ turn: 'me', at: 'attackers', me: { field }, attackers: ['merfolk'] }, me), me, id))
      .toEqual([{ t: 'declareAttackers', cardIds: [id], on: false }, park]);
  });

  it('a blocker: each attacker it can block', () => {
    const s = position({ at: 'blocks', me: { field }, opp: { field: ['pondus', 'wasp'] }, attackers: ['pondus', 'wasp'] }, me);
    const block = (by: string, at: string): GameAction => ({ t: 'declareBlockers', pairs: [[idOf(s, me, by), idOf(s, other(me), at)]] });
    const park = (name: string): GameAction => ({ t: 'ritualAdd', cardId: idOf(s, me, name) });
    expect(sheet(s, me, idOf(s, me, 'merfolk'))).toEqual([block('merfolk', 'pondus'), park('merfolk')]);
    expect(sheet(s, me, idOf(s, me, 'wasp'))).toEqual([block('wasp', 'pondus'), block('wasp', 'wasp'), park('wasp')]);
  });

  it('the Ancient: use it on each target', () => {
    const s = position({ me: { ancient: 'smoldering_volcano' }, opp: { field: ['pondus', 'landscape'] } }, me);
    expect(sheet(s, me, idOf(s, me, 'smoldering_volcano'))).toEqual([
      { t: 'useAncient', target: 'opponent' }, { t: 'useAncient', target: idOf(s, other(me), 'pondus') },
    ]);
  });

  it('a Cancel: the card it can take, a new Ancient for it, or two more cards with it for a new one', () => {
    const s = position({ me: { hand: ['cancel', 'insect', 'pondus'] }, stack: [['opp', 'ignite']] }, me);
    const cardId = idOf(s, me, 'cancel');
    expect(sheet(s, me, cardId)).toEqual([
      { t: 'playCard', cardId, target: s.stack[0].id }, { t: 'exileCancel', cardId },
      { t: 'discardThree', cardIds: [cardId, idOf(s, me, 'insect'), idOf(s, me, 'pondus')] },
    ]);
  });

  it('a card in the ritual zone: take it back, or give two landscapes up for a card', () => {
    const s = position({ me: { zone: ['landscape'] } }, me);
    const cardId = idOf(s, me, 'landscape');
    expect(sheet(s, me, cardId)).toEqual([{ t: 'ritualRemove', cardId }]);
    const two = position({ me: { zone: ['landscape', 'landscape'] } }, me);
    expect(sheet(two, me, idOf(two, me, 'landscape#2'))).toEqual([{ t: 'ritualRemove', cardId: idOf(two, me, 'landscape#2') }, { t: 'ritualDraw' }]);
  });

  it('a card in the hand: each target it can be cast at; nothing for one I cannot play', () => {
    const s = position({ me: { wp: 1, hand: ['ignite', 'spike'] }, opp: { field: ['pondus'] } }, me);
    const cardId = idOf(s, me, 'ignite');
    expect(sheet(s, me, cardId)).toEqual([{ t: 'playCard', cardId, target: 'opponent' }, { t: 'playCard', cardId, target: idOf(s, other(me), 'pondus') }]);
    expect(sheet(s, me, idOf(s, me, 'spike'))).toEqual([]);
  });

  it('a card that could pay for a Wasp: that is the play of the Wasp, not of this card', () => {
    const s = position({ turn: 'me', me: { field: times(2, 'landscape'), hand: ['wasp', 'shroon'] } }, me);
    const wasp: GameAction = { t: 'playCard', cardId: idOf(s, me, 'wasp') };
    expect(sheet(s, me, idOf(s, me, 'wasp'))).toEqual([
      { ...wasp, pay: { k: 'sacrificeLandscape' } }, { ...wasp, pay: { k: 'discard', cardId: idOf(s, me, 'shroon') } },
    ]);
    expect(sheet(s, me, idOf(s, me, 'shroon'))).toEqual([]);
  });

  it("nothing for the opponent's cards, or on a turn that is not mine to act in", () => {
    const s = position({ me: { field }, opp: { field } }, me);
    expect(sheet(s, me, idOf(s, other(me), 'landscape'))).toEqual([]);
    const waiting = position({ holder: 'opp', me: { field } }, me);
    expect(sheet(waiting, me, idOf(waiting, me, 'landscape'))).toEqual([]);
    // Locally nobody waits for a turn to sacrifice.
    expect(sheet(waiting, me, idOf(waiting, me, 'landscape'), LOCAL)).toHaveLength(2);
  });
});

it('a longer list of attackers or blocks is its parts one after the other, so one at a time is enough', () => {
  const attack = position({ turn: 'me', at: 'attackers', me: { field: ['merfolk', 'wasp', 'pondus'] } }, P1);
  const beings = attack.p1State.battlefield.map(c => c.id);
  const on = (cardIds: string[]): GameAction => ({ t: 'declareAttackers', cardIds, on: true });
  expect(step(attack, P1, on(beings)).p1State).toEqual(step(attack, P1, ...beings.map(id => on([id]))).p1State);

  const defend = position(EXAMPLES.declareBlockers, P1);
  const pairs = defend.p1State.battlefield.map((c, i): [string, string] => [c.id, defend.p2State.attackers[i]]);
  const blocks = (list: Array<[string, string]>): GameAction => ({ t: 'declareBlockers', pairs: list });
  expect(step(defend, P1, blocks(pairs)).p1State).toEqual(step(defend, P1, ...pairs.map(p => blocks([p]))).p1State);
});

describe('hasNonPassAction', () => {
  it.each(SEATS)('the literal "has a response": true with one landscape or being, false with nothing (%s)', (_, me) => {
    expect(hasNonPassAction(position({ me: { field: ['landscape'] } }, me), me, ONLINE)).toBe(true);
    expect(hasNonPassAction(position({ me: { field: ['merfolk'] } }, me), me, ONLINE)).toBe(true);
    expect(hasNonPassAction(position({}, me), me, ONLINE)).toBe(false);
    // finishBlocks is the defender's pass.
    expect(hasNonPassAction(position(EXAMPLES.finishBlocks, me), me, ONLINE)).toBe(false);
  });
});

describe('pure', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('reads no clock but ctx.now and draws no random number (the states are frozen)', () => {
    const now = vi.spyOn(Date, 'now');
    const random = vi.spyOn(Math, 'random');
    for (const spec of Object.values(EXAMPLES)) {
      const s = position(spec, P1);
      expect(legalActions(s, P1, ONLINE)).toEqual(legalActions(s, P1, ONLINE));
    }
    expect(now).not.toHaveBeenCalled();
    expect(random).not.toHaveBeenCalled();
  });

  it('claimTimeout against the other player appears when ctx.now reaches the deadline', () => {
    const s = position({ holder: 'opp', over: { deadline: { actors: ['p2'], kind: 'respond', at: 5_000 } } }, P1);
    // The opponent's own turn, so the wait is theirs: 'main'.
    const due = { ...s, deadline: { actors: ['p2'], kind: getPending(s)!.kind, at: 5_000 } };
    const claims = (now: number) => legal(due, P1, { now, online: true }).filter(a => a.t === 'claimTimeout');
    expect(claims(4_999)).toEqual([]);
    expect(claims(5_000)).toEqual([{ t: 'claimTimeout' }]);
  });
});
