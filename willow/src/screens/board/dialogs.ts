// The dialogs laid over the board: what a card is aimed at, what pays for it, the rituals of the menu,
// three cards for a new one, and a card the player owes. The game's screen opens them. Each asks the
// rules what can be chosen (game/legal.ts) and ends in one move. One more says where a bug can be reported.
//
// A picker is a list of buttons: a press makes the move. A form has lists and boxes and a button that
// always works: what the rules would refuse is said in the form, which stays as it was filled in.
//
// Drawing the board takes an open dialog away with everything else on it. One that has to be answered
// opens again (reopen), and so do those that can be open while the other player moves: three cards for a
// new one, and the one about a bug. Names and card texts are text nodes, never markup (ui/dom.ts).
import type { CardInstance, GameState, PlayerGameState } from '../../types';
import type { ActionOf, ActionType, CardId, GameAction, Target, Uid } from '../../game/actions/types';
import { CARD_DEFS } from '../../game/constants';
import { getOpponentState, getPlayerState, threeOfAName } from '../../game/engine';
import { attempt, legalOf, whyIllegal, yardCasts, type LegalCtx, type YardUse } from '../../game/legal';
import { finalBlowStriker, owedChoice } from '../../game/pending';
import { damageOf, inPlay, isBeing, isLandscape, losesLandless, powerOf, priceOf, studyDamage, studyWorth } from '../../game/rules';
import { el, type Child } from '../../ui/dom';
import { iconEl, type IconName } from '../../ui/icons';
import { refusalText } from '../../ui/refusals';
import { kindOf } from './cards';
import { canStillPay, onlyWay } from './payment';
import { asItIs, asTarget, doing, nameOf } from './words';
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
  /** The dialogs of the yard's card `cardId` are over: `made`, its move goes out next. */
  leftYard(cardId: CardId, made: boolean): void;
}

/** Something a card can be aimed at, and what it is called. Plain text. */
export interface Aim {
  readonly target: Target;
  readonly label: string;
  /** The one that it is mostly for (popups.ts, toCancel). */
  readonly first?: boolean;
}

type Tone = 'green' | 'red' | 'gold' | 'cyan' | 'purple';

interface DialogParts {
  readonly id: string;
  readonly title: string;
  /** The icon before the title. */
  readonly sign?: IconName;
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

interface Picker extends Pick<DialogParts, 'id' | 'title' | 'sign' | 'tone' | 'text'> {
  readonly choices: readonly Choice[];
  /** The way out. Without it a choice has to be made. */
  readonly cancel?: { readonly id: string; readonly label?: string };
}

interface Form extends Pick<DialogParts, 'title' | 'sign' | 'tone' | 'text'> {
  /** The ids: `#<name>-overlay`, `#btn-<name>-confirm`, `#btn-<name>-cancel`. */
  readonly name: string;
  readonly fields: Child;
  /** The button's word: what it does. */
  readonly confirm: string;
  /** How far the player is: said over the buttons, and again after every change. */
  readonly progress?: () => string;
  /** The move as the fields are now, or what is still missing, as a sentence. */
  readonly read: () => GameAction | string;
  /** It was closed: with the move (`made`), which goes out next, or without. */
  readonly closed?: (made: boolean) => void;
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

const costOf = (c: CardInstance): number => CARD_DEFS[c.defId]?.cost ?? 0;

/** What a Cancel of `me`'s hand costs as a new Ancient: "It costs 3 WP, all you have, and leaves the game. The new one takes the place of Misty Isle." */
export function exilePrice(me: PlayerGameState, cancelId: CardId): string {
  const card = me.hand.find(c => c.id === cancelId);
  const { cost, have } = card ? priceOf(me, card) : { cost: 0, have: 0 };
  return `It costs ${cost} WP${cost >= have ? ', all you have,' : ''} and leaves the game.`
    + (me.ancient ? ` The new one takes the place of ${nameOf(me.ancient)}.` : '');
}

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

/** Cards with a box each; the boxes have the class. */
const boxes = (name: string, className: string, cards: readonly CardInstance[]): HTMLElement =>
  el('fieldset', { class: 'dialog-boxes' }, el('legend', { class: 'dialog-label' }, name),
    cards.map(c => el('label', { class: 'dialog-box' },
      el('input', { class: className, attrs: { type: 'checkbox', value: c.id } }), asItIs(c))));

/** A card to give up: a box with its picture, what it is worth and what it does now. */
const givenCard = (c: CardInstance, worth: string, doing: string): HTMLElement => {
  const picture = CARD_DEFS[c.defId]?.imageUrl;
  return el('label', { class: 'give-card' },
    el('input', { class: 'give-cb', attrs: { type: 'checkbox', value: c.id } }),
    picture ? el('span', { class: 'give-face' }, el('img', { attrs: { src: picture, alt: '', draggable: 'false' } })) : el('span', { class: 'give-face' }, kindSign(c)),
    el('span', { class: 'give-name' }, asItIs(c)),
    el('span', { class: 'dialog-small' }, worth),
    doing && el('span', { class: 'give-doing' }, doing));
};

/** The ticked cards of `boxes`. */
const tickedIn = (cards: HTMLElement): CardId[] => [...cards.querySelectorAll('input')].filter(box => box.checked).map(box => box.value);

/** The icon of a card's kind, before its name. */
const kindSign = (c: CardInstance): Child => {
  const kind = kindOf(c.defId);
  return kind ? iconEl(kind) : '?';
};

/** A button's label: what it does, and under it what that takes. */
const option = (name: Child, price: string, plain = false): Child => [el('span', { class: plain ? 'dialog-option is-plain' : 'dialog-option' }, name), el('span', { class: 'dialog-small' }, price)];

const button = (id: string, className: string, label: string, click: () => void): HTMLElement =>
  el('button', { class: `btn-flat ${className}`, attrs: { type: 'button', id }, on: { click } }, label);

export class BoardDialogs {
  /** The cards ticked in "Discard 3, draw 1"; null while it is closed. */
  private discarding: readonly CardId[] | null = null;
  /** The card of the yard that is being cast, as far as the player has come: `target` once it is chosen, then what they have ticked. Null: none. */
  private casting: { readonly cardId: CardId; readonly target?: Target; readonly ticked?: readonly CardId[] } | null = null;
  /** "Report a Bug" is open. */
  private reporting = false;

