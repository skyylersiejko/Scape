// Those who want to hear when something changes.

/** The listeners of one thing. What one of them throws is logged, and all after it still hear the news. */
export class Listeners<News extends unknown[] = []> {
  /** One entry per call of add(), so the same function may listen twice. */
  private readonly entries = new Set<{ readonly hear: (...news: News) => void }>();

  /** `thing` says in the log whose listener failed. */
  constructor(private readonly thing: string) {}

  get size(): number {
    return this.entries.size;
  }

  /** Returns the function that ends it. */
  add(hear: (...news: News) => void): () => void {
    const entry = { hear };
    this.entries.add(entry);
    return () => void this.entries.delete(entry);
  }

  tell(...news: News): void {
    for (const entry of [...this.entries]) {
      try {
        // One before it may have ended it a moment ago.
        if (this.entries.has(entry)) entry.hear(...news);
      } catch (error) {
        console.error(`[scape] a listener of ${this.thing} failed:`, error);
      }
    }
  }

  clear(): void {
    this.entries.clear();
  }
}
