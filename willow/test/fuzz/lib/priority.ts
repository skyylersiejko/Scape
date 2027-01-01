// Priority and the stack as in Magic, checked on every step of a fuzz game (not a test
// file). The passes are counted here from the log alone, and the rules below are written
// from the rule book and CONTRACT.md (§6.8 and §8), not taken from the engine:
// - a card resolves, and a step in which both players may act ends, only once both have
//   passed in a row with nothing done between; then the turn player has priority first;
// - one round of passes resolves one card, the top one (with it goes the card that a
//   Cancel takes);
// - whoever casts a card keeps priority, and nobody casts one while the attackers or the
//   blockers are chosen, in replenish, or while the damage choice is open;
// - landscapes and beings are played in a play phase of one's own, with nothing on the stack;
// - the history of the stack tells of an Ignite or a Spike that did not hit what it was aimed at;
// - the steps of a turn come in their order;
// - the stack ritual comes with the stack's last card, and never before; a card that was
//   countered breaks it, unless the Cancel that took the card is one of its own;
// - a Grow does all it says as it resolves: its landscape comes, and then its player chooses a new
//   Ancient, once for each Grow, before anybody does anything else, the turn player first where both
//   have one to choose. Only the two Grows of an Ancient Stasis (one of each player, one played right
//   after the other, neither countered; the first two of three in turns) wait: for the ritual that stops
//   them, for the card that breaks it, or for the end of the stack when another ritual comes first. A
//   Grow whose player has been asked is no card of an Ancient Stasis any more.
// Once a final-blow window is open or the game is over, other rules hold (invariants.ts).
import type { GameState, StackEntry, StackPlay } from '../../../src/types';
import type { GameAction, Uid } from '../../../src/game/actions/types';
import { CARD_DEFS } from '../../../src/game/constants';
import { ritualMessages } from '../../../src/game/engine';
import { getPending } from '../../../src/game/pending';
import type { Found } from './invariants';
import { other, show, stepOf } from './model';

/** The steps of a turn, each with those that may follow it. A turn begins with the draw online, with replenish locally. */
const AFTER: Readonly<Record<string, readonly string[]>> = {
  replenish: ['draw'],
  draw: ['play1'],
  play1: ['pre', 'play2'],
  pre: ['attackers', 'play2'],
  attackers: ['attacked', 'play2'],
  attacked: ['blocks', 'pre-damage', 'play2'],
  blocks: ['pre-damage'],
  'pre-damage': ['after'],
  after: ['play2'],
  play2: ['end'],
  end: ['replenish', 'draw'],
};
/** The steps of one player: nobody else may act in them, and no card is cast. */
const ONE_PLAYERS: ReadonlySet<string> = new Set(['replenish', 'attackers', 'blocks']);

const sameStep = (x: GameState, y: GameState) => stepOf(x) === stepOf(y) && x.turnNumber === y.turnNumber;

/** The timeouts whose default is a pass, or the end of a step that is one player's. */
const PASSES_ON_TIMEOUT: ReadonlySet<string> = new Set(['stack', 'predamage', 'respond', 'finalBlow', 'blocks', 'early', 'main']);
const isPass = (prev: GameState, a: GameAction): boolean => (a.t === 'claimTimeout'
  ? PASSES_ON_TIMEOUT.has(getPending(prev)!.kind)
  : a.t === 'passPriority' || a.t === 'advancePhase' || a.t === 'endTurn' || a.t === 'finishBlocks');

/** The stack rituals of the rule book: the first whose cards were played one right after the other happens. */
const RECIPES: ReadonlyArray<{ readonly says: string; readonly cards: ReadonlyArray<(defId: string) => boolean>; readonly bothPlayers?: boolean }> = (() => {
  const is = (defId: string) => (x: string) => x === defId;
  const five = (x: string) => CARD_DEFS[x]?.power === 5;
  const flyer = (x: string) => CARD_DEFS[x]?.isFlyer === true;
  return [
    { says: 'DOUBLE CANCEL SPIKE', cards: [is('cancel'), is('cancel'), is('spike')] },
    { says: 'POWER SUMMON', cards: [five, is('spike'), is('grow')] },
    { says: 'FLAME WAVE', cards: [is('ignite'), is('ignite'), is('grow')] },
    { says: 'STORM FLYER', cards: [flyer, is('cancel'), is('ignite')] },
    { says: 'ANCIENT STASIS', cards: [is('grow'), is('grow')], bothPlayers: true },
    { says: 'KNOWLEDGE DRAW', cards: [is('grow'), is('cancel')] },
  ];
})();
const STASIS = 'ANCIENT STASIS';

