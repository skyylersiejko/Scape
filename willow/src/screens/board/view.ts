// What the board shows of a game: who is to move, which cards lie where and how, what the player can do
// now. The boards (wideBoard.ts, smallBoard.ts, phoneBoard.ts) put the same pieces into their frames.
// Everything here follows from the state and from what the player has picked: markup, no listeners.
import type { ActionType } from '../../game/actions/types';
import { CARD_DEFS } from '../../game/constants';
import {
  TWO_FOR_A_CARD, foreseenPlays, getOpponentState, getPlayerState, readyRitual, ritualChances, ritualProgress,
} from '../../game/engine';
import { getPending, opponentOf, owedChoice } from '../../game/pending';
import { canAttack, canBlock, isBeing, isLandscape, landscapesOf, priceOf } from '../../game/rules';
import { esc } from '../../ui/escape';
import { icon } from '../../ui/icons';
import { DISCARD_THREE, RITUALS_MENU, ritualAttrs } from '../../ui/ritualTips';
import { recipeCard } from '../../ui/rulesLookup';
import type { CardInstance, GamePhase, GameState, PendingKind, PlayerGameState, StackEntry } from '../../types';
import { blocksOf } from './blockers';
import { cardHtml, kindIcon, mouseHint, type CardLook } from './cards';
import { countdownPlace, gameClockPlace, ropePlace } from './clocks';
import { STEPS, ownedCard, phaseOf, type Seat } from './words';

/** What the screen knows besides the game. */
export interface Table {
  readonly seat: Seat;
  /** The window has room for the wide board. */
  readonly wide: boolean;
  /** The window is a phone's: its board keeps the player's attackers in their row. */
  readonly phone: boolean;
  /** The phone is held sideways: its board has room for more of the buttons (phoneBoard.ts). */
  readonly sideways: boolean;
  /** The match is over: the board lies under its result. */
  readonly over: boolean;
  /** The ids of the player's hand, in the order they gave it. */
  readonly handOrder: readonly string[];
  /** The card the player has picked: a spell to aim, or a being to block with. */
  readonly selected: string | null;
  /**
   * On the wide board, the player's Cancel aimed at the stack (`selected`): its pile opens out for the card that it takes.
   * `held`: the player drags it, and lets it go on that card; else a click on the card. `exile`: what its other use costs,
   * a new Ancient for it, when the rules allow that now: its WP, whether that is all the player has, and the whole price in words.
   */
  readonly cancelling: { readonly held: boolean; readonly exile: { readonly cost: number; readonly all: boolean; readonly price: string } | null } | null;
  /** The spell that waits for the other player's pass, and then goes out (GameScreen: early): its id, its name, and what a Cancel takes then ("Bo's Grow"). */
  readonly early: { readonly cardId: string; readonly name: string; readonly takes: string | null } | null;
  /** The player's Ancient, by name, that they can use for the last time now: their Grow at the top of the stack brings a new one. Null: none. */
  readonly lastUse: string | null;
  /** The pictures for the player's deck and for the other one's hand. */
  readonly cardBacks: { readonly mine: string; readonly theirs: string };
  /** The phase at which a local game stops. */
  readonly stop: GamePhase | null;
  /** The wide board's log shows all of its lines, not only the last. */
  readonly logOpen: boolean;
  /** The list behind the round button of a phone's board is open. */
  readonly moreOpen: boolean;
  /** The pile whose tip a tap shows for a moment, by its id; null: none. */
  readonly told: string | null;
  /** The ritual tooltips are on (ui/ritualTips.ts): where they explain, the board draws no title of its own. */
  readonly ritualTips: boolean;
  /** The window that waits for the player goes by without them (match/autoPassSetting.ts goesBy): it is shown as one that is not theirs. */
  readonly passing: boolean;
  /** Something is written in the player's ritual zone, behind its cards (GameScreen.layInRitualZone): the cards have a row of their own there. */
  readonly slate: boolean;
  /** Whether the rules let the player make a move of this kind now. */
  can(t: ActionType): boolean;
  /** The ids of the cards in the player's hand that the rules let them play now. */
  plays(): readonly string[];
  /** Whether the player's turn can't end now without losing them the game: they have no landscape in play. */
  needsLandscape(): boolean;
  /** Whether the player can cast a spell or a being from their yard now: the pile has a ring. Not for a landscape, which nearly always can come back. */
  yardLit(): boolean;
}

