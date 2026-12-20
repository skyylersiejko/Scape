// The dialogs laid over the board: what a card is aimed at, what pays for it, the rituals of the menu,
// and a card the player owes. The game's screen opens them. Each asks the rules what can be chosen
// (game/legal.ts) and ends in one move. One more says where a bug can be reported.
//
// A picker is a list of buttons: a press makes the move. A form has lists and boxes and a button that
// always works: what the rules would refuse is said in the form, which stays as it was filled in.
//
// Drawing the board takes an open dialog away with everything else on it. One that has to be answered
// opens again (reopen), and so does the one about a bug. Names and card texts are text nodes, never
// markup (ui/dom.ts).
import type { CardInstance, GameState, PlayerGameState } from '../../types';
import type { ActionOf, ActionType, CardId, GameAction, Target, Uid } from '../../game/actions/types';
import { CARD_DEFS } from '../../game/constants';
import { getOpponentState, getPlayerState } from '../../game/engine';
import { legalOf, whyIllegal, type LegalCtx } from '../../game/legal';
import { damageOf, powerOf, studyDamage, studyWorth } from '../../game/rules';
import { el, type Child } from '../../ui/dom';
import { refusalText } from '../../ui/refusals';
import { emojiOf } from './cards';
import '../../styles/dialogs.css';

/** The game's screen, as its dialogs need it. */
export interface DialogHost {
  /** What the dialogs are laid over. */
  readonly root: HTMLElement;
  /** Whose screen it is. */
  readonly uid: Uid;
  /** What the other player is called. Plain text. */
  readonly opponent: string;
  /** The game as it is now, not as it was when a dialog opened. */
  state(): GameState;
  rules(): LegalCtx;
  /** The cards on the stack that a Cancel can take, the top one first. */
  onTheStack(): readonly Aim[];
  /** Makes the move. The rules allowed it a moment ago; one that they refuse by now is told as too late. */
  move(action: GameAction): void;
  /** What the player asked for is not possible any more: the game has moved on. */
  late(): void;
  /** A picker was left without a choice. */
  left(): void;
}

/** Something a card can be aimed at, and what it is called. Plain text. */
export interface Aim {
  readonly target: Target;
  readonly label: string;
}

type Tone = 'green' | 'red' | 'gold' | 'cyan' | 'purple';

interface DialogParts {
  readonly id: string;
  readonly title: string;
  readonly tone: Tone;
  /** What it is about, under the title. */
  readonly text: string;
  /** Scrolls when the screen is low; what stands under it stays in sight. */
  readonly body: Child;
  readonly hint?: Child;
  readonly foot?: Child;
  /** What Escape does. Without it the dialog has to be answered. */
  readonly escape?: () => void;
}

/** One button of a picker. */
interface Choice {
  readonly label: Child;
  readonly pick: () => void;
  readonly id?: string;
  readonly class?: string;
  /** What it stands for, as `data-target` or `data-id`. */
  readonly data?: { readonly target: Target } | { readonly id: CardId };
  readonly disabled?: boolean;
}

interface Picker extends Pick<DialogParts, 'id' | 'title' | 'tone' | 'text'> {
  readonly choices: readonly Choice[];
  /** The way out. Without it a choice has to be made. */
  readonly cancel?: { readonly id: string; readonly label?: string };
}

interface Form extends Pick<DialogParts, 'title' | 'tone' | 'text'> {
  /** The ids: `#<name>-overlay`, `#btn-<name>-confirm`, `#btn-<name>-cancel`. */
  readonly name: string;
  readonly fields: Child;
  /** The button's word: what it does. */
  readonly confirm: string;
  /** How far the player is: said over the buttons, and again after every change. */
  readonly progress?: () => string;
  /** The move as the fields are now, or what is still missing, as a sentence. */
  readonly read: () => GameAction | string;
}

