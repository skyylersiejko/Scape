// The board of a window with room for it (styles/board.css), laid out as in Magic: every card in view at once,
// and each thing said once. At the top the other player, their deck and yard by their WP and hand, the phases
// and the clock. Each side has its Ancient at its left end, then two rows, the landscapes on the outside and the
// beings towards the middle; and the player's ritual zone at the right end. Between the sides the line that says
// what goes on and what the player can do now, with the buttons for it; at the right the stack, while cards are on
// it, as a pile. At the foot the player's WP over the hand; at its left the player's deck and yard, under Discard 3,
// draw 1; at its right Pass Priority, by the cards the player plays, over the log.
import { comingDamage } from '../../game/engine';
import { finalBlowStriker, owedChoice } from '../../game/pending';
import { canAttack, isBeing, landless } from '../../game/rules';
import { byFinger } from '../../ui/dom';
import { esc } from '../../ui/escape';
import { ritualAttrs } from '../../ui/ritualTips';
import { icon } from '../../ui/icons';
import type { CardInstance, PlayerGameState } from '../../types';
import { passButton, stackColumn } from './popups';
import { fan, lies, upright } from './cards';
import { discardThreeButton, ground, groundUrl, piles, stopButton, willowThinks, wpLook, type View } from './view';
import { PHASES, finalBlowLine, logHtml, phaseOf, stackLine, theirFinalBlowLine } from './words';

/** How much of the log is there: its last line is in view, the ones before it when it is opened. */
const LOG_LINES = 30;