export type View = ReturnType<typeof boardView>;

/** What the game waits for from `uid`. Null: it is the other player's move, or the match is over. */
export function askedOf(gs: GameState, uid: string): PendingKind | null {
  const wait = getPending(gs);
  return wait?.actors.includes(uid) ? wait.kind : null;
}

/** Whose move it is: whoever owes a choice comes before whoever has priority. */
const moverOf = (gs: GameState): string => owedChoice(gs)?.uid ?? gs.priorityPlayer;

/** Willow decides in her own turn, or how she blocks. Where she could only answer, the line says what. */
export function willowThinks(gs: GameState, seat: Seat): boolean {
  const wait = seat.online ? null : getPending(gs);
  return !!wait && !wait.actors.includes(seat.uid) && !(['stack', 'predamage', 'respond', 'finalBlow'] as PendingKind[]).includes(wait.kind);
}

/** What "Attack with All" picks: the beings that can attack and aren't picked yet. */
export const moreAttackers = (ps: PlayerGameState): CardInstance[] => ps.battlefield.filter(c => canAttack(c) && !ps.attackers.includes(c.id));

/** What a click on a Cancel casts it at: the newest card of the other player's on the stack that no Cancel there takes yet. */
export function toCancel(gs: GameState, uid: string): StackEntry | undefined {
  const taken = new Set(foreseenPlays(gs).flatMap(({ id, takenBy }) => (takenBy === undefined ? [] : [id])));
  return [...gs.stack].reverse().find(e => e.playerId !== uid && !taken.has(e.id));
}

