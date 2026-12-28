// Shows effects (derive.ts) in a layer of its own over the board and its windows. The board is drawn anew with every
// move, so nothing here moves a card of the board: pictures of cards fly in the layer, which takes no click and is gone
// when they have landed. Only transforms and opacity, so the browser draws the board once, not in every frame.
import { CARD_DEFS } from '../game/constants';
import type { Fx, Spot, Who } from './derive';
import '../styles/fx.css';

const FLIGHT = 320;
const LUNGE = 340;
const CARD_W = 72;
const CARD_H = 102;

interface Mark { readonly x: number; readonly y: number; readonly size: number; readonly w: number; readonly h: number; readonly defId: string | null }

const PLACES: Readonly<Record<Who, Readonly<Record<Spot['zone'], string>>>> = {
  me: {
    deck: '#my-deck', hand: '#hand-cards', yard: '#btn-my-yard', exile: '#btn-my-yard', stack: '.stack-pile, .stack-card-preview, .stack-popup, .center-phase-banner',
    play: '#my-being-zone', ritual: '#ritual-zone', ancient: '.player-area .ancient-col',
  },
  them: {
    deck: '#opp-deck', hand: '.opp-hand-cards', yard: '#btn-opp-yard', exile: '#btn-opp-yard', stack: '.stack-pile, .stack-card-preview, .stack-popup, .center-phase-banner',
    play: '#opp-being-zone', ritual: '.opponent-area', ancient: '.opponent-area .ancient-col',
  },
};
const WILL_POWER: Readonly<Record<Who, string>> = { me: '.my-wp-circle', them: '.opp-wp-circle' };

export class Motion {
  private layer: HTMLElement | null = null;
  /** The cards of the board that wait unseen for their picture to land, and until when. */
  private readonly unseen = new Map<string, number>();

  /** Where a card of the hand lay when the player played it: by the time the move is made the hand is tucked in. */
  private left: { readonly id: string; readonly mark: Mark | null } | null = null;

  constructor(private readonly board: HTMLElement) {}

  leaves(id: string): void {
    this.left = { id, mark: this.mark({ who: 'me', zone: 'hand', id }) };
  }

  /** Call before the board is drawn anew, with what is about to happen; and what it returns once it has been. */
  prepare(fx: readonly Fx[]): () => void {
    if (typeof this.board.animate !== 'function' || document.hidden) return () => {};
    const was = fx.map(f => (f.k === 'fly' ? this.start(f.from) : f.k === 'die' || f.k === 'number' ? this.mark(f.on) : f.k === 'clash' ? this.mark(f.attacker) : null));
    const against = fx.map(f => (f.k === 'clash' ? this.mark(f.against) : null));
    return () => {
      const lunging = new Map(fx.flatMap((f, i) => (f.k === 'clash' && was[i] && against[i] ? [[f.attacker.id, f.at + LUNGE] as const] : [])));
      fx.forEach((f, i) => {
        const from = was[i];
        switch (f.k) {
          case 'fly': return from && this.fly(f.defId, from, f.to, f.at);
          case 'die': return from && this.die(f.defId, from, f.at, lunging.get(f.on.id));
          case 'number': return this.number(this.mark(f.on) ?? from, f.n, f.at);
          case 'clash': return from && against[i] && this.clash(from, against[i], f.attacker, f.at);
          case 'glow': return this.glow(f.on === 'board' ? 'board' : this.mark(f.on), f.at);
        }
      });
    };
  }

  /** The board has been drawn anew: the cards that wait are other elements now. */
  redrawn(): void {
    const now = performance.now();
    for (const [id, until] of this.unseen) {
      if (until > now) this.fade(id, until - now);
      else this.unseen.delete(id);
    }
  }

  clear(): void {
    this.unseen.clear();
    this.layer?.remove();
    this.layer = null;
  }

  private fly(defId: string | null, from: Mark, to: Spot, at: number): void {
    const end = this.mark(to);
    if (!end || Math.hypot(end.x - from.x, end.y - from.y) < 8) return;
    this.hide(to, at + FLIGHT);
    this.run(this.picture(defId), [{ transform: put(from), opacity: 1 }, { transform: put(end), opacity: 1 }], { duration: FLIGHT, delay: at, easing: 'cubic-bezier(.3,0,.3,1)', fill: 'both' });
  }

  private die(defId: string, on: Mark, at: number, lunged: number | undefined): void {
    this.run(this.picture(defId), [
      { transform: put(on), opacity: 1 }, { transform: put(on, 0.9), opacity: 0.9, offset: 0.3 }, { transform: put(on, 0.6, 14), opacity: 0 },
    ], { duration: 420, delay: lunged ?? at, fill: lunged === undefined ? 'both' : 'forwards' }, lunged !== undefined);
  }

  private number(on: Mark | null, n: number, at: number): void {
    if (!on) return;
    const text = document.createElement('span');
    text.className = `fx-number ${n < 0 ? 'is-loss' : 'is-gain'}`;
    text.textContent = `${n < 0 ? '−' : '+'}${Math.abs(n)}`;
    // It rises; at the top of the window, where it would leave it, it sinks.
    const way = on.y < 90 ? 44 : -44;
    const place = (dy: number, scale: number): string => `translate(${on.x}px, ${on.y + dy}px) translate(-50%, -50%) scale(${scale})`;
    this.run(text, [
      { transform: place(0, 0.6), opacity: 0 }, { transform: place(way * 0.3, 1.2), opacity: 1, offset: 0.15 },
      { transform: place(way * 0.8, 1), opacity: 1, offset: 0.7 }, { transform: place(way, 1), opacity: 0 },
    ], { duration: 1000, delay: at, fill: 'both' });
  }

