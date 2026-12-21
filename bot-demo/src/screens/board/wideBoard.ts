// The board of a window with room for it (styles/board.css), laid out as in Magic: every card in view at once,
// and each thing said once. At the top the other player, their WP and hand, the phases and the clock. Each
// side has two rows, the landscapes on the outside and the beings towards the middle, the Ancient at its left
// end with the yard under it, and the player's ritual zone at the right end. Between the sides the line that
// says what goes on and what the player can do now, with the buttons for it; at the right the stack, with
// Pass Priority at its foot. At the foot the player's WP over the hand, between the deck and the log.
import { finalBlowStriker, owedChoice } from '../../game/pending';
import { isBeing } from '../../game/rules';
import { esc } from '../../ui/escape';
import { icon } from '../../ui/icons';
import type { CardInstance, PlayerGameState } from '../../types';
import { stackColumn } from './popups';
import { fan, lies, stacked, upright } from './cards';
import { discardThreeButton, ground, stopButton, willowThinks, wpLook, type View } from './view';
import { FINAL_BLOW_LINE, PHASES, hasPassed, logHtml, ownedCard, phaseOf } from './words';

/** How much of the log is there: its last line is in view, the ones before it when it is opened. */
const LOG_LINES = 30;

export function wideBoard(v: View): string {
  const { gs, seat, table, ps, opp, myTurn, myPriority, them, lands, forming, cards, myAttackers } = v;
  const tapped = (zone: readonly CardInstance[]): string => fan(zone.map(c => c.exhausted));
  /** A side's beings, those that are still on the stack at the end of the row. An attacker of the player's lies in the attack zone, and its place in the row stands. */
  const beings = (side: PlayerGameState, row: readonly CardInstance[]): string =>
    fan([...row.map(c => !myAttackers.includes(c) && lies(c, v.attacking(c))), ...side.limbo.filter(isBeing).map(() => false)]);
  const ancient = (side: PlayerGameState, card: string, id: string): string => `
            <div class="ancient-col">
              ${card}
              <div class="yard-col">
                <button class="yard-btn" id="${id}" title="Yard">${icon('yard', { label: 'Yard' })} ${side.yard.length}</button>
                ${side === ps && ps.exile.length > 0 ? `<div class="exile-count">Exiled: ${ps.exile.length}</div>` : ''}
              </div>
            </div>`;
  const row = (kind: 'landscapes' | 'beings', label: string, zone: string): string => `
              <div class="zone-row ${kind}-row">
                <div class="zone-label">${label}</div>
                ${zone}
              </div>`;
  const landsLabel = (n: number, played: string): string => `<b>${n}</b> ${n === 1 ? 'landscape' : 'landscapes'}${played}`;
  const beingsLabel = (n: number): string => `<b>${n}</b> ${n === 1 ? 'being' : 'beings'}`;
  return `
      <div class="game-info-bar">
        <div class="player-stats">
          <span class="wp-label-opp" title="${them}">${them}</span>
          <span class="opp-counts">${opp.hand.length} in hand, ${opp.deck.length} in the deck</span>
        </div>
        <div class="opp-hand-row">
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

      <div class="game-area">
        ${ground(gs.phase)}
        <div class="opponent-area ${myPriority ? '' : 'priority-active'}">
          <div class="side-grid">
            ${ancient(opp, cards.oppAncient, 'btn-opp-yard')}
            <div class="rows">
              ${row('landscapes', landsLabel(v.oppLandscapes.length, ''),
                `<div class="landscape-zone opp-landscape-zone fan" id="opp-landscapes" style="${tapped(v.oppLandscapes)}">${cards.oppLandscapes}</div>`)}
              ${row('beings', beingsLabel(v.oppBeings.length),
                `<div class="battlefield-zone opp-being-zone fan ${v.picksAttacker ? 'block-targets-active' : ''}" id="opp-being-zone" style="${beings(opp, v.oppBeings)}">${cards.oppBeings}</div>`)}
            </div>
          </div>
        </div>

        <div class="center-phase-banner">
          <span class="center-phase-text">${phaseOf(gs.phase).name.toUpperCase()}</span>
          <span class="center-turn-label ${myTurn ? 'turn-yours' : 'turn-bot'}">${myTurn ? 'Your turn' : `${them}'s turn`}</span>
          ${whatNow(v)}
          ${v.attackZone ? `<div class="attack-zone fan" id="attack-zone" data-drop="attack" style="${fan(myAttackers.map(c => lies(c, true)))}">${cards.attackers}</div>` : ''}
          ${v.actionBar}
        </div>

        <div class="player-area ${myPriority ? 'priority-active' : ''}">
          <div class="side-grid">
            ${ancient(ps, cards.myAncient, 'btn-my-yard')}
            <div class="rows">
              ${row('beings', beingsLabel(v.myBeings.length),
                `<div class="battlefield-zone my-being-zone fan" id="my-being-zone" data-drop="being" style="${beings(ps, v.myBeings)}">${cards.myBeings}</div>`)}
              ${row('landscapes', landsLabel(v.myLandscapes.length, myTurn ? `<span class="lands-played">${lands.played} of ${lands.most}<span class="if-room"> played</span></span>` : ''),
                `<div class="landscape-zone my-landscape-zone fan" id="my-landscapes" data-drop="landscape" style="${tapped(v.myLandscapes)}">${cards.myLandscapes}</div>`)}
            </div>
            <div class="ritual-col">
              <div class="zone-label">Ritual</div>
              <div class="ritual-zone ${forming.length > 0 ? 'ritual-zone-forming' : ''} ${v.ritualLit ? 'ritual-lit' : ''}" id="ritual-zone" data-drop="ritual" style="${stacked(ps.ritualZone.length)}">${
                cards.ritual || `<div class="ritual-hint">Drag ${icon('landscape', { label: 'landscapes' })} ${icon('being', { label: 'beings' })} ${icon('spell', { label: 'spells' })} here to form a ritual</div>`}</div>
            </div>
          </div>
        </div>
        ${table.over ? '' : stackColumn(gs, seat, v.pass)}
      </div>

      <div class="hand-area" id="hand-area">
        <div class="deck-widget">
          <div class="deck-pile" title="Your deck: ${ps.deck.length} cards">
            <img class="deck-widget-img" src="${table.cardBacks.mine}" alt="Deck" />
          </div>
          ${discardThreeButton(table)}
        </div>
        <div class="hand-cards fan" id="hand-cards" style="${upright(v.hand.length)}">${cards.hand}</div>
        <div class="log-bar ${table.logOpen ? 'is-open' : ''}">
          <div class="game-log" id="game-log">${logHtml(gs, seat, LOG_LINES)}</div>
          <button id="btn-log" class="log-toggle" aria-expanded="${table.logOpen}" title="${table.logOpen ? 'Close the log' : 'Open the log'}">${icon(table.logOpen ? 'caret-down' : 'caret-up')} Log</button>
        </div>
        <div class="my-life">
          <span class="my-life-words"><b>You</b><span class="my-life-deck">${ps.deck.length} in the deck</span></span>
          <div class="my-wp-circle" title="Your WP"><span class="wp-value ${wpLook(ps.willPower)}">${ps.willPower}</span></div>
        </div>
      </div>`;
}

/** The line between the two sides: what goes on, or what the player can do now. */
function whatNow(v: View): string {
  const { gs, seat, table, myTurn, myPriority, them, forming } = v;
  const line = (text: string, attrs = ''): string => `<span class="center-phase-desc"${attrs}>${text}</span>`;
  if (table.over) return line('');
  const striker = finalBlowStriker(gs);
  if (striker !== null && striker !== seat.uid) return line(`${them} is at 0 WP: final blow?`, ' id="final-blow-info"');
  const owed = owedChoice(gs);
  if (owed && owed.uid !== seat.uid) return line(owed.kind === 'recycle' ? `${them} looks at your hand and chooses a card of it.` : `${them} discards a card.`);
  if (willowThinks(gs, seat)) return `<span class="center-phase-desc bot-thinking">${them} is thinking…</span>`;
  const top = gs.stack.at(-1);
  if (top) {
    if (striker !== null && myPriority) return line(FINAL_BLOW_LINE, ' id="final-blow-stack-line"');
    const card = esc(ownedCard(seat, top.playerId, top.cardDefId));
    if (!myPriority) return line(hasPassed(gs, seat.uid) ? `You passed. If ${them} passes too, the stack resolves.` : `${them} may answer ${card}.`);
    return line(hasPassed(gs, v.opp.uid) ? `${them} passed. If you pass too, the stack resolves.` : `Answer ${card}, or pass.`);
  }
  if (gs.phase === 'combat') return line(fightLine(v));
  if (!myTurn) {
    return line(myPriority ? 'You can cast a spell now, or pass.'
      : gs.phase === 'replenish' ? `${them}'s cards stand up again.`
      : gs.phase === 'draw' ? 'Each player draws a card.'
      : gs.phase === 'end' ? `${them}'s turn ends.` : `${them} plays cards.`);
  }
  if (!myPriority) return line(`${them} has priority.`);
  if (table.needsLandscape()) return line('You have no landscape in play: you lose the game when your turn ends.');
  if (forming.length > 0) {
    const names = forming.join(', ');
    const rituals = esc(table.can('ritualDraw') ? `Draw a card for both, or go on: ${names}.` : `These cards can form: ${names}.`);
    return line(rituals, ` title="${rituals}"`); // there may be more of them than fit
  }
  return line(gs.phase === 'replenish' ? 'Your cards stand up again.'
    : gs.phase === 'draw' ? 'Each player draws a card.'
    : gs.phase === 'end' ? 'Your turn ends.' : 'Play cards, summon beings.');
}

function fightLine({ gs, myTurn, them }: View): string {
  switch (gs.combatStep) {
    case 'attackers': return myTurn ? 'Click the beings that attack.' : `${them} picks the attackers.`;
    case 'blocks': return myTurn ? `${them} picks the blockers.` : 'Click your being, then the attacker it blocks.';
    case 'pre-damage': return 'Last answers before the damage.';
    default: return myTurn ? 'Your beings can attack now.' : `${them} goes into combat.`;
  }
}