/** A form that is paid with ticked cards: what they are worth together has to be what is asked for. */
interface Paid extends Omit<Form, 'progress' | 'read'> {
  /** The cards to tick (boxes). */
  readonly price: HTMLElement;
  /** What is bought with them, when there is a choice: the price depends on it. */
  readonly which?: HTMLSelectElement;
  /** The cards that can be part of the price now. Default: all. */
  readonly fits?: () => ReadonlySet<CardId>;
  readonly need: () => number;
  readonly worth: (c: CardInstance) => number;
  /** An amount in words: "2 power". */
  readonly unit: (n: number) => string;
  /** What it costs besides the cards, as a sentence. */
  readonly besides?: () => string;
  readonly action: (ids: CardId[]) => GameAction;
}

/** Where a bug can be reported: the game's issues page, and the address on the website. */
const BUG_LINKS = [
  ['https://github.com/skyylersiejko/Scape/issues', 'On the game\'s issues page (you need an account at GitHub)'],
  ['mailto:scapedcg@gmail.com?subject=A%20bug%20in%20Scape', 'By e-mail to scapedcg@gmail.com'],
] as const;

const isBeing = (c: CardInstance): boolean => CARD_DEFS[c.defId]?.type === 'being';
const isLandscape = (c: CardInstance): boolean => CARD_DEFS[c.defId]?.type === 'landscape';
const costOf = (c: CardInstance): number => CARD_DEFS[c.defId]?.cost ?? 0;

/** A card and its numbers: "Merfolk (2/2)", "Ignite (1WP)", "Landscape". */
function nameOf(c: CardInstance): string {
  const def = CARD_DEFS[c.defId];
  if (!def) return c.defId;
  if (def.type === 'being') return `${def.name} (${def.power}/${def.toughness})`;
  return def.type === 'spell' ? `${def.name} (${def.cost}WP)` : def.name;
}

/** A card in play, with what tells two copies apart: "Landscape, exhausted". */
const inPlay = (c: CardInstance): string =>
  nameOf(c) + (c.exhausted ? ', exhausted' : '') + (c.counters > 0 ? `, ${c.counters} damage` : '');

/** The first of the cards that read the same: copies are one choice. */
function unlike(cards: readonly CardInstance[], read: (c: CardInstance) => string): CardInstance[] {
  const seen = new Set<string>();
  return cards.filter(c => !seen.has(read(c)) && seen.add(read(c)));
}

const several = (n: number, one: string, more: string): string => `${n} ${n === 1 ? one : more}`;

/** A field with its name over it. */
const field = (name: string, control: HTMLElement): HTMLElement =>
  el('label', { class: 'dialog-field' }, el('span', { class: 'dialog-label' }, name), control);

type Options = ReadonlyArray<readonly [value: string, label: string]>;
const optionsOf = (options: Options): HTMLElement[] => options.map(([value, label]) => el('option', { attrs: { value } }, label));
/** A list to take one thing from. */
const list = (id: string, options: Options): HTMLSelectElement => el('select', { attrs: { id } }, optionsOf(options));

/** Cards in play with a box each; the boxes have the class. */
const boxes = (name: string, className: string, cards: readonly CardInstance[]): HTMLElement =>
  el('fieldset', { class: 'dialog-boxes' }, el('legend', { class: 'dialog-label' }, name),
    cards.map(c => el('label', { class: 'dialog-box' },
      el('input', { class: className, attrs: { type: 'checkbox', value: c.id } }), inPlay(c))));

const button = (id: string, className: string, label: string, click: () => void): HTMLElement =>
  el('button', { class: `btn-flat ${className}`, attrs: { type: 'button', id }, on: { click } }, label);

export class BoardDialogs {
  /** The player has seen the other hand with the Cavern of the See and owes the choice of a card. */
  private looked = false;
  /** "Report a Bug" is open. */
  private reporting = false;

  constructor(private readonly host: DialogHost) {}

  // ── What a card is aimed at ────────────────────────────────────────────────

  /** An Ignite or a Spike from the hand. */
  aim(cardId: CardId): void {
    this.target(cardId, { title: '⚡ Choose a Target', text: 'Click a target or cancel.', close: 'Cancel' }, this.toDamage());
  }

  /** A Cancel from the hand, when there is a choice. */
  cancelWhich(cardId: CardId): void {
    this.target(cardId, { title: '🚫 Cancel which card?', text: 'From the top of the stack down.', close: 'Back' }, this.host.onTheStack());
  }

