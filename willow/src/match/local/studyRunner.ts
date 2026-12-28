// Where Willow's study of a game runs (game/lineage/study.ts): in a worker, so that the page goes on as if nothing
// were happening; where a worker can't start, on the page itself in slices of about SLICE_MS with the page free in
// between. Either way it gives up when a new game begins (`stopped`).
import { study, type StudyInput, type StudyResult } from '../../game/lineage/study';

/** About how long the page lends the study at a time: half a frame, so that nothing on screen stutters. */
export const SLICE_MS = 8;

export interface RunOptions {
  /** A new game has begun: the study is no longer wanted. */
  readonly stopped?: () => boolean;
  /** The worker, or null where none can be made (a test, an old browser). */
  readonly worker?: () => Worker | null;
  /** The page's clock. */
  readonly now?: () => number;
}

/** The worker of this page's build. */
function newWorker(): Worker | null {
  if (typeof Worker === 'undefined') return null;
  try {
    return new Worker(new URL('./study.worker.ts', import.meta.url), { type: 'module' });
  } catch {
    return null;
  }
}

/** The study on the page, a slice at a time. */
function onPage(input: StudyInput, stopped: () => boolean, now: () => number): Promise<StudyResult | null> {
  const run = study(input);
  return new Promise((resolve) => {
    const slice = (): void => {
      if (stopped()) {
        resolve(null);
        return;
      }
      const end = now() + SLICE_MS;
      for (;;) {
        const step = run.next();
        if (step.done) {
          resolve(step.value);
          return;
        }
        if (now() >= end) break;
      }
      setTimeout(slice, 0);
    };
    setTimeout(slice, 0);
  });
}

/** What Willow learns from a game; null when a new game began first. */
export function runStudy(input: StudyInput, opts: RunOptions = {}): Promise<StudyResult | null> {
  const stopped = opts.stopped ?? (() => false);
  const now = opts.now ?? (() => performance.now());
  const worker = (opts.worker ?? newWorker)();
  if (!worker) return onPage(input, stopped, now);
  return new Promise((resolve) => {
    let done = false;
    const finish = (result: Promise<StudyResult | null> | StudyResult | null): void => {
      if (done) return;
      done = true;
      clearInterval(watch);
      worker.terminate();
      void Promise.resolve(result).then(resolve);
    };
    const watch = setInterval(() => {
      if (stopped()) finish(null);
    }, 250);
    worker.onmessage = (event: MessageEvent<StudyResult>) => finish(stopped() ? null : event.data);
    // A worker that fails to load or breaks off: the page does it instead.
    worker.onerror = (event: Event) => {
      event.preventDefault?.();
      finish(onPage(input, stopped, now));
    };
    try {
      worker.postMessage(input);
    } catch {
      finish(onPage(input, stopped, now)); // something of the game that a worker can't take
    }
  });
}
