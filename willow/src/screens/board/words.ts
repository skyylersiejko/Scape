// What the board says in words: the phases' names, whose card it is, what a card on the stack is aimed
// at, the game's log. Everything here is plain text but `logHtml`; who puts it into markup escapes it.
import { CARD_DEFS } from '../../game/constants';
import { getOpponentState, getPlayerState } from '../../game/engine';
import { opponentOf, owedChoice } from '../../game/pending';
import { inPlay } from '../../game/rules';
import { esc } from '../../ui/escape';
import { logLineHtml, logText } from '../../ui/logText';
import type { CardInstance, CombatStep, GamePhase, GameState, PlayerGameState } from '../../types';

/** Whose screen it is, and whom they play. */
export interface Seat {
  readonly uid: string;
  /** What the other player is called: Willow, or online their display name. */
  readonly opponent: string;
  /** The other player is another client. */
  readonly online: boolean;
}

/** The phases of a turn, in their order: what each is called, and what happens in it. */
export const PHASES: readonly { readonly id: GamePhase; readonly name: string; readonly what: string }[] = [
  { id: 'replenish', name: 'Replenish', what: 'Your cards stand up' },
  { id: 'draw', name: 'Draw', what: 'Each player draws a card' },
  { id: 'play1', name: 'Play 1', what: 'Play cards before combat' },
  { id: 'combat', name: 'Combat', what: 'Attack & block' },
  { id: 'play2', name: 'Play 2', what: 'Play cards after combat' },
  { id: 'end', name: 'End', what: 'End of turn' },
];

/** A combat's steps, as the board names them. */
export const STEPS: Readonly<Record<CombatStep, string>> = {
  none: '', pre: 'Before attackers', attackers: 'Attackers', attacked: 'After attackers', blocks: 'Blockers', 'pre-damage': 'Before damage', after: 'After damage',
};

export const phaseOf = (id: GamePhase) => PHASES.find(phase => phase.id === id)!;

/** Where the game is: the step of the fight, or else the phase. */
export const stepName = (gs: GameState): string => (gs.phase === 'combat' && STEPS[gs.combatStep]) || phaseOf(gs.phase).name;

/** The striker's line, with priority over the stack: what a pass does now that the last card there is their own, or the other player's answer. */
export function finalBlowLine(gs: GameState, { uid, opponent }: Seat): string {
  const last = gs.stack[gs.stack.length - 1];
  return last.playerId === uid ? `You are at 0 WP. ${opponent} can answer once you pass.`
    : `${opponent} answered with ${CARD_DEFS[last.cardDefId]?.name ?? 'a card'}, the last card now. Strike again, or pass and ${opponent} wins.`;
}

/** `words` with its first letter a capital. */
export const capital = (words: string): string => words.charAt(0).toUpperCase() + words.slice(1);

/** The other player's final blow, as this one reads it: whose card is the last one now, and what comes of a pass. */
export function theirFinalBlowLine(gs: GameState, { uid, opponent }: Seat): string {
  const last = gs.stack.at(-1);
  if (!last) return `${opponent} is at 0 WP: final blow?`;
  const mine = gs.priorityPlayer === uid;
  if (last.playerId === uid) return `Your ${CARD_DEFS[last.cardDefId]?.name ?? 'card'} is the last card now. ${mine ? 'Pass, and you win.' : `${opponent} may strike again.`}`;
  return `${opponent} strikes a final blow. ${mine ? 'Answer with an Ignite or a Spike, or pass.' : `You can answer when ${opponent} passes.`}`;
}

/** Whose card, and which: "your Ignite", "Willow's Ignite". */
export function ownedCard(seat: Seat, uid: string, defId: string): string {
  const name = CARD_DEFS[defId]?.name ?? 'card';
  return `${uid === seat.uid ? 'your' : `${seat.opponent}'s`} ${name}`;
}

/** A card and its numbers: "Merfolk (2/2)", "Ignite (1WP)", "Landscape". */
export function nameOf(c: CardInstance): string {
  const def = CARD_DEFS[c.defId];
  if (!def) return c.defId;
  if (def.type === 'being') return `${def.name} (${def.power}/${def.toughness})`;
  return def.type === 'spell' ? `${def.name} (${def.cost}WP)` : def.name;
}

const damaged = (c: CardInstance): string => (c.counters > 0 ? `, ${c.counters} damage` : '');

/** A card as it is now, with what tells two copies in play apart: "Landscape, exhausted". */
export const asItIs = (c: CardInstance): string => nameOf(c) + (c.exhausted ? ', exhausted' : '') + damaged(c);

/** What a being of `side` does in the fight; empty: nothing. */
export const doing = (side: PlayerGameState, c: CardInstance): string =>
  (Object.hasOwn(side.blockers, c.id) ? 'blocking' : side.attackers.includes(c.id) ? 'attacking' : '');

/** A being of `side` that something can be aimed at, told apart from its copies: "Wasp (2/3), attacking, 1 damage". */
export const asTarget = (side: PlayerGameState, c: CardInstance): string => {
  const does = doing(side, c);
  return does ? `${nameOf(c)}, ${does}${damaged(c)}` : asItIs(c);
};

/**
 * What a card is aimed at, by name: a player ('opponent' is read from the caster's side), a card, wherever it is now,
 * or what was put on this stack, also once it has left it.
 */
