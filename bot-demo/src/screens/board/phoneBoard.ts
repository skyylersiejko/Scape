// The board of a phone or a small window (style.css): each side's zones one under the other, the hand at
// the foot. What a side has no room for on a low screen scrolls.
import type { GamePhase } from '../../types';
import { finalBlowStriker } from '../../game/pending';
import { standingLandscapes } from '../../game/rules';
import { icon } from '../../ui/icons';
import { discardThreeButton, ground, stopButton, willowThinks, wpLook, type View } from './view';
import { PHASES, logHtml, phaseOf } from './words';

/** How much of the log's end its bar holds. */
const LOG_LINES = 6;

/** What happens in a phase, beside its name in the middle. */
const WHAT: Readonly<Record<GamePhase, string>> = {
  replenish: 'untapping & refresh', draw: 'each player draws a card', play1: 'play cards · summon beings',
  combat: 'combat', play2: 'play cards · summon beings', end: 'wrapping up',
};

export function phoneBoard(v: View): string {
  const { gs, table, ps, opp, myTurn, myPriority, them, face, lands, forming, cards } = v;
  const combat = gs.phase === 'combat';
  /** What the mouse can do here, in the player's own play phases. (A finger has the card's sheet.) */
  const tip = (text: string): string => (myTurn && (gs.phase === 'play1' || gs.phase === 'play2') ? `<span class="mouse-tip">(${text})</span>` : '');
  return `
      ${infoBar(v)}
      <div class="game-area">
        ${ground(gs.phase)}
        <div class="opponent-area ${myPriority ? '' : 'priority-active'}">
          ${myPriority ? '' : `<div class="priority-field-label priority-field-bot">${icon('bolt')} ${them} has priority</div>`}
          <div class="opp-hand-row opp-hand-center">
            <div class="opp-wp-circle"><span class="wp-value ${wpLook(opp.willPower)}">${opp.willPower}</span></div>
            <span class="zone-label">${face} HAND (${opp.hand.length})</span>
            <div class="opp-hand-cards">${v.theirHand}</div>
          </div>
          <div class="area-row">
            <div class="ancient-col">
              ${cards.oppAncient}
              <div class="zone-label">ANCIENT</div>
            </div>
            <div class="opp-zones-col">
              <div class="landscape-col">
                <div class="zone-label">${icon('landscape', { label: 'Landscapes' })} (${v.oppLandscapes.length})</div>
                <div class="landscape-zone opp-landscape-zone" id="opp-landscapes">${cards.oppLandscapes}</div>
              </div>
              <div class="opp-being-col">
                <div class="zone-label">${face} BEINGS</div>
                <div class="battlefield-zone opp-being-zone ${v.picksAttacker ? 'block-targets-active' : ''}" id="opp-being-zone">${cards.oppBeings}</div>
              </div>
            </div>
            <div class="yard-col">
              <button class="yard-btn" id="btn-opp-yard">${icon('yard', { label: 'Yard' })} ${opp.yard.length}</button>
              <div class="small-print">YARD</div>
            </div>
          </div>
        </div>

        <div class="center-phase-banner">
          <span class="center-phase-text">${phaseOf(gs.phase).name.toUpperCase()}${combat ? ` · ${gs.combatStep.toUpperCase()}` : ''}</span>
          <span class="center-turn-label ${myTurn ? 'turn-yours' : 'turn-bot'}">${whoseTurn(v)}</span>
          <span class="center-phase-desc">${combat ? `Combat · ${gs.combatStep}`
            : table.needsLandscape() ? 'no landscape in play: you lose when your turn ends' : WHAT[gs.phase]}</span>
        </div>

        <div class="player-area ${myPriority ? 'priority-active' : ''}">
          ${myPriority ? `<div class="priority-field-label priority-field-player">${icon('bolt')} YOUR PRIORITY</div>` : ''}
          <div class="player-main-row">
            <div class="ancient-col">
              ${cards.myAncient}
              <div class="zone-label">ANCIENT</div>
              ${myPriority && ps.ancient ? '<span class="mouse-tip">(dbl-click: use it)</span>' : ''}
              ${ps.ancient ? '' : '<div class="small-print">SACRIFICED</div>'}
            </div>
            <div class="player-zones-col">
              ${v.attackZone ? `
              <div class="zone-label is-attack">${icon('attack')} ATTACK ZONE</div>
              <div class="attack-zone" id="attack-zone" data-drop="attack">${cards.attackers}</div>` : ''}
              ${v.blocking ? `<div class="zone-label is-blocks">${icon('block')} Click your being → click attacker to block (multiple beings can block the same attacker)</div>` : ''}
              <div class="zone-label">${icon('being')} BEINGS ${tip(`drag from hand · ${icon('landscape', { label: 'landscapes' })}${standingLandscapes(ps).length} free`)}</div>
              <div class="battlefield-zone my-being-zone" id="my-being-zone" data-drop="being">${cards.myBeings}</div>
              <div class="zone-label">${icon('landscape')} LANDSCAPES (${v.myLandscapes.length}) · ${lands.played}/${lands.most} ${tip('drag from hand · right-click → Sacrifice')}</div>
              <div class="landscape-zone my-landscape-zone" id="my-landscapes" data-drop="landscape">${cards.myLandscapes}</div>
            </div>
            <div class="player-side-col">
              <div class="ritual-col">
                <div class="zone-label ritual-zone-label">${icon('ritual')} RITUAL</div>
                ${forming.length > 0 ? `<div class="ritual-hint-active">${forming.map(name => `${icon('ritual')} ${name}`).join('<br>')}</div>` : ''}
                <div class="ritual-zone ${forming.length > 0 ? 'ritual-zone-forming' : ''}" id="ritual-zone" data-drop="ritual">${
                  cards.ritual || `<div class="ritual-hint">Drag ${icon('landscape', { label: 'landscapes' })}/${icon('being', { label: 'beings' })}/${icon('spell', { label: 'spells' })}<br>to form rituals</div>`}</div>
                <div class="small-print ritual-count">${ps.ritualZone.length}/${forming.length > 0 ? '?' : '2'}</div>
              </div>
              <div class="yard-col">
                <button class="yard-btn" id="btn-my-yard">${icon('yard', { label: 'Yard' })} ${ps.yard.length}</button>
                <div class="small-print">YARD</div>
                <div class="small-print">EXL: ${ps.exile.length}</div>
              </div>
            </div>
          </div>
          ${v.actionBar}
        </div>
      </div>

      <div class="hand-area" id="hand-area">
        <div class="deck-widget">
          <img class="deck-widget-img" src="${table.cardBacks.mine}" alt="Deck" />
          <span class="deck-widget-count">${ps.deck.length}</span>
        </div>
        <div class="hand-label">HAND (${v.hand.length}) — drag to reorder · drag to zone to play · SPACE = pass priority</div>
        ${discardThreeButton(table)}
        <div class="hand-cards" id="hand-cards">${cards.hand}</div>
      </div>
      <div class="log-bar">
        <div class="game-log" id="game-log">${logHtml(gs, v.seat, LOG_LINES)}</div>
      </div>
      <div class="my-wp-circle"><span class="wp-value ${wpLook(ps.willPower)}">${ps.willPower}</span></div>
      ${willowThinks(gs, v.seat) ? `<div class="bot-thinking">${face} ${them} is thinking…</div>` : ''}`;
}