/** The ritual that `plays` make in `s`, and whether a Cancel from outside broke one on the way. */
function ritualOf(s: GameState, plays: readonly StackPlay[]): { says: string | null; broken: boolean } {
  let broken = false;
  for (const { says, cards, bothPlayers } of RECIPES) {
    for (let i = 0; i + cards.length <= plays.length; i++) {
      const its = plays.slice(i, i + cards.length);
      if (!cards.every((fits, k) => fits(its[k].defId))) continue;
      if (bothPlayers && (its.every(p => p.playerId === its[0].playerId) || its.some(p => p.asked))) continue;
      // Flame Wave: not before the player it would hit has played three landscapes from their hand.
      if (says === 'FLAME WAVE' && (its[2].playerId === s.player1 ? s.p2State : s.p1State).landscapesPlayed < 3) continue;
      if (its.every(p => p.takenBy === undefined || its.some(q => q.id === p.takenBy))) return { says, broken };
      broken = true;
    }
  }
  return { says: null, broken };
}

/** The first two Grows of `plays` that lie in an Ancient Stasis: one of each player, right beside each other, neither countered nor asked for already. */
const inStasis = (plays: readonly StackPlay[]): ReadonlySet<string> => {
  const pairs = plays.map((one, i) => [one, plays[i + 1]]);
  const [first] = pairs.filter(its => its.every(p => p?.defId === 'grow' && p.takenBy === undefined && !p.asked) && its[0].playerId !== its[1].playerId);
  return new Set(first?.map(p => p.id));
};

const choosesNew = (s: GameState, uid: Uid): boolean => (uid === s.player1 ? s.p1State : s.p2State).needsNewAncient === true;
/** Whom the game waits for to choose a new Ancient, the turn player first; null when nobody has one to choose. */
const chooserOf = (s: GameState): Uid | null => [s.currentTurn, other(s, s.currentTurn)].find(uid => choosesNew(s, uid)) ?? null;

/** Why the Ignite or Spike `top` does not hit what it is aimed at when it resolves in `s`; undefined when it does, and for every other card. */
function missed(s: GameState, { cardDefId, playerId, target }: StackEntry): StackPlay['did'] {
  if (cardDefId !== 'ignite' && cardDefId !== 'spike') return undefined;
  if (s.mistTurn === s.turnNumber) return 'prevented';
  const foe = other(s, playerId);
  if (target === 'opponent' || target === foe) return undefined;
  const beings = (uid: Uid) => {
    const side = uid === s.player1 ? s.p1State : s.p2State;
    return [...side.battlefield, ...side.ritualZone].filter(c => CARD_DEFS[c.defId]?.type === 'being');
  };
  const theirs = beings(foe).find(c => c.id === target);
  if (!theirs) return beings(playerId).some(c => c.id === target) ? undefined : 'gone';
  // Three of a Name: on one's own turn, at one of three or more of the opponent's with one name.
  return s.currentTurn === playerId && beings(foe).filter(c => c.defId === theirs.defId).length >= 3 ? 'spared' : undefined;
}

/** What the steps met, to show that these checks are not vacuous. */
export interface PriorityStats {
  /** Cards that resolved after a round of passes, and those of them that left others on the stack. */
  resolved: number;
  withMoreBelow: number;
  /** Steps that both passed in. */
  stepsPassed: number;
  /** Stack rituals that happened, and those that a Cancel from outside broke. */
  stackRituals: number;
  brokenRituals: number;
  /** Ignites and Spikes that did not hit what they were aimed at. */
  missed: number;
  /** New Ancients asked for: by a Grow, those of them over cards that still waited, and those that an Ancient Stasis held back at first; and how many were chosen, or let go by. */
  grown: number;
  grownOverMore: number;
  heldBack: number;
  chosen: number;
  /** Stacks at whose end an Ancient Stasis lay there and another ritual came first. */
  outranked: number;
}
export const noPriorityStats = (): PriorityStats =>
  ({ resolved: 0, withMoreBelow: 0, stepsPassed: 0, stackRituals: 0, brokenRituals: 0, missed: 0, grown: 0, grownOverMore: 0, heldBack: 0, chosen: 0, outranked: 0 });

/** Who has passed in a row, step after step of one game, and what breaks the rules above. */
export class PriorityWatch {
  /** The players who have passed since anybody last did anything else. */
  private passed: ReadonlySet<Uid> = new Set();

  constructor(private readonly stats: PriorityStats) {}

