// What the board shows of a game: who is to move, which cards lie where and how, what the player can do
// now. The small board (phoneBoard.ts) and the wide one (wideBoard.ts) put the same pieces into their
// frames. Everything here follows from the state and from what the player has picked: markup, no listeners.
import type { ActionType } from '../../game/actions/types';
import { CARD_DEFS } from '../../game/constants';
import { getOpponentState, getPartialRitualMatches, getPlayerState } from '../../game/engine';
import { getPending } from '../../game/pending';
import { canAttack, canBlock, isBeing, isLandscape, landscapesOf, priceOf } from '../../game/rules';
import { esc } from '../../ui/escape';
import type { CardInstance, GamePhase, GameState, PendingKind, PlayerGameState } from '../../types';
import { cardHtml, mouseHint, type CardLook } from './cards';
import { phaseOf, type Seat } from './words';

/** What the screen knows besides the game. */
export interface Table {
  readonly seat: Seat;
  /** The window has room for the wide board. */
  readonly wide: boolean;
  /** The match is over: the board lies under its result. */
  readonly over: boolean;
  /** The ids of the player's hand, in the order they gave it. */
  readonly handOrder: readonly string[];
  /** The card the player has picked: a spell to aim, or a being to block with. */
  readonly selected: string | null;
  /** The pictures for the player's deck and for the other one's hand. */
  readonly cardBacks: { readonly mine: string; readonly theirs: string };
  /** The phase at which a local game stops. */
  readonly stop: GamePhase | null;
  /** Whether the rules let the player make a move of this kind now. */
  can(t: ActionType): boolean;
  /** Whether the player's turn can't end now without losing them the game: they have no landscape in play. */
  needsLandscape(): boolean;
}

export type View = ReturnType<typeof boardView>;


/** What the game waits for from `uid`. Null: it is the other player's move, or the match is over. */
export function askedOf(gs: GameState, uid: string): PendingKind | null {
  const wait = getPending(gs);
  return wait?.actors.includes(uid) ? wait.kind : null;
}

/** Willow decides in her own turn, or how she blocks. Where she could only answer, the line says what. */
export function willowThinks(gs: GameState, seat: Seat): boolean {
  const wait = seat.online ? null : getPending(gs);
  return !!wait && !wait.actors.includes(seat.uid) && !(['stack', 'predamage', 'respond', 'finalBlow'] as PendingKind[]).includes(wait.kind);
}

/** What "Attack with All" picks: the beings that can attack and aren't picked yet. */
export const moreAttackers = (ps: PlayerGameState): CardInstance[] => ps.battlefield.filter(c => canAttack(c) && !ps.attackers.includes(c.id));

