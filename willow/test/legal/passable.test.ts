// The windows auto-pass lets go by, in whole seeded games: an independent search for
// anything a player loses by passing there. A miss here is a player who silently loses a
// chance to act. In a quiet window (legal.ts isQuiet) a spell that could be cast is no loss:
// the next windows ask again. One that wins there is.
//
// The search plays two lines side by side: some moves now and then both players pass, or
// both pass first and then the same moves. Passing is right when the second line is never
// worse.
import { expect, it } from 'vitest';
import type { CardInstance, GameState, PlayerGameState } from '../../src/types';
import type { ActionType, GameAction, Uid } from '../../src/game/actions/types';
import { ANCIENTS, CARD_DEFS } from '../../src/game/constants';
import { getPlayerState } from '../../src/game/engine';
import { isQuiet, stopReasons, type LegalCtx } from '../../src/game/legal';
import { getPending, opponentOf, owedChoice } from '../../src/game/pending';
import { applyAction } from '../../src/game/reducer';
import { everyAction, subsets, worthOf } from './brute';
import { NOW, isWindow, playGame } from './games';
import { cardsOf, isBeing, isLandscape, isSpell } from './positions';

/** Free moves in a row. */
const DEPTH = 3;
/** Afterwards it may be the opponent's turn. The local rules leave out only whose turn it is. */
const LATER: LegalCtx = { ...NOW, online: false };

function act(s: GameState, uid: Uid, action: GameAction, ctx: LegalCtx = NOW): GameState | null {
  const r = applyAction(s, uid, action, ctx);
  return r.ok ? r.state : null;
}

/** `s` after all of `moves`, or null when one of them is refused. */
const make = (s: GameState, uid: Uid, moves: readonly GameAction[]): GameState | null =>
  moves.reduce<GameState | null>((at, a) => at && act(at, uid, a), s);

const sameStep = (a: GameState, b: GameState): boolean => a.phase === b.phase && a.combatStep === b.combatStep && a.turnNumber === b.turnNumber;

/**
 * Nobody does anything but pass until the window is over that `from` waits in: its stack is empty, or without a card on
 * it its step has ended. A new Ancient that a Grow asks for on the way is chosen: nothing goes on before that.
 */
function passed(s: GameState, from = s): GameState {
  const owed = s.winner ? null : owedChoice(s);
  if (owed?.kind === 'newAncient') return passed(act(s, owed.uid, { t: 'reselectAncient', defId: 'misty_isle' }, { ...NOW, online: false })!, from);
  const over = from.stack.length > 0 ? s.stack.length === 0 : !sameStep(s, from);
  const next = over || s.winner || s.finalBlow ? null : act(s, s.priorityPlayer, { t: 'passPriority' });
  return next ? passed(next, from) : s;
}

/** `end`, with `uid` to act: in the next step in which both may, where the one that has begun is one player's alone. */
const again = (end: GameState, uid: Uid): GameState => ({
  ...end, priorityPlayer: uid, pendingDamageChoice: undefined,
  ...(end.combatStep === 'attackers' || end.combatStep === 'blocks' ? { combatStep: 'pre-damage' as const } : {}),
});

/** What needs no priority: landscapes given up, the ritual zone and its rituals, three cards discarded for one. `all` is every card there is, whoever's it is. */
function freeMoves(s: GameState, uid: Uid): GameAction[] {
  const all = [...cardsOf(s.p1State), ...cardsOf(s.p2State)].map(c => c.id);
  const [one, two, three] = getPlayerState(s, uid).hand.map(c => c.id);
  return [
    { t: 'ritualDraw' },
    { t: 'ritualForm' },
    ...(three === undefined ? [] : [{ t: 'discardThree' as const, cardIds: [one, two, three] as [string, string, string] }]),
    ...all.flatMap((cardId): GameAction[] => [{ t: 'sacrificeLandscape', cardId }, { t: 'ritualAdd', cardId }, { t: 'ritualRemove', cardId }]),
    ...(s.pendingRitualTarget ? all.map((target): GameAction => ({ t: 'resolveRitualTarget', target })) : []),
  ];
}

/**
 * Every spell of `uid`'s yard, studied at the opponent, at each of their beings and at each card
 * on the stack, for every price. Copies of a card count once, unless one of them is in combat.
 */
