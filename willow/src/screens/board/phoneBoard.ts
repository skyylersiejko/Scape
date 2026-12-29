// The board of a phone, laid out as MTG Arena's phone app has its own (styles/phone.css). The same pieces for both
// ways to hold it, and the styles put them in their places: sideways the two sides face each other and the buttons have
// a column at the right; upright everything stands one under the other. At the top the other player: their WP, name and
// hand. Each side has its beings and, small, its Ancient, landscapes, deck and yard. Between the sides one slim line:
// the phase or the step of the fight, whose turn it is, whose priority or whose clock runs, and what to do; each said
// once. One big button for the next step that the game waits for, the second choice in a place of its own beside it, and
// the rare ones behind a round button. At the foot the player's hand: sideways it lies there whole and a tap plays a
// card of it; upright it is tucked in, and a tap brings it up (GameScreen.raiseHand).
import { isBeing } from '../../game/rules';
import { byFinger } from '../../ui/dom';
import { icon } from '../../ui/icons';
import type { CardInstance, PlayerGameState } from '../../types';
import { fan, lies, upright } from './cards';
import { keepButton, stackPopup } from './popups';
import { discardThreeButton, ground, groundUrl, piles, stopButton, wpLook, type View } from './view';
import { PLAY_CARDS, whatNow } from './wideBoard';
import { logHtml, stepName } from './words';

/** How much of the log's end is there. */
const LOG_LINES = 6;
/** How many of the hand's cards stand side by side when a phone held upright shows it. */
const HAND_ROW = 4;
/** The most beings that stand in one row where a side is high enough for more, and in two (phone.css, .in-rows). */
const ONE_ROW = 5;
const TWO_ROWS = 14;