  step(prev: GameState, by: Uid, action: GameAction, next: GameState): Found {
    const out: Found = [];
    const bad = (id: string, detail: string) => out.push([id, detail]);
    const who = action.t === 'claimTimeout' ? getPending(prev)!.actors[0] : by;
    const foe = other(prev, who);
    const pass = isPass(prev, action);
    // endTurn goes to the end step first, and passes there.
    const jump = action.t === 'endTurn' && stepOf(prev) !== 'end';
    const bothPassed = pass && !jump && this.passed.has(foe);
    const left = prev.stack.filter(e => !next.stack.some(x => x.id === e.id));
    const cast = next.stack.filter(e => !prev.stack.some(x => x.id === e.id));
    const moved = !sameStep(prev, next);
    const what = `${show(action)} by ${who} in ${stepOf(prev)}`;

    // A pass is one of a row for as long as it changes nothing.
    this.passed = !pass || left.length > 0 || (moved && !jump) ? new Set() : new Set(jump ? [who] : [...this.passed, who]);

    if (cast.length > 0) this.checkCast(bad, prev, who, next, cast, left, what);
    if (action.t === 'playCard') {
      const card = (who === prev.player1 ? prev.p1State : prev.p2State).hand.find(c => c.id === action.cardId);
      const spell = CARD_DEFS[card?.defId ?? '']?.type === 'spell';
      if (!spell && !(prev.currentTurn === who && (prev.phase === 'play1' || prev.phase === 'play2') && prev.stack.length === 0)) {
        bad('timing', `${what}: ${card?.defId} played with ${prev.stack.length} card(s) on the stack, in ${prev.currentTurn}'s turn`);
      }
    }
    if (prev.finalBlow || next.finalBlow || next.winner || next.aborted) return out;

    const chooser = chooserOf(prev);
    if (chooser !== null) {
      // The game waits for the new Ancient alone: nothing else moves, whoever would have priority.
      const wait = getPending(prev)!;
      if (wait.kind !== 'newAncient' || wait.actors.join() !== chooser) bad('owed', `${chooser} has a new Ancient to choose, and the game waits for ${show(wait)}`);
      if (who !== chooser || (action.t !== 'reselectAncient' && action.t !== 'claimTimeout')) bad('owed', `${what}, while ${chooser} has a new Ancient to choose`);
      if (choosesNew(next, chooser)) bad('owed', `${what}: the choice is still open`);
      if (left.length + cast.length > 0 || moved || next.priorityPlayer !== prev.priorityPlayer || show(next.stackHistoryPlays) !== show(prev.stackHistoryPlays)) {
        bad('owed', `${what}: more happened than the choice of an Ancient`);
      }
      this.stats.chosen += 1;
      return out;
    }

    if (left.length > 0) {
      if (!bothPassed) bad('priority', `${what}: ${left.map(e => e.cardDefId).join(', ')} left the stack before both had passed in a row`);
      this.checkResolution(bad, prev, next, left, what);
      return out;
    }
    if (moved) {
      const from = stepOf(prev);
      if (prev.stack.length > 0) bad('priority', `${what}: the step ended over ${prev.stack.length} card(s) on the stack`);
      if (jump) {
        if (next.phase !== 'end' || next.turnNumber !== prev.turnNumber || next.priorityPlayer !== foe) bad('priority', `${what}: now ${stepOf(next)}, priority to ${next.priorityPlayer}`);
        return out;
      }
      if (!AFTER[from]?.includes(stepOf(next))) bad('steps', `${what}: ${from} led to ${stepOf(next)}`);
      if ((from === 'end') !== (next.turnNumber !== prev.turnNumber)) bad('steps', `${what}: turn ${prev.turnNumber} became ${next.turnNumber}`);
      if (ONE_PLAYERS.has(from)) {
        const its = from === 'blocks' ? other(prev, prev.currentTurn) : prev.currentTurn;
        if (who !== its) bad('priority', `${what}: the step is ${its}'s`);
      } else {
        this.stats.stepsPassed += 1;
        if (!bothPassed) bad('priority', `${what}: the step ended before both had passed in a row`);
      }
      const first = stepOf(next) === 'blocks' ? other(next, next.currentTurn) : next.currentTurn;
      if (next.priorityPlayer !== first) bad('priority', `${what}: ${stepOf(next)} begins with ${next.priorityPlayer}`);
      return out;
    }
    if (bothPassed) bad('priority', `${what}: both have passed in a row, and nothing came of it`);
    else if (pass && next.priorityPlayer !== foe) bad('priority', `${what}: priority stays with ${next.priorityPlayer}`);
    return out;
  }

