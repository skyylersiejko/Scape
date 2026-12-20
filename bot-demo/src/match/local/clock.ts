// The clock of one game screen: the time now, and every timer that can still act on
// the game or on what it shows. The screen makes one; Willow's driver shares it in a
// local game, so leaving the screen cancels the timers of both at once.
//
// It looks up `Date.now` and `setTimeout` each time it is called, never when this file
// is imported: the tests and the golden transcripts put their own clock in place of the
// globals.

export class GameClock {
  private pending = new Set<ReturnType<typeof setTimeout>>();

  /** Milliseconds, as `Date.now()` has them at this moment. */
  now(): number {
    return Date.now();
  }

  /**
   * `setTimeout` that can be cancelled with all the others. Every deferred action of the
   * screen and of Willow goes through here: otherwise a screen that the player has left
   * would go on acting behind a new game.
   */
  later(fn: () => void, ms: number): ReturnType<typeof setTimeout> {
    const id = setTimeout(() => {
      this.pending.delete(id);
      fn();
    }, ms);
    this.pending.add(id);
    return id;
  }

  clearLater(id: ReturnType<typeof setTimeout> | null): void {
    if (id === null) return;
    clearTimeout(id);
    this.pending.delete(id);
  }

  clearAllTimeouts(): void {
    for (const id of this.pending) clearTimeout(id);
    this.pending.clear();
  }
}
