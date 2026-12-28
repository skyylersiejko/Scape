// The lobby's Skins tab, where the player makes a card back (ui/skin.ts): a pattern, three colors and an
// emblem, or one that is ready. Nothing counts before "Use this card back". A part that is locked says
// what to do for it. Two colors cost SP: a press says how many, and a second one buys.
//
// The small hand shows what an opponent sees. That is the game's own back as long as the player has no
// account with a username, and a part in it that is not free for everybody (account.ts shownSkin).

import '../../styles/skins.css';
import { accountErrorOf, accountOf } from '../../net/account';
import { achievementsOfPage } from '../../net/achievements';
import { configOf } from '../../net/config';
import { SKIN_LOCKS, SKIN_PLACES, locksOf, type ShopItem, type SkinLock, type SkinPart } from '../../net/contract';
import { shopOf } from '../../net/shop';
import { howToUnlock } from '../../ui/achievements';
import { el, type AttrValue, type Child } from '../../ui/dom';
import { emblem } from '../../ui/emblem';
import { SKIN_COLORS, SKIN_EMBLEMS, SKIN_PATTERNS, patternPicture, skinName, skinPicture, unseenText } from '../../ui/skin';
import { drawnFrom, type LobbyPanel, type LobbyPanelContext } from './panels';

/** Every sentence of the tab. */
export const SKINS_TEXT = {
  pattern: 'Pattern',
  colors: 'Colors',
  emblem: 'Emblem',
  ready: 'Start from one of these',
  hand: 'How your opponent sees your hand',
  use: 'Use this card back',
  surprise: 'Surprise me',
  used: 'This is your card back now.',
  locked: (name: string) => `${name}, locked`,
  price: (price: number) => `This color costs ${price} SP.`,
  priceGuest: (price: number) => `This color costs ${price} SP, which you earn in ranked games.`,
  left: (left: number) => `You have ${left}.`,
  again: 'Click it again to buy it.',
  notSold: "This color can't be bought right now.",
  bought: (name: string) => `${name} is yours.`,
} as const;

/** What a color is for, in the order of the characters in the code. */
const PLACES = ['Ground', 'Pattern', 'Frame'] as const;
/** Where the maker begins when the player has the game's own back. */
const FIRST = '001f2';
const READY: ReadonlyArray<readonly [name: string, skin: string | null]> = [
  ['Original', null],
  ['Forest floor', '857e4'],
  ['Night hive', '31df3'],
  ['Deep water', '13469'],
  ['Ember', '2cbe6'],
  ['Old wall', '5f1e2'],
  ['First light', '93bf6'],
];
/** A press that comes sooner after the last one is a double click, or a key held down: it buys nothing. */
const SURE_MS = 600;

/** A button of the maker, and what its choice asks for. */
interface Choice {
  readonly button: HTMLButtonElement;
  readonly name: string;
  readonly locks: readonly SkinLock[];
}

const anyOf = <T>(list: readonly T[]): T => list[Math.floor(Math.random() * list.length)];

