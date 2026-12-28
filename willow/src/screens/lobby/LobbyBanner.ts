// The banner over the lobby: the game's logo in the middle of a dusk landscape (ui/landscape.ts), on
// its left the clock of the Saturday Cup (ui/cup.ts), the way to the cup's tab, and on its right the
// news that the admins wrote (net/news.ts). Both come with /config, which the page follows anyway. Under
// the clock, where the lobby has room for it, how many have signed up (net/cupSignUp.ts).
//
// Several pieces take turns, 8 seconds each. They stand still while the pointer or the keyboard is in
// them, and for a player who asked the system for less motion; the dots go to any of them. A piece
// may lead to a place inside the game, never anywhere else, and has its button only while the lobby
// can open that place. All of them lie on top of each other in the page, so that the banner is as
// high as the longest one needs and nothing moves when the next one comes.

import type { NewsPlace, NewsSlot } from '../../net/contract';
import type { PageCup } from '../../net/cup';
import type { CupSignUp } from '../../net/cupSignUp';
import { NEWS_GO, newsAt, nextNewsChange, type NewsItem } from '../../net/news';
import { CUP_CLOCK_TEXT, cupHours, followCupClock, leftText, type CupClock } from '../../ui/cup';
import { el } from '../../ui/dom';
import { landscape } from '../../ui/landscape';
import { displayText } from '../../ui/sanitize';
import { SIGN_UP_TEXT } from './CupSignUp';

/** How long one piece stands before the next one comes. */
export const NEWS_TURN_MS = 8_000;
/** setTimeout can't wait longer than 24 days: look again after one. */
const LONGEST_WAIT_MS = 86_400_000;
const LOGO_URL = `${import.meta.env.BASE_URL}cards/Scape_logo.png`;

/** Where the news come from: the page's /config (configOf), or a stand-in (tests). */
export interface NewsSource {
  readonly value: { readonly news: readonly NewsItem[] };
  subscribe(listener: () => void): () => void;
}

/** How many have signed up, and for which cup. */
export type SignUps = Pick<CupSignUp, 'cup' | 'count' | 'subscribe'>;

export interface LobbyBannerOptions {
  /** Null: no news, only the logo. */
  readonly news: NewsSource | null;
  /** Null: no clock. */
  readonly cup: Pick<PageCup, 'now' | 'subscribe'> | null;
  readonly serverNow: () => number;
  /** Whether the lobby can open this place now; asked again by update(). */
  readonly canGo: (place: NewsPlace) => boolean;
  readonly go: (place: NewsPlace) => void;
  readonly lessMotion: () => boolean;
}

export class LobbyBanner {
  readonly el: HTMLElement;
  private readonly cup: HTMLElement;
  private readonly cupLeft = el('span', { class: 'lobby-cup-left' });
  private readonly cupCount = el('span', { class: 'lobby-cup-count' });
  /** What the rest of the clock was drawn for. */
  private cupShown: Pick<CupClock, 'cup' | 'state'> | null = null;
  private signUps: SignUps | null = null;
  private offSignUps = () => {};
  private readonly plate: HTMLElement;
  private readonly stack = el('div', { class: 'lobby-news-stack' });
  private readonly dots: HTMLButtonElement;
  private items: readonly NewsItem[] = [];
  /** The piece on screen; null while there is none. */
  private slot: NewsSlot | null = null;
  private pointerIn = false;
  private focusIn = false;
  private turn: ReturnType<typeof setTimeout> | null = null;
  private change: ReturnType<typeof setTimeout> | null = null;
  private readonly offs: Array<() => void> = [];

  constructor(private readonly options: LobbyBannerOptions) {
    this.cup = el('button', {
      class: 'lobby-cup',
      attrs: { id: 'btn-banner-cup', type: 'button', hidden: true },
      on: { click: () => options.go('cup') },
    });
    this.dots = el('button', {
      class: 'lobby-news-dots',
      attrs: { id: 'btn-lobby-news-next', type: 'button' },
      on: { click: (event) => this.press(event) },
    });
    this.plate = el('section', {
      class: 'lobby-news',
      attrs: { id: 'lobby-news', 'aria-label': 'News', hidden: true },
      on: {
        pointerenter: () => this.hold({ pointerIn: true }),
        pointerleave: () => this.hold({ pointerIn: false }),
        focusin: () => this.hold({ focusIn: true }),
        focusout: () => this.hold({ focusIn: false }),
      },
    }, this.stack, this.dots);
    this.el = el('header', { class: 'lobby-banner', attrs: { id: 'lobby-banner' } },
      landscape(),
      el('div', { class: 'lobby-banner-inner' },
        this.cup,
        el('img', { class: 'lobby-logo', attrs: { src: LOGO_URL, alt: 'Scape', width: 148, height: 148 } }),
        this.plate));
    this.refresh();
    if (options.news) this.offs.push(options.news.subscribe(() => this.refresh()));
    if (options.cup) this.offs.push(followCupClock(options.cup, options.serverNow, (clock) => this.showCup(clock)));
  }