export function boardView(gs: GameState, table: Table) {
  const { seat, selected } = table;
  const ps = getPlayerState(gs, seat.uid);
  const opp = getOpponentState(gs, seat.uid);
  const myTurn = gs.currentTurn === seat.uid;
  const myPriority = gs.priorityPlayer === seat.uid;
  const card = (c: CardInstance, look: CardLook = {}): string =>
    cardHtml(c, { selected: c.id === selected, hint: table.wide ? mouseHint(c, ps) : '', ...look });

  // The other player's ritual zone has no place of its own: its cards, which stay in play until the
  // ritual happens, stand in their rows with a mark, a spell of it with the beings.
  const theirs = [...opp.battlefield, ...opp.ritualZone];
  const oppLandscapes = theirs.filter(isLandscape);
  const oppBeings = theirs.filter(c => !isLandscape(c));
  const myLandscapes = ps.battlefield.filter(isLandscape);
  const myBeings = ps.battlefield.filter(isBeing);
  const hand = table.handOrder.flatMap(id => ps.hand.filter(c => c.id === id));

  // The player's attackers lie in the attack zone from the pick until combat damage, in the order
  // they were picked; their places in the row stay empty, so the other beings don't move under
  // the pointer. The zone itself is there from the attackers step on.
  const myAttackers = gs.phase === 'combat' && myTurn ? ps.attackers.flatMap(id => myBeings.filter(c => c.id === id)) : [];
  const pickingAttackers = gs.phase === 'combat' && gs.combatStep === 'attackers' && myTurn;
  const blocking = gs.phase === 'combat' && gs.combatStep === 'blocks' && !myTurn;
  const attacking = (c: CardInstance): boolean => gs.p1State.attackers.includes(c.id) || gs.p2State.attackers.includes(c.id);
  /** The being picked to block, while its attacker isn't. */
  const blocker = blocking ? ps.battlefield.find(c => c.id === selected) : undefined;
  const inRitual = (c: CardInstance): boolean => opp.ritualZone.includes(c);

  return {
    gs, seat, table, ps, opp, myTurn, myPriority, oppLandscapes, oppBeings, myLandscapes, myBeings, hand, myAttackers, attacking, blocking,
    /** The other player's name, for markup. */
    them: esc(seat.opponent),
    /** A local game's other player is no person. */
    face: seat.online ? '👤' : '🤖',
    attackZone: pickingAttackers || myAttackers.length > 0,
    /** The player has picked a blocker and clicks one of the attackers next. */
    picksAttacker: blocking && selected !== null,
    lands: landscapesOf(gs, seat.uid),
    /** The rituals that the cards in the player's ritual zone can still form. */
    forming: getPartialRitualMatches(gs, seat.uid),
    cards: {
      oppAncient: opp.ancient ? card(opp.ancient) : NO_ANCIENT,
      oppLandscapes: oppLandscapes.map(c => card(c, { inRitual: inRitual(c) })).join(''),
      oppBeings: [
        ...oppBeings.map(c => card(c, {
          attacking: attacking(c), inRitual: inRitual(c), interactive: attacking(c) && blocker !== undefined && canBlock(blocker, c),
        })),
        ...opp.limbo.filter(isBeing).map(c => card(c, { onStack: true })),
      ].join(''),
      attackers: myAttackers.map(c => card(c, { attacking: true, interactive: pickingAttackers })).join('')
        || '<div class="drop-hint">Pick your attackers</div>',
      myAncient: ps.ancient ? card(ps.ancient, { interactive: myPriority }) : NO_ANCIENT,
      myBeings: [
        ...myBeings.map(c => (myAttackers.includes(c) ? '<div class="being-slot"></div>' : card(c, {
          interactive: myTurn || blocking, draggable: myTurn && (gs.phase === 'play1' || gs.phase === 'play2'),
          attacking: attacking(c), blocking: !!ps.blockers[c.id], picksAttacker: c === blocker,
        }))),
        ...ps.limbo.filter(isBeing).map(c => card(c, { onStack: true })),
      ].join(''),
      myLandscapes: myLandscapes.map(c => card(c, { interactive: myTurn, draggable: true })).join(''),
      ritual: ps.ritualZone.map((c, i) => `<div class="ritual-card-slot"><span class="ritual-pos">${i + 1}</span>${card(c)}</div>`).join(''),
      hand: hand.map(c => {
        // A spell can be cast whenever one has priority, not only in one's own turn.
        const playable = myTurn || (myPriority && CARD_DEFS[c.defId]?.type === 'spell');
        return card(c, { handPrice: priceOf(ps, c).cost, interactive: playable, draggable: playable });
      }).join(''),
    },
    theirHand: opp.hand.map(() =>
      `<div class="card-back"><div class="card-back-inner"><img src="${table.cardBacks.theirs}" alt="?" onerror="this.outerHTML='?'" /></div></div>`).join(''),
    /** GameScreen.updateTimerDisplay alone writes into it: a clock may start after the board was drawn. */
    clock: '<span id="priority-timer" class="priority-timer" hidden></span>',
    actionBar: actionBar(gs, table),
  };
}

const NO_ANCIENT = '<div class="no-ancient">NO<br>ANCIENT</div>';

/** The color of a player's Will-Power: the less, the redder. */
export const wpLook = (willPower: number): string => (willPower <= 5 ? 'is-low' : willPower <= 10 ? 'is-mid' : '');

/** Online there is no phase stop. `label`: while none is set. */
export const stopButton = ({ seat, stop }: Table, label: string): string => (seat.online ? ''
  : `<button id="btn-stop-auto" class="${stop ? 'btn-danger' : 'btn-gold'}" title="Pause the game when a phase of yours begins">${
    stop ? `🔴 Stop at ${phaseOf(stop).name}` : label}</button>`);

