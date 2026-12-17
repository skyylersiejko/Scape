// Items for the shell tests: each draws <div id="<id>"> and logs what happens to it
// ('mount a', 'update a', 'dispose a'). Hooks run after the log line, so a hook that throws
// makes the item fail at that point.

import type { MountedItem } from '../../src/screens/match/chrome';

export interface ProbeHooks<C> {
  mount?(ctx: C): void;
  update?(ctx: C): void;
  dispose?(): void;
}

/** A mount() for a chrome item, a lobby panel or an admin tab. */
export function probe<C>(log: string[], id: string, hooks: ProbeHooks<C> = {}): (ctx: C) => MountedItem {
  return (ctx) => {
    log.push(`mount ${id}`);
    hooks.mount?.(ctx);
    const el = document.createElement('div');
    el.id = id;
    return {
      el,
      update() {
        log.push(`update ${id}`);
        hooks.update?.(ctx);
      },
      dispose() {
        log.push(`dispose ${id}`);
        hooks.dispose?.();
      },
    };
  };
}

export function boom(): never {
  throw new Error('boom');
}

/** How often each entry is in the log. */
export function count(log: readonly string[], entry: string): number {
  return log.filter((line) => line === entry).length;
}
