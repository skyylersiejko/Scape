// What the board says in words: the phases' names, whose card it is, what a card on the stack is aimed
// at, the game's log. Everything here is plain text but `logHtml`; who puts it into markup escapes it.
import { CARD_DEFS } from '../../game/constants';
import { getOpponentState, getPlayerState, priorityWindowMatches } from '../../game/engine';
import { opponentOf } from '../../game/pending';
import { inPlay } from '../../game/rules';
import { esc } from '../../ui/escape';
import { logLineHtml, logText } from '../../ui/logText';
import type { GamePhase, GameState } from '../../types';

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
  { id: 'replenish', name: 'Replenish', what: 'Untap & refresh' },
  { id: 'draw', name: 'Draw', what: 'Each player draws a card' },
  { id: 'play1', name: 'Play 1', what: 'Play cards before combat' },
  { id: 'combat', name: 'Combat', what: 'Attack & block' },
  { id: 'play2', name: 'Play 2', what: 'Play cards after combat' },
  { id: 'end', name: 'End', what: 'End of turn' },
];

export const phaseOf = (id: GamePhase) => PHASES.find(phase => phase.id === id)!;

/** The striker's line in the final-blow popup, over its blows on the stack and between the rows. */
export const FINAL_BLOW_LINE = 'You are at 0 WP. Nobody can respond until you pass.';

/** Whose card, and which: "your Ignite", "Willow's Ignite". */
export function ownedCard(seat: Seat, uid: string, defId: string): string {
  const name = CARD_DEFS[defId]?.name ?? 'card';
  return `${uid === seat.uid ? 'your' : `${seat.opponent}'s`} ${name}`;
}

/**
 * What a card on the stack is aimed at: a player ('opponent' is read from the caster's side),
 * a card in play or in a hand, or a card on the stack, with its number there.
 */
export function targetOf(gs: GameState, seat: Seat, target: string, caster: string): string {
  const player = target === 'opponent' ? opponentOf(gs, caster) : target;
  if (player === seat.uid) return 'You';
  if (player === gs.player1 || player === gs.player2) return seat.opponent;
  for (const ps of [gs.p1State, gs.p2State]) {
    const card = [...inPlay(ps), ...ps.hand].find(c => c.id === target);
    if (card) return ownedCard(seat, ps.uid, card.defId);
  }
  const at = gs.stack.findIndex(e => e.id === target);
  return at === -1 ? 'target' : `${ownedCard(seat, gs.stack[at].playerId, gs.stack[at].cardDefId)} (${at + 1})`;
}

/** That player has passed over the stack as it is: the other one's pass now resolves it. */
export const hasPassed = (gs: GameState, uid: string): boolean =>
  priorityWindowMatches(gs) && gs.stackPassPriority?.passOrder[uid] !== undefined;

/** A card that a log line names by its id, where it is now: "your Insect", "Willow's Pondus". */
function loggedCard(gs: GameState, seat: Seat, id: string): string | null {
  for (const ps of [getPlayerState(gs, seat.uid), getOpponentState(gs, seat.uid)]) {
    const card = [ps.battlefield, ps.yard, ps.exile, ps.hand, ps.limbo, ps.ritualZone, ps.deck].flat().find(c => c.id === id);
    if (card) return ownedCard(seat, ps.uid, card.defId);
  }
  return null;
}

/** A line that the game wrote into its log, or shows over the board, as this player reads it. */
export const inWords = (gs: GameState, seat: Seat, line: string): string =>
  logText(line, { me: seat.uid, them: opponentOf(gs, seat.uid), name: seat.opponent, card: id => loggedCard(gs, seat, id) });

/** The last `n` lines of the log, each sign drawn as its icon; `data-line` keeps each as the game wrote it. */
export const logHtml = (gs: GameState, seat: Seat, n: number): string => gs.log.slice(-n)
  .map(line => `<div class="game-log-entry" data-line="${esc(line)}">&gt; ${logLineHtml(inWords(gs, seat, line))}</div>`).join('');
