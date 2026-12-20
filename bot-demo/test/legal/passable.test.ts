// The windows auto-pass would skip, in whole seeded games: an independent search for
// anything a player loses by passing there. A miss here is a player who silently loses a
// chance to act.
//
// The search plays two lines side by side: some free moves now and then both players
// pass, or both pass first and then the same moves. Passing is right when the second line
// is never worse.
import { expect, it } from 'vitest';
import type { CardInstance, GameState, PlayerGameState } from '../../src/types';
import type { ActionType, GameAction, Uid } from '../../src/game/actions/types';
import { CARD_DEFS } from '../../src/game/constants';
import { getPlayerState } from '../../src/game/engine';
import { responseReasons, type LegalCtx } from '../../src/game/legal';
import { getPending, opponentOf } from '../../src/game/pending';
import { applyAction } from '../../src/game/reducer';
import { everyAction, subsets, worthOf } from './brute';
import { NOW, WINDOW_KINDS, isWindow, playGame } from './games';
import { cardsOf, isBeing, isLandscape, isSpell } from './positions';

/** Free moves in a row. */
const DEPTH = 2;
/** Afterwards it may be the opponent's turn. The local rules leave out only whose turn it is. */
const LATER: LegalCtx = { ...NOW, online: false };

function act(s: GameState, uid: Uid, action: GameAction, ctx: LegalCtx = NOW): GameState | null {
  const r = applyAction(s, uid, action, ctx);
  return r.ok ? r.state : null;
}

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

/** The free moves: sacrifices and the ritual zone. `all` is every card in play, whoever's it is. */
function freeMoves(s: GameState): GameAction[] {
  const all = [...cardsOf(s.p1State), ...cardsOf(s.p2State)].map(c => c.id);
  return [
    { t: 'sacrificeAncient' },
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

/** A spell, an Ancient or a block that `uid` could use in `s`, if there is one. */
function response(s: GameState, uid: Uid): GameAction | undefined {
  const me = getPlayerState(s, uid);
  const opp = getPlayerState(s, opponentOf(s, uid));
  const targets = [undefined, 'opponent', ...cardsOf(opp).map(c => c.id)];
  const tries: GameAction[] = [
    ...me.hand.filter(isSpell).flatMap(c => [undefined, 'opponent'].map((target): GameAction => ({ t: 'playCard', cardId: c.id, target }))),
    ...targets.map((target): GameAction => ({ t: 'useAncient', target })),
    ...me.battlefield.flatMap(b => opp.attackers.map((a): GameAction => ({ t: 'declareBlockers', pairs: [[b.id, a]] }))),
  ];
  return tries.find(a => act(s, uid, a));
}

/** What is worth comparing about one player: more of each is better for them. */
function worth(p: PlayerGameState): Record<string, number> {
  const inPlay = [...p.battlefield, ...p.ritualZone].filter(c => isLandscape(c) || isBeing(c));
  const out: Record<string, number> = {
    'WP': p.willPower, 'cards in hand': p.hand.length, 'cards in the yard': p.yard.length, 'Ancient': p.ancient ? 1 : 0,
    'untapped cards': inPlay.filter(c => !c.exhausted).length, 'no damage': -inPlay.reduce((n, c) => n + c.counters, 0),
  };
  for (const c of inPlay) out[c.defId] = (out[c.defId] ?? 0) + 1;
  return out;
}

/** What `uid` has less of in `later` than in `now`, or its opponent more of. Empty: passing first is no worse. */
function lost(now: GameState, later: GameState, uid: Uid): string[] {
  const short = (more: Record<string, number>, less: Record<string, number>, who: string) =>
    Object.keys({ ...more, ...less }).filter(k => (more[k] ?? 0) > (less[k] ?? 0)).map(k => `${who}: ${k}`);
  const foe = opponentOf(now, uid);
  return [
    ...(now.winner !== later.winner && (now.winner === uid || later.winner === foe) ? ['the game'] : []),
    ...short(worth(getPlayerState(now, uid)), worth(getPlayerState(later, uid)), 'less of mine'),
    ...short(worth(getPlayerState(later, foe)), worth(getPlayerState(now, foe)), 'more of theirs'),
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
  // A spell studied here: just as good when I next have priority? One that finishes its own player never is.
  const kind = getPending(s)!.kind;
  const over = (x: GameState): GameState => (kind !== 'stack' && getPending(x)?.kind === kind ? passed(x) : x);
  for (const a of studies(s, uid)) {
    const now = act(s, uid, a);
    if (!now || getPlayerState(now, uid).willPower < 1) continue;
    // Once its target or its price is gone: is it at least no better here than not to study at all?
    const later = act({ ...end, priorityPlayer: uid }, uid, a, LATER);
    for (const what of lost(over(passed(now)), later ? passed(later, 'stack') : end, uid)) {
      // One card more or less in a yard is too little to stop for.
      if (!what.endsWith('cards in the yard')) show([a], what);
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
      for (const a of freeMoves(now)) {
        const now2 = act(now, uid, a);
        if (!now2) continue;
        const later2 = act(later, uid, a, LATER);
        if (!later2) {
          show([...moves, a], 'is gone after the window');
          continue;
        }
        const after = passed(now2);
        for (const what of lost(after, later2, uid)) show([...moves, a], what);
        // Go on only while the two lines are equally good, and no card was drawn: nobody knows what it is.
        const key = JSON.stringify([worth(getPlayerState(now2, uid)), now2.pendingRitualTarget]);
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
  for (let seed = 101; seed <= 125; seed++) {
    for (const style of ['natural', 'wild'] as const) {
      for (const s of playGame(seed, style).filter(isWindow)) {
        const uid = getPending(s)!.actors[0];
        if (responseReasons(s, uid, NOW).length === 0) windows.push([s, uid]);
      }
    }
  }
  expect(windows.length).toBeGreaterThan(600);
  expect(windows.flatMap(([s, uid]) => misses(s, uid))).toEqual([]);

  // And by brute force, on some of them: what is legal there is passing, leaving, the free moves, what can be studied or
  // played later, and Last Breath, which helps nobody who has WP.
  const harmless: ActionType[] = [
    'passPriority', 'finishBlocks', 'concede', 'claimTimeout', 'claimAbandon', 'sacrificeLandscape', 'sacrificeAncient', 'ritualAdd', 'ritualRemove',
    'study', 'lastBreath',
  ];
  for (const [s, uid] of windows.filter((_, i) => i % 10 === 0)) {
    const spells = new Set(getPlayerState(s, uid).hand.filter(isSpell).map(c => c.id));
    const legal = everyAction(s, uid).filter(a => act(s, uid, a));
    expect(legal.filter(a => !harmless.includes(a.t) && !(a.t === 'playCard' && !spells.has(a.cardId)))).toEqual([]);
  }
});