export function boardView(gs: GameState, table: Table) {
  const { seat, selected } = table;
  const ps = getPlayerState(gs, seat.uid);
  const opp = getOpponentState(gs, seat.uid);
  const myTurn = gs.currentTurn === seat.uid;
  const myPriority = moverOf(gs) === seat.uid && !table.passing;
  // A ritual that the player can form now: the cards that go into the zone next glow gold.
  // Not a Cancel while a card of the other player's waits on the stack: there it is a card to cast.
  const answers = ps.ritualZone.length === 0 && gs.stack.some(e => e.playerId !== seat.uid);
  const chances = new Set(table.can('ritualAdd') ? ritualChances(gs, seat.uid).filter(c => !(answers && c.defId === 'cancel')).map(c => c.id) : []);
  const plays = new Set(myPriority ? table.plays() : []);
  const first = gs.stack.length > 1 ? toCancel(gs, seat.uid) : undefined;
  const takes = first && ownedCard(seat, first.playerId, first.cardDefId);
  const card = (c: CardInstance, look: CardLook = {}): string =>
    cardHtml(c, { selected: c.id === selected || c.id === table.early?.cardId, hint: table.wide ? mouseHint(c, ps, takes) : '', fits: chances.has(c.id), ...look });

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
  // the pointer. The zone itself is there from the attackers step on. A phone has none: there they step
  // forward in the row.
  const myAttackers = gs.phase === 'combat' && myTurn ? ps.attackers.flatMap(id => myBeings.filter(c => c.id === id)) : [];
  const pickingAttackers = gs.phase === 'combat' && gs.combatStep === 'attackers' && myTurn;
  const blocking = gs.phase === 'combat' && gs.combatStep === 'blocks' && !myTurn;
  const attacking = (c: CardInstance): boolean => gs.p1State.attackers.includes(c.id) || gs.p2State.attackers.includes(c.id);
  /** The being picked to block, while its attacker isn't. */
  const blocker = blocking ? ps.battlefield.find(c => c.id === selected) : undefined;
  const inRitual = (c: CardInstance): boolean => opp.ritualZone.includes(c);
  // On the wide board a blocker stands in front of its attacker (blockers.ts), and its place in the row stays.
  const inFront = new Set(table.wide ? [seat.uid, opponentOf(gs, seat.uid)].flatMap(uid => blocksOf(gs, uid).map(b => b.blocker)) : []);
  const being = (c: CardInstance, look: CardLook): string =>
    (inFront.has(c.id) ? `<div class="being-slot is-blocking">${card(c, { ...look, blocking: true })}</div>` : card(c, look));

  const forming = ritualProgress(gs, seat.uid);
  const ritualCards = ps.ritualZone.map((c, i) => `<div class="ritual-card-slot"><span class="ritual-pos">${i + 1}</span>${card(c)}</div>`).join('');
  const buttons = actionBar(gs, table, chances.size > 0);
  const head = ritualHead(gs, table);

  return {
    gs, seat, table, ps, opp, myTurn, myPriority, oppLandscapes, oppBeings, myLandscapes, myBeings, hand, myAttackers, attacking, blocking,
    /** The other player's name, for markup. */
    them: esc(seat.opponent),
    /** The other player's icon, as markup: online a person, in a local game Willow. */
    face: icon(seat.online ? 'player' : 'willow'),
    attackZone: pickingAttackers || myAttackers.length > 0,
    /** A card of the hand can be played now. */
    canPlay: plays.size > 0,
    /** The player has picked a blocker and clicks one of the attackers next. */
    picksAttacker: blocking && selected !== null,
    lands: landscapesOf(gs, seat.uid),
    /** The rituals that the cards in the player's ritual zone have begun, and how far each has come. */
    forming,
    /** The ritual zone glows: a ritual is begun there, its cards make one up, or one can be formed now. */
    ritualLit: forming.length > 0 || chances.size > 0 || head.ready,
    /** Over the ritual zone: the button of the ritual its cards make up, and Undo. */
    ritualHead: head.html,
    /** The same buttons alone, for a phone's list. */
    ritualButtons: head.buttons,
    /** Its cards make up a ritual: the gold button that forms it is there. */
    ritualReady: head.ready,
    /** Under the ritual zone: the rituals its cards are on the way to. */
    onTheWay: onTheWay(gs, seat.uid, table.ritualTips),
    cards: {
      oppAncient: opp.ancient ? card(opp.ancient) : NO_ANCIENT,
      oppLandscapes: oppLandscapes.map(c => card(c, { inRitual: inRitual(c) })).join(''),
      oppBeings: [
        ...oppBeings.map(c => being(c, {
          attacking: attacking(c), inRitual: inRitual(c), interactive: attacking(c) && blocker !== undefined && canBlock(blocker, c),
        })),
        ...opp.limbo.filter(isBeing).map(c => card(c, { onStack: true })),
      ].join(''),
      attackers: myAttackers.map(c => card(c, { attacking: true, interactive: pickingAttackers })).join('')
        || '<div class="drop-hint">Pick your attackers</div>',
      myAncient: ps.ancient ? card(ps.ancient, { interactive: myPriority }) : NO_ANCIENT,
      myBeings: [
        ...myBeings.map(c => (!table.phone && myAttackers.includes(c) ? '<div class="being-slot"></div>' : being(c, {
          interactive: myTurn || blocking, draggable: myTurn && (gs.phase === 'play1' || gs.phase === 'play2'),
          attacking: attacking(c), blocking: !!ps.blockers[c.id], picksAttacker: c === blocker,
        }))),
        ...ps.limbo.filter(isBeing).map(c => card(c, { onStack: true })),
      ].join(''),
      myLandscapes: myLandscapes.map(c => card(c, { interactive: myTurn, draggable: true })).join(''),
      ritual: table.slate && ritualCards ? `<div class="ritual-row">${ritualCards}</div>` : ritualCards,
      hand: hand.map(c => {
        // A spell can be cast whenever one has priority, not only in one's own turn.
        const playable = myTurn || (myPriority && CARD_DEFS[c.defId]?.type === 'spell');
        return card(c, { handPrice: priceOf(ps, c).cost, interactive: playable, draggable: playable, canPlay: plays.has(c.id) });
      }).join(''),
    },
    theirHand: opp.hand.map(() =>
      `<div class="card-back"><div class="card-back-inner"><img src="${table.cardBacks.theirs}" alt="?" onerror="this.outerHTML='?'" /></div></div>`).join(''),
    /** The places for the time (clocks.ts writes into them): the countdown, and in an online game the rope and each player's game clock. */
    clock: countdownPlace(),
    rope: gs.clocks ? ropePlace() : '',
    gameClock: { mine: gs.clocks ? gameClockPlace('mine') : '', theirs: gs.clocks ? gameClockPlace('theirs') : '' },
    actionBar: buttons.bar,
    /** Pass Priority, while the game waits for it: the wide board has it at the foot of the stack, the others in the bar. Empty: there is none. */
    pass: buttons.pass,
    /** The same buttons for a phone, which has a place for each kind. */
    steps: buttons.steps,
  };
}

