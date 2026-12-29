// Willow: what she does wherever a local game waits for her. Her driver asks after every move
// (match/local/WillowDriver.ts). Fixed rules: pure functions of the state, but for her first
// Ancient, which chance chooses.
//
// One number says how good a position is for her (worth). Where she may do something she lists what
// she could do (plans), tries each on the game's own engine, sees where the open window then leads
// (settled), and makes the one that brings her most, if it brings enough. So no rule stands here a
// second time, and what a card does she knows from the game.
//
// She plays fair: a card of the player's hand, or one that comes from a deck, is an average card to
// her until she has seen it.
import type { CardInstance, GameState, PlayerGameState, StackEntry } from '../types';
import type { ActionType, GameAction } from './actions/types';
import { ANCIENTS, CARD_DEFS } from './constants';
import { attackersInPlay, getOpponentState, getPlayerState, setPlayerState } from './engine';
import { cheapestBlows, finalBlowPlan, stackDamageTo, type FinalBlowPlan } from './finalBlow';
import { attempt, enumerateActions, isQuiet, pastTheChoice, projectWindow, withTheChoice, type LegalCtx } from './legal';
import { gistOf, movesOfGist } from './lineage/gist';
import { decisionKind, situationOf, type DecisionKind } from './lineage/situation';
import { lessonFor, type Lineage } from './lineage/store';
import { finalBlowStriker, getPending, opponentOf } from './pending';
import { canAttack, canBlock, damagePrevented, inPlay, landless, landscapesOf, powerOf, toughnessLeft } from './rules';

// ─── What things are worth to her, in Will-Power ─────────────────────────────

/** Below this each Will-Power counts twice. */
const LOW_WP = 8;
/** So many landscapes in play: the first ones are what beings are paid with, the tenth wins. */
const LANDSCAPES = [0, 5, 9, 13, 16, 19, 21, 23, 25, 29] as const;
/** A spell, and any card that she hasn't seen. */
const CARD = 2.5;
const ANCIENT: Readonly<Record<string, number>> = {
  nest_of_swarm: 3.5, misty_isle: 3.5, smoldering_volcano: 3.5, cavern_of_the_see: 1.5, field_of_imagination: 1.5,
};
/** One that is still to be chosen. */
const NEW_ANCIENT = 3.5;
/** What a plan has to bring, or she leaves it. */
const ENOUGH = 0.5;

/** Whom the end of this turn would beat for want of a landscape: next to losing, but there is still time to find one. */
const LANDLESS = 40;

const WON = 1000;
/** She is at 0 and may still strike: better than lost, worse than anything else. */
const STRIKES = -300;

const sum = <T>(of: readonly T[], worth: (one: T) => number): number => of.reduce((total, one) => total + worth(one), 0);
const isA = (type: string) => (c: CardInstance): boolean => CARD_DEFS[c.defId]?.type === type;
const isLandscape = isA('landscape');
const isBeing = isA('being');

/** A being in play: what it deals, what it takes to kill it, and that it is there at all. */
const beingWorth = (c: CardInstance): number => {
  const { power = 0, toughness = 0, isFlyer } = CARD_DEFS[c.defId];
  return power + toughness + 1 + (isFlyer ? 2 : 0) - (c.exhausted ? 0.5 : 0);
};

/** A card of the hand, for somebody with so many landscapes in play: less when they can't use it soon. */
function cardWorth(c: CardInstance, landscapes: number): number {
  if (isLandscape(c)) return landscapes < 5 ? 3 : 1.5;
  if (!isBeing(c)) return CARD;
  const { power = 0, cost = 0 } = CARD_DEFS[c.defId];
  return (cost <= landscapes + 2 ? 2 : 1) + power / 10;
}

/** What one side has, with the cards of the hand that she has `seen`. */
function sideWorth(ps: PlayerGameState, seen: ReadonlySet<string>): number {
  const table = inPlay(ps);
  const landscapes = table.filter(isLandscape).length;
  return ps.willPower - Math.max(0, LOW_WP - ps.willPower)
    + LANDSCAPES[Math.min(landscapes, LANDSCAPES.length - 1)]
    + sum(table.filter(isBeing), beingWorth)
    + sum(ps.hand, c => (seen.has(c.id) ? cardWorth(c, landscapes) : CARD))
    + (ps.needsNewAncient ? NEW_ANCIENT : ps.ancient ? ANCIENT[ps.ancient.defId] ?? 0 : 0);
}

