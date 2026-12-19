/**
 * The game shows only the last lines of its log (GameScreen's buildLog puts them
 * into #game-log on every render), each as the game wrote it in `data-line` and
 * in the screen's words as its text. To get the whole log from the DOM, an
 * observer installed before the app starts records the #game-log window of every
 * render, including renders that are replaced again within the same task (their
 * detached nodes still hold the lines). LogMerger then stitches the windows back
 * into one append-only list.
 */

export interface LogRecorderState {
  windows: string[][];
  last: string;
}

/** In-page (init script). Self-contained: no references outside its body. */
export function installLogRecorder(): void {
  const w = window as unknown as { __willowLog?: LogRecorderState };
  if (w.__willowLog) return;
  const state: LogRecorderState = { windows: [], last: '' };
  w.__willowLog = state;
  const read = (list: Element): string[] =>
    Array.from(list.querySelectorAll('.game-log-entry'), (e) => e.getAttribute('data-line') ?? '');
  const push = (lines: string[]): void => {
    const key = JSON.stringify(lines);
    if (key === state.last) return;
    state.last = key;
    state.windows.push(lines);
  };
  const visit = (node: Node): void => {
    if (node.nodeType !== 1) return;
    const el = node as Element;
    const list = el.matches('#game-log') ? el : el.querySelector('#game-log');
    if (list) push(read(list));
  };
  const observer = new MutationObserver((records) => {
    for (const r of records) r.addedNodes.forEach(visit);
    const live = document.getElementById('game-log');
    if (live) push(read(live));
  });
  observer.observe(document, { childList: true, subtree: true });
}

/**
 * Rebuilds the full log from successive windows. For each window it assumes the
 * fewest new lines that make the window's head equal the known log's tail. That
 * is exact unless a window is made of a repeating pattern, which the game's log
 * lines (turn numbers, card names) do not produce in practice; either way the
 * result is the same on every run, which is what the golden needs.
 */
export class LogMerger {
  readonly lines: string[] = [];

  /** Feed one window (oldest line first). Returns the lines it added. */
  push(window: readonly string[]): string[] {
    const n = window.length;
    for (let added = 0; added <= n; added++) {
      const keep = n - added;
      if (keep > this.lines.length) continue;
      const offset = this.lines.length - keep;
      let same = true;
      for (let i = 0; i < keep; i++) {
        if (window[i] !== this.lines[offset + i]) {
          same = false;
          break;
        }
      }
      if (same) {
        const fresh = window.slice(keep);
        this.lines.push(...fresh);
        return fresh;
      }
    }
    return [];
  }
}