const NO_ANCIENT = '<div class="no-ancient">NO<br>ANCIENT</div>';

/**
 * Over the ritual zone, once cards lie there: the ritual they make up, as the gold button that forms it (two of one
 * name: the one that gives them up for a card), and Undo, which sends every card back where it came from.
 */
function ritualHead(gs: GameState, { seat, can }: Table): { html: string; buttons: string; ready: boolean } {
  if (getPlayerState(gs, seat.uid).ritualZone.length === 0) return { html: '', buttons: '', ready: false };
  const formed = can('ritualForm') ? readyRitual(gs, seat.uid) : undefined;
  const draw = can('ritualDraw');
  const buttons = [
    formed ? `<button id="btn-zone-form" class="btn-gold"${ritualAttrs(formed.name)}>${icon('ritual')} Form ${esc(formed.name)}</button>` : '',
    draw ? `<button id="btn-zone-draw" class="btn-gold"${ritualAttrs(TWO_FOR_A_CARD)}>${icon('draw')} Draw a card for both</button>` : '',
    can('ritualRemove') ? `<button id="btn-zone-undo" title="Every card of the zone goes back where it came from">${icon('return')}<span class="undo-word"> Undo</span></button>` : '',
  ].join('');
  return { html: buttons && `<div class="ritual-head">${buttons}</div>`, buttons, ready: !!formed || draw };
}

/**
 * Under the ritual zone: each ritual its cards are on the way to, how many of its cards lie there, and the card it takes
 * next. Where the window leaves little room the styles show only the names and the numbers. Each ritual's tooltip says
 * where it stands and what it is (`tips`); with the tooltips off the whole line is the title.
 */
function onTheWay(gs: GameState, uid: string, tips: boolean): string {
  const ways = ritualProgress(gs, uid).map(({ name, have, of, next }) => {
    const { words } = recipeCard(next);
    const which = name === TWO_FOR_A_CARD ? 'another' : /^[aeiou]/i.test(words) ? 'an' : 'a';
    return { name, count: `${have} of ${of}`, next: `, next ${which} ${words}` };
  });
  if (ways.length === 0) return '';
  const whole = `On the way: ${ways.map(w => `${w.name} ${w.count}${w.next}`).join(' · ')}`;
  const entries = ways.map(w => `<span class="way-entry"${ritualAttrs(w.name, `On the way: ${w.count}${w.next}`)} tabindex="0"><b>${esc(w.name)}</b> ${w.count.replaceAll(' ', '&nbsp;')}<span class="way-next">${esc(w.next)}</span></span>`);
  return `<div class="ritual-way"${tips ? '' : ` title="${esc(whole)}"`}><span class="way-lead">On the way: </span>${entries.join(' · ')}</div>`;
}