  /** A card goes on top of the stack, one at a time, where cards may be cast, and whoever cast it keeps priority. */
  private checkCast(bad: (id: string, detail: string) => void, prev: GameState, who: Uid, next: GameState, cast: readonly StackEntry[], left: readonly StackEntry[], what: string): void {
    const [e] = cast;
    if (cast.length > 1 || left.length > 0 || next.stack.at(-1) !== e || e.playerId !== who) bad('stack', `${what} put ${show(cast)} on the stack, and ${left.length} left it`);
    if (ONE_PLAYERS.has(stepOf(prev)) || prev.pendingDamageChoice) bad('priority', `${what}: a card cast where nobody may`);
    if (prev.priorityPlayer !== who) bad('priority', `${what}: a card cast without priority`);
    if (!prev.finalBlow && !next.winner && next.priorityPlayer !== who) bad('priority', `${what}: after the cast ${next.priorityPlayer} has priority`);
    const play = next.stackHistoryPlays.at(-1);
    if (!play || play.id !== e.id || play.defId !== e.cardDefId || play.playerId !== who || play.target !== e.target || play.takenBy !== undefined
      || show(next.stackHistoryPlays.slice(0, -1)) !== show(prev.stackHistoryPlays)) bad('history', `${what}: the plays are ${show(next.stackHistoryPlays)}, before ${show(prev.stackHistoryPlays)}`);
  }

  /** The top card resolved, alone or with the card it took; with the last one comes what the stack brings. */
  private checkResolution(bad: (id: string, detail: string) => void, prev: GameState, next: GameState, left: readonly StackEntry[], what: string): void {
    const top = prev.stack.at(-1)!;
    const taken = top.cardDefId === 'cancel' ? prev.stack.find(e => e.id === top.target) : undefined;
    const goes = [top, taken].filter(e => e !== undefined).map(e => e.id).sort();
    if (show(left.map(e => e.id).sort()) !== show(goes)) bad('stack', `${what}: ${show(left)} left the stack, whose top was ${show(top)}`);
    if (next.priorityPlayer !== next.currentTurn) bad('priority', `${what}: after a card resolved ${next.priorityPlayer} has priority first`);
    this.stats.resolved += 1;
    if (next.stack.length > 0) this.stats.withMoreBelow += 1;

    const did = missed(prev, top);
    if (did) this.stats.missed += 1;
    const played = prev.stackHistoryPlays.map(p => (p.id === taken?.id ? { ...p, takenBy: top.id } : did && p.id === top.id ? { ...p, did } : p));
    const { says, broken } = ritualOf(prev, played);
    const said = RECIPES.map(r => r.says).filter(x => ritualMessages(next).some(m => m.includes(`${x}:`)));
    const cards = played.map(p => `${p.defId}(${p.playerId}${p.takenBy ? ', countered' : ''}${p.asked ? ', asked' : ''})`).join(' ');

    // The Grows that have resolved and not asked yet: they ask now, but for the two of an Ancient Stasis.
    const waiting = played.filter(p => p.defId === 'grow' && p.takenBy === undefined && !p.asked && !next.stack.some(e => e.id === p.id));
    const stasis = inStasis(played);
    const holds = next.stack.length > 0 || says === STASIS;
    const asks = waiting.filter(p => !(holds && stasis.has(p.id)));
    for (const uid of [prev.player1, prev.player2]) {
      const due = asks.some(p => p.playerId === uid);
      if (choosesNew(next, uid) !== due) bad('ritual', `${what}: ${cards}; ${uid} ${choosesNew(next, uid) ? 'chooses' : 'does not choose'} a new Ancient (${next.stack.length} card(s) left, ${stasis.size} Grows in an Ancient Stasis)`);
    }
    if (!holds && stasis.size > 0) this.stats.outranked += 1;
    this.stats.grown += asks.length;
    if (next.stack.length > 0) this.stats.grownOverMore += asks.length;
    this.stats.heldBack += asks.filter(p => p.id !== top.id).length;

    if (next.stack.length > 0) {
      const plays = played.map(p => (asks.includes(p) ? { ...p, asked: true } : p));
      if (said.length > 0) bad('ritual', `${what}: ${said.join(', ')} with ${next.stack.length} card(s) still on the stack`);
      if (show(next.stackHistoryPlays) !== show(plays)) bad('history', `${what}: the plays are ${show(next.stackHistoryPlays)}, expected ${show(plays)}`);
      return;
    }
    if (show(said) !== show(says ? [says] : [])) bad('ritual', `${what}: ${cards} made ${said.join(', ') || 'no ritual'}, the rules say ${says ?? 'none'}`);
    if (says) this.stats.stackRituals += 1;
    if (broken) this.stats.brokenRituals += 1;
  }
}