export const skinsPanel: LobbyPanel = {
  id: 'skins',
  place: 'skins',
  order: 10,
  mount(ctx: LobbyPanelContext) {
    const account = accountOf(ctx);
    const record = achievementsOfPage();
    const config = configOf(ctx.client);
    const shop = shopOf(ctx);
    /** What is being made; undefined while nothing differs from the player's card back. */
    let made: string | null | undefined;
    /** The character of the code that a color changes. */
    let place: number = SKIN_PLACES.color[0];
    /** What the last press asked the price of. */
    let asked: { readonly item: ShopItem; readonly at: number } | null = null;
    let { got } = record.record;

    const current = () => (made === undefined ? account.state.skin : made);
    const isOpen = (lock: SkinLock) => ('rows' in lock ? lock.rows.every((id) => got[id] !== undefined) : shop.bought?.[lock.item] !== undefined);
    const lockOn = (part: SkinPart, code: string) => SKIN_LOCKS.filter((lock) => lock.part === part && lock.code === code);

    const picture = el('div', { class: 'skins-picture', attrs: { role: 'img' } });
    const hand = el('div', { class: 'skins-hand' });
    const handNote = el('p', { class: 'skins-hand-note' });
    const note = el('p', { class: 'skins-note', attrs: { id: 'skins-note', role: 'status' } });
    const say = (...sentences: string[]) => {
      asked = null;
      note.textContent = sentences.join(' ');
      if (sentences.length > 0) note.scrollIntoView({ block: 'nearest' }); // in a low window it may be out of view
    };
    const make = (skin: string | null) => {
      made = skin;
      say();
      draw();
    };
    /** The code with `code` at `at`. */
    const put = (at: number, code: string) => {
      const skin = current() ?? FIRST;
      make(skin.slice(0, at) + code + skin.slice(at + 1));
    };

    const choices: Choice[] = [];
    function choice(name: string, locks: readonly SkinLock[], take: () => void, attrs: Readonly<Record<string, AttrValue>>, ...content: Child[]): HTMLButtonElement {
      const press = () => {
        const missing = locks.filter((lock) => !isOpen(lock));
        const [first] = missing;
        if (first === undefined) take();
        else if ('item' in first) buy(first.item, name, take);
        else say(howToUnlock(missing));
      };
      const button = el('button', { class: 'skins-choice', attrs: { type: 'button', title: name, ...attrs }, on: { click: press } },
        content, locks.length > 0 && el('span', { class: 'skins-lock' }, emblem('lock', 2)));
      choices.push({ button, name, locks });
      return button;
    }

    function buy(item: ShopItem, name: string, take: () => void): void {
      const price = config.value.shop?.[item];
      const { left } = shop;
      const isSure = asked?.item === item && Date.now() - asked.at > SURE_MS;
      if (price === undefined) say(SKINS_TEXT.notSold);
      else if (account.state.step === 'guest') say(SKINS_TEXT.priceGuest(price));
      else if (left === null) say(SKINS_TEXT.price(price));
      else if (left < price) say(SKINS_TEXT.price(price), SKINS_TEXT.left(left));
      else if (!isSure) {
        say(SKINS_TEXT.price(price), SKINS_TEXT.left(left), SKINS_TEXT.again);
        asked = { item, at: Date.now() };
      } else {
        say();
        void shop.buy(item).then(() => {
          take();
          say(SKINS_TEXT.bought(name));
        }, (error: unknown) => say(accountErrorOf(error).message));
      }
    }

    const patterns = SKIN_PATTERNS.map(([code, name]) =>
      choice(name, lockOn('pattern', code), () => put(SKIN_PLACES.pattern[0], code), { 'data-code': code }, patternPicture(code, 3)));
    const colors = SKIN_COLORS.map(([code, name, color]) =>
      choice(name, lockOn('color', code), () => put(place, code), { 'data-code': code, style: `background:${color}` }));
    const emblems = SKIN_EMBLEMS.map(([code, name, picture]) =>
      choice(name, lockOn('emblem', code), () => put(SKIN_PLACES.emblem[0], code), { 'data-code': code }, picture ? emblem(picture, 3) : name));
    const ready = READY.map(([name, skin]) => choice(name, skin === null ? [] : locksOf(skin), () => make(skin), {}, skinPicture(skin, 2), name));
    const places = SKIN_PLACES.color.map((at, i) => el('button', {
      class: 'lobby-chip',
      attrs: { id: `btn-skin-${PLACES[i].toLowerCase()}`, type: 'button' },
      on: {
        click: () => {
          place = at;
          draw();
        },
      },
    }, PLACES[i]));

    const surprise = () => {
      const open = (part: SkinPart, list: ReadonlyArray<readonly [string, ...unknown[]]>) => list.map(([code]) => code).filter((code) => lockOn(part, code).every(isOpen));
      const ground = anyOf(open('color', SKIN_COLORS));
      make([
        anyOf(open('pattern', SKIN_PATTERNS)),
        ground,
        anyOf(open('color', SKIN_COLORS).filter((code) => code !== ground)), // or the pattern could not be seen
        anyOf(open('color', SKIN_COLORS)),
        anyOf(open('emblem', SKIN_EMBLEMS.slice(1))),
      ].join(''));
    };
    const use = async () => {
      const skin = current();
      try {
        await account.setSkin(skin);
        if (made === skin) made = undefined;
        say(SKINS_TEXT.used);
      } catch (error) {
        say(accountErrorOf(error).message);
      }
    };

    function draw(): void {
      ({ got } = record.record);
      const skin = current();
      const { step, username } = account.state;
      const isSeen = skin === null || username !== null || locksOf(skin).length === 0;
      panel.toggleAttribute('data-unfinished', skin !== account.state.skin); // not kept yet: no restart for an update (ui/UpdateBar.ts)
      picture.replaceChildren(skinPicture(skin, 5));
      picture.setAttribute('aria-label', skinName(skin));
      hand.replaceChildren(...Array.from({ length: 6 }, () => skinPicture(isSeen ? skin : null, 1)));
      handNote.textContent = isSeen ? SKINS_TEXT.hand : unseenText(step);
      for (const { button, name, locks } of choices) {
        const isLocked = !locks.every(isOpen);
        button.classList.toggle('is-locked', isLocked);
        button.setAttribute('aria-label', isLocked ? SKINS_TEXT.locked(name) : name);
      }
      const press = (buttons: readonly HTMLButtonElement[], at: number) => {
        for (const button of buttons) button.setAttribute('aria-pressed', String(button.dataset.code === skin?.[at]));
      };
      press(patterns, SKIN_PLACES.pattern[0]);
      press(colors, place);
      press(emblems, SKIN_PLACES.emblem[0]);
      for (const [i, chip] of places.entries()) chip.setAttribute('aria-pressed', String(SKIN_PLACES.color[i] === place));
    }

    const part = (id: string, heading: string, ...content: Child[]) =>
      el('section', { class: 'skins-part', attrs: { 'aria-labelledby': `skins-${id}` } }, el('h2', { attrs: { id: `skins-${id}` } }, heading), content);
    const row = (kind: string, label: string, buttons: readonly HTMLButtonElement[]) => el('div', { class: ['skins-row', kind], attrs: { role: 'group', 'aria-label': label } }, buttons);
    const panel = el('div', { class: 'skins', attrs: { id: 'lobby-skins' } },
      el('div', { class: 'skins-preview' },
        picture, hand, handNote,
        el('div', { class: 'skins-buttons' },
          el('button', { class: 'btn-flat btn-green', attrs: { id: 'btn-skin-use', type: 'button' }, on: { click: () => void use() } }, SKINS_TEXT.use),
          el('button', { class: 'btn-flat', attrs: { id: 'btn-skin-surprise', type: 'button' }, on: { click: surprise } }, SKINS_TEXT.surprise)),
        note),
      el('div', { class: 'skins-parts' },
        part('pattern', SKINS_TEXT.pattern, row('is-patterns', SKINS_TEXT.pattern, patterns)),
        part('colors', SKINS_TEXT.colors, el('div', { class: 'lobby-chips', attrs: { role: 'group', 'aria-label': 'Color of' } }, places), row('is-colors', SKINS_TEXT.colors, colors)),
        part('emblem', SKINS_TEXT.emblem, row('is-emblems', SKINS_TEXT.emblem, emblems)),
        part('ready', SKINS_TEXT.ready, row('is-ready', SKINS_TEXT.ready, ready))));
    return drawnFrom(ctx, panel, [account, record, shop], draw);
  },
};