function studies(s: GameState, uid: Uid): GameAction[] {
  const me = getPlayerState(s, uid);
  const opp = getPlayerState(s, opponentOf(s, uid));
  const oneOfEach = <T>(xs: T[], kind: (x: T) => string): T[] => [...new Map(xs.map(x => [kind(x), x])).values()];
  const kindOf = (c: CardInstance) => [c.defId, c.exhausted, c.counters, me.attackers.includes(c.id), me.blockers[c.id]].join();
  const prices = oneOfEach(subsets(me.battlefield, 3), set => set.map(kindOf).sort().join(' '));
  const targets = [undefined, 'opponent', ...opp.battlefield.filter(isBeing).map(c => c.id), ...s.stack.map(e => e.id)];
  return oneOfEach(me.yard.filter(isSpell), c => c.defId).flatMap(spell => prices.filter(set => worthOf(set) === CARD_DEFS[spell.defId].cost)
    .flatMap(set => targets.map((target): GameAction => ({ t: 'study', yardSpellId: spell.id, sacrificeIds: set.map(c => c.id), target }))));
}

/**
 * Every use of `uid`'s Ancient, at the opponent and at each of their beings, and of every Ancient
 * that a Cancel of the hand could bring; with a card of theirs recycled where the Ancient asks for
 * one, and a block by each being that comes with it.
 */
function ancients(s: GameState, uid: Uid): GameAction[][] {
  const opp = getPlayerState(s, opponentOf(s, uid));
  const uses = [undefined, 'opponent', ...cardsOf(opp).filter(isBeing).map(c => c.id)].map((target): GameAction => ({ t: 'useAncient', target }));
  const cancel = getPlayerState(s, uid).hand.find(c => c.defId === 'cancel');
  const ways: GameAction[][] = [
    [],
    ...(cancel ? ANCIENTS.map((defId): GameAction[] => [{ t: 'exileCancel', cardId: cancel.id }, { t: 'reselectAncient', defId }]) : []),
  ];
  return ways.flatMap(way => uses.flatMap((use): GameAction[][] => {
    const now = make(s, uid, [...way, use]);
    if (!now) return [];
    if (getPending(now)?.kind === 'recycle') return [[...way, use, { t: 'recycle', cardId: opp.hand[0].id }]];
    const came = getPlayerState(now, uid).battlefield.filter(c => !cardsOf(getPlayerState(s, uid)).some(old => old.id === c.id));
    return [[...way, use], ...came.flatMap(b => opp.attackers.map((a): GameAction[] => [...way, use, { t: 'declareBlockers', pairs: [[b.id, a]] }]))];
  }));
}

/** A spell or a block that `uid` could use in `s`, if there is one. */
function response(s: GameState, uid: Uid): GameAction | undefined {
  const me = getPlayerState(s, uid);
  const opp = getPlayerState(s, opponentOf(s, uid));
  const tries: GameAction[] = [
    ...me.hand.filter(isSpell).flatMap(c => [undefined, 'opponent', ...s.stack.map(e => e.id)].map((target): GameAction => ({ t: 'playCard', cardId: c.id, target }))),
    ...me.battlefield.flatMap(b => opp.attackers.map((a): GameAction => ({ t: 'declareBlockers', pairs: [[b.id, a]] }))),
  ];
  return tries.find(a => act(s, uid, a));
}

/** A player's landscapes and beings in play, those of the ritual zone included. */
const inPlayOf = (p: PlayerGameState): CardInstance[] => [...p.battlefield, ...p.ritualZone].filter(c => isLandscape(c) || isBeing(c));

/**
 * What is worth comparing about one player: more of each is better for them. Damage counts only on the cards of
 * `both`, when it is given: a card that is gone takes its damage with it, and that is no gain.
 */
function worth(p: PlayerGameState, both?: ReadonlySet<string>): Record<string, number> {
  const inPlay = inPlayOf(p);
  const hurt = both ? inPlay.filter(c => both.has(c.id)) : inPlay;
  const out: Record<string, number> = {
    'WP': p.willPower, 'cards in hand': p.hand.length, 'cards in the yard': p.yard.length, 'Ancient': p.ancient ? 1 : 0,
    'untapped cards': inPlay.filter(c => !c.exhausted).length, 'no damage': -hurt.reduce((n, c) => n + c.counters, 0),
  };
  for (const c of inPlay) out[c.defId] = (out[c.defId] ?? 0) + 1;
  return out;
}

/**
 * What `uid` has less of in `later` than in `now`, or its opponent more of. Empty: passing first is no worse. A
 * finished game is worth its winner alone.
 */
function lost(now: GameState, later: GameState, uid: Uid): string[] {
  const short = (more: Record<string, number>, less: Record<string, number>, who: string) =>
    Object.keys({ ...more, ...less }).filter(k => (more[k] ?? 0) > (less[k] ?? 0)).map(k => `${who}: ${k}`);
  const foe = opponentOf(now, uid);
  if (now.winner || later.winner) return (now.winner === uid && later.winner !== uid) || (later.winner === foe && now.winner !== foe) ? ['the game'] : [];
  // The cards of one player in play in both lines.
  const both = (who: Uid): Set<string> => {
    const there = new Set(inPlayOf(getPlayerState(later, who)).map(c => c.id));
    return new Set(inPlayOf(getPlayerState(now, who)).map(c => c.id).filter(id => there.has(id)));
  };
  const [mine, theirs] = [both(uid), both(foe)];
  return [
    ...short(worth(getPlayerState(now, uid), mine), worth(getPlayerState(later, uid), mine), 'less of mine'),
    ...short(worth(getPlayerState(later, foe), theirs), worth(getPlayerState(now, foe), theirs), 'more of theirs'),
  ];
}

