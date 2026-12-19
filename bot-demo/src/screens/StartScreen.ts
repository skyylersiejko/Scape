// Start screen: logo, Start (Play vs Willow), Play Online and the Willow widget.
//
// Moved out of main.ts for the router. The markup, ids and texts of the existing
// elements are unchanged (the single-player E2E tests select them); the additions are the
// Play Online button (#btn-play-online) after Start, and the lobby's dusk landscape behind
// everything. The Willow widget asks before a reset, and says a file is not a model, in the
// game's own dialog (ui/CardActionSheet.ts) rather than with confirm() and alert().
//
// Before all of that, when there is one: the online match this browser has left and not seen the
// result of (#match-waiting). The page and the desktop app open here after a restart, while that
// match goes on. Without such a match the screen is exactly what it was.

import { WillowAI } from '../game/ai';
import { browserStore, type KeyValueStore } from '../match/online/storage';
import { LIMITS, SECRET_STORAGE_PREFIX, isMatchId, type MatchId } from '../net/contract';
import { onlineAvailable } from '../net/firebase';
import { onlineLimits } from '../net/limits';
import '../styles/match-status.css';
import { QUESTION_IDS, attachQuestion, questionHtml, type GameQuestion } from '../ui/CardActionSheet';
import { el } from '../ui/dom';
import { landscape } from '../ui/landscape';
import { clockText } from '../ui/match/ConnectionBanner';

const LOGO_URL = `${import.meta.env.BASE_URL}cards/Scape_logo.png`;

function lrToLabel(rate: number): string {
  if (rate <= 0.2) return 'Cautious';
  if (rate <= 0.4) return 'Careful';
  if (rate <= 0.6) return 'Balanced';
  if (rate <= 0.8) return 'Fast';
  return 'Aggressive';
}

function buildWillowWidget(): string {
  const w = new WillowAI();
  const s = w.getStats();
  const hasModel = s.gamesPlayed > 0;
  const confidence = hasModel
    ? Math.min(99, Math.round((1 - parseFloat(s.explorationRate) / 100) * 100))
    : 0;

  const lr = WillowAI.getLearningRate();
  const lrPct = Math.round(lr * 100);
  const lrLabel = lrToLabel(lr);

  // Progress bar fill based on patterns learned (cap display at 500)
  const learnPct = Math.min(100, Math.round(s.patternsLearned / 5));

  const statusDot = hasModel
    ? `<span style="color:var(--green)">●</span>`
    : `<span style="color:var(--text-dim)">○</span>`;

  return `
    <div id="willow-widget" style="
      position:absolute;top:16px;right:16px;
      background:var(--bg2);border:2px solid var(--border);
      box-shadow:3px 3px 0 var(--purple),inset 0 0 0 1px rgba(122,58,237,0.15);
      padding:20px 22px;min-width:320px;max-width:380px;
      font-family:'Share Tech Mono',monospace;
    ">
      <div style="display:flex;align-items:center;gap:8px;margin-bottom:12px">
        <span style="font-size:20px">🌿</span>
        <span style="font-family:'Press Start 2P',monospace;font-size:12px;color:var(--gold);letter-spacing:1px">WILLOW AI</span>
        ${statusDot}
      </div>

      <div style="font-size:14px;color:var(--text-dim);line-height:2.2">
        <div style="display:flex;justify-content:space-between">
          <span>Games</span>
          <span style="color:var(--text)">${s.gamesPlayed}</span>
        </div>
        <div style="display:flex;justify-content:space-between">
          <span>Win rate</span>
          <span style="color:${hasModel ? 'var(--green)' : 'var(--text-dim)'}">${s.winRate}</span>
        </div>
        <div style="display:flex;justify-content:space-between">
          <span>Confidence</span>
          <span style="color:var(--cyan)">${confidence}%</span>
        </div>
        <div style="display:flex;justify-content:space-between">
          <span>Size</span>
          <span style="color:var(--text)">${s.modelSizeKB > 0 ? s.modelSizeKB + 'KB' : '—'}</span>
        </div>
      </div>

      <div style="margin:12px 0 8px;height:6px;background:var(--bg3);border:1px solid var(--border)">
        <div style="height:100%;width:${learnPct}%;background:var(--purple-light);transition:width .3s"></div>
      </div>
      <div style="font-size:11px;color:var(--text-dim);text-align:right">${s.patternsLearned} patterns learned</div>

      <div style="margin:14px 0 6px">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px">
          <span style="font-size:12px;color:var(--text-dim)">Learning Speed</span>
          <span id="lr-label" style="font-size:12px;color:var(--cyan)">${lrLabel}</span>
        </div>
        <input id="lr-slider" type="range" min="0" max="100" value="${lrPct}" style="
          width:100%;height:6px;-webkit-appearance:none;appearance:none;
          background:linear-gradient(to right,var(--purple-dark),var(--gold));
          border-radius:2px;outline:none;cursor:pointer;
        " />
        <div style="display:flex;justify-content:space-between;margin-top:4px">
          <span style="font-size:9px;color:var(--text-dim)">Cautious</span>
          <span style="font-size:9px;color:var(--text-dim)">Aggressive</span>
        </div>
      </div>

      <div style="display:flex;gap:8px;margin-top:14px">
        <button id="btn-w-import" class="btn-gold" style="flex:1;padding:8px;font-size:11px">⬆ Load</button>
        <button id="btn-w-export" class="btn-gold" style="flex:1;padding:8px;font-size:11px" ${!hasModel ? 'disabled' : ''}>⬇ Save</button>
        <button id="btn-w-reset" class="btn-danger" style="flex:1;padding:8px;font-size:11px" ${!hasModel ? 'disabled' : ''}>✕</button>
      </div>
    </div>
  `;
}