  constructor(private readonly host: DialogHost) {}

  // ── What a card is aimed at ────────────────────────────────────────────────

  /** An Ignite or a Spike from the hand. */
  aim(cardId: CardId): void {
    const aims = this.toStrike();
    // How many there are: on a low screen the list may end between two of them.
    this.target(cardId, { title: 'Choose a Target', sign: 'bolt', text: `Choose ${aims.length === 1 ? 'the target' : `one of ${aims.length} targets`}, or cancel.`, close: 'Cancel' }, aims);
  }

  /** A Cancel from the hand: which card on the stack it takes, or that it leaves the game for a new Ancient. */
  cancel(cardId: CardId): void {
    const aims = this.host.onTheStack();
    const words = aims.length > 0 ? { title: 'Cancel which card?', sign: 'cancel' as const, text: 'From the top of the stack down.' }
      : { title: 'Cancel', sign: 'cancel' as const, text: 'There is no card on the stack to cancel.' };
    const exile = this.legal('exileCancel').find(a => a.cardId === cardId);
    this.target(cardId, { ...words, close: 'Back' }, aims, exile && [{
      id: 'btn-exile-cancel', label: option([iconEl('ancient'), ' Exile it for a new Ancient'], exilePrice(this.mine(), cardId), aims.some(({ first }) => first)), pick: () => this.host.move(exile),
    }]);
  }

  /** What the card in the hand is aimed at, from `aims`, and what else can be done with it (`more`). `close` is the word on the way back. */
  private target(
    cardId: CardId, words: { readonly title: string; readonly sign: IconName; readonly text: string; readonly close: string }, aims: readonly Aim[],
    more: readonly Choice[] = [],
  ): void {
    this.pick({
      id: 'target-overlay', title: words.title, sign: words.sign, tone: 'green', text: words.text,
      choices: [...aims.map(({ target, label, first }) => this.targetChoice(target, label, { t: 'playCard', cardId, target }, first)), ...more],
      cancel: { id: 'btn-cancel-target', label: words.close },
    });
  }

  volcano(): void {
    this.pick({
      id: 'volcano-overlay', title: 'Smoldering Volcano', sign: 'volcano', tone: 'red',
      text: `Deal ${damageOf('smoldering_volcano')} damage to any target.`,
      choices: this.toDamage().map(({ target, label }) => this.targetChoice(target, label, { t: 'useAncient', target })),
      cancel: { id: 'btn-cancel-anc' },
    });
  }

