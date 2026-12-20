// The board of a window with room for it (styles/board.css): every card in view at once, and each thing
// said once. At the top the other player, the phases and the clock; a row for each side; between them the
// line that says what goes on and what the player can do now, with the buttons for it; at the foot the
// hand, between the deck and the log.
import { finalBlowStriker, owedChoice } from '../../game/pending';
import { isBeing } from '../../game/rules';
import { esc } from '../../ui/escape';
import type { CardInstance, PlayerGameState } from '../../types';
import { fan, lies, stacked, upright } from './cards';
import { discardThreeButton, ground, stopButton, willowThinks, wpLook, type View } from './view';
import { FINAL_BLOW_LINE, PHASES, hasPassed, logHtml, ownedCard, phaseOf } from './words';

/** How much of the log is there: its last lines are in view, the ones before them scroll. */
const LOG_LINES = 30;

export function wideBoard(v: View): string {
  const { gs, seat, table, ps, opp, myTurn, myPriority, them, lands, forming, cards, myAttackers } = v;
  const tapped = (zone: readonly CardInstance[]): string => fan(zone.map(c => c.exhausted));
  /** A side's beings, those that are still on the stack at the end of the row. An attacker of the player's lies in the attack zone, and its place in the row stands. */
  const beings = (side: PlayerGameState, row: readonly CardInstance[]): string =>
    fan([...row.map(c => !myAttackers.includes(c) && lies(c, v.attacking(c))), ...side.limbo.filter(isBeing).map(() => false)]);
  const yard = (side: PlayerGameState, id: string): string => `
            <div class="yard-col">
              <div class="zone-label">Yard</div>
              <button class="yard-btn" id="${id}">🪦 ${side.yard.length}</button>
              ${side === ps && ps.exile.length > 0 ? `<div class="exile-count">Exiled: ${ps.exile.length}</div>` : ''}
            </div>`;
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
          ${stopButton(table, '⏸ Stop')}
          <button id="btn-settings" class="btn-settings" title="Settings">⚙</button>
        </div>
      </div>

      <div class="game-area">
        ${ground(gs.phase)}
        <div class="opponent-area ${myPriority ? '' : 'priority-active'}">
          <div class="area-row">
            <div class="ancient-col">
              <div class="zone-label">Ancient</div>
              ${cards.oppAncient}
            </div>
            <div class="landscape-col">
              <div class="zone-label">Landscapes: ${v.oppLandscapes.length}</div>
              <div class="landscape-zone opp-landscape-zone fan" id="opp-landscapes" style="${tapped(v.oppLandscapes)}">${cards.oppLandscapes}</div>
            </div>
            <div class="opp-being-col">
              <div class="zone-label">Beings</div>
              <div class="battlefield-zone opp-being-zone fan ${v.picksAttacker ? 'block-targets-active' : ''}" id="opp-being-zone" style="${beings(opp, v.oppBeings)}">${cards.oppBeings}</div>
            </div>
            ${yard(opp, 'btn-opp-yard')}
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
          <div class="player-main-row">
            <div class="ancient-col">
              <div class="zone-label">Ancient</div>
              ${cards.myAncient}
            </div>
            <div class="landscape-col">
              <div class="zone-label">Landscapes: ${v.myLandscapes.length}${myTurn ? ` (${lands.played} of ${lands.most}<span class="if-room"> played</span>)` : ''}</div>
              <div class="landscape-zone my-landscape-zone fan" id="my-landscapes" data-drop="landscape" style="${tapped(v.myLandscapes)}">${cards.myLandscapes}</div>
            </div>
            <div class="my-being-col">
              <div class="zone-label">Beings</div>
              <div class="battlefield-zone my-being-zone fan" id="my-being-zone" data-drop="being" style="${beings(ps, v.myBeings)}">${cards.myBeings}</div>
            </div>
            <div class="player-side-col">
              <div class="ritual-col">
                <div class="zone-label">Ritual</div>
                <div class="ritual-zone ${forming.length > 0 ? 'ritual-zone-forming' : ''}" id="ritual-zone" data-drop="ritual" style="${stacked(ps.ritualZone.length)}">${
                  cards.ritual || '<div class="ritual-hint">Drag 🌿 🐉 ✨ here to form a ritual</div>'}</div>
              </div>
              ${yard(ps, 'btn-my-yard')}
            </div>
          </div>
        </div>
      </div>

      <div class="hand-area" id="hand-area">
        <div class="deck-widget">
          <div class="deck-pile" title="Your deck">
            <img class="deck-widget-img" src="${table.cardBacks.mine}" alt="Deck" />
            <span class="deck-widget-count">${ps.deck.length}</span>
          </div>
          <div class="my-wp">
            <div class="my-wp-circle" title="Your WP"><span class="wp-value ${wpLook(ps.willPower)}">${ps.willPower}</span></div>
            ${discardThreeButton(table)}
          </div>
        </div>
        <div class="hand-cards fan" id="hand-cards" style="${upright(v.hand.length)}">${cards.hand}</div>
        <div class="log-bar">
          <div class="game-log" id="game-log">${logHtml(gs, seat, LOG_LINES)}</div>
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