export function aimedAt(gs: GameState, seat: Seat, target: string, caster: string): string {
  const player = target === 'opponent' ? opponentOf(gs, caster) : target;
  if (player === seat.uid) return 'You';
  if (player === gs.player1 || player === gs.player2) return seat.opponent;
  const entry = gs.stack.find(({ id }) => id === target);
  if (entry) return ownedCard(seat, entry.playerId, entry.cardDefId);
  const play = gs.stackHistoryPlays.find(({ id }) => id === target);
  return play ? ownedCard(seat, play.playerId, play.defId) : namedCard(gs, seat, target) ?? 'target';
}

/** The same for a card that lies on the stack: with the number there of what it is aimed at, or that this is gone meanwhile. */
export function targetOf(gs: GameState, seat: Seat, target: string, caster: string): string {
  const name = aimedAt(gs, seat, target, caster);
  const at = gs.stack.findIndex(({ id }) => id === target);
  if (at !== -1) return `${name} (${at + 1})`;
  const there = [gs.player1, gs.player2, 'opponent', ...[gs.p1State, gs.p2State].flatMap(ps => [...inPlay(ps), ...ps.hand].map(({ id }) => id))];
  return there.includes(target) ? name : `${name} (gone)`;
}

/** That player has passed over the stack as it is: the other one's pass now resolves its top card. */
export const hasPassed = (gs: GameState, uid: string): boolean => gs.passedBy === uid;

/**
 * With cards on the stack, who may do what about the top one: whoever cast it goes on first, then the other one
 * (actions/priority.ts). Two passes resolve that card, in a final blow all of them. `lastUse`: the player's Ancient that
 * the Grow at the top is about to replace (GameScreen).
 */
export function stackLine(gs: GameState, seat: Seat, lastUse: string | null = null): string {
  const top = gs.stack[gs.stack.length - 1];
  const next = gs.finalBlow ? 'the stack' : 'the top card';
  const them = seat.opponent;
  const card = ownedCard(seat, top.playerId, top.cardDefId);
  if (gs.priorityPlayer !== seat.uid) {
    return hasPassed(gs, seat.uid) ? `You passed. If ${them} passes too, ${next} resolves.`
      : top.playerId === seat.uid ? `${them} may answer ${card}.` : `${capital(card)} is on the stack. You can answer when ${them} passes.`;
  }
  if (lastUse !== null) return `Use your ${lastUse} now, or pass: your Grow brings a new Ancient.`;
  if (hasPassed(gs, opponentOf(gs, seat.uid))) {
    return gs.finalBlow ? `${them} passed. If you pass too, ${next} resolves.`
      : top.playerId === seat.uid ? `${them} passed. Add a card, or pass too and ${card} resolves.` : `Answer ${card} with a spell, or pass too and it resolves.`;
  }
  return top.playerId === seat.uid ? `${capital(card)} is on the stack. Add a card, or pass, and ${them} may answer.` : `Answer ${card}, or pass.`;
}

/** The same in few words, for the small boards: their box is narrow (so no name, which can be long), and the top card and whose it is stand right beside them. */
export function stackLineShort(gs: GameState, seat: Seat, early: string | null = null, lastUse: string | null = null): string {
  const mine = gs.stack[gs.stack.length - 1].playerId === seat.uid;
  if (early !== null) return `Your ${early} goes out when they pass.`;
  const owed = owedChoice(gs);
  if (owed?.kind === 'newAncient') return owed.uid === seat.uid ? 'Choose your new Ancient.' : 'They choose a new Ancient.';
  if (gs.priorityPlayer !== seat.uid) {
    return hasPassed(gs, seat.uid) ? 'You passed. They may still answer.' : mine ? 'They may answer.' : 'You can answer when they pass.';
  }
  if (gs.finalBlow) return mine ? 'Your card is last: pass, and you win.' : 'Final blow! Ignite, Spike or pass.';
  if (lastUse !== null) return 'Use your Ancient now, or pass.';
  return hasPassed(gs, opponentOf(gs, seat.uid)) ? (mine ? 'Add a card, or pass too.' : 'Answer with a spell, or pass too.') : mine ? 'Add a card, or pass.' : 'Answer it, or pass.';
}

/** A card by its id, wherever it is now: "your Insect", "Willow's Pondus". */
function namedCard(gs: GameState, seat: Seat, id: string): string | null {
  for (const ps of [getPlayerState(gs, seat.uid), getOpponentState(gs, seat.uid)]) {
    const card = [ps.battlefield, ps.yard, ps.exile, ps.hand, ps.limbo, ps.ritualZone, ps.deck].flat().find(c => c.id === id);
    if (card) return ownedCard(seat, ps.uid, card.defId);
  }
  return null;
}

/** A line that the game wrote into its log, or shows over the board, as this player reads it. */
export const inWords = (gs: GameState, seat: Seat, line: string): string =>
  logText(line, { me: seat.uid, them: opponentOf(gs, seat.uid), name: seat.opponent, card: id => namedCard(gs, seat, id) });

/** The last `n` lines of the log, each sign drawn as its icon; `data-line` keeps each as the game wrote it. */
export const logHtml = (gs: GameState, seat: Seat, n: number): string => gs.log.slice(-n)
  .map(line => `<div class="game-log-entry" data-line="${esc(line)}">&gt; ${logLineHtml(inWords(gs, seat, line))}</div>`).join('');