  /** What damage can be aimed at: the other player and their beings, then the player's own beings. */
  toDamage(): Aim[] {
    const beings = (ps: PlayerGameState, whose: string): Aim[] =>
      inPlay(ps).filter(isBeing).map(c => ({ target: c.id, label: whose + asTarget(ps, c) }));
    return [{ target: 'opponent', label: this.host.opponent },
      ...beings(getOpponentState(this.host.state(), this.host.uid), ''), ...beings(this.mine(), 'Your ')];
  }

  /** What an Ignite or a Spike is aimed at. Where that makes Three of a Name, the being says what comes of it: it is spared, and the others of its name are hit. */
  private toStrike(): Aim[] {
    return this.toDamage().map((aim) => {
      const others = threeOfAName(this.host.state(), this.host.uid, aim.target).length;
      return others === 0 ? aim : { ...aim, label: `${aim.label}: spared, the ${others} others are hit` };
    });
  }

  /** What a spell is aimed at. Nothing: it takes no target. */
  private aimsOf(spell: CardInstance): readonly Aim[] {
    return damageOf(spell.defId) > 0 ? this.toStrike() : spell.defId === 'cancel' ? this.host.onTheStack() : [];
  }

  private targetChoice(target: Target, label: string, action: GameAction, first = false): Choice {
    const player = target === 'opponent';
    return { label: player ? [iconEl('target'), ' ', label] : label, class: player ? 'is-player' : first ? 'btn-green' : '', data: { target }, pick: () => this.host.move(action) };
  }

  /** The board was drawn again, which took every dialog away, and the game goes on. */
  reopen(): void {
    const owed = owedChoice(this.host.state());
    if (owed?.kind === 'recycle' && owed.uid === this.host.uid) this.theirHand();
    if (this.discarding && this.legal('discardThree').length > 0) this.discardThree(this.discarding);
    else this.discarding = null;
    if (this.reporting) this.bug();
    if (this.casting) this.goOnCasting(this.casting);
  }

  /** The player has used the Cavern of the See: the other hand, and which of its cards goes back. Nothing but the choice closes it. */
  private theirHand(): void {
    const { hand } = getOpponentState(this.host.state(), this.host.uid);
    this.pick({
      id: 'cavern-overlay', title: 'Cavern of the See', sign: 'search', tone: 'cyan',
      text: `${this.host.opponent}'s hand, ${several(hand.length, 'card', 'cards')}. Choose the one that goes back into their deck. They draw one for it.`,
      choices: hand.map(c => this.cardChoice(c, 'cavern-card-btn', { t: 'recycle', cardId: c.id }, CARD_DEFS[c.defId]?.description)),
    });
  }

  // ── What pays for a card ───────────────────────────────────────────────────

  /** A Wasp costs two landscapes and one thing more: a card from the hand, a third landscape, or a landscape given up. */
  wasp(cardId: CardId): void {
    const ways = this.legal('playCard').flatMap(a => (a.cardId === cardId && a.pay ? [a.pay.k] : []));
    const atOnce = (id: string, name: string, price: string, k: 'extraLandscape' | 'sacrificeLandscape'): Choice => ({
      id, label: option(name, price), disabled: !ways.includes(k), pick: () => this.host.move({ t: 'playCard', cardId, pay: { k } }),
    });
    this.pick({
      id: 'wasp-payment-overlay', title: 'Play Wasp (2/3 Flyer)', sign: 'flyer', tone: 'gold', text: 'Choose how to summon the Wasp:',
      choices: [
        {
          id: 'btn-wasp-discard', label: option('OPTION A', 'Exhaust 2 Landscapes + discard a card'),
          disabled: !ways.includes('discard'), pick: () => this.waspDiscard(cardId),
        },
        atOnce('btn-wasp-extra', 'OPTION B', 'Exhaust 3 Landscapes', 'extraLandscape'),
        atOnce('btn-wasp-sacrifice', 'OPTION C', 'Exhaust 2 Landscapes + sacrifice one (for no WP)', 'sacrificeLandscape'),
      ],
      cancel: { id: 'btn-wasp-cancel' },
    });
  }