/** What the end of this turn would do to whoever has no landscape in play any more; to both, the turn player wins (engine.ts, endStep). */
function landlessWorth(state: GameState, uid: string): number {
  const turn = state.currentTurn;
  const loser = [opponentOf(state, turn), turn].find(who => landless(getPlayerState(state, who)));
  return loser === undefined ? 0 : loser === uid ? -LANDLESS : LANDLESS;
}

/** Whether she could strike a final blow with the cards of her hand that she has seen: one that she is yet to draw she can't count on. */
function canStrike(state: GameState, uid: string, seen: ReadonlySet<string>): boolean {
  const me = getPlayerState(state, uid);
  return finalBlowPlan(setPlayerState(state, uid, { ...me, hand: me.hand.filter(c => seen.has(c.id)) }), uid) !== null;
}

/** How good `state` is for `uid`. A player at 0 has lost for her: whether they can still strike, only they know. */
function worth(state: GameState, uid: string, seen: ReadonlySet<string>): number {
  if (state.winner) return state.winner === uid ? WON : -WON;
  const striker = finalBlowStriker(state);
  if (striker !== null) return striker !== uid ? WON : canStrike(state, uid, seen) ? STRIKES : -WON;
  const foe = getOpponentState(state, uid);
  return sideWorth(getPlayerState(state, uid), seen) - sideWorth(foe, seen) + landlessWorth(state, uid)
    // Cavern of the See: she is about to choose a card of theirs, a good one if there are many.
    + (state.pendingRecycle?.uid === uid ? Math.min(CARD, foe.hand.length / 2) : 0);
}

// ─── What she could do ───────────────────────────────────────────────────────

/** Her next moves, and what they lead to if the player only passes in between. */
export interface Plan {
  readonly moves: readonly GameAction[];
  readonly after: GameState;
}

const CTX: LegalCtx = { now: 0, online: false };
const PASS: GameAction = { t: 'passPriority' };
const ADVANCE: GameAction = { t: 'advancePhase' };

/** What can be a plan by itself. The other moves are the turn's own, or follow from one of these. */
const PLAYS: readonly ActionType[] = [
  'playCard', 'useAncient', 'exileCancel', 'ritualAdd', 'cultivate', 'study', 'evolve', 'nourish', 'lastBreath', 'sacAncientAndLandscapes', 'discardThree',
];

/** The moves of these kinds that the rules allow her. Of several copies of a card in the same condition one stands for all; a ritual takes an exhausted one before one that stands. */
function legal(state: GameState, uid: string, types: readonly ActionType[]): Plan[] {
  const cards = [state.p1State, state.p2State].flatMap(ps => [...ps.hand, ...ps.battlefield, ...ps.yard, ...ps.ritualZone]);
  const byId = new Map<unknown, CardInstance>(cards.map(c => [c.id, c]));
  const tired = (move: GameAction) => Number(move.t === 'ritualAdd' && byId.get(move.cardId)?.exhausted);
  const tried = new Set<string>();
  return enumerateActions(state, uid, types).sort((a, b) => tired(b) - tired(a)).flatMap(move => {
    const kind = JSON.stringify(move, (_key, value: unknown) => {
      const card = byId.get(value);
      return !card ? value : move.t === 'ritualAdd' ? card.defId : `${card.defId} ${card.exhausted} ${card.counters}`;
    });
    if (tried.has(kind)) return [];
    tried.add(kind);
    const after = attempt(state, uid, move, CTX);
    return after ? [{ moves: [move], after }] : [];
  });
}

/** `plan`, or each way to finish it where it has only begun something: a ritual, or the choice of a new Ancient. */
function finished(plan: Plan, uid: string): Plan[] {
  const { moves, after } = plan;
  const me = getPlayerState(after, uid);
  const next: readonly ActionType[] = after.winner ? [] : me.needsNewAncient ? ['reselectAncient']
    : after.pendingRitualTarget?.uid === uid ? ['resolveRitualTarget'] : me.ritualZone.length > 0 ? ['ritualAdd', 'ritualDraw', 'ritualForm'] : [];
  return next.length === 0 ? [plan]
    : legal(after, uid, next).flatMap(on => finished({ moves: [...moves, ...on.moves], after: on.after }, uid));
}