  /** What the card in the hand is aimed at, from `aims`. `close` is the word on the way back. */
  private target(cardId: CardId, words: { readonly title: string; readonly text: string; readonly close: string }, aims: readonly Aim[]): void {
    this.pick({
      id: 'target-overlay', title: words.title, tone: 'green', text: words.text,
      choices: aims.map(({ target, label }) => this.targetChoice(target, label, { t: 'playCard', cardId, target })),
      cancel: { id: 'btn-cancel-target', label: words.close },
    });
  }

  volcano(): void {
    this.pick({
      id: 'volcano-overlay', title: '🌋 Smoldering Volcano', tone: 'red',
      text: `Deal ${damageOf('smoldering_volcano')} damage to any target.`,
      choices: this.toDamage().map(({ target, label }) => this.targetChoice(target, label, { t: 'useAncient', target })),
      cancel: { id: 'btn-cancel-anc' },
    });
  }

  /** What damage can be aimed at: the other player and their beings, then the player's own beings. */
  toDamage(): Aim[] {
    const beings = (ps: PlayerGameState, whose: string): Aim[] =>
      ps.battlefield.filter(isBeing).map(c => ({ target: c.id, label: whose + nameOf(c) }));
    return [{ target: 'opponent', label: `🎯 ${this.host.opponent}` },
      ...beings(getOpponentState(this.host.state(), this.host.uid), ''), ...beings(this.mine(), 'Your ')];
  }

  /** What a spell is aimed at. Nothing: it takes no target. */
  private aimsOf(spell: CardInstance): readonly Aim[] {
    return damageOf(spell.defId) > 0 ? this.toDamage() : spell.defId === 'cancel' ? this.host.onTheStack() : [];
  }

  private targetChoice(target: Target, label: string, action: GameAction): Choice {
    return { label, class: target === 'opponent' ? 'is-player' : '', data: { target }, pick: () => this.host.move(action) };
  }

  /**
   * Cavern of the See: the other hand, and which of its cards goes back. Whoever has looked has to
   * choose: nothing else closes it, and it opens again after a drawing of the board until the choice
   * is made or the Ancient can't be used any more.
   */
  cavern(): void {
    this.looked = this.legal('useAncient').length > 0;
    if (this.looked) this.theirHand();
    else this.host.late();
  }

  /** The board was drawn again, which took every dialog away, and the game goes on. */
  reopen(): void {
    this.looked &&= this.legal('useAncient').length > 0;
    if (this.looked) this.theirHand();
    if (this.reporting) this.bug();
  }

  private theirHand(): void {
    const { hand } = getOpponentState(this.host.state(), this.host.uid);
    this.pick({
      id: 'cavern-overlay', title: '🔮 Cavern of the See', tone: 'cyan',
      text: `${this.host.opponent}'s hand, ${several(hand.length, 'card', 'cards')}. Choose the one that goes back into their deck.`,
      choices: hand.map(c => this.cardChoice(c, 'cavern-card-btn', { t: 'useAncient', target: c.id }, CARD_DEFS[c.defId]?.description)),
    });
  }

  // ── What pays for a card ───────────────────────────────────────────────────

  /** A Wasp costs two landscapes and a card from the hand, or three landscapes. */
  wasp(cardId: CardId): void {
    const ways = this.legal('playCard').flatMap(a => (a.cardId === cardId && a.pay ? [a.pay.k] : []));
    const way = (name: string, price: string): Child =>
      [el('span', { class: 'dialog-option' }, name), el('span', { class: 'dialog-small' }, price)];
    this.pick({
      id: 'wasp-payment-overlay', title: '🐝 Play Wasp (2/3 Flyer)', tone: 'gold', text: 'Choose how to summon the Wasp:',
      choices: [
        {
          id: 'btn-wasp-discard', label: way('OPTION A', 'Exhaust 2 Landscapes + discard a card'),
          disabled: !ways.includes('discard'), pick: () => this.waspDiscard(cardId),
        },
        {
          id: 'btn-wasp-extra', label: way('OPTION B', 'Exhaust 3 Landscapes'),
          disabled: !ways.includes('extraLandscape'),
          pick: () => this.host.move({ t: 'playCard', cardId, pay: { k: 'extraLandscape' } }),
        },
      ],
      cancel: { id: 'btn-wasp-cancel' },
    });
  }