export function wideBoard(v: View): string {
  const { gs, seat, table, ps, opp, myTurn, myPriority, them, lands, forming, cards, myAttackers } = v;
  const tapped = (zone: readonly CardInstance[]): string => fan(zone.map(c => c.exhausted));
  /** A side's beings, those that are still on the stack at the end of the row. An attacker of the player's lies in the attack zone, and its place in the row stands. */
  const beings = (side: PlayerGameState, row: readonly CardInstance[]): string =>
    fan([...row.map(c => !myAttackers.includes(c) && lies(c, v.attacking(c))), ...side.limbo.filter(isBeing).map(() => false)]);
  // Each player's deck and yard by their hand: the other player's at the top, the player's at the foot.
  const theirPiles = piles(v, 'theirs');
  const myPiles = piles(v, 'mine');
  const row = (kind: 'landscapes' | 'beings', label: string, zone: string): string => `
              <div class="zone-row ${kind}-row">
                <div class="zone-label">${label}</div>
                ${zone}
              </div>`;
  const landsLabel = (n: number, played: string): string => `<b>${n}</b> ${n === 1 ? 'landscape' : 'landscapes'}${played}`;
  const beingsLabel = (n: number): string => `<b>${n}</b> ${n === 1 ? 'being' : 'beings'}`;
  /** A side's Ancient in its zone: a gray frame under a gray tab, as the ritual zone is gold under its own. */
  const ancient = (card: string): string => `<div class="zone-label ancient-tab">Ancient</div><div class="ancient-zone">${card}</div>`;
  return `
      <div class="game-info-bar">
        <div class="player-stats">
          <span class="wp-label-opp" title="${them}">${them}</span>
          <span class="opp-counts">${opp.hand.length} in hand, ${opp.deck.length} in the deck</span>
          ${v.gameClock.theirs}
        </div>
        <div class="opp-hand-row">
          <div class="piles opp-piles">${theirPiles.deck}${theirPiles.yard}</div>
          <div class="opp-wp-circle" title="${them}'s WP"><span class="wp-value ${wpLook(opp.willPower)}">${opp.willPower}</span></div>
          <div class="opp-hand-cards fan" style="${upright(opp.hand.length)}">${v.theirHand}</div>
        </div>
        <div class="phase-col">
          <div class="phase-indicator">
            ${PHASES.map(({ id, name }) => `<span class="phase-step ${gs.phase === id ? 'active' : ''}" title="${name}">${name.replace(/ \d$/, '')}</span>`).join('')}
          </div>
          ${v.clock}
          ${stopButton(table, `${icon('pause')} Stop`)}
          <button id="btn-settings" class="btn-settings" title="Settings">${icon('gear', { label: 'Settings' })}</button>
        </div>
      </div>

      <div class="game-area" data-drop="table">
        ${ground(gs.phase)}
        <div class="opponent-area ${myPriority ? '' : 'priority-active'}">
          <div class="side-grid">
            <div class="ancient-col">${ancient(cards.oppAncient)}</div>
            <div class="rows">
              ${row('landscapes', landsLabel(v.oppLandscapes.length, ''),
                `<div class="landscape-zone opp-landscape-zone fan" id="opp-landscapes" style="${tapped(v.oppLandscapes)}">${cards.oppLandscapes}</div>`)}
              ${row('beings', beingsLabel(v.oppBeings.length),
                `<div class="battlefield-zone opp-being-zone fan ${v.picksAttacker ? 'block-targets-active' : ''}" id="opp-being-zone" style="${beings(opp, v.oppBeings)}">${cards.oppBeings}</div>`)}
            </div>
          </div>
        </div>

        <div class="center-phase-banner" style="background-image:url('${groundUrl(gs.phase)}')">
          <span class="center-phase-text">${phaseOf(gs.phase).name.toUpperCase()}</span>
          <span class="center-turn-label ${myTurn ? 'turn-yours' : 'turn-theirs'}">${myTurn ? 'Your turn' : `${them}'s turn`}</span>
          ${whatNow(v)}
          ${v.attackZone ? `<div class="attack-zone fan" id="attack-zone" data-drop="attack" style="${fan(myAttackers.map(c => lies(c, true)))}">${cards.attackers}</div>` : ''}
          ${v.actionBar}
          ${v.rope}
        </div>

        <div class="player-area ${myPriority ? 'priority-active' : ''}">
          <div class="side-grid">
            <div class="ancient-col">${ancient(cards.myAncient)}</div>
            <div class="rows">
              ${row('beings', beingsLabel(v.myBeings.length),
                `<div class="battlefield-zone my-being-zone fan" id="my-being-zone" data-drop="being" style="${beings(ps, v.myBeings)}">${cards.myBeings}</div>`)}
              ${row('landscapes', landsLabel(v.myLandscapes.length, myTurn ? `<span class="lands-played">${lands.played} of ${lands.most}<span class="if-room"> played</span></span>` : ''),
                `<div class="landscape-zone my-landscape-zone fan" id="my-landscapes" data-drop="landscape" style="${tapped(v.myLandscapes)}">${cards.myLandscapes}</div>`)}
            </div>
            <div class="ritual-col">
              <div class="ritual-top">${v.ritualReady ? '' : '<div class="zone-label">Ritual</div>'}${v.ritualHead}</div>
              <div class="ritual-zone ${forming.length > 0 ? 'ritual-zone-forming' : ''} ${v.ritualLit ? 'ritual-lit' : ''}" id="ritual-zone" data-drop="ritual">${
                cards.ritual || `<div class="ritual-hint">Drag ${icon('landscape', { label: 'landscapes' })} ${icon('being', { label: 'beings' })} ${icon('spell', { label: 'spells' })} here to form a ritual</div>`}${table.slate ? v.onTheWay : ''}</div>
              ${table.slate ? '' : v.onTheWay}
            </div>
          </div>
        </div>
        ${table.over ? '' : stackColumn(gs, seat, table.cancelling)}
      </div>

      <div class="hand-area" id="hand-area">
        <div class="discard-col">
          <div class="piles my-piles">${myPiles.deck}${myPiles.yard}</div>
          ${discardThreeButton(table)}
        </div>
        <div class="hand-cards fan" id="hand-cards" style="${upright(v.hand.length)}">${cards.hand}</div>
        <div class="foot-right">
          ${table.over ? '' : passButton(gs, seat, v.pass, table.early !== null)}
          <div class="log-bar ${table.logOpen ? 'is-open' : ''}">
            <div class="game-log" id="game-log">${logHtml(gs, seat, LOG_LINES)}</div>
            <button id="btn-log" class="log-toggle" aria-expanded="${table.logOpen}" title="${table.logOpen ? 'Close the log' : 'Open the log'}">${icon(table.logOpen ? 'caret-down' : 'caret-up')} Log</button>
          </div>
        </div>
        <div class="my-life">
          <span class="my-life-words"><b>You</b><span class="my-life-deck">${ps.deck.length} in the deck</span></span>
          ${v.gameClock.mine}
          <div class="my-wp-circle" title="Your WP"><span class="wp-value ${wpLook(ps.willPower)}">${ps.willPower}</span></div>
        </div>
      </div>`;
}

/** What the player does to a card, on a tablet too. */
const press = (): string => (byFinger() ? 'Tap' : 'Click');

/** What the line says of a play phase with nothing else to say. */
export const PLAY_CARDS = 'Play cards, summon beings.';

/** The line between the two sides: what goes on, or what the player can do now. A phone's board has it too. */
export function whatNow(v: View): string {
  const { gs, seat, table, ps, myTurn, myPriority, them, forming } = v;
  const line = (text: string, attrs = ''): string => `<span class="center-phase-desc"${attrs}>${text}</span>`;
  if (table.over) return line('');
  if (table.early) return line(esc(`Your ${table.early.name} ${table.early.takes ? `takes ${table.early.takes}` : 'goes out'} as soon as ${seat.opponent} passes.`));
  const striker = finalBlowStriker(gs);
  if (striker !== null && striker !== seat.uid) return line(esc(theirFinalBlowLine(gs, seat)), ' id="final-blow-info"');
  const owed = owedChoice(gs);
  if (owed && owed.uid !== seat.uid) {
    return line(owed.kind === 'newAncient' ? `${them} chooses a new Ancient.`
      : owed.kind === 'recycle' ? `${them} looks at your hand and chooses a card of it.` : `${them} discards a card.`);
  }
  if (owed?.kind === 'newAncient') return line(`Choose your new Ancient${gs.stack.length > 0 ? ': the next card of the stack waits for it' : ''}.`);
  if (willowThinks(gs, seat)) return `<span class="center-phase-desc willow-thinking">${them} is thinking…</span>`;
  const top = gs.stack.at(-1);
  if (top) {
    if (striker !== null && myPriority) return line(esc(finalBlowLine(gs, seat)), ' id="final-blow-stack-line"');
    if (table.cancelling?.held) return line('Let your Cancel go on the card that it takes.');
    if (table.cancelling && myPriority) return line(`${press()} the card on the stack that your Cancel takes. ${byFinger() ? 'Tap your Cancel again' : 'Escape'}: not now.`);
    return line(esc(stackLine(gs, seat, table.lastUse)));
  }
  if (gs.phase === 'combat') return line(fightLine(v));
  if (!myTurn) {
    if (landless(ps)) return line('You have no landscape in play: you lose the game when this turn ends.');
    return line(myPriority ? 'You can cast a spell now, or pass.'
      : gs.phase === 'replenish' ? `${them}'s cards stand up again.`
      : gs.phase === 'draw' ? 'Each player draws a card.'
      : gs.phase === 'end' ? `${them}'s turn ends.` : `${them} plays cards.`);
  }
  if (!myPriority) return line(gs.phase === 'draw' ? 'Each player draws a card.' : `${them} may answer before ${gs.phase === 'end' ? 'your turn ends' : 'the next step'}.`);
  if (table.needsLandscape()) return line('You have no landscape in play: you lose the game when your turn ends.');
  if (forming.length > 0) return formsLine(v);
  return line(gs.phase === 'replenish' ? 'Your cards stand up again.'
    : gs.phase === 'draw' ? 'Each player draws a card.'
    : gs.phase === 'end' ? 'Your turn ends.' : PLAY_CARDS);
}