/** `state` after these moves of hers, or null when one is not allowed. */
const made = (state: GameState, uid: string, moves: readonly GameAction[]): GameState | null =>
  moves.reduce<GameState | null>((at, move) => at && attempt(at, uid, move, CTX), state);

/** Everything she could do now: one move and what it begins, or landscapes given up for Will-Power, the exhausted ones first. */
export function plans(state: GameState, uid: string): Plan[] {
  const landscapes = getPlayerState(state, uid).battlefield.filter(isLandscape).sort((a, b) => Number(b.exhausted) - Number(a.exhausted));
  const harvest = landscapes.map((c): GameAction => ({ t: 'sacrificeLandscape', cardId: c.id }));
  return [
    ...legal(state, uid, PLAYS).flatMap(plan => finished(plan, uid)),
    ...harvest.flatMap((_, i) => {
      const moves = harvest.slice(0, i + 1);
      const after = made(state, uid, moves);
      return after ? [{ moves, after }] : [];
    }),
  ];
}

// ─── What she does ───────────────────────────────────────────────────────────

/**
 * Her blocks: the strongest attacker first, each by the being that does best against it. Stopping the
 * attacker counts half its power, killing it 3 and living through it 2; dying costs what the being
 * cost. A bad block only against a power of 3 or more.
 */
function blocks(state: GameState, uid: string): GameAction[] {
  const free = new Set(getPlayerState(state, uid).battlefield);
  return attackersInPlay(state).sort((a, b) => powerOf(b) - powerOf(a)).flatMap((attacker): GameAction[] => {
    const score = (c: CardInstance) => powerOf(attacker) / 2 + (powerOf(c) >= toughnessLeft(attacker) ? 3 : 0)
      + (toughnessLeft(c) > powerOf(attacker) ? 2 : -(CARD_DEFS[c.defId].cost ?? 0));
    const [blocker] = [...free].filter(c => canBlock(c, attacker)).sort((a, b) => score(b) - score(a));
    if (!blocker || (score(blocker) <= 0 && powerOf(attacker) < 3)) return [];
    free.delete(blocker);
    return [{ t: 'declareBlockers', pairs: [[blocker.id, attacker.id]] }];
  });
}

/** Where the open window leads when nobody does anything more, but for her own blocks. */
function settled(state: GameState, uid: string): GameState {
  const wait = getPending(state);
  if (wait?.kind === 'damageChoice') return dealt(state, uid, wait.actors[0]);
  const next = wait?.kind === 'blocks' && wait.actors[0] === uid
    ? made(state, uid, [...blocks(state, uid), { t: 'finishBlocks' }]) : projectWindow(state, CTX);
  return next === null || next === state ? state : settled(next, uid);
}

/** The same from the attacker's choice of how the damage counts: they take the way that leaves the defender less WP. */
function dealt(state: GameState, uid: string, attacker: string): GameState {
  const wpLeft = (s: GameState) => getOpponentState(s, attacker).willPower;
  const ends = legal(state, attacker, ['chooseDamageMode']).map(({ after }) => settled(after, uid));
  return ends.reduce((worst, end) => (wpLeft(end) < wpLeft(worst) ? end : worst), ends[0] ?? state);
}

/** How good a position is for her once the open window is over. She has seen her own hand, and the player's while the Cavern shows it. */
function valueFor(state: GameState, uid: string): (at: GameState) => number {
  const seen = new Set([...getPlayerState(state, uid).hand, ...(state.pendingRecycle?.uid === uid ? getOpponentState(state, uid).hand : [])].map(c => c.id));
  return at => worth(settled(at, uid), uid, seen);
}

/** The moves of the plan that leaves her best off; none if no plan brings her more than `enough`. */
function best(state: GameState, uid: string, from: readonly Plan[], enough = -Infinity): readonly GameAction[] {
  const value = valueFor(state, uid);
  let most = value(state) + enough;
  let choice: readonly GameAction[] = [];
  for (const { moves, after } of from) {
    const worth = value(after);
    if (worth > most) [most, choice] = [worth, moves];
  }
  return choice;
}