const cardCount = (n: number): string => `${n} ${n === 1 ? 'card' : 'cards'}`;

/** How thick a deck is drawn: a layer for every 15 cards, three at most. */
const thickness = (cards: number): number => Math.min(3, Math.ceil(cards / 15));

/**
 * A side's two piles, which stand at the left edge of its play area: the deck face down, as thick as it is full,
 * and the yard with its top card face up, each a dashed place when it is empty. A pile's tip says what it holds:
 * the styles show it at once under the pointer and the keyboard, and a tap shows it for two seconds (`told`). The
 * pile's number comes first in its text, where what reads the board takes it from.
 */
export function piles({ ps, opp, them, table }: View, whose: 'mine' | 'theirs'): { deck: string; yard: string } {
  const mine = whose === 'mine';
  const side = mine ? ps : opp;
  const owner = mine ? 'Your' : `${them}'s`;
  // Its parts apart in its text, so that one number doesn't run into the next.
  const pile = (id: string, look: string, label: string, inside: readonly string[], tip: string, more = ''): string =>
    `<button type="button" id="${id}" class="pile ${look}${table.told === id ? ' is-told' : ''}" aria-label="${label}"${more}>${
      [...inside, `<span class="pile-tip" aria-hidden="true">${tip}</span>`].join(' ')}</button>`;
  const empty = (name: 'deck' | 'yard'): string => `<span class="pile-empty">${icon(name, { size: 32 })}</span>`;

  const deckId = mine ? 'my-deck' : 'opp-deck';
  const deckWords = `${owner} deck: ${cardCount(side.deck.length)} left`;
  const back = side.deck.length > 0
    ? `<img class="pile-back" src="${mine ? table.cardBacks.mine : table.cardBacks.theirs}" alt="" draggable="false" />` : empty('deck');
  const deck = pile(deckId, 'deck-pile', deckWords,
    [`<span class="pile-count">${icon('deck')}${side.deck.length}</span>`, back], deckWords, ` data-thick="${thickness(side.deck.length)}"`);

  const top = side.yard.at(-1);
  const art = top && CARD_DEFS[top.defId]?.imageUrl;
  const face = !top ? empty('yard')
    : art ? `<img class="pile-face" src="${art}" alt="" draggable="false" />`
    : `<span class="pile-face">${kindIcon(top.defId, 32)}</span>`;
  // The badge counts the player's own exiled cards only.
  const exiled = mine ? ps.exile.length : 0;
  const lit = mine && table.yardLit();
  const yardWords = `${owner} yard: ${cardCount(side.yard.length)}${exiled > 0 ? `, ${exiled} exiled` : ''}`;
  const yard = pile(mine ? 'btn-my-yard' : 'btn-opp-yard', `yard-pile${lit ? ' can-cast' : ''}`, `${yardWords}.${lit ? ' A card in it can be cast now.' : ''} Open it`,
    [`<span class="pile-count">${icon('yard')}${side.yard.length}</span>`, face, exiled > 0 ? `<span class="pile-exile">${icon('exile')}${exiled}</span>` : ''],
    lit ? `${yardWords} · one can be cast now: click to open` : `${yardWords} · click to open`);
  return { deck, yard };
}

/** The color of a player's Will-Power: the less, the redder. */
export const wpLook = (willPower: number): string => (willPower <= 5 ? 'is-low' : willPower <= 10 ? 'is-mid' : '');

/** Online there is no phase stop. `label`: while none is set. */
export const stopButton = ({ seat, stop }: Table, label: string): string => (seat.online ? ''
  : `<button id="btn-stop-auto" class="${stop ? 'btn-danger' : 'btn-gold'}" title="Pause the game when a phase of yours begins">${
    stop ? `${icon('stop')} Stop at ${phaseOf(stop).name}` : label}</button>`);