export function phoneBoard(v: View): string {
  const { gs, seat, table, ps, opp, myTurn, myPriority, them, forming, cards } = v;
  const theirPiles = piles(v, 'theirs');
  const myPiles = piles(v, 'mine');
  /** A side's beings, those that are still on the stack at the end of the row. */
  const beings = (id: string, look: string, side: PlayerGameState, row: readonly CardInstance[], zone: string): string => {
    const standing = [...row.map(c => lies(c, v.attacking(c))), ...side.limbo.filter(isBeing).map(() => false)];
    const rows = standing.length <= ONE_ROW ? 1 : standing.length <= TWO_ROWS ? 2 : 3;
    return `
          <div class="front-row">
            <div class="battlefield-zone ${look} fan ${rows > 1 ? 'in-rows' : ''}" id="${id}"${id === 'my-being-zone' ? ' data-drop="being"' : ''} style="${fan(standing)};--rows:${rows};--cols:${Math.ceil(standing.length / rows)}">${zone}</div>
          </div>`;
  };
  return `
      <div class="game-info-bar">
        <div class="opp-wp-circle" title="${them}'s WP"><span class="wp-value ${wpLook(opp.willPower)}">${opp.willPower}</span></div>
        <div class="opp-hand-row">
          <span class="opp-words"><span class="wp-label-opp">${them}</span>${v.gameClock.theirs}</span>
          <div class="opp-hand-cards fan" style="${upright(opp.hand.length)}">${v.theirHand}</div>
          <span class="hand-count">${icon('hand', { label: 'Cards in hand' })}${opp.hand.length}</span>
        </div>
        <button id="btn-rules" class="btn-settings" title="Rules" aria-controls="rules-panel">${icon('book', { label: 'Rules' })}</button>
        <button id="btn-settings" class="btn-settings" title="Settings">${icon('gear', { label: 'Settings' })}</button>
      </div>

      <div class="game-area" data-drop="table">
        ${ground(gs.phase)}
        <div class="opponent-area ${myPriority ? '' : 'priority-active'}"${v.attackZone ? ' data-drop="attack"' : ''}>
          <div class="back-row">
            <div class="ancient-col">${cards.oppAncient}</div>
            ${landscapes('opp-landscapes', 'opp-landscape-zone', v.oppLandscapes, cards.oppLandscapes)}
            <div class="piles">${theirPiles.deck}${theirPiles.yard}</div>
          </div>
          ${beings('opp-being-zone', `opp-being-zone ${v.picksAttacker ? 'block-targets-active' : ''}`, opp, v.oppBeings, cards.oppBeings)}
        </div>

        <div class="center-phase-banner" style="background-image:url('${groundUrl(gs.phase)}')">
          <span class="center-phase-text">${gs.phase === 'combat' ? icon('attack') : ''}${stepName(gs).toUpperCase()}</span>
          <span class="center-turn-label ${myTurn ? 'turn-yours' : 'turn-theirs'}">${myTurn ? 'Your turn' : `${v.face} ${them}'s turn`}</span>
          ${myPriority ? `<span class="priority-mine">${icon('bolt')} Your priority</span>` : `<span class="priority-theirs">${icon('bolt')} ${them}'s priority</span>`}
          ${v.clock}
          ${line(v)}
          ${v.rope}
        </div>

        <div class="player-area ${myPriority ? 'priority-active' : ''}">
          ${beings('my-being-zone', 'my-being-zone', ps, v.myBeings, cards.myBeings)}
          <div class="back-row">
            <div class="ancient-col">${cards.myAncient}</div>
            ${landscapes('my-landscapes', 'my-landscape-zone', v.myLandscapes, cards.myLandscapes)}
            <div class="piles">${myPiles.yard}${myPiles.deck}</div>
          </div>
          <div class="ritual-col">
            ${table.sideways ? '' : v.ritualHead}
            <div class="ritual-zone ${forming.length > 0 ? 'ritual-zone-forming' : ''} ${v.ritualLit ? 'ritual-lit' : ''}" id="ritual-zone" data-drop="ritual">${
              cards.ritual || icon('ritual', { label: 'Your ritual zone' })}</div>
          </div>
        </div>

        <div class="side-col">
          ${table.over ? '' : `${stackPopup(gs, seat, table.early?.name, table.lastUse, true)}${nextSteps(v)}`}
        </div>
      </div>

      <div class="hand-area" id="hand-area" style="--rows:${Math.max(1, Math.ceil(v.hand.length / HAND_ROW))}">
        <div class="hand-cards fan" id="hand-cards" style="${upright(v.hand.length)}">${cards.hand}</div>
      </div>
      <div class="my-wp-circle" title="Your WP"><span class="wp-value ${wpLook(ps.willPower)}">${ps.willPower}</span></div>
      ${v.gameClock.mine}
      <div class="log-bar">
        <div class="game-log" id="game-log">${logHtml(gs, seat, LOG_LINES)}</div>
      </div>`;
}

/** A side's landscapes, which overlap in their little room: so how many of them still stand, and how many there are, is said too. */
function landscapes(id: string, look: string, row: readonly CardInstance[], zone: string): string {
  const free = row.filter(c => !c.exhausted).length;
  return `
            <div class="lands">
              <div class="landscape-zone ${look} fan" id="${id}"${id === 'my-landscapes' ? ' data-drop="landscape"' : ''} style="${fan(row.map(c => c.exhausted))}">${zone}</div>
              <span class="lands-count" title="${free} of ${row.length} landscapes stand">${icon('landscape', { label: 'Landscapes that stand' })}${free}/${row.length}</span>
            </div>`;
}

/**
 * What to do now, in the wide board's words, and in the player's own play phases how many landscapes they have played.
 * Not while cards are on the stack, whose own box says it.
 */
function line(v: View): string {
  const { gs, table, ps, myTurn, lands, forming } = v;
  if (gs.stack.length > 0) return '';
  const howToPlay = 'Tap a card to play, hold to read.'; // only a finger has to be told
  const playing = myTurn && (gs.phase === 'play1' || gs.phase === 'play2') && !table.over;
  // A tap on a being that blocks takes its block back (GameScreen.clickMyBeing).
  const back = v.blocking && table.selected === null && Object.keys(ps.blockers).length > 0;
  const words = back ? '<span class="center-phase-desc">Block more, or tap a blocker to take it back.</span>'
    : whatNow(v).replace(/\bClick\b/g, 'Tap').replace(PLAY_CARDS, table.sideways && v.canPlay && byFinger() ? howToPlay : PLAY_CARDS);
  return `<div class="what-now">
            ${words}
            ${playing && forming.length === 0 ? `<span class="lands-played">Landscapes: ${lands.played} of ${lands.most} played</span>` : ''}
            ${v.canPlay && !table.sideways ? `<span class="center-phase-desc hand-tip">${howToPlay}</span>` : ''}
          </div>`;
}

/**
 * What sideways stands over the buttons, where the column has room for it: the rituals, and once cards lie in the ritual
 * zone what they make up, and Undo. Upright the rituals are behind the round button. So is all of it sideways while a card
 * on the stack needs the room.
 */
function quickSteps({ gs, table, steps, ritualHead }: View): string {
  if (!table.sideways || gs.stack.length > 0) return '';
  return ritualHead || steps.rare;
}

/** The buttons: the next step that the game waits for, the second choice, and the round one with the rare ones in its list. */
function nextSteps(v: View): string {
  const { gs, table, steps, ritualButtons } = v;
  const { moreOpen } = table;
  const quick = quickSteps(v);
  const rare = quick !== '' && quick === steps.rare ? '' : (table.sideways && gs.stack.length > 0 ? ritualButtons : '') + steps.rare;
  return `
          <div class="next-steps">${quick && `
            <div class="quick-steps">${quick}</div>`}
            <div class="more ${moreOpen ? 'is-open' : ''}">
              <button id="btn-more" class="${rare.includes('pulse-anim') ? 'pulse-anim' : ''}" aria-expanded="${moreOpen}" aria-controls="more-list">${icon('more', { label: 'More to do' })}</button>
              <div class="more-list" id="more-list">${steps.pass}${rare}${discardThreeButton(table)}${stopButton(table, `${icon('pause')} Set stop`)}<button id="btn-open-log">${icon('book')} The log</button></div>
            </div>
            <div class="action-bar"><div class="second-step">${steps.second}</div><div class="next-step">${steps.next || (table.early ? keepButton() : '')}</div></div>
          </div>`;
}