/**
 * Of what she could do over a card of her own that nobody has answered yet: only what would bring her less once that
 * card has resolved, such as a second Ignite, which adds to the first, or her Ancient, which a Grow of hers takes. The
 * rest waits until then, and she passes.
 */
function overHerOwn(state: GameState, uid: string, from: readonly Plan[]): readonly Plan[] {
  const top = state.stack.at(-1);
  if (top?.playerId !== uid || state.stackHistoryPlays.at(-1)?.id !== top.id) return from;
  const value = valueFor(state, uid);
  const end = projectWindow(state, CTX);
  const resolved: GameState = { ...pastTheChoice(end), priorityPlayer: uid };
  return from.filter(({ moves, after }) => {
    const later = made(resolved, uid, moves);
    return later === null || value(after) > value(withTheChoice(later, end));
  });
}

/** Her combat: everything attacks that can, unless nothing deals damage this turn. */
function attack(state: GameState, uid: string): GameAction[] {
  const cardIds = damagePrevented(state) ? [] : getPlayerState(state, uid).battlefield.filter(canAttack).map(c => c.id);
  return cardIds.length > 0 ? [{ t: 'declareAttackers', cardIds, on: true }, ADVANCE] : [ADVANCE];
}

/** Whether her turn would end the game against her now: she has no landscape in play. */
const turnLoses = (state: GameState, uid: string): boolean =>
  landless(getPlayerState(state, uid)) && turnsEnd(state, uid)?.winner === opponentOf(state, uid);

/** Where the end of her turn leads when the player does nothing in it. */
const turnsEnd = (state: GameState, uid: string): GameState | null => {
  const ending = made(state, uid, [{ t: 'endTurn' }]);
  return ending && projectWindow(ending, CTX);
};

/**
 * How she looks for a landscape in such a turn, before her beings attack: a plan of hers that brings one or wins (a Grow
 * does), a being given up for one of the yard, which she then plays, three cards for a new one, or two of a kind in play,
 * again and again. None: there is no way.
 */
function seekLandscape(state: GameState, uid: string): readonly GameAction[] {
  const all = plans(state, uid);
  const saves = best(state, uid, all.filter(({ after }) => {
    const then = settled(after, uid);
    return then.winner === uid || (!then.winner && !landless(getPlayerState(then, uid)));
  }));
  if (saves.length > 0 || landscapesOf(state, uid).left <= 0) return saves;
  const beings = new Map(getPlayerState(state, uid).battlefield.map(c => [c.id, beingWorth(c)]));
  const [cheapest] = legal(state, uid, ['nourish']).flatMap(({ moves: [move] }) => (move.t === 'nourish' ? [move] : []))
    .sort((a, b) => (beings.get(a.beingId) ?? 0) - (beings.get(b.beingId) ?? 0));
  if (cheapest) return [cheapest];
  const [three] = legal(state, uid, ['discardThree']);
  return three ? three.moves : best(state, uid, all.filter(({ moves }) => moves.some(m => m.t === 'ritualDraw')));
}

/**
 * Her new Ancient: each one for what it is worth, and for what it could do at once. In the player's turn they have priority
 * first; she has it before anything else happens, whether a card waits on the stack or the step ends: once they have passed.
 */
function newAncient(state: GameState, uid: string): readonly GameAction[] {
  const chosen = legal(state, uid, ['reselectAncient']);
  return best(state, uid, [...chosen, ...chosen.flatMap(one =>
    legal({ ...one.after, priorityPlayer: uid }, uid, ['useAncient']).map(use => ({ ...use, moves: one.moves })))]);
}

/**
 * Willow's next moves where the game waits for her, to be made one after the other for as long as it
 * does: the player may answer a card before she plays the next one, and then she is asked again. With a
 * player's `lineage` she plays what she has learned from them where it fits (willowsChoice); without one,
 * as she always has.
 */
export function willowsMoves(state: GameState, uid: string, lineage?: Lineage): readonly GameAction[] {
  return lineage ? willowsChoice(state, uid, lineage).moves : baseline(state, uid);
}

