// Plumbing shared by the resilience watchers: their options and handle, a
// read model with subscribers, and a driver that folds re-entrant calls into
// one more pass. Owner during Phase 0: `match-resilience`.
import type { ClaimAttempt } from './claimer';
import type { TriggerOptions } from './triggers';

export interface WatchOptions extends TriggerOptions {
  readonly logger?: Pick<Console, 'warn' | 'info'>;
  /** Called after each claim attempt has settled (logging, tests). */
  readonly onAttempt?: (attempt: ClaimAttempt) => void;
}

/** A running watcher: its read model and its disposer. */
export interface Watcher<V> {
  /** The current read model. */
  view(): V;
  /** Called whenever the view changes (not at once: read view() first). Returns the unsubscribe function. */
  subscribe(listener: (view: V) => void): () => void;
  /** Looks again now. It also does on every session change, clock-offset change and visibility change. */
  refresh(): void;
  /**
   * The disposer: stops for good, with no further claims (one already in
   * flight is left to the session). Leaves the session running. Idempotent.
   */
  dispose(): void;
}

/** A read model: holds the latest view and tells subscribers when it changes. */
export class ViewHub<V extends object> {
  private current: V;
  private readonly listeners = new Set<(view: V) => void>();

  constructor(initial: V, private readonly log: Pick<Console, 'warn'>) {
    this.current = initial;
  }

  get(): V {
    return this.current;
  }

  /** Stores `next` and notifies subscribers, unless every field is unchanged. */
  set(next: V): void {
    if (sameFields(this.current, next)) return;
    this.current = next;
    for (const listener of [...this.listeners]) {
      try {
        listener(next);
      } catch (e) {
        this.log.warn('[scape] resilience listener threw:', e instanceof Error ? e.message : String(e));
      }
    }
  }

  /** Called on every change (not now: read get() first). Returns the unsubscribe function. */
  subscribe(listener: (view: V) => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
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