  private clash(from: Mark, to: Mark, attacker: Spot, at: number): void {
    const reach: Mark = { ...from, x: from.x + (to.x - from.x) * 0.55, y: from.y + (to.y - from.y) * 0.55 };
    this.hide(attacker, at + LUNGE);
    this.run(this.picture(from.defId), [{ transform: put(from) }, { transform: put(reach), offset: 0.5 }, { transform: put(from) }], { duration: LUNGE, delay: at, easing: 'ease-in', fill: 'both' });
    const spark = document.createElement('div');
    spark.className = 'fx-spark';
    const place = (scale: number): string => `translate(${(reach.x + to.x) / 2}px, ${(reach.y + to.y) / 2}px) translate(-50%, -50%) scale(${scale})`;
    this.run(spark, [{ transform: place(0.3), opacity: 1 }, { transform: place(1.3), opacity: 0 }], { duration: 220, delay: at + LUNGE / 2, fill: 'forwards' }, true);
  }

  private glow(on: Mark | 'board' | null, at: number): void {
    if (!on) return;
    const ring = document.createElement('div');
    ring.className = on === 'board' ? 'fx-flash' : 'fx-ring';
    if (on !== 'board') {
      ring.style.width = `${on.w}px`;
      ring.style.height = `${on.h}px`;
      ring.style.transform = `translate(${on.x}px, ${on.y}px) translate(-50%, -50%)`;
    }
    this.run(ring, [{ opacity: 0 }, { opacity: 1, offset: 0.3 }, { opacity: 0 }], { duration: 600, delay: at, fill: 'both' });
  }

  /** `late`: it is not to be seen before its time comes. */
  private run(node: HTMLElement, frames: Keyframe[], timing: KeyframeAnimationOptions, late = false): void {
    if (!this.layer) {
      this.layer = document.createElement('div');
      this.layer.className = 'fx-layer';
      this.layer.setAttribute('aria-hidden', 'true');
      document.body.append(this.layer);
    }
    if (late) node.classList.add('is-late');
    this.layer.append(node);
    const animation = node.animate(frames, timing);
    const gone = (): void => {
      node.remove();
      if (this.layer?.childElementCount === 0) this.clear();
    };
    animation.onfinish = gone;
    animation.oncancel = gone;
  }

  /** The card of the board itself waits unseen until its picture has landed. */
  private hide(spot: Spot, until: number): void {
    if (spot.id === undefined) return;
    this.unseen.set(spot.id, performance.now() + until);
    this.fade(spot.id, until);
  }

  private fade(id: string, duration: number): void {
    this.card(id)?.animate([{ opacity: 0 }, { opacity: 0 }], { duration });
  }

  private picture(defId: string | null): HTMLElement {
    const card = document.createElement('div');
    card.className = 'fx-card';
    const url = defId === null ? this.board.querySelector<HTMLImageElement>('#opp-deck .pile-back')?.src : CARD_DEFS[defId]?.imageUrl;
    if (url) {
      const img = document.createElement('img');
      img.src = url;
      img.alt = '';
      if (defId === null) img.className = 'is-back';
      card.append(img);
    }
    return card;
  }

  /** The card on the board, not one of a window over it. */
  private card(id: string): HTMLElement | null {
    if (!/^[\w-]+$/.test(id)) return null;
    return [...this.board.querySelectorAll<HTMLElement>(`.card[data-id="${id}"]`)].find(c => !c.closest('.overlay')) ?? null;
  }

  private start(from: Spot): Mark | null {
    const left = this.left;
    if (left === null || from.id !== left.id || from.zone !== 'hand') return this.mark(from);
    this.left = null;
    return left.mark;
  }

  /** The first of `selectors` that is there, in their order. */
  private place(selectors: string): HTMLElement | null {
    for (const one of selectors.split(', ')) {
      const node = this.board.querySelector<HTMLElement>(one);
      if (node) return node;
    }
    return null;
  }

  private mark(spot: Spot | Who): Mark | null {
    const node = typeof spot === 'string' ? this.board.querySelector<HTMLElement>(WILL_POWER[spot])
      : (spot.id !== undefined ? this.card(spot.id) : null) ?? this.place(PLACES[spot.who][spot.zone]);
    if (!node) return null;
    const { left, top, width: w, height: h } = node.getBoundingClientRect();
    const [x, y] = [left + w / 2, top + h / 2];
    if (w === 0 || x < 0 || y < -h || x > innerWidth || y > innerHeight + h) return null;
    return { x, y, w, h, size: Math.min(1.5, Math.max(0.4, Math.max(w, h) / CARD_H)), defId: node.dataset.def ?? null };
  }
}

/** The transform that lays a picture of a card on `m`. */
const put = (m: Mark, scale = 1, dy = 0): string =>
  `translate(${m.x - CARD_W / 2}px, ${m.y - CARD_H / 2 + dy}px) scale(${(m.size * scale).toFixed(3)})`;