/**
 * Her own moves without a lineage, but in the windows that a player with auto-pass doesn't see she passes at once instead
 * of looking for a win there. For the games she plays on in her head (lookahead.ts), where most of the time goes there.
 */
export const willowsQuickMoves = (state: GameState, uid: string): readonly GameAction[] => baseline(state, uid, true);

/** Her own moves, as she plays without a lineage. `quick`: willowsQuickMoves. */
function baseline(state: GameState, uid: string, quick = false): readonly GameAction[] {
  const kind = getPending(state)?.kind;
  const me = getPlayerState(state, uid);
  switch (kind) {
    case 'pregame': return [{ t: 'selectAncient', defId: ANCIENTS[Math.floor(Math.random() * ANCIENTS.length)] }];
    case 'early': return [ADVANCE];
    case 'discard': case 'recycle': return best(state, uid, legal(state, uid, [kind]));
    case 'damageChoice': return best(state, uid, legal(state, uid, ['chooseDamageMode']));
    case 'newAncient': return newAncient(state, uid);
  }
  const striker = finalBlowStriker(state);
  if (striker !== null) return (striker === uid ? chooseFinalBlow(state, uid) : answerFinalBlow(state, uid))?.actions ?? [PASS];
  if (kind === 'main') {
    if (state.phase === 'combat') return attack(state, uid);
    const landscape = landscapesOf(state, uid).left > 0 ? me.hand.find(isLandscape) : undefined;
    if (landscape) return [{ t: 'playCard', cardId: landscape.id }];
  }
  if (kind === 'main' && turnLoses(state, uid)) {
    const search = seekLandscape(state, uid);
    if (search.length > 0) return search;
  }
  // Like a player with auto-pass she lets go by what she can as well do in the next window that counts (legal.ts isQuiet), but never a win.
  const quiet = isQuiet(state, uid);
  const plan = quick && quiet ? [] : best(state, uid, overHerOwn(state, uid, plans(state, uid)), quiet ? WON / 2 : ENOUGH);
  if (plan.length > 0) return plan;
  return kind === 'main' ? [ADVANCE] : kind === 'blocks' ? [...blocks(state, uid), { t: 'finishBlocks' }] : [PASS];
}

// ─── What she has learned from a player (lineage/) ─────────────────────────────

/** A lesson's move worth this much less than her own, by her own look one move ahead, is left: a rough name can fit a position the lesson doesn't suit. */
const GUARD = 3;

/** Her moves, and the lesson she plays with them: its situation, its move, and what she would have done without it. */
export interface WillowChoice {
  readonly moves: readonly GameAction[];
  readonly lesson?: { readonly k: string; readonly m: string; readonly own: readonly GameAction[] };
}

/** Her moves of this kind of decision whose gist is `gist`; null when she has none. */
function movesOf(state: GameState, uid: string, kind: DecisionKind, gist: string): readonly GameAction[] | null {
  if (kind === 'k' || kind === 'b') return movesOfGist(state, uid, kind, gist);
  const candidates: Array<readonly GameAction[]> = kind === 'd' || kind === 'r'
    ? legal(state, uid, [kind === 'd' ? 'discard' : 'recycle']).map(plan => plan.moves)
    : [...plans(state, uid).map(plan => plan.moves), [kind === 'm' ? ADVANCE : PASS]];
  return candidates.find(moves => gistOf(state, uid, kind, moves) === gist) ?? null;
}

/**
 * Her next moves with a player's lineage: where it has a lesson for the situation and she can make its move, that
 * move, unless it is worth clearly less than her own. The landscape that she plays first, the search for one before
 * a turn that would lose, a new Ancient and a ritual's target come before any lesson.
 */