/** At the hand: always there, so that nothing beside it moves, and dark while the rules don't allow it. (A finger has the card's sheet as well.) */
export const discardThreeButton = (table: Table): string =>
  `<button id="btn-discard-three" title="Three cards of your hand for a new one" ${table.can('discardThree') ? '' : 'disabled'}>Discard 3, draw 1</button>`;

/** The ground under the cards has the phase's color. */
const GROUND: Readonly<Record<GamePhase, string>> = { replenish: 'lightblue', draw: 'blue', play1: 'green', combat: 'red', play2: 'green', end: 'yellow' };
export const ground = (phase: GamePhase): string =>
  `<div class="game-area-bg" style="background-image:url('${import.meta.env.BASE_URL}arena/Scape_Ground_${GROUND[phase]}.png')"></div>`;

/** What is on the board, as data for the styles and the browser tests: numbers and words the wide board puts into sentences. */
export function boardData(gs: GameState, uid: string): Record<string, string | number> {
  const ps = getPlayerState(gs, uid);
  const opp = getOpponentState(gs, uid);
  const lands = landscapesOf(gs, uid);
  return {
    phase: gs.phase, step: gs.combatStep, turn: gs.currentTurn === uid ? 'you' : 'them', priority: gs.priorityPlayer === uid ? 'you' : 'them',
    hand: ps.hand.length, deck: ps.deck.length, exile: ps.exile.length, theirHand: opp.hand.length, theirDeck: opp.deck.length,
    lands: lands.played, maxLands: lands.most,
  };
}

/** The buttons for what the game waits for from the player. A final blow, and the choice of a card or of the damage, have theirs in a window of their own. */
function actionBar(gs: GameState, { seat, wide, can }: Table): string {
  const wait = askedOf(gs, seat.uid);
  if (wait === null || wait === 'finalBlow' || wait === 'discard' || wait === 'recycle' || wait === 'damageChoice') return '';

  const left: string[] = [];
  const right: string[] = [];
  const button = (id: string, look: string, label: string, more = ''): string => `<button id="${id}" class="${look}"${more}>${label}</button>`;
  const pass = (look: string, label = '⚡ Pass Priority'): string => button('btn-pass-priority', look, label, wide ? ' title="Or press Space"' : '');
  const playing = (wait === 'main' || wait === 'early') && gs.phase !== 'combat';

  if (wait === 'blocks') {
    right.push(button('btn-done-blocks', 'btn-green pulse-anim', '🛡 Done Blocking'));
  } else if (wait !== 'main' && wait !== 'early') {
    // Label the window the player is actually in, so "pass" is not ambiguous.
    right.push(pass('btn-gold pulse-anim', wait === 'predamage' ? '⚡ Pass Priority (before damage)' : undefined));
  } else if (playing) {
    // End Turn first on the left: never where Pass Priority stands while a window is open
    // (alone, at the right end), so a second quick press on Pass Priority can't end the turn.
    left.push(button('btn-end-turn', '', '⏩ End Turn'));
    right.push(pass('btn-gold'), button('btn-next-phase', 'btn-green', '▶ Next Phase'));
  } else if (gs.combatStep === 'attackers') {
    const more = moreAttackers(getPlayerState(gs, seat.uid)).length;
    if (more > 0) left.push(button('btn-attack-all', 'btn-danger', `⚔ Attack with All (${more})`));
    right.push(button('btn-done-attackers', 'btn-danger', '✅ Done Declaring Attackers'));
  } else {
    right.push(button('btn-next-phase', 'btn-green', gs.combatStep === 'pre' ? '▶ Enter Attackers Phase' : '▶ Enter Combat'));
  }
  // Study and Last Breath need only priority, as a spell does, and two cards of one name are a card at any time.
  if (playing || can('study')) left.push(button('btn-rituals', 'btn-gold', '🔮 Rituals'));
  if (can('lastBreath')) left.push(button('btn-last-breath', 'btn-danger', '💀 Last Breath'));
  if (can('ritualDraw')) left.push(button('btn-ritual-draw', 'btn-green', '🃏 Draw a card'));

  return `
      <div class="action-bar">
        <div class="action-bar-left">${left.join('')}</div>
        <div class="action-bar-right">${right.join('')}</div>
      </div>`;
}