/** At the hand: always there, so that nothing beside it moves, and dark while the rules don't allow it. (A finger has the card's sheet as well.) */
export const discardThreeButton = (table: Table): string =>
  `<button id="btn-discard-three"${table.ritualTips ? ritualAttrs(DISCARD_THREE) : ' title="Three cards of your hand for a new one"'} ${table.can('discardThree') ? '' : 'disabled'}>Discard 3, draw 1</button>`;

/** The ground under the cards has the phase's color. */
const GROUND: Readonly<Record<GamePhase, string>> = { replenish: 'lightblue', draw: 'blue', play1: 'green', combat: 'red', play2: 'green', end: 'yellow' };
/** The phase's picture: its dark stone is the ground, and on the wide board its bar of the phase's colour is the line between the sides. */
export const groundUrl = (phase: GamePhase): string => `${import.meta.env.BASE_URL}arena/Scape_Ground_${GROUND[phase]}.png`;
export const ground = (phase: GamePhase): string => `<div class="game-area-bg" style="background-image:url('${groundUrl(phase)}')"></div>`;

/** What is on the board, as data for the styles and the browser tests: numbers and words the wide board puts into sentences. */
export function boardData(gs: GameState, uid: string, passing = false): Record<string, string | number> {
  const ps = getPlayerState(gs, uid);
  const opp = getOpponentState(gs, uid);
  const lands = landscapesOf(gs, uid);
  return {
    phase: gs.phase, step: gs.combatStep, turn: gs.currentTurn === uid ? 'you' : 'them', priority: moverOf(gs) === uid && !passing ? 'you' : 'them',
    hand: ps.hand.length, deck: ps.deck.length, exile: ps.exile.length, theirHand: opp.hand.length, theirDeck: opp.deck.length,
    lands: lands.played, maxLands: lands.most,
  };
}

const IN_A_WINDOW: ReadonlySet<PendingKind> = new Set<PendingKind>(['finalBlow', 'discard', 'recycle', 'newAncient', 'damageChoice']);

/**
 * The buttons for what the game waits for from the player, and Pass Priority among them. A final blow, and the choice
 * of a card, of a new Ancient or of the damage, have theirs in a window of their own. `ritual`: a ritual can be formed, the Rituals button glows.
 */
