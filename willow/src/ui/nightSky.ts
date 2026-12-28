// The sky over the Ancient choice (the owner, 28 Dec 2026): a purple night with clouds, stars that drift across it, the
// nearer the faster, and now and then a shooting star. The page draws it itself on a canvas, one pixel of it to an art
// pixel, as the start screen's landscape (landscape.ts); the stylesheet says how large such a pixel is (picker.css: --px).
import { el } from './dom';
import { chance } from './landscape';

const TICKS_A_SECOND = 12;
/** The night, from the top of the sky down. */
const NIGHT = ['#0e0726', '#150a37', '#1f104b', '#2a165f', '#391d74', '#4c2888'];
/** Where two of its colours meet they are mixed, in squares of 4 x 4 pixels (Bayer's order). */
const MIX = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];
/** The stars, from the farthest to the nearest: ticks for one pixel to the left, how many in 10,000 pixels, their colour, the colour of their arms. */
const STARS: ReadonlyArray<readonly [ticks: number, many: number, color: string, arms?: string]> = [
  [8, 34, '#6a54ad'], [5, 16, '#a893e0'], [3, 5, '#e6dcff', '#5a41a0'], [2, 2.4, '#ffffff', '#a893e0'],
];
/** A shooting star crosses the top of the sky at the end of every hundred ticks: its tail, from its head on. */
const SHOT_EVERY = 100;
const SHOT_LASTS = 24;
const TAIL = ['#ffffff', '#ffffff', '#d6cdee', '#d6cdee', '#d6cdee', '#7d63c9', '#7d63c9', '#7d63c9', '#7d63c9'];

/** A colour as a canvas keeps it: four bytes, red first. */
function bytes(color: string): number {
  const n = Number.parseInt(color.slice(1), 16);
  return (0xff000000 | (n & 0xff) << 16 | (n & 0xff00) | n >> 16) >>> 0;
}

export class NightSky {
  readonly element = el('canvas', { class: 'night-sky', attrs: { 'aria-hidden': 'true' } });
  /** The night without its stars: painted once for each size, of which it has none yet (a new canvas has one: 300 x 150). */
  private readonly night = el('canvas', { attrs: { width: 0, height: 0 } });
  /** How far the stars are. They begin where no shooting star is about: so the sky looks when it stands still. */
  private tick = 40;
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly size = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => this.fit());

  /** Puts it behind all that `place` shows, and lets it move or not. Put in again after a drawing, it goes on where it was. */
  show(place: HTMLElement, moves: boolean): void {
    place.prepend(this.element);
    this.size?.observe(place);
    this.fit();
    if (!moves) this.stop();
    else this.timer ??= setInterval(() => this.step(), 1000 / TICKS_A_SECOND);
  }

  dispose(): void {
    this.stop();
    this.size?.disconnect();
    this.element.remove();
  }

  private stop(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
  }

  private step(): void {
    if (document.hidden) return;
    this.tick += 1;
    this.paint();
  }

  /** As large as its place, in whole art pixels. */
  private fit(): void {
    const { element, night } = this;
    const place = element.parentElement;
    const px = Number.parseFloat(getComputedStyle(element).getPropertyValue('--px')) || 3;
    const [width, height] = [Math.ceil((place?.clientWidth ?? 0) / px), Math.ceil((place?.clientHeight ?? 0) / px)];
    if (width === 0 || height === 0) return; // not on the page yet
    if (night.width !== width || night.height !== height) {
      for (const canvas of [element, night]) Object.assign(canvas, { width, height });
      this.paintNight();
    }
    Object.assign(element.style, { width: `${width * px}px`, height: `${height * px}px` });
    this.paint();
  }

  private paintNight(): void {
    const { width, height } = this.night;
    const g = this.night.getContext('2d');
    if (!g) return;
    const picture = g.createImageData(width, height);
    const dots = new Uint32Array(picture.data.buffer);
    const colors = NIGHT.map(bytes);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const cloud = Math.sin(x / 37 + y / 23) + Math.sin(x / 61 - y / 17 + 2) + Math.sin(x / 19 + y / 41 + 4) * 0.5;
        const shade = y / height * 4.2 + cloud * 0.45 + (MIX[y % 4 * 4 + x % 4]! / 16 - 0.5) * 0.6 + 0.5;
        dots[y * width + x] = colors[Math.max(0, Math.min(colors.length - 1, Math.floor(shade)))]!;
      }
    }
    g.putImageData(picture, 0, 0);
  }

  private paint(): void {
    const { width, height } = this.element;
    const g = this.element.getContext('2d');
    if (!g || this.night.width === 0) return; // no night yet: fit() comes first, and paints
    const px = (color: string, x: number, y: number, wide = 1, high = 1) => {
      g.fillStyle = color;
      g.fillRect(x, y, wide, high);
    };
    g.drawImage(this.night, 0, 0);
    STARS.forEach(([ticks, many, color, arms], layer) => {
      const nearest = layer === STARS.length - 1;
      // They come in at the right edge once they have gone out at the left one: with their arms, 4 pixels beyond it.
      const span = width + 8;
      for (let i = 0; i < width * height * many / 10_000; i += 1) {
        const n = layer * 1000 + i;
        const across = Math.floor(chance(n) * span) - Math.floor(this.tick / ticks);
        const [x, y] = [(across % span + span) % span - 4, Math.floor(chance(n + 500) * height)];
        const cross = (ink: string, arm: number) => {
          px(ink, x - arm, y, 2 * arm + 1);
          px(ink, x, y - arm, 1, 2 * arm + 1);
        };
        // Now and then one of the nearest flares up, each in its own time.
        const flares = nearest && (this.tick + i * 29) % 90 < 14;
        if (arms) cross(arms, flares ? 2 : 1);
        if (flares) cross('#ffffff', 1);
        px(arms && i % 4 === 0 ? '#ffe9b0' : color, x, y);
      }
    });

    const shot = Math.floor(this.tick / SHOT_EVERY);
    const age = this.tick % SHOT_EVERY - (SHOT_EVERY - SHOT_LASTS);
    if (age < 0) return;
    const [x, y] = [Math.floor(width * (0.6 + chance(shot) * 0.5)) - age * 8, Math.floor(height * chance(shot + 50) * 0.16) + age * 2];
    TAIL.forEach((color, i) => px(color, x + i * 4, y - i, 4));
    px('#ffffff', x + 1, y - 1, 2, 3);
  }
}
