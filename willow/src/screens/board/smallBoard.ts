// The board of a tablet held upright and of a window as wide (style.css): each side's zones one under the other, its
// piles (the deck and the yard) at the end; under them the player's WP with the buttons, and the hand at the foot. What
// the sides have no room for scrolls. Between them the wide board's line says what goes on; not while cards are on the
// stack, whose own box says it. A phone has a board of its own (phoneBoard.ts).
import { standingLandscapes } from '../../game/rules';
import { icon } from '../../ui/icons';
import { ritualPopup } from './popups';
import { discardThreeButton, ground, piles, stopButton, wpLook, type View } from './view';
import { whatNow } from './wideBoard';
import { PHASES, STEPS, logHtml, stepName } from './words';

/** How much of the log's end its bar holds. */
const LOG_LINES = 6;

export function smallBoard(v: View): string {
  const { gs, table, ps, opp, myTurn, myPriority, them, face, lands, forming, cards } = v;
  /** What the mouse can do here, in the player's own play phases. (A finger has the card's sheet.) */
  const tip = (text: string): string => (myTurn && (gs.phase === 'play1' || gs.phase === 'play2') ? `<span class="mouse-tip">(${text})</span>` : '');
  const theirPiles = piles(v, 'theirs');
  const myPiles = piles(v, 'mine');
  return `
      ${infoBar(v)}
      <div class="game-area" data-drop="table">
        ${ground(gs.phase)}
        <div class="opponent-area ${myPriority ? '' : 'priority-active'}">
          ${myPriority ? '' : `<div class="priority-field-label priority-field-theirs">${icon('bolt')} ${them} has priority</div>`}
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
            <div class="piles">${theirPiles.deck}${theirPiles.yard}</div>
          </div>
        </div>

        <div class="center-phase-banner">
          <span class="center-phase-text">${stepName(gs).toUpperCase()}</span>
          <span class="center-turn-label ${myTurn ? 'turn-yours' : 'turn-theirs'}">${whoseTurn(v)}</span>
          ${gs.stack.length > 0 ? '' : whatNow(v)}
          ${v.rope}
        </div>

        <div class="player-area ${myPriority ? 'priority-active' : ''}">
          ${myPriority ? `<div class="priority-field-label priority-field-player">${icon('bolt')} YOUR PRIORITY</div>` : ''}
          <div class="player-main-row">
            <div class="ancient-col">
              ${cards.myAncient}
              <div class="zone-label">ANCIENT</div>
              ${myPriority && ps.ancient ? '<span class="mouse-tip">(click: use it)</span>' : ''}
              ${ps.ancient ? '' : '<div class="small-print">SACRIFICED</div>'}
            </div>
            <div class="player-zones-col">
              ${v.attackZone ? `
              <div class="zone-label is-attack">${icon('attack')} ATTACK ZONE</div>
              <div class="attack-zone" id="attack-zone" data-drop="attack">${cards.attackers}</div>` : ''}
              <div class="zone-label">${icon('being')} BEINGS ${tip(`drag from hand · ${icon('landscape', { label: 'landscapes' })}${standingLandscapes(ps).length} free`)}</div>
              <div class="battlefield-zone my-being-zone" id="my-being-zone" data-drop="being">${cards.myBeings}</div>
              <div class="zone-label">${icon('landscape')} LANDSCAPES (${v.myLandscapes.length}) · ${lands.played}/${lands.most} ${tip('drag from hand · right-click → Sacrifice')}</div>
              <div class="landscape-zone my-landscape-zone" id="my-landscapes" data-drop="landscape">${cards.myLandscapes}</div>
            </div>
            <div class="player-side-col">
              <div class="ritual-col">
                <div class="zone-label ritual-zone-label">${icon('ritual')} RITUAL</div>
                ${forming.length > 0 ? `<div class="ritual-hint-active">${forming.map(({ name }) => `${icon('ritual')} ${name}`).join('<br>')}</div>` : ''}
                ${v.ritualHead}
                <div class="ritual-zone ${forming.length > 0 ? 'ritual-zone-forming' : ''}" id="ritual-zone" data-drop="ritual">${
                  cards.ritual || `<div class="ritual-hint">Drag ${icon('landscape', { label: 'landscapes' })}/${icon('being', { label: 'beings' })}/${icon('spell', { label: 'spells' })}<br>to form rituals</div>`}</div>
                <div class="small-print ritual-count">${ps.ritualZone.length} card${ps.ritualZone.length === 1 ? '' : 's'}</div>
              </div>
              <div class="piles">${myPiles.yard}${myPiles.deck}</div>
            </div>
          </div>
        </div>
      </div>

      <div class="foot-row">
        <div class="my-wp-circle" title="Your WP"><span class="wp-value ${wpLook(ps.willPower)}">${ps.willPower}</span></div>
        ${v.actionBar}
        ${table.over ? '' : ritualPopup(gs, v.seat)}
      </div>
      <div class="hand-area" id="hand-area">
        <div class="hand-label">HAND (${v.hand.length}) — drag to reorder · drag to zone to play · SPACE = pass priority</div>
        ${discardThreeButton(table)}
        <div class="hand-cards" id="hand-cards">${cards.hand}</div>
      </div>
      <div class="log-bar">
        <div class="game-log" id="game-log">${logHtml(gs, v.seat, LOG_LINES)}</div>
      </div>`;
}

const whoseTurn = ({ myTurn, face, them }: View): string => (myTurn ? `${icon('attack')} YOUR TURN` : `${face} ${them}'s turn`);

/**
 * The bar at the top, in two rows that keep their height whatever their words say, so that nothing under it moves: both
 * players' numbers, with the rule book (ui/RulesTab.ts) and the settings at the end; the phases and the clock. Whose
 * turn it is, and who has priority, stands between the sides and on them.
 */
function infoBar({ gs, table, ps, opp, them, clock, gameClock }: View): string {
  const counts = (side: typeof ps): string => `<span class="side-counts">H:${side.hand.length} D:${side.deck.length}</span>`;
  return `
      <div class="game-info-bar">
        <div class="player-stats">
          <span class="wp-label-opp">${them}</span>
          ${counts(opp)}
          ${gameClock.theirs}
        </div>
        <div class="player-stats">
          ${gameClock.mine}
          ${counts(ps)}
          <span class="wp-label-player">YOU</span>
          <button id="btn-rules" class="btn-settings" title="Rules" aria-controls="rules-panel">${icon('book', { label: 'Rules' })}</button>
          <button id="btn-settings" class="btn-settings" title="Settings">${icon('gear', { label: 'Settings' })}</button>
        </div>
        <div class="phase-row">
          <div class="phase-indicator">
            ${PHASES.map(({ id, name }) => `<span class="phase-step ${gs.phase === id ? 'active' : ''}">${name.slice(0, 4).toUpperCase()}</span>`).join('')}
            <span class="combat-step">${gs.phase === 'combat' ? ` [${STEPS[gs.combatStep].toUpperCase()}]` : ''}</span>
          </div>
          ${clock}
          ${stopButton(table, `${icon('pause')} Set stop`)}
        </div>
      </div>`;
}