/**
 * The rituals that the cards in the player's ritual zone have begun, at the start of the line: the ritual mark and how
 * many (or the offer to draw a card for both), in gold, then each one's name as a tag of its own, all of them. The words
 * between the tags are hidden: read out, the line is one sentence. How far each has come stands under the wide board's
 * ritual zone (view.ts, onTheWay); the others say it here.
 */
function formsLine({ forming, table }: View): string {
  const n = forming.length;
  const sep = (words: string): string => `<span class="forms-sep">${words}</span>`;
  const more = (words: string): string => `<span class="forms-more">${words}</span>`; // the smallest phones have no room for it
  const lead = table.can('ritualDraw') ? `Draw a card for both${more(', or go on')}` : `<b>${n}</b>${more(` ritual${n === 1 ? '' : 's'} begun`)}`;
  const tags = forming.map(({ name, have, of }, i) =>
    `<span class="forms-tag"${ritualAttrs(name)} tabindex="0">${esc(name)}</span>${table.wide ? '' : ` ${have}/${of}`}${sep(i === n - 1 ? '.' : ', ')}`).join('');
  return `<span class="center-phase-desc forms-line"><span class="forms-lead">${icon('ritual')}${lead}</span>${sep(': ')}${tags}</span>`;
}

function fightLine(v: View): string {
  const { gs, myTurn, myPriority, them } = v;
  switch (gs.combatStep) {
    case 'attackers': return myTurn ? `${press()} the beings that attack.` : `${them} picks the attackers.`;
    case 'blocks': return myTurn ? `${them} picks the blockers.` : `${press()} your being, then the attacker it blocks.`;
    case 'attacked': return myPriority ? 'The attackers are chosen: answer now, or pass.' : myTurn ? `${them} may answer the attack.` : `${them} attacks.`;
    case 'pre-damage': return damageLine(v);
    case 'after': return myPriority ? 'The damage is dealt: answer now, or pass.' : `The damage is dealt. ${them} may answer.`;
    default: return preLine(v);
  }
}

/** Before the damage: what comes, and who may still answer. */
function damageLine({ gs, myTurn, myPriority, them }: View): string {
  const damage = comingDamage(gs);
  const coming = damage === 0 ? 'Before the damage' : `${damage} damage is coming to ${myTurn ? them : 'you'}`;
  if (gs.pendingDamageChoice) return myTurn ? 'Choose how the damage counts.' : `${them} chooses how the damage counts.`;
  return myPriority ? `${coming}: answer now, or pass.` : `${coming}. ${them} may answer.`;
}

/** Before the attackers: the turn player first, then the other may cast a spell (actions/priority.ts). With nobody left to attack, the combat ends with it. */
function preLine({ ps, myTurn, myPriority, them }: View): string {
  if (!myTurn) return myPriority ? `${them} goes into combat: answer now, or pass.` : `${them} goes into combat.`;
  const ready = ps.battlefield.some(canAttack);
  if (myPriority) return ready ? 'Your beings can attack now.' : 'None of your beings can attack: pass to go on.';
  return `${them} may answer before ${ready ? 'your attack' : 'the next step'}.`;
}