  /** The card is chosen first. Then it is one move, the discard and the Wasp: both or neither. */
  private waspDiscard(waspId: CardId): void {
    this.pick({
      id: 'wasp-discard-overlay', title: 'DISCARD A CARD (Wasp Cost)', sign: 'discard', tone: 'gold',
      text: "Choose 1 card to discard as part of the Wasp's alternate cost.",
      choices: this.mine().hand.filter(c => c.id !== waspId).map(c =>
        this.cardChoice(c, 'wasp-discard-btn', { t: 'playCard', cardId: waspId, pay: { k: 'discard', cardId: c.id } })),
      cancel: { id: 'btn-wasp-discard-cancel' },
    });
  }

  /** The card that is owed once the Ancient and two landscapes are given up. */
  discard(): void {
    this.pick({
      id: 'discard-overlay', title: 'DISCARD A CARD', sign: 'discard', tone: 'gold', text: 'Choose 1 card from your hand to discard.',
      choices: this.mine().hand.map(c => this.cardChoice(c, 'discard-card-btn', { t: 'discard', cardId: c.id })),
    });
  }

  /** Three cards of the hand for a new one, with these ticked already. It stays open while the other player moves. */
  discardThree(ticked: readonly CardId[] = []): void {
    if (this.legal('discardThree').length === 0) return this.host.late();
    const price = boxes('Discard', 'discard-cb', this.mine().hand);
    for (const box of price.querySelectorAll('input')) box.checked = ticked.includes(box.value);
    this.discarding = ticked;
    price.addEventListener('change', () => { this.discarding = tickedIn(price); });
    this.paid({
      name: 'discard-three', title: 'DISCARD 3, DRAW 1', sign: 'discard', tone: 'gold', confirm: 'Discard',
      text: 'Three cards of your hand go into your yard, and you draw a new one.',
      fields: price, price,
      need: () => 3,
      worth: () => 1,
      unit: n => several(n, 'card', 'cards'),
      action: ([one, two, three]) => ({ t: 'discardThree', cardIds: [one, two, three] }),
      closed: () => { this.discarding = null; },
    });
  }

  // ── A card of the yard ─────────────────────────────────────────────────────

  /** The player pressed a card of their yard that they can use: what it is aimed at, if there is a choice, then what they give up for it. */
  fromYard(cardId: CardId): void {
    const { card, use, aims } = this.yardCard(cardId);
    if (!card || !use) return this.host.late();
    if (aims.length <= 1) return this.giveUp(card, use, aims[0]);
    this.casting = { cardId };
    const { name } = CARD_DEFS[card.defId];
    this.pick({
      id: 'yard-aim-overlay', title: `Cast ${name} at…`, sign: 'book', tone: 'green', text: 'Choose the target. What you give up for it comes next.',
      choices: aims.map(aim => ({ ...this.targetChoice(aim.target, aim.label, { t: 'passPriority' }), pick: () => this.giveUp(card, use, aim) })),
      cancel: { id: 'btn-yard-aim-cancel' },
    }, () => {
      this.casting = null;
      this.host.leftYard(cardId, false);
    });
  }

  /** The card of the player's yard, what can be done with it now, and what it can be aimed at. */
  private yardCard(cardId: CardId): { card: CardInstance | undefined; use: YardUse | undefined; aims: readonly Aim[] } {
    const card = this.mine().yard.find(c => c.id === cardId);
    const use = yardCasts(this.host.state(), this.host.uid, this.host.rules()).get(cardId);
    return { card, use, aims: card && use === 'study' ? this.aimsOf(card) : [] };
  }

  /** The board was drawn again: the dialog is there as it was, unless the card can't be used any more or its target is gone. */
  private goOnCasting({ cardId, target, ticked }: NonNullable<BoardDialogs['casting']>): void {
    const { card, use, aims } = this.yardCard(cardId);
    this.casting = null;
    if (!card || !use) return;
    if (ticked === undefined) return this.fromYard(cardId);
    const aim = aims.find(a => a.target === target);
    if (aim || target === undefined) this.giveUp(card, use, aim, ticked);
  }