/** Everything wrong with passing for `uid` in `s`. */
function misses(s: GameState, uid: Uid): string[] {
  const out: string[] = [];
  const show = (moves: GameAction[], what: string) => out.push(`${getPending(s)!.kind}, turn ${s.turnNumber}: ${JSON.stringify(moves)}: ${what}`);
  const end = passed(s);
  // Beings and landscapes I could play here, on my own turn: just as good after the window?
  for (const { id } of getPlayerState(s, uid).hand) {
    for (const a of everyPlay(s, uid, id)) {
      const now = act(s, uid, a);
      const later = now && act(end, uid, a, LATER);
      if (now && !later) show([a], 'is gone after the window');
      if (now && later) for (const what of lost(passed(now, s), later.stack.length > 0 ? passed(later) : later, uid)) show([a], what);
    }
  }
  // A spell studied here, or an Ancient: just as good when I next have priority? What finishes its own player never is.
  for (const moves of [...studies(s, uid).map(a => [a]), ...ancients(s, uid)]) {
    const now = make(s, uid, moves);
    if (!now || getPlayerState(now, uid).willPower < 1) continue;
    const here = passed(now, s);
    if (here.winner === uid) show(moves, 'wins');
    // Where its target, its price or the block is gone by then, or the Ancient, for which a Grow has brought another: is it at least no better here than without?
    const gone = moves[0].t === 'useAncient' && getPlayerState(end, uid).ancient?.id !== getPlayerState(s, uid).ancient?.id;
    const later = (gone ? [] : moves).reduce((at, a) => act(at, uid, a, LATER) ?? at, again(end, uid));
    for (const what of lost(here, later.stack.length > 0 ? passed(later) : later, uid)) {
      // One card more or less in a yard is too little to stop for, and so is a standing one of mine where my turn has begun by then: they all stand up.
      if (!what.endsWith('cards in the yard') && !(what === 'less of mine: untapped cards' && end.turnNumber !== s.turnNumber)) show(moves, what);
    }
  }
  let lines: Array<{ moves: GameAction[]; now: GameState; later: GameState }> = [{ moves: [], now: s, later: end }];
  const seen = new Set<string>();
  for (let depth = 0; depth <= DEPTH; depth++) {
    const next: typeof lines = [];
    for (const { moves, now, later } of lines) {
      const r = response(now, uid);
      if (r) show([...moves, r], 'is a response');
      if (depth === DEPTH) continue;
      for (const a of freeMoves(now, uid)) {
        const now2 = act(now, uid, a);
        if (!now2) continue;
        // A move that is gone by then is missed only if it would have come to something.
        const later2 = act(later, uid, a, LATER) ?? later;
        const after = passed(now2, s);
        for (const what of lost(after, later2, uid)) show([...moves, a], what);
        // Go on only while the two lines are equally good, and no card was drawn: nobody knows what it is.
        const mine = getPlayerState(now2, uid);
        const key = JSON.stringify([worth(mine), mine.ritualZone.map(c => c.defId), now2.pendingRitualTarget]);
        const drew = getPlayerState(now2, uid).deck.length < getPlayerState(now, uid).deck.length;
        if (drew || seen.has(key) || lost(later2, after, uid).length > 0) continue;
        seen.add(key);
        next.push({ moves: [...moves, a], now: now2, later: later2 });
      }
    }
    lines = next;
  }
  return out;
}

/** Playing one card from the hand that is not a spell, in every way there is to pay. */
function everyPlay(s: GameState, uid: Uid, cardId: string): GameAction[] {
  const { hand } = getPlayerState(s, uid);
  if (isSpell(hand.find(c => c.id === cardId)!)) return [];
  return [
    { t: 'playCard', cardId }, { t: 'playCard', cardId, pay: { k: 'extraLandscape' } },
    ...hand.filter(c => c.id !== cardId).map((c): GameAction => ({ t: 'playCard', cardId, pay: { k: 'discard', cardId: c.id } })),
  ];
}

/**
 * Whether spells of the hand win in `s` when the other player only passes, or leave them nothing but a final blow: one
 * after another, with all cards back from the ritual zone, and as it is or with every landscape given up for them first.
 * That they can take the other player's last landscape, who loses as the turn ends (Flame Wave), is for one's play phase.
 */
