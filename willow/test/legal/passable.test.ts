// The windows auto-pass would skip, in whole seeded games: an independent search for
// anything a player loses by passing there. A miss here is a player who silently loses a
// chance to act.
//
// The search plays two lines side by side: some moves now and then both players pass, or
// both pass first and then the same moves. Passing is right when the second line is never
// worse.
import { expect, it } from 'vitest';
import type { CardInstance, GameState, PlayerGameState } from '../../src/types';
import type { ActionType, GameAction, Uid } from '../../src/game/actions/types';
import { ANCIENTS, CARD_DEFS } from '../../src/game/constants';
import { getPlayerState } from '../../src/game/engine';
import { responseReasons, type LegalCtx } from '../../src/game/legal';
import { getPending, opponentOf } from '../../src/game/pending';
import { applyAction } from '../../src/game/reducer';
import { everyAction, subsets, worthOf } from './brute';
import { NOW, WINDOW_KINDS, isWindow, playGame } from './games';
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

/** Both players pass until the window is over, and the damage is dealt the way that hurts more. */
function passed(s: GameState, kind = getPending(s)?.kind): GameState {
  const wait = getPending(s);
  if (wait?.kind === 'damageChoice') {
    const [a, b] = (['additive', 'multiplicative'] as const).map(mode => act(s, wait.actors[0], { t: 'chooseDamageMode', mode })!);
    const wp = (x: GameState) => getPlayerState(x, opponentOf(s, wait.actors[0])).willPower;
    return wp(a) <= wp(b) ? a : b;
  }
  if (!wait || wait.kind !== kind || !WINDOW_KINDS.includes(kind)) return s;
  return passed(act(s, wait.actors[0], { t: 'passPriority' })!, kind);
}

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
      if (now && later) for (const what of lost(passed(now), passed(later, later.stack.length > 0 ? 'stack' : undefined), uid)) show([a], what);
    }
  }
  // A spell studied here, or an Ancient: just as good when I next have priority? What finishes its own player never is.
  const kind = getPending(s)!.kind;
  const over = (x: GameState): GameState => (kind !== 'stack' && getPending(x)?.kind === kind ? passed(x) : x);
  for (const moves of [...studies(s, uid).map(a => [a]), ...ancients(s, uid)]) {
    const now = make(s, uid, moves);
    if (!now || getPlayerState(now, uid).willPower < 1) continue;
    const here = over(passed(now));
    if (here.winner === uid) show(moves, 'wins');
    // Where its target, its price or the block is gone by then: is it at least no better here than without?
    const later = moves.reduce((at, a) => act(at, uid, a, LATER) ?? at, { ...end, priorityPlayer: uid });
    for (const what of lost(here, passed(later, 'stack'), uid)) {
      // One card more or less in a yard is too little to stop for.
      if (!what.endsWith('cards in the yard')) show(moves, what);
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
        const after = passed(now2);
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

it('passing loses nothing wherever there is no reason to stop', { timeout: 120_000 }, () => {
  const windows: Array<[GameState, Uid]> = [];
  for (let seed = 101; seed <= 150; seed++) {
    for (const style of ['natural', 'wild'] as const) {
      for (const s of playGame(seed, style).filter(isWindow)) {
        const uid = getPending(s)!.actors[0];
        if (responseReasons(s, uid, NOW).length === 0) windows.push([s, uid]);
      }
    }
  }
  expect(windows.length).toBeGreaterThan(600);
  expect(windows.flatMap(([s, uid]) => misses(s, uid))).toEqual([]);

  // And by brute force, on some of them: what is legal there is passing, leaving, the free moves, what can be studied, used or
  // played later, and Last Breath, which costs more than it saves with more than 1 WP and no danger.
  const harmless: ActionType[] = [
    'passPriority', 'finishBlocks', 'concede', 'claimTimeout', 'claimAbandon', 'sacrificeLandscape', 'ritualAdd', 'ritualRemove', 'ritualDraw',
    'discardThree', 'study', 'useAncient', 'exileCancel', 'lastBreath',
  ];
  for (const [s, uid] of windows.filter((_, i) => i % 10 === 0)) {
    const spells = new Set(getPlayerState(s, uid).hand.filter(isSpell).map(c => c.id));
    const legal = everyAction(s, uid).filter(a => act(s, uid, a));
    expect(legal.filter(a => !harmless.includes(a.t) && !(a.t === 'playCard' && !spells.has(a.cardId)))).toEqual([]);
  }
});
