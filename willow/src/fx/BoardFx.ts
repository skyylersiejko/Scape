// The sounds and animations of one game screen: it listens for the first press, and is told of every change of the game.
// Whatever goes wrong in here stays in here: no effect can stop a move.
import type { Uid } from '../game/actions/types';
import { derive, type Change, type Fx } from './derive';
import { Motion } from './motion';
import { fxSettings } from './settings';
import type { SoundName } from './sounds';
import { Synth } from './synth';

/** More changes than this at once are a match catching up: only the last is shown. */
const MOST_AT_ONCE = 4;
/** The jingle comes this long after the Ancients. They are on the screen by then: the first sound of all can hold a page up for a fifth of a second. */
const JINGLE_AFTER_MS = 150;

function safely<T>(run: () => T, otherwise: T): T {
  try {
    return run();
  } catch (e) {
    console.warn('An effect failed:', e);
    return otherwise;
  }
}

export class BoardFx {
  private readonly motion: Motion;
  private waiting: Array<{ fx: readonly Fx[]; show: () => void }> = [];
  private closed = false;

  constructor(private readonly board: HTMLElement, private readonly me: Uid, private readonly synth = new Synth()) {
    this.motion = new Motion(board);
    document.addEventListener('pointerdown', this.wake, true);
    document.addEventListener('keydown', this.wake, true);
    document.addEventListener('visibilitychange', this.hidden);
    board.addEventListener('click', this.pressed, true);
  }

  /** Call before the board is drawn with the change, and what it returns after. */
  change(change: Change): () => void {
    return safely(() => {
      const fx = derive(change, this.me);
      if (fx.length === 0) return () => {};
      const show = fxSettings().motion ? this.motion.prepare(fx) : () => {};
      return () => {
        this.waiting.push({ fx, show });
        if (this.waiting.length === 1) queueMicrotask(() => this.flush());
      };
    }, () => {});
  }

  /** The player plays this card of their hand: its picture starts where it lies now. */
  leaves(cardId: string): void {
    safely(() => this.motion.leaves(cardId), undefined);
  }

  /** The board has been drawn anew. */
  redrawn(): void {
    safely(() => this.motion.redrawn(), undefined);
  }

  /**
   * The Ancient choice opens: the starting jingle. The press that led here came before this screen listened for one. On a
   * page that was never pressed (loaded anew in the middle of the choice) it is left out: the browser would keep it back.
   */
  opens(): void {
    if (navigator.userActivation?.hasBeenActive === false) return;
    setTimeout(() => {
      if (this.closed) return;
      this.wake();
      this.play('opening');
    }, JINGLE_AFTER_MS);
  }

  /** The player's move was refused. */
  refused(): void {
    this.play('refused');
  }

  /** The player's rope begins to burn. */
  rope(): void {
    this.play('rope');
  }

  /** The settings changed: what is switched off stops at once. */
  settingsChanged(): void {
    const { sound, motion } = fxSettings();
    if (!motion) this.motion.clear();
    if (sound) safely(() => this.synth.wake(), undefined);
    else this.synth.hush();
    this.play('press');
  }

  dispose(): void {
    this.closed = true;
    document.removeEventListener('pointerdown', this.wake, true);
    document.removeEventListener('keydown', this.wake, true);
    document.removeEventListener('visibilitychange', this.hidden);
    this.board.removeEventListener('click', this.pressed, true);
    this.motion.clear();
    safely(() => this.synth.close(), undefined);
  }

  private flush(): void {
    const all = this.waiting;
    this.waiting = [];
    if (this.closed) return;
    for (const { fx, show } of all.length > MOST_AT_ONCE ? all.slice(-1) : all) {
      safely(show, undefined);
      for (const f of fx) if (f.k === 'sound') this.play(f.name, f.at);
    }
  }

  private play(name: SoundName, delay = 0): void {
    safely(() => {
      const { sound, volume } = fxSettings();
      if (sound) this.synth.play(name, volume, delay);
    }, undefined);
  }

  private readonly wake = (): void => {
    if (fxSettings().sound) safely(() => this.synth.wake(), undefined);
  };

  private readonly hidden = (): void => {
    if (!document.hidden) return;
    this.motion.clear();
    this.synth.hush();
  };

  private readonly pressed = (e: Event): void => {
    // The buttons of the settings play for themselves, once they have changed something.
    const button = e.target instanceof Element ? e.target.closest('button') : null;
    if (button && !button.hasAttribute('data-fx-setting')) this.play('press');
  };
}