function winsFromHand(s: GameState, uid: Uid): boolean {
  const each = (at: GameState, cards: readonly CardInstance[], t: 'ritualRemove' | 'sacrificeLandscape'): GameState =>
    cards.reduce((now, { id: cardId }) => act(now, uid, { t, cardId }) ?? now, at);
  const tidied = each(s, getPlayerState(s, uid).ritualZone, 'ritualRemove');
  const harvested = each(tidied, getPlayerState(tidied, uid).battlefield.filter(isLandscape), 'sacrificeLandscape');
  const wins = (at: GameState): boolean => {
    const oneOfEach = [...new Map(getPlayerState(at, uid).hand.filter(isSpell).map(c => [c.defId, c.id])).values()];
    return oneOfEach.some(cardId => [undefined, 'opponent', ...at.stack.map(e => e.id)].some(target => {
      const now = act(at, uid, { t: 'playCard', cardId, target });
      const end = now && passed(now, s);
      return end !== null && ((end.winner === uid && end.endReason !== 'noLandscapes') || end.finalBlow?.uid === opponentOf(end, uid) || wins(now!));
    }));
  };
  return [tidied, harvested].some(wins);
}

const windowsOf = (seeds: readonly number[]): Array<[GameState, Uid]> => seeds.flatMap(seed => (['natural', 'wild'] as const)
  .flatMap(style => playGame(seed, style).filter(isWindow).map((s): [GameState, Uid] => [s, getPending(s)!.actors[0]])));
const seeds = (first: number, last: number): number[] => Array.from({ length: last - first + 1 }, (_, i) => first + i);

it('a quiet window stops for a spell of the hand exactly where one wins, unless passing does too or my own play phase is still to come', { timeout: 120_000 }, () => {
  const quiet = windowsOf(seeds(101, 160)).filter(([s, uid]) => isQuiet(s, uid) && getPlayerState(s, uid).hand.some(isSpell));
  const found = { wins: 0, goesBy: 0, mine: 0 };
  for (const [s, uid] of quiet) {
    const mine = s.currentTurn === uid && s.phase !== 'end';
    if (passed(s).winner === uid) continue;
    const wins = !mine && winsFromHand(s, uid);
    found[mine ? 'mine' : wins ? 'wins' : 'goesBy']++;
    const { turnNumber, phase, combatStep } = s;
    expect({ turnNumber, phase, combatStep, stops: stopReasons(s, uid, NOW).some(r => r === 'spell' || r === 'spellAfterSacrifice') })
      .toEqual({ turnNumber, phase, combatStep, stops: wins });
  }
  expect(Math.min(found.wins, found.goesBy, found.mine), JSON.stringify(found)).toBeGreaterThan(20);
});

/**
 * What a quiet window may cost: a spell that could be cast, as the next windows ask again; and as my own turn ends a
 * ritual of that turn that still wanted another move, as I had my play phases for it. One that lies ready stops there.
 */
const goesBy = (s: GameState, uid: Uid, miss: string): boolean => isQuiet(s, uid)
  && (miss.endsWith('is a response') || (s.currentTurn === uid && s.phase === 'end' && miss.includes(',{"t":"ritualForm"}]')));

it('passing loses nothing wherever auto-pass does not stop', { timeout: 120_000 }, () => {
  const windows = windowsOf(seeds(101, 150)).filter(([s, uid]) => stopReasons(s, uid, NOW).length === 0);
  const loud = windows.filter(([s, uid]) => !isQuiet(s, uid));
  expect(Math.min(loud.length, windows.length - loud.length), `${loud.length} of ${windows.length}`).toBeGreaterThan(600);
  expect(windows.flatMap(([s, uid]) => misses(s, uid).filter(miss => !goesBy(s, uid, miss)))).toEqual([]);

  // And by brute force, on some of them: what is legal there is passing, going on with one's own turn, leaving, the free moves, what
  // can be studied, used or played later, and Last Breath, which costs more than it saves with more than 1 WP and no danger.
  const harmless: ActionType[] = [
    'passPriority', 'finishBlocks', 'advancePhase', 'endTurn', 'concede', 'claimTimeout', 'claimAbandon', 'sacrificeLandscape', 'ritualAdd', 'ritualRemove', 'ritualDraw',
    'discardThree', 'study', 'useAncient', 'exileCancel', 'lastBreath',
  ];
  for (const [s, uid] of loud.filter((_, i) => i % 10 === 0)) {
    const spells = new Set(getPlayerState(s, uid).hand.filter(isSpell).map(c => c.id));
    const legal = everyAction(s, uid).filter(a => act(s, uid, a));
    expect(legal.filter(a => !harmless.includes(a.t) && !(a.t === 'playCard' && !spells.has(a.cardId)))).toEqual([]);
  }
});