  /** What the player gives up for `card`: cards worth its price exactly. Where there is one way only it is ticked already. */
  private giveUp(card: CardInstance, use: YardUse, aim: Aim | undefined, before?: readonly CardId[]): void {
    const mine = this.mine();
    const { battlefield } = mine;
    const cards = use === 'study' ? battlefield.filter(c => studyWorth(c) > 0) : battlefield.filter(isBeing);
    const worth = use === 'study' ? studyWorth : use === 'cultivate' ? powerOf : () => 1;
    const need = use === 'study' ? costOf(card) : use === 'cultivate' ? powerOf(card) : 1;
    const { name } = CARD_DEFS[card.defId];
    const target = aim?.target;
    const action = (ids: CardId[]): GameAction => (use === 'study' ? { t: 'study', yardSpellId: card.id, sacrificeIds: ids, ...(target === undefined ? {} : { target }) }
      : use === 'cultivate' ? { t: 'cultivate', yardBeingId: card.id, sacrificeIds: ids }
      : { t: 'nourish', beingId: ids[0], yardLandscapeId: card.id });

    const price = el('div', { class: 'give-cards', attrs: { role: 'group', 'aria-label': 'What you give up' } },
      cards.map(c => givenCard(c, use === 'nourish' ? '' : use === 'study' ? `worth ${worth(c)}` : `${worth(c)} power`, doing(mine, c))));
    const inputs = [...price.querySelectorAll('input')];
    const ticked = before?.filter(id => cards.some(c => c.id === id)) ?? onlyWay(cards, need, worth, c => `${asItIs(c)} ${doing(mine, c)}`) ?? [];
    for (const box of inputs) box.checked = ticked.includes(box.value);
    const keep = (): void => {
      const now = tickedIn(price);
      const open = canStillPay(cards, now, need, worth);
      for (const box of inputs) box.disabled = !open.has(box.value);
      this.casting = { cardId: card.id, target, ticked: now };
    };
    price.addEventListener('change', keep);
    keep();

    const given = (): number => cards.filter(c => tickedIn(price).includes(c.id)).reduce((sum, c) => sum + worth(c), 0);
    const progress = (): string => {
      const ids = tickedIn(price);
      const damage = use === 'study' ? studyDamage(this.host.state(), card) : 0;
      return [
        use === 'nourish' ? '' : `Given up: ${given()} of ${need}${use === 'cultivate' ? ' power' : ''}.`,
        use !== 'study' ? '' : damage === 0 ? 'You take no damage this turn.' : `You take ${damage} damage${damage >= this.mine().willPower ? ', all the WP you have' : ''}.`,
        cards.some(c => ids.includes(c.id) && doing(mine, c) === 'blocking') ? 'A being that blocks deals no damage once it is given up. Its attacker stays blocked.' : '',
      ].filter(Boolean).join(' ');
    };
    const being = CARD_DEFS[card.defId].type === 'being';
    this.form({
      name: 'yard-cast', sign: use === 'study' ? 'book' : use === 'cultivate' ? 'sprout' : 'landscape', tone: use === 'study' ? 'purple' : 'green',
      title: use === 'nourish' ? 'Take back a landscape' : `${being ? 'Summon' : 'Cast'} ${name}${aim ? ` → ${aim.label}` : ''}`,
      text: use === 'study' ? `Which do you give up? Cards worth exactly ${need}: a being counts its power, a landscape 1. The spell leaves the game afterwards.`
        : use === 'cultivate' ? `Which beings do you give up? They need exactly ${need} power together. ${name} comes back exhausted.`
        : 'Which being do you give up? The landscape comes back into your hand.',
      confirm: use === 'study' ? 'Cast' : use === 'cultivate' ? 'Summon' : 'Take it back',
      fields: price, progress,
      read: () => (given() === need ? action(tickedIn(price)) : use === 'nourish' ? 'Choose the being that you give up.' : `It costs ${need}${use === 'cultivate' ? ' power' : ''}, and you have given up ${given()}.`),
      closed: (made) => {
        this.casting = null;
        this.host.leftYard(card.id, made);
      },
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
      name: 'cultivate', title: 'CULTIVATE', sign: 'sprout', tone: 'green', confirm: 'Summon',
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
      name: 'study', title: 'STUDY', sign: 'book', tone: 'purple', confirm: 'Cast',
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
      unlike(this.mine().battlefield.filter(c => moves.some(m => m.landscapeId === c.id)), asItIs).map(c => [c.id, asItIs(c)]));
    this.form({
      name: 'evolve', title: 'EVOLVE', sign: 'spiral', tone: 'cyan', confirm: 'Evolve',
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
      unlike(battlefield.filter(c => moves.some(m => m.beingId === c.id)), asItIs).map(c => [c.id, asItIs(c)]));
    const land = list('nourish-land-select',
      unlike(yard.filter(c => moves.some(m => m.yardLandscapeId === c.id)), nameOf).map(c => [c.id, nameOf(c)]));
    this.form({
      name: 'nourish', title: 'NOURISH', sign: 'landscape', tone: 'green', confirm: 'Nourish',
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
      name: 'sac-ancient', title: 'SAC ANCIENT + 2 LANDSCAPES', sign: 'ancient', tone: 'gold', confirm: 'Sacrifice',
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
      id: 'bug-report-overlay', title: 'Report a Bug', sign: 'bug', tone: 'gold',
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

  private open({ id, title, sign, tone, text, body, hint, foot, escape }: DialogParts): HTMLElement {
    const box = el('div', { class: 'dialog', attrs: { role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': `${id}-title`, tabindex: -1 } },
      el('div', { class: `dialog-title is-${tone}`, attrs: { id: `${id}-title` } }, sign && [iconEl(sign), ' '], title),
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

  /** `left`: what follows when it is left without a choice. */
  private pick({ choices, cancel, ...parts }: Picker, left = (): void => this.host.left()): void {
    const leave = (): void => {
      overlay.remove();
      left();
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

  /** A card to press: the icon of its kind, its name and numbers, and `text` under them. */
  private cardChoice(c: CardInstance, className: string, action: GameAction, text?: string): Choice {
    return {
      class: className, data: { id: c.id }, pick: () => this.host.move(action),
      label: [
        el('span', { class: 'dialog-kind' }, kindSign(c)), el('span', null, nameOf(c)),
        text && el('span', { class: 'dialog-small' }, text),
      ],
    };
  }

  private form({ name, fields, confirm, progress, read, closed, ...parts }: Form): void {
    const hint = el('p', { class: 'dialog-hint' });
    const say = (text: string, wrong = false): void => {
      if (wrong) hint.setAttribute('role', 'alert');
      else hint.removeAttribute('role');
      hint.classList.toggle('is-wrong', wrong);
      hint.textContent = text;
    };
    const tell = (): void => say([progress?.(), this.lastLandscape(read())].filter(Boolean).join(' '));
    const close = (made = false): void => {
      overlay.remove();
      closed?.(made);
    };
    const overlay = this.open({
      ...parts, id: `${name}-overlay`, body: fields, hint,
      foot: [
        button(`btn-${name}-confirm`, 'btn-green', confirm, () => {
          const action = read();
          const missing = typeof action === 'string' ? action : this.refusal(action);
          if (missing !== null) return say(missing, true);
          close(true);
          this.host.move(action as GameAction);
        }),
        button(`btn-${name}-cancel`, '', 'Cancel', () => close()),
      ],
      escape: () => close(),
    });
    overlay.addEventListener('change', tell);
    tell();
  }

  /** What to know before `move`, when it takes the player's last landscape out of play. */
  private lastLandscape(move: GameAction | string): string {
    const { uid } = this.host;
    const before = this.host.state();
    const after = typeof move === 'string' || losesLandless(before, uid) ? null : attempt(before, uid, move, this.host.rules());
    return after && !after.winner && finalBlowStriker(after) === null && losesLandless(after, uid)
      ? 'That leaves you without a landscape: you lose the game when this turn ends, unless you get another.' : '';
  }

  private paid({ price, which, fits, need, worth, unit, besides, action, ...form }: Paid): void {
    const given = (): number => {
      const ids = tickedIn(price);
      const { battlefield, hand } = this.mine();
      return [...battlefield, ...hand].filter(c => ids.includes(c.id)).reduce((sum, c) => sum + worth(c), 0);
    };
    const narrow = (): void => {
      const fitting = fits?.();
      for (const box of price.querySelectorAll('input')) {
        box.disabled = fitting !== undefined && !fitting.has(box.value);
        if (box.disabled) box.checked = false;
      }
    };
    which?.addEventListener('change', narrow);
    narrow();
    this.form({
      ...form,
      progress: () => [`Ticked: ${given()} of ${unit(need())}.`, besides?.()].filter(Boolean).join(' '),
      read: () => (given() === need() ? action(tickedIn(price)) : `It costs ${unit(need())}, and you have ticked ${given()}.`),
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