function buildStartMarkup(): string {
  return `
    <div style="position:relative;display:flex;flex-direction:column;align-items:center;justify-content:center;height:100vh;gap:24px;background:rgba(51, 0, 51);">
      ${buildWillowWidget()}
      <img src="${LOGO_URL}" alt="Scape" style="max-width:min(420px,80vw);height:auto;" />
      <button id="btn-play" style="
        font-family:'Press Start 2P',monospace;
        font-size:14px;
        padding:16px 48px;
        background:var(--gold,#ffd700);
        color:#000;
        border:2px solid var(--gold,#ffd700);
        cursor:pointer;
      ">Start</button>
      <button id="btn-play-online" style="
        font-family:'Press Start 2P',monospace;
        font-size:14px;
        padding:16px 48px;
        background:#120830cc;
        color:var(--gold,#ffd700);
        border:2px solid var(--gold,#ffd700);
        cursor:pointer;
      ">Play Online</button>
    </div>
  `;
}

// ── A match that is waiting ───────────────────────────────────────────────────

/** The characters of an RTDB push id, in the order of their value. */
const PUSH_CHARS = '-0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdefghijklmnopqrstuvwxyz';

/** When a match was paired: its id is a push id, whose first eight characters are the time. */
function pairedAt(mid: MatchId): number {
  return [...mid.slice(0, 8)].reduce((ms, char) => ms * 64 + PUSH_CHARS.indexOf(char), 0);
}

/**
 * The match that this browser has started and not yet seen the result of, or null. Its secret is
 * stored at the start and deleted with the result (match/online/storage.ts), so this is known
 * without going online. A match older than a day is over in any case. Ids sort by time.
 */
export function waitingMatch(store: Pick<KeyValueStore, 'keys'> | null = browserStore(), now = Date.now()): MatchId | null {
  const mids = (store?.keys() ?? [])
    .filter((key) => key.startsWith(SECRET_STORAGE_PREFIX))
    .map((key) => key.slice(SECRET_STORAGE_PREFIX.length))
    .filter((mid) => isMatchId(mid) && now - pairedAt(mid) < LIMITS.staleMatchMs);
  return mids.sort().at(-1) ?? null;
}

function buildWaitingNote(mid: MatchId): HTMLElement {
  return el('div', { class: 'match-waiting', attrs: { id: 'match-waiting', role: 'status' } },
    el('p', null,
      el('strong', null, 'A match is waiting for you.'),
      ` After about ${clockText(onlineLimits().abandonMs)} away your opponent can claim the win.`),
    el('button', {
      attrs: { id: 'btn-return-match', type: 'button' },
      on: { click: () => { location.hash = `#/match/${mid}`; } },
    }, 'Return to match'));
}

// ── The screen ────────────────────────────────────────────────────────────────

