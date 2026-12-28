// Where the strong Willow thinks about a move (game/lookahead.ts): in a worker, so that the board goes on as if nothing
// were happening; where a worker can't start, on the page in slices of SLICE_MS with the page free in between.
//
// She has until THINK_MS. What is proved by then counts: a better move, or else her own. The worker stays for the whole
// game, since starting one takes longer than most moves; one that is still busy with an old position is ended.
import type { GameState } from '../../types';
import type { GameAction, Uid } from '../../game/actions/types';
import { lookAhead } from '../../game/lookahead';
import { SLICE_MS } from './studyRunner';

type Moves = readonly GameAction[];

export interface Question { readonly id: number; readonly state: GameState; readonly uid: Uid; readonly own: Moves }
export interface Answer { readonly id: number; readonly moves: Moves; readonly done: boolean }

/** The longest she thinks about one move. */
export const THINK_MS = 1500;

/** One thought: `best` is what is proved so far. */
export interface Thought {
  readonly state: GameState;
  readonly best: Moves;
  readonly done: boolean;
}

export interface ThinkerOptions {
  /** The worker, or null where none can be made (a test, an old browser). */
  readonly worker?: () => Worker | null;
  readonly now?: () => number;
}

/** The worker of this page's build. */
function newWorker(): Worker | null {
  if (typeof Worker === 'undefined') return null;
  try {
    return new Worker(new URL('./think.worker.ts', import.meta.url), { type: 'module' });
  } catch {
    return null;
  }
}

export class Thinker {
  private worker: Worker | null = null;
  /** No worker works here: the page does it. */
  private onPage = false;
  private asked = 0;
  private slice: ReturnType<typeof setTimeout> | null = null;
  private thought: { readonly state: GameState; readonly uid: Uid; readonly own: Moves; best: Moves; done: boolean; readonly tell: () => void } | null = null;
  private readonly make: () => Worker | null;
  private readonly now: () => number;

  constructor(options: ThinkerOptions = {}) {
    this.make = options.worker ?? newWorker;
    this.now = options.now ?? (() => performance.now());
  }

  /** She begins to think about `state`, where by herself she would make `own`. `done` is called once she is through. */
  begin(state: GameState, uid: Uid, own: Moves, done: () => void): Thought {
    this.stop();
    const thought = (this.thought = { state, uid, own, best: own, done: false, tell: done });
    if (!this.onPage) this.worker ??= this.start();
    if (!this.worker) {
      this.here();
      return thought;
    }
    try {
      this.worker.postMessage({ id: ++this.asked, state, uid, own } satisfies Question);
    } catch {
      this.instead(); // something of the game that a worker can't take
    }
    return thought;
  }

  /** What she was thinking about is over. */
  stop(): void {
    if (this.slice !== null) clearTimeout(this.slice);
    this.slice = null;
    if (this.thought && !this.thought.done) this.end();
    this.thought = null;
  }

  dispose(): void {
    this.stop();
    this.end();
  }

  private end(): void {
    this.worker?.terminate();
    this.worker = null;
  }

  private start(): Worker | null {
    const worker = this.make();
    if (!worker) {
      this.onPage = true;
      return null;
    }
    worker.onmessage = ({ data }: MessageEvent<Answer>) => {
      if (data.id === this.asked) this.hear(data.moves, data.done);
    };
    worker.onerror = (event: Event) => {
      event.preventDefault?.();
      if (worker !== this.worker) return;
      this.instead();
    };
    return worker;
  }

  /** The worker failed to load or broke off: from now on the page does it. */
  private instead(): void {
    this.onPage = true;
    this.end();
    if (this.thought && !this.thought.done) this.here();
  }

  private hear(moves: Moves, done: boolean): void {
    if (!this.thought || this.thought.done) return;
    this.thought.best = moves;
    if (!done) return;
    this.thought.done = true;
    this.thought.tell();
  }

  /** On the page, a slice at a time. */
  private here(): void {
    const { state, uid, own } = this.thought!;
    const run = lookAhead(state, uid, own);
    const next = (): void => {
      this.slice = null;
      const end = this.now() + SLICE_MS;
      do {
        let moves = this.thought?.best ?? own;
        let done = true;
        try {
          const step = run.next();
          moves = step.value;
          done = step.done === true;
        } catch (error) {
          console.warn('Willow:', error);
        }
        // Out here: what goes wrong in the move that follows is no failure of the thought.
        this.hear(moves, done);
        if (done) return;
      } while (this.now() < end);
      this.slice = setTimeout(next, 0);
    };
    this.slice = setTimeout(next, 0);
  }
}