export function willowsChoice(state: GameState, uid: string, lineage: Lineage): WillowChoice {
  const own = baseline(state, uid);
  const kind = decisionKind(state, uid);
  const me = getPlayerState(state, uid);
  if (kind === null || me.needsNewAncient || state.pendingRitualTarget?.uid === uid) return { moves: own };
  if (kind === 'm' && landscapesOf(state, uid).left > 0 && me.hand.some(isLandscape)) return { moves: own };
  if (kind === 'm' && turnLoses(state, uid)) return { moves: own };
  const k = situationOf(state, uid, kind);
  const found = k === null ? null : lessonFor(lineage, k);
  if (k === null || found === null || gistOf(state, uid, kind, own) === found.lesson.m) return { moves: own };
  const moves = movesOf(state, uid, kind, found.lesson.m);
  const after = moves && made(state, uid, moves);
  if (!moves || !after) return { moves: own };
  const mine = made(state, uid, own);
  const value = valueFor(state, uid);
  if (mine && value(after) < value(mine) - GUARD) return { moves: own };
  return { moves, lesson: { k, m: found.lesson.m, own } };
}

/** How good `state` is for `uid` once its open window is over, with their own hand seen: the measure of a study (lineage/study.ts) and of looking ahead (lookahead.ts). */
export function positionValue(state: GameState, uid: string): number {
  return worth(settled(state, uid), uid, new Set(getPlayerState(state, uid).hand.map(c => c.id)));
}

// ─── Final blow ──────────────────────────────────────────────────────────────
//
// Both decisions go by the window's own (engine.ts, decideFinalBlow), applied to the stack as it
// stands: if everybody passed from here, the striker's opponent would win by `life` when they end
// at 1 Will-Power or more and were not below 1 when the window opened; otherwise whoever put the
// last card on the stack. The striker's own Will-Power never counts. She acts only where passing
// would lose; null is a pass.

/** The open final-blow window, when `uid` holds priority in it and the game is on; null otherwise. */
function windowAtPriority(state: GameState, uid: string): { striker: string; both: boolean } | null {
  const striker = finalBlowStriker(state);
  if (striker === null || state.winner || state.aborted) return null;
  if (uid !== state.player1 && uid !== state.player2) return null;
  if (state.priorityPlayer !== uid) return null;
  return { striker, both: state.finalBlow?.both === true };
}

/**
 * Who wins the window if every player passes from here, so that `stack` (not empty)
 * resolves as it stands. The opponent's WP at the end comes from stackDamageTo, the
 * engine's own resolution.
 */
function winnerIfAllPass(state: GameState, stack: readonly StackEntry[], striker: string, both: boolean): string {
  const opponent = opponentOf(state, striker);
  const opponentEndsAt = getPlayerState(state, opponent).willPower - stackDamageTo(state, opponent);
  if (!both && opponentEndsAt >= 1) return opponent;
  return stack[stack.length - 1].playerId;
}

/**
 * Her moves as the striker, with priority in her own window.
 *
 * - On the empty stack her cheapest lethal blow (finalBlowPlan). Without one she passes, which
 *   gives the game up. Where both were below 1 as the window opened every blow is lethal, because
 *   the last card decides.
 * - Under an answer of the player's the cheapest blow that puts her card last again: finalBlowPlan
 *   counts those that she has on the stack already.
 * - With her own blow on top nothing more, for as long as the stack wins for her as it stands.
 */
export function chooseFinalBlow(state: GameState, uid: string): FinalBlowPlan | null {
  const open = windowAtPriority(state, uid);
  if (!open || open.striker !== uid) return null;
  const stack = state.stack ?? [];
  if (stack.length > 0 && winnerIfAllPass(state, stack, uid, open.both) === uid) return null;
  return finalBlowPlan(state, uid);
}

/**
 * Her answer to the player's final blow, with priority over it.
 *
 * - Only if the stack would lose for her as it stands. Otherwise passing wins, and an answer would
 *   spend Will-Power and give the striker priority for another blow.
 * - One card aimed at the striker: an Ignite if she can pay for it, else a Spike. Like any player
 *   who answers she gives up landscapes only while below 1. A Cancel is no answer to a blow.
 */
export function answerFinalBlow(state: GameState, uid: string): FinalBlowPlan | null {
  const open = windowAtPriority(state, uid);
  if (!open || open.striker === uid) return null;
  const stack = state.stack ?? [];
  if (stack.length === 0 || winnerIfAllPass(state, stack, open.striker, open.both) === uid) return null;
  return cheapestBlows(state, uid, { needed: 0, harvestOnlyBelow1: true, maxCasts: 1 });
}