export interface StartScreenActions {
  /** Start was pressed: play a local game against Willow. */
  readonly onStart: () => void;
  /** Play Online was pressed. */
  readonly onPlayOnline: () => void;
}

export class StartScreen {
  private root: HTMLElement;
  /** The match in #match-waiting. */
  private waiting: MatchId | null = null;

  constructor(private readonly actions: StartScreenActions) {
    this.root = this.build();
    window.addEventListener('storage', this.onStorage);
  }

  getElement(): HTMLElement {
    return this.root;
  }

  destroy(): void {
    // Every other listener is on this screen's own elements and goes with them.
    window.removeEventListener('storage', this.onStorage);
  }

  /** Another tab has started that match, or seen its result. */
  private readonly onStorage = (): void => {
    if (this.waitingNow() !== this.waiting) this.refresh();
  };

  private waitingNow(): MatchId | null {
    return onlineAvailable() ? waitingMatch() : null;
  }

  private build(): HTMLElement {
    const holder = document.createElement('div');
    holder.innerHTML = buildStartMarkup();
    const root = holder.firstElementChild as HTMLElement;
    root.classList.add('start-screen');
    root.prepend(landscape(225, 190));
    root.querySelector('#btn-play')!.addEventListener('click', () => this.actions.onStart());
    root.querySelector('#btn-play-online')!.addEventListener('click', () => this.actions.onPlayOnline());
    this.attachWillowWidgetListeners(root);

    this.waiting = this.waitingNow();
    if (this.waiting === null) return root;
    // The note takes the top of the page, and the screen the rest of it.
    root.style.height = 'auto';
    root.style.flex = '1';
    return el('div', { class: 'match-waiting-page' }, buildWaitingNote(this.waiting), root);
  }

  /** Rebuilds in place, e.g. after a Willow model was loaded or reset. */
  private refresh(): void {
    const next = this.build();
    this.root.replaceWith(next);
    this.root = next;
  }

  private attachWillowWidgetListeners(root: HTMLElement): void {
    // Learning rate slider
    const slider = root.querySelector<HTMLInputElement>('#lr-slider');
    const label = root.querySelector('#lr-label');
    slider?.addEventListener('input', () => {
      const rate = parseInt(slider.value, 10) / 100;
      WillowAI.setLearningRate(rate);
      if (label) label.textContent = lrToLabel(rate);
    });

    root.querySelector('#btn-w-export')?.addEventListener('click', () => {
      const w = new WillowAI();
      const json = w.exportModel();
      const blob = new Blob([json], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `willow-model-${Date.now()}.json`;
      a.click();
      URL.revokeObjectURL(url);
    });

    root.querySelector('#btn-w-import')?.addEventListener('click', () => {
      const input = document.createElement('input');
      input.type = 'file';
      input.accept = '.json';
      input.onchange = () => {
        const file = input.files?.[0];
        if (!file) return;
        const reader = new FileReader();
        reader.onload = () => {
          const w = new WillowAI();
          const ok = w.importModel(reader.result as string);
          if (ok) {
            this.refresh();
          } else {
            this.ask({
              title: 'Invalid or incompatible Willow model file.',
              body: 'Willow keeps the model she had.',
              confirm: 'OK',
              cancel: null,
              onConfirm: () => {},
            });
          }
        };
        reader.readAsText(file);
      };
      input.click();
    });

    root.querySelector('#btn-w-reset')?.addEventListener('click', () => {
      this.ask({
        title: 'Reset all Willow learning data?',
        body: 'This cannot be undone.',
        confirm: 'Reset',
        onConfirm: () => {
          const w = new WillowAI();
          w.resetModel();
          this.refresh();
        },
      });
    });
  }

  /**
   * The game's in-app question (ui/CardActionSheet.ts) over this screen, in place of the browser's
   * confirm() and alert(), which stop the page's clocks (retention §6.5). It goes with a yes, a no
   * or a rebuild of the screen; yes then runs the question's move.
   */
  private ask(question: GameQuestion): void {
    this.root.querySelector(`#${QUESTION_IDS.overlay}`)?.remove();
    this.root.insertAdjacentHTML('beforeend', questionHtml(question));
    const close = () => this.root.querySelector(`#${QUESTION_IDS.overlay}`)?.remove();
    attachQuestion(this.root, () => { close(); question.onConfirm(); }, close);
  }
}
