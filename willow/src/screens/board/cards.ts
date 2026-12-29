// The cards as the board shows them, as markup: the card's own picture, which prints its frame, its art and
// its power and toughness; over it its name, and as badges what the picture can't say (its price in the hand,
// the damage it has taken); how it stands there, its tooltip. What a click or a drag does with one is the
// screen's part (screens/GameScreen.ts).
import { CARD_DEFS } from '../../game/constants';
import { esc } from '../../ui/escape';
import { icon, type IconName, type IconSize } from '../../ui/icons';
import type { CardInstance, CardType, PlayerGameState } from '../../types';

const KIND: Readonly<Record<CardType, IconName>> = { being: 'being', landscape: 'landscape', ancient: 'ancient', spell: 'spell' };

/** The icon of a card's kind, in a line of text or where its picture is missing; null: no such card. */
export function kindOf(defId: string): IconName | null {
  const def = CARD_DEFS[defId];
  return def ? KIND[def.type] : null;
}

/** The same as markup. */
export function kindIcon(defId: string, size?: IconSize): string {
  const kind = kindOf(defId);
  return kind ? icon(kind, { size }) : '?';
}

/** Which of a row's cards lie on their side, in their order: board.css overlaps them when they don't all fit. */
export const fan = (cards: readonly boolean[]): string => {
  const lying = cards.filter(Boolean).length;
  return `--up:${cards.length - lying};--tap:${lying};--last:var(--${cards.at(-1) ? 'lying' : 'standing'})`;
};

/** The same for `n` cards that all stand. */
export const upright = (n: number): string => fan(Array<boolean>(n).fill(false));

/** Attacking taps a being, but never a flyer. It lies on its side from the moment it is picked. */
const attackTaps = (card: CardInstance): boolean => !CARD_DEFS[card.defId]?.isFlyer;

/** A card lies on its side when it is tapped, and an attacker that will be. */
export const lies = (card: CardInstance, attacking: boolean): boolean => card.exhausted || (attacking && attackTaps(card));

/** How a card stands on the screen. What is left out isn't so. */
export interface CardLook {
  /** The player can do something with it: the pointer over it is a hand. */
  readonly interactive?: boolean;
  readonly draggable?: boolean;
  readonly selected?: boolean;
  /** In the player's hand, where it costs this much now. */
  readonly handPrice?: number;

  readonly attacking?: boolean;
  readonly onStack?: boolean;
  /** In the other player's ritual zone, which has no place of its own on the board. */
  readonly inRitual?: boolean;
  /** Picked to block, and the attacker comes next. */
  readonly picksAttacker?: boolean;
  readonly blocking?: boolean;
  /** In the hand: the rules let the player play it now. */
  readonly canPlay?: boolean;
  /** It goes into the ritual zone next, towards a ritual that the player can form now. */
  readonly fits?: boolean;
  /** In the player's open yard: a button over the whole card. `badge`: what it can do now; none: it is dim, and says why when it is pressed. */
  readonly press?: { readonly label: string; readonly badge?: string };
  /** What the mouse can do with it (mouseHint). */
  readonly hint?: string;
}

/** One card. Empty for one that this version of the game doesn't know. */
export function cardHtml(card: CardInstance, look: CardLook = {}): string {
  const def = CARD_DEFS[card.defId];
  if (!def) return '';
  const inHand = look.handPrice !== undefined;
  const classes = [
    'card', `card-${def.type}`,
    card.exhausted && 'exhausted',
    (look.selected || look.picksAttacker) && 'selected',
    look.attacking && (attackTaps(card) ? 'attacker turned' : 'attacker'),
    look.blocking && 'blocker',
    look.onStack && 'on-stack',
    inHand && 'hand-card',
    look.canPlay && 'can-play',
    look.fits && 'fits-ritual',
    look.press && !look.press.badge && 'is-dim',
    !look.interactive && !look.draggable && 'is-idle',
    'tooltip-container',
  ].filter(Boolean).join(' ');

  const picture = def.imageUrl
    ? `<img src="${def.imageUrl}" alt="${def.name}" onerror="this.style.display='none'" />`
    : `<div class="card-image-placeholder">${kindIcon(card.defId, 32)}</div>`;

  // The power and the toughness are printed on the picture: their words are for a screen reader.
  const numbers = def.type === 'being'
    ? `<span class="card-power">${def.power}</span><span class="card-toughness">${def.toughness}</span>${
      card.counters > 0 ? `<span class="card-counters" title="Damage this turn">-${card.counters}</span>` : ''}${
      inHand ? `<span class="card-price" title="Landscapes to tap">${icon('landscape')}${look.handPrice}</span>` : ''}`
    : def.type === 'spell' && inHand ? `<span class="card-cost" title="Will-Power">${look.handPrice}WP</span>`
    : '';

  return `
      <div class="${classes}" data-id="${card.id}" data-def="${card.defId}" draggable="${look.draggable ? 'true' : 'false'}">
        <div class="card-dots">${'<span class="dot"></span>'.repeat(def.dots ?? 0)}</div>
        <div class="card-image">${picture}</div>
        <div class="card-name">${def.name}</div>
        ${numbers && `<div class="card-stats">${numbers}</div>`}
        ${look.onStack || look.inRitual ? `<div class="stack-badge-small">${look.onStack ? 'STACK' : 'RITUAL'}</div>` : ''}
        ${look.press?.badge ? `<div class="yard-badge">${look.press.badge}</div>` : ''}
        ${look.press ? `<button type="button" class="yard-press" data-yard-card="${card.id}" aria-label="${look.press.label}"></button>` : ''}
        ${look.picksAttacker ? `<div class="block-select-indicator">${icon('block')}→</div>` : ''}
        <div class="tooltip">${def.name}<br><span class="text-dim">${def.description}</span>${look.hint ?? ''}</div>
      </div>
    `;
}

/**
 * What the mouse can do with a card of the player `ps` beyond a click, for its tooltip on the wide
 * board. (The small board says it in small print beside the cards, a finger has the action sheet.) `takes`: the card
 * that a click on a Cancel casts it at, where there are others on the stack too.
 */
export function mouseHint(card: CardInstance, ps: PlayerGameState, takes?: string): string {
  const isIn = (zone: readonly CardInstance[]) => zone.some(c => c.id === card.id);
  const how = ps.ancient?.id === card.id ? 'Click, then Use Ancient: use it.'
    : isIn(ps.hand) ? (takes !== undefined && card.defId === 'cancel' ? `Click it: it takes ${esc(takes)}. For another card, drag it there.` : 'Click it, or drag it onto the board, to play it.')
    : isIn(ps.ritualZone) ? 'Right click, then Return: take it back.'
    : isIn(ps.battlefield) && CARD_DEFS[card.defId]?.type === 'landscape' ? 'Right click, then Sacrifice: +1 WP.'
    : '';
  return how && `<span class="tooltip-how">${how}</span>`;
}