  /** The lobby may be able to open other places than a moment ago. */
  update(): void {
    for (const button of this.stack.querySelectorAll<HTMLButtonElement>('button[data-go]')) {
      button.hidden = !this.options.canGo(button.dataset.go as NewsPlace);
    }
  }

  /** Says from now on how many have signed up; null: no more. */
  follow(signUps: SignUps | null): void {
    if (signUps === this.signUps) return;
    this.offSignUps();
    this.signUps = signUps;
    this.offSignUps = signUps?.subscribe(() => this.showCount()) ?? (() => {});
    this.showCount();
  }

  dispose(): void {
    this.follow(null);
    for (const off of this.offs) off();
    for (const timer of [this.turn, this.change]) if (timer !== null) clearTimeout(timer);
    this.turn = this.change = null;
  }

  /** Called every second: only the time is written each time. */
  private showCup(clock: CupClock | null): void {
    this.cup.hidden = clock === null;
    if (!clock) return;
    this.cupLeft.textContent = leftText(clock.left);
    if (clock.cup === this.cupShown?.cup && clock.state === this.cupShown.state) return;
    this.cupShown = clock;
    this.cup.replaceChildren(el('span', null, CUP_CLOCK_TEXT[clock.state]), this.cupLeft, el('span', null, cupHours(clock.cup)), this.cupCount);
    this.showCount();
  }

  /** The clock's last line. In the hour after a cup the number is the next one's already, and has no place under this clock. */
  private showCount(): void {
    if (this.cupShown === null) return;
    const { cup } = this.cupShown;
    const count = this.signUps?.cup?.k === cup.k ? this.signUps.count : undefined;
    this.cupCount.textContent = count === undefined ? '' : count === null ? SIGN_UP_TEXT.loading : SIGN_UP_TEXT.count(count);
    this.cup.setAttribute('aria-label', `Saturday Cup: ${cupHours(cup)}${typeof count === 'number' ? `. ${SIGN_UP_TEXT.count(count)}` : ''}`);
  }

  /** New settings, or a piece has begun or ended: what counts now. The piece on screen stays if it still counts. */
  private refresh(): void {
    const all = this.options.news?.value.news ?? [];
    const now = this.options.serverNow();
    this.items = newsAt(all, now);
    if (this.change !== null) clearTimeout(this.change);
    const next = nextNewsChange(all, now);
    this.change = next === null ? null : setTimeout(() => this.refresh(), Math.min(next - now, LONGEST_WAIT_MS));

    this.plate.hidden = this.items.length === 0;
    this.stack.replaceChildren(...this.items.map((item) => this.piece(item)));
    this.dots.replaceChildren(...this.items.map(() => el('i')));
    this.dots.hidden = this.items.length < 2;
    this.plate.style.setProperty('--dots', String(this.dots.hidden ? 0 : this.items.length)); // the room they take
    this.update();
    this.show(Math.max(0, this.items.findIndex(({ slot }) => slot === this.slot)));
  }

  private piece({ slot, title, text, go }: NewsItem): HTMLElement {
    return el('article', { class: 'lobby-news-item', attrs: { 'data-slot': slot } },
      el('h2', { class: 'lobby-news-title', attrs: { dir: 'auto' } }, displayText(title)),
      text.trim() === '' ? null : el('p', { class: 'lobby-news-text', attrs: { dir: 'auto' } }, displayText(text)),
      el('div', { class: 'lobby-news-row' }, go && el('button', {
        class: 'btn-gold',
        attrs: { type: 'button', 'data-go': go },
        on: { click: () => this.options.go(go) },
      }, NEWS_GO[go])));
  }

  private show(index: number): void {
    this.slot = this.items[index]?.slot ?? null;
    [...this.stack.children].forEach((piece, i) => piece.classList.toggle('is-on', i === index));
    [...this.dots.children].forEach((dot, i) => dot.classList.toggle('is-on', i === index));
    this.dots.setAttribute('aria-label', `Next news, ${index + 1} of ${this.items.length}`);
    this.wait();
  }

  /** A press on a dot goes there; anywhere else on the dots, and with the keyboard, to the next piece. */
  private press(event: MouseEvent): void {
    const dot = [...this.dots.children].indexOf(event.target as Element);
    this.show(dot >= 0 ? dot : this.after());
  }

  private after(): number {
    return (this.items.findIndex(({ slot }) => slot === this.slot) + 1) % this.items.length;
  }

  private hold(change: { pointerIn?: boolean; focusIn?: boolean }): void {
    Object.assign(this, change);
    this.wait();
  }

  /** Starts the piece's time anew, or stops it. A screen reader is told of a new piece only when the player asked for it. */
  private wait(): void {
    if (this.turn !== null) clearTimeout(this.turn);
    const still = this.items.length < 2 || this.pointerIn || this.focusIn || this.options.lessMotion();
    this.stack.setAttribute('aria-live', still ? 'polite' : 'off');
    this.turn = still ? null : setTimeout(() => this.show(this.after()), NEWS_TURN_MS);
  }
}