function actionBar(gs: GameState, { seat, wide, can, passing: goesBy }: Table, ritual: boolean): { bar: string; pass: string; steps: Steps } {
  const wait = goesBy ? null : askedOf(gs, seat.uid);
  if (wait === null || IN_A_WINDOW.has(wait)) return { bar: '', pass: '', steps: NO_STEPS };

  const left: string[] = [];
  const right: string[] = [];
  const rare: string[] = [];
  let pass = '';
  const button = (id: string, look: string, label: string, more = ''): string => `<button id="${id}" class="${look}"${more}>${label}</button>`;
  const passing = (look: string, label = `${icon('bolt')} Pass Priority`): string => button('btn-pass-priority', look, label, wide ? ' title="Or press Space"' : '');
  const playing = (wait === 'main' || wait === 'early') && gs.phase !== 'combat';
  const attackersReady = getPlayerState(gs, seat.uid).battlefield.some(canAttack);

  // On the wide board the place of Pass Priority, at the foot, holds the next step of a fight too, so that the mouse
  // can stay there through it; the line keeps the rest. The others have them all in their bar.
  if (wait === 'blocks') {
    const done = button('btn-done-blocks', 'btn-green pulse-anim', `${icon('block')} Done Blocking`);
    if (wide) pass = done;
    else right.push(done);
  } else if (wait === 'respond' && gs.combatStep === 'pre' && gs.currentTurn === seat.uid && attackersReady) {
    // Their pass says where it leads: with nobody to attack it leads out of the combat, and is a plain pass. Auto-pass
    // makes it for them.
    const choose = button('btn-next-phase', 'btn-danger', `${icon('attack')} Choose Attackers`);
    if (wide) pass = choose;
    else right.push(choose);
  } else if (wait !== 'main' && wait !== 'early') {
    // Label the window the player is actually in, so "pass" is not ambiguous. The wide board's line says it
    // (wideBoard.ts, fightLine), and the button at its foot has room for two words.
    const at = wait !== 'stack' && gs.phase === 'combat' ? STEPS[gs.combatStep].toLowerCase() : '';
    pass = passing('btn-gold pulse-anim', at && !wide ? `${icon('bolt')} Pass Priority (${at})` : undefined);
  } else if (playing) {
    // End Turn first on the left: never where Pass Priority stands (at the right end, or on the wide
    // board at the foot of the stack), so a second quick press on Pass Priority can't end the turn.
    left.push(button('btn-end-turn', '', `${icon('end-turn')} End Turn`));
    // In the first play phase a pass on an empty stack goes into combat when a being can attack (engine.ts
    // advancePhase): the wide board's button says so.
    const intoCombat = wide && gs.phase === 'play1' && gs.stack.length === 0 && attackersReady;
    pass = passing('btn-gold', intoCombat ? `${icon('attack')} Enter Combat` : undefined);
    right.push(button('btn-next-phase', 'btn-green', `${icon('play')} Next Phase`));
  } else {
    const more = moreAttackers(getPlayerState(gs, seat.uid)).length;
    const all = more > 0 ? button('btn-attack-all', 'btn-danger', `${icon('attack')} Attack with All (${more})`) : '';
    if (wide) pass = `${all}${button('btn-done-attackers', 'btn-danger pulse-anim', `${icon('check')} Done Attacking`)}`;
    else {
      if (all) left.push(all);
      right.push(button('btn-done-attackers', 'btn-danger', `${icon('check')} Done Declaring Attackers`));
    }
  }
  // Study and Last Breath need only priority, as a spell does, and two cards of one name are a card at any time.
  // Beside a card of the other player's on the stack it is plain: what waits there is an answer, cast from the hand.
  const answers = gs.stack.some(e => e.playerId !== seat.uid);
  if (playing || can('study')) rare.push(button('btn-rituals', ritual ? 'btn-gold pulse-anim' : answers ? '' : 'btn-gold', `${icon('ritual')} Rituals`, ritualAttrs(RITUALS_MENU)));
  if (can('lastBreath')) rare.push(button('btn-last-breath', 'btn-danger', `${icon('skull')} Last Breath`, ritualAttrs('Last Breath')));
  if (can('ritualDraw')) rare.push(button('btn-ritual-draw', 'btn-green', `${icon('draw')} Draw a card`, ritualAttrs(TWO_FOR_A_CARD)));
  // There Pass Priority stands first at the right end of the bar.
  if (pass && !wide) right.unshift(pass);
  if (left.length + rare.length + right.length === 0) return { bar: '', pass, steps: NO_STEPS };

  return {
    bar: `
      <div class="action-bar">
        <div class="action-bar-left">${left.join('')}${rare.join('')}</div>
        <div class="action-bar-right">${right.join('')}</div>
      </div>`,
    pass,
    // Pass Priority beside Next Phase does the same (actions/priority.ts, passed), so it goes with the rare ones there.
    steps: { next: right.at(-1) ?? '', second: left.join(''), pass: right.slice(0, -1).join(''), rare: rare.join('') },
  };
}

/**
 * The buttons of the action bar as a phone's board has them: the next step that the game waits for, one big button; the
 * second choice (End Turn, Attack with All) in a place of its own, so that End Turn never stands where Pass Priority does;
 * and what is rarely wanted, in a list behind a round button: Pass Priority where it does what the big button does, and
 * the rituals (`rare`). Empty: there is none.
 */
export interface Steps { readonly next: string; readonly second: string; readonly pass: string; readonly rare: string }
const NO_STEPS: Steps = { next: '', second: '', pass: '', rare: '' };