  /** The card is chosen first. Then it is one move, the discard and the Wasp: both or neither. */
  private waspDiscard(waspId: CardId): void {
    this.pick({
      id: 'wasp-discard-overlay', title: '🗑 DISCARD A CARD (Wasp Cost)', tone: 'gold',
      text: "Choose 1 card to discard as part of the Wasp's alternate cost.",
      choices: this.mine().hand.filter(c => c.id !== waspId).map(c =>
        this.cardChoice(c, 'wasp-discard-btn', { t: 'playCard', cardId: waspId, pay: { k: 'discard', cardId: c.id } })),
      cancel: { id: 'btn-wasp-discard-cancel' },
    });
  }

  /** The card that is owed once the Ancient and two landscapes are given up. */
  discard(): void {
    this.pick({
      id: 'discard-overlay', title: '🗑 DISCARD A CARD', tone: 'gold', text: 'Choose 1 card from your hand to discard.',
      choices: this.mine().hand.map(c => this.cardChoice(c, 'discard-card-btn', { t: 'discard', cardId: c.id })),
    });
  }

  // ── The rituals of the menu ────────────────────────────────────────────────

  cultivate(): void {
    const moves = this.legal('cultivate');
    const beings = unlike(this.mine().yard.filter(c => moves.some(m => m.yardBeingId === c.id)), nameOf);
    if (beings.length === 0) return this.host.late();
    const which = list('cultivate-yard-select', beings.map(c => [c.id, `${nameOf(c)}: ${powerOf(c)} power`]));
    const price = boxes('Give up', 'sac-being-cb', this.mine().battlefield.filter(isBeing));
    this.paid({
      name: 'cultivate', title: '🌱 CULTIVATE', tone: 'green', confirm: 'Summon',
      text: 'Give up beings whose power adds up to the power of a being in your yard. That being comes back, exhausted.',
      fields: [field('Bring back', which), price], which, price,
      fits: () => new Set(moves.filter(m => m.yardBeingId === which.value).flatMap(m => m.sacrificeIds)),
      need: () => powerOf(beings.find(c => c.id === which.value) ?? beings[0]),
      worth: powerOf,
      unit: n => `${n} power`,
      action: sacrificeIds => ({ t: 'cultivate', yardBeingId: which.value, sacrificeIds }),
    });
  }

  study(): void {
    const moves = this.legal('study');
    const spells = unlike(this.mine().yard.filter(c => moves.some(m => m.yardSpellId === c.id)), nameOf);
    if (spells.length === 0) return this.host.late();
    const which = list('study-spell-select', spells.map(c => [c.id, `${CARD_DEFS[c.defId].name}: costs ${costOf(c)}`]));
    const spell = (): CardInstance => spells.find(c => c.id === which.value) ?? spells[0];
    const target = list('study-target-select', []);
    const aim = field('Aim at', target);
    const aimAgain = (): void => {
      const aims = this.aimsOf(spell());
      target.replaceChildren(...optionsOf(aims.map(a => [a.target, a.label])));
      aim.hidden = aims.length === 0;
    };
    which.addEventListener('change', aimAgain);
    aimAgain();
    const price = boxes('Give up', 'sac-card-cb', this.mine().battlefield);
    this.paid({
      name: 'study', title: '📚 STUDY', tone: 'purple', confirm: 'Cast',
      text: 'Cast a spell from your yard, which then leaves the game. Give up what is worth its cost: a being counts its power, a landscape 1. You also take twice its cost as damage, at once.',
      fields: [field('Spell', which), aim, price], which, price,
      fits: () => new Set(moves.filter(m => m.yardSpellId === which.value).flatMap(m => m.sacrificeIds)),
      need: () => costOf(spell()),
      worth: studyWorth,
      unit: String,
      besides: () => {
        const damage = studyDamage(this.host.state(), spell());
        if (damage === 0) return 'You take no damage this turn.';
        return `You take ${damage} damage${damage >= this.mine().willPower ? ', all the WP you have' : ''}.`;
      },
      action: sacrificeIds => ({ t: 'study', yardSpellId: which.value, sacrificeIds, ...(aim.hidden ? {} : { target: target.value }) }),
    });
  }

