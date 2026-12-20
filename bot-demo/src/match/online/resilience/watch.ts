// Plumbing shared by the resilience watchers: their options and handle, a
// read model with subscribers, and a driver that folds re-entrant calls into
// one more pass.
import { Listeners } from '../../../net/listeners';
import type { TriggerOptions } from './triggers';

export interface WatchOptions extends TriggerOptions {
  readonly logger?: Pick<Console, 'warn' | 'info'>;
}

/** A running watcher: its read model and its disposer. */
export interface Watcher<V> {
  /** The current read model. */
  view(): V;
  /** Called whenever the view changes (not at once: read view() first). Returns the unsubscribe function. */
  subscribe(listener: (view: V) => void): () => void;
  /**
   * The disposer: stops for good, with no further claims (one already in
   * flight is left to the session). Leaves the session running. Idempotent.
   */
  dispose(): void;
}

/** A read model: holds the latest view and tells subscribers when it changes. */
export class ViewHub<V extends object> {
  private readonly listeners: Listeners<[V]>;

  /** `thing` says in the log whose listener failed. */
  constructor(private current: V, thing: string) {
    this.listeners = new Listeners(thing);
  }

  get(): V {
    return this.current;
  }

  /** Stores `next` and notifies subscribers, unless every field is unchanged. */
  set(next: V): void {
    if (sameFields(this.current, next)) return;
    this.current = next;
    this.listeners.tell(next);
  }

  /** Called on every change (not now: read get() first). Returns the unsubscribe function. */
  subscribe(listener: (view: V) => void): () => void {
    return this.listeners.add(listener);
  }

  clear(): void {
    this.listeners.clear();
  }
}

/** Shallow equality of two views (their fields are primitives). */
export function sameFields(x: object, y: object): boolean {
  if (x === y) return true;
  const a = x as Record<string, unknown>;
  const b = y as Record<string, unknown>;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((k) => Object.is(a[k], b[k]));
}

/** Wraps `run` so that calls made while it runs become one more pass afterwards. Errors are logged. */
export function serial(run: () => void, log: Pick<Console, 'warn'>): () => void {
  let running = false;
  let again = false;
  return () => {
    if (running) {
      again = true;
      return;
    }
    running = true;
    try {
      do {
        again = false;
        run();
      } while (again);
    } catch (e) {
      log.warn('[scape] resilience watcher error:', e instanceof Error ? e.message : String(e));
    } finally {
      running = false;
    }
  };
}
