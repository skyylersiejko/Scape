// The clock of one game screen: the time now, and every timer that can still act on
// the game or on what it shows. The screen makes one; a local game's Willow driver
// shares it, so leaving the screen cancels the timers of both at once.
//
// It looks up `Date.now`, `setTimeout` and `setInterval` each time it is called, never
// when this file is imported: the tests and the golden transcripts put their own clock
// in place of the globals.
//
// It does not stop for a pause. A pause banks what is left of the player's wait and
// parks Willow's loops, and that is the driver's to do (WillowDriver.ts).

export class GameClock {
  // Every setTimeout this clock schedules is registered here so `clearAllTimeouts()`
  // can cancel all of them. Previously several were fire-and-forget and kept firing
  // against a screen the player had already left.
  private pendingTimeouts = new Set<ReturnType<typeof setTimeout>>();

  /** Milliseconds, as `Date.now()` has them at this moment. */
  now(): number {
    return Date.now();
  }

  delay(ms: number): Promise<void> {
    return new Promise(resolve => { this.later(resolve, ms); });
  }

  // ── Timeout bookkeeping ────────────────────────────────────────────────────

  /**
   * `setTimeout` that registers itself so `clearAllTimeouts()` can cancel it. Every
   * deferred action of the screen and of Willow goes through here; otherwise a screen
   * the player has left keeps mutating state behind a new game.
   */
  later(fn: () => void, ms: number): ReturnType<typeof setTimeout> {
    const id = setTimeout(() => {
      this.pendingTimeouts.delete(id);
      fn();
    }, ms);
    this.pendingTimeouts.add(id);
    return id;
  }

  clearLater(id: ReturnType<typeof setTimeout> | null): void {
    if (id === null) return;
    clearTimeout(id);
    this.pendingTimeouts.delete(id);
  }

  clearAllTimeouts(): void {
    for (const id of this.pendingTimeouts) clearTimeout(id);
    this.pendingTimeouts.clear();
  }

  /** `setInterval`. Whoever starts one stops it with `clearEvery`: `clearAllTimeouts()` leaves it running. */
  every(fn: () => void, ms: number): ReturnType<typeof setInterval> {
    return setInterval(fn, ms);
  }

  clearEvery(id: ReturnType<typeof setInterval>): void {
    clearInterval(id);
  }
}