  evolve(): void {
    const moves = this.legal('evolve');
    if (moves.length === 0) return this.host.late();
    const wp = list('evolve-wp-input', [...new Set(moves.map(m => m.wp))].map(n => {
      const being = CARD_DEFS[`evolved_${n}`];
      return [String(n), `${n} WP: a ${being.power}/${being.toughness} being`];
    }));
    const land = list('evolve-land-select',
      unlike(this.mine().battlefield.filter(c => moves.some(m => m.landscapeId === c.id)), inPlay).map(c => [c.id, inPlay(c)]));
    this.form({
      name: 'evolve', title: '🌀 EVOLVE', tone: 'cyan', confirm: 'Evolve',
      text: 'Spend WP, at most as many as you have landscapes, and one of your landscapes becomes a being.',
      fields: [field('Spend', wp), field('Landscape', land)],
      read: () => ({ t: 'evolve', wp: Number(wp.value), landscapeId: land.value }),
    });
  }

  nourish(): void {
    const moves = this.legal('nourish');
    if (moves.length === 0) return this.host.late();
    const { battlefield, yard } = this.mine();
    const being = list('nourish-being-select',
      unlike(battlefield.filter(c => moves.some(m => m.beingId === c.id)), inPlay).map(c => [c.id, inPlay(c)]));
    const land = list('nourish-land-select',
      unlike(yard.filter(c => moves.some(m => m.yardLandscapeId === c.id)), nameOf).map(c => [c.id, nameOf(c)]));
    this.form({
      name: 'nourish', title: '🌿 NOURISH', tone: 'green', confirm: 'Nourish',
      text: 'Give up a being, and a landscape comes back from your yard into your hand.',
      fields: [field('Give up', being), field('Take back', land)],
      read: () => ({ t: 'nourish', beingId: being.value, yardLandscapeId: land.value }),
    });
  }

  /** The Ancient and two landscapes for three cards, of which one is discarded (discard). */
  sacAncientAndLandscapes(): void {
    if (this.legal('sacAncientAndLandscapes').length === 0) return this.host.late();
    const price = boxes('Give up', 'sac-land-cb', this.mine().battlefield.filter(isLandscape));
    this.paid({
      name: 'sac-ancient', title: '⭐ SAC ANCIENT + 2 LANDSCAPES', tone: 'gold', confirm: 'Sacrifice',
      text: 'Give up your Ancient and 2 landscapes. You draw 3 cards, then discard 1.',
      fields: price, price,
      need: () => 2,
      worth: () => 1,
      unit: n => several(n, 'landscape', 'landscapes'),
      action: ([one, two]) => ({ t: 'sacAncientAndLandscapes', landscapeIds: [one, two] }),
    });
  }

  // ── A bug ──────────────────────────────────────────────────────────────────

  /** The links open beside the game, which goes on; in the desktop app in the browser and the mail program (electron/main.cjs). */
  bug(): void {
    this.reporting = true;
    const close = (): void => {
      this.reporting = false;
      overlay.remove();
    };
    const overlay = this.open({
      id: 'bug-report-overlay', title: '🐛 Report a Bug', tone: 'gold',
      text: 'Tell us what happened, what you expected, and what was on the board. A picture helps.',
      body: BUG_LINKS.map(([href, label]) => el('a', { class: 'dialog-link', attrs: { href, target: '_blank', rel: 'noopener noreferrer' } }, label)),
      foot: button('btn-bug-close', 'btn-green', 'Close', close),
      escape: close,
    });
  }

  // ── How they are built ─────────────────────────────────────────────────────

  private mine(): PlayerGameState {
    return getPlayerState(this.host.state(), this.host.uid);
  }

  private legal<T extends ActionType>(t: T): Array<ActionOf<T>> {
    return legalOf(this.host.state(), this.host.uid, t, this.host.rules());
  }