const whoseTurn = ({ myTurn, face, them }: View): string => (myTurn ? `${icon('attack')} YOUR TURN` : `${face} ${them}'s turn`);

/** The bar at the top: both players' numbers, and between them the phase, whose turn and priority it is, and the clock. */
function infoBar(v: View): string {
  const { gs, seat, table, ps, opp, myTurn, myPriority, them } = v;
  const striker = finalBlowStriker(gs);
  const counts = (side: typeof ps): string => `<span class="side-counts">H:${side.hand.length} D:${side.deck.length}</span>`;
  return `
      <div class="game-info-bar">
        <div class="player-stats">
          <span class="wp-label-opp">${them}</span>
          ${counts(opp)}
        </div>
        <div class="phase-col">
          <div class="phase-indicator">
            ${PHASES.map(({ id, name }) => `<span class="phase-step ${gs.phase === id ? 'active' : ''}">${name.slice(0, 4).toUpperCase()}</span>`).join('')}
            <span class="combat-step">${gs.phase === 'combat' ? ` [${gs.combatStep.toUpperCase()}]` : ''}</span>
          </div>
          <div class="turn-info">
            <span class="turn-banner ${myTurn ? 'is-mine' : 'is-theirs'}">${whoseTurn(v)}</span>
            ${myPriority ? `<span class="priority-mine">${icon('bolt')} YOUR PRIORITY</span>` : `<span class="priority-bot">${icon('bolt')} ${them}'s priority</span>`}
            ${striker !== null && striker !== seat.uid && !table.over ? `<span id="final-blow-info" class="final-blow-info">${them} is at 0 WP: final blow?</span>` : ''}
            ${v.clock}
            ${stopButton(table, `${icon('pause')} Set stop`)}
          </div>
        </div>
        <div class="player-stats">
          ${counts(ps)}
          <span class="wp-label-player">YOU</span>
          <button id="btn-settings" class="btn-settings" title="Settings">${icon('gear', { label: 'Settings' })}</button>
        </div>
      </div>`;
}