  private open({ id, title, tone, text, body, hint, foot, escape }: DialogParts): HTMLElement {
    const box = el('div', { class: 'dialog', attrs: { role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': `${id}-title`, tabindex: -1 } },
      el('div', { class: `modal-title dialog-title is-${tone}`, attrs: { id: `${id}-title` } }, title),
      el('div', { class: 'dialog-body' }, el('p', { class: 'dialog-text' }, text), body),
      hint,
      foot && el('div', { class: 'dialog-foot' }, foot));
    const overlay = el('div', { class: 'overlay', attrs: { id } }, box);
    overlay.addEventListener('keydown', e => {
      if (e.key !== 'Escape' || !escape) return;
      e.preventDefault();
      escape();
    });
    this.host.root.append(overlay);
    // The keyboard is in the dialog from here on: Tab goes through its fields, Escape closes it.
    box.focus();
    return overlay;
  }

  private pick({ choices, cancel, ...parts }: Picker): void {
    const leave = (): void => {
      overlay.remove();
      this.host.left();
    };
    const overlay = this.open({
      ...parts,
      body: choices.map(c => el('button', {
        class: ['btn-flat btn-target', c.class],
        attrs: { type: 'button', id: c.id, disabled: c.disabled, ...dataset(c.data) },
        on: { click: () => { overlay.remove(); c.pick(); } },
      }, c.label)),
      foot: cancel && button(cancel.id, '', cancel.label ?? 'Cancel', leave),
      escape: cancel && leave,
    });
  }

  /** A card to press: its emoji, its name and numbers, and `text` under them. */
  private cardChoice(c: CardInstance, className: string, action: GameAction, text?: string): Choice {
    return {
      class: className, data: { id: c.id }, pick: () => this.host.move(action),
      label: [
        el('span', { class: 'dialog-emoji' }, emojiOf(c.defId)), el('span', null, nameOf(c)),
        text && el('span', { class: 'dialog-small' }, text),
      ],
    };
  }

  private form({ name, fields, confirm, progress, read, ...parts }: Form): void {
    const hint = el('p', { class: 'dialog-hint' });
    const say = (text: string, wrong = false): void => {
      if (wrong) hint.setAttribute('role', 'alert');
      else hint.removeAttribute('role');
      hint.classList.toggle('is-wrong', wrong);
      hint.textContent = text;
    };
    const tell = (): void => say(progress?.() ?? '');
    const close = (): void => overlay.remove();
    const overlay = this.open({
      ...parts, id: `${name}-overlay`, body: fields, hint,
      foot: [
        button(`btn-${name}-confirm`, 'btn-green', confirm, () => {
          const action = read();
          const missing = typeof action === 'string' ? action : this.refusal(action);
          if (missing !== null) return say(missing, true);
          close();
          this.host.move(action as GameAction);
        }),
        button(`btn-${name}-cancel`, '', 'Cancel', close),
      ],
      escape: close,
    });
    overlay.addEventListener('change', tell);
    tell();
  }

  private paid({ price, which, fits, need, worth, unit, besides, action, ...form }: Paid): void {
    const all = [...price.querySelectorAll('input')];
    const ticked = (): CardId[] => all.filter(box => box.checked).map(box => box.value);
    const given = (): number => {
      const ids = ticked();
      return this.mine().battlefield.filter(c => ids.includes(c.id)).reduce((sum, c) => sum + worth(c), 0);
    };
    const narrow = (): void => {
      const fitting = fits?.();
      for (const box of all) {
        box.disabled = fitting !== undefined && !fitting.has(box.value);
        if (box.disabled) box.checked = false;
      }
    };
    which?.addEventListener('change', narrow);
    narrow();
    this.form({
      ...form,
      progress: () => [`Ticked: ${given()} of ${unit(need())}.`, besides?.()].filter(Boolean).join(' '),
      read: () => (given() === need() ? action(ticked()) : `It costs ${unit(need())}, and you have ticked ${given()}.`),
    });
  }

  /** Why the rules would refuse it now, as a sentence. Null: they would not. */
  private refusal(action: GameAction): string | null {
    const why = whyIllegal(this.host.state(), this.host.uid, action, this.host.rules());
    return why === null ? null : refusalText(why, this.host.opponent);
  }
}

const dataset = (data: Choice['data']): Record<string, string> =>
  Object.fromEntries(Object.entries(data ?? {}).map(([name, value]) => [`data-${name}`, value]));
