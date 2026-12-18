// The game screen's in-app question (p1-mobile; retention §6.5).
//
// The screen asks before what cannot be undone (conceding, sacrificing the Ancient, Last Breath,
// leaving a match from the Ancient picker) in its own dialog instead of the browser's confirm():
// confirm() stops every clock of the page while it is open, looks like the browser rather than the
// game, and some phones' browsers show it badly or not at all.
//
// Every render replaces the whole board, so the screen keeps what it asks in a field and draws the
// question with each render, like its other dialogs; this module builds the markup. The move runs
// in the confirm button's click handler, synchronously, as a move from the board does.
import { esc } from './escape';
import '../styles/mobile.css';

/** What the screen asks, and what it does on yes. */
export interface GameQuestion {
  /** The question: "Sacrifice your Ancient?". */
  readonly title: string;
  /** One line under it: what follows from yes. */
  readonly body: string;
  /** The yes button: what it does ("Sacrifice"). */
  readonly confirm: string;
  /** The no button. Default: "Cancel". */
  readonly cancel?: string;
  /** Asked on the Ancient picker: the question goes when the board comes. Default: the board's. */
  readonly picker?: boolean;
  /** Yes: runs in the click handler of the confirm button, after the question is closed. */
  readonly onConfirm: () => void;
}

/** Ids of the question's parts, for the screen's listeners and for tests. */
export const QUESTION_IDS = {
  overlay: 'game-question',
  confirm: 'btn-question-confirm',
  cancel: 'btn-question-cancel',
} as const;

/** The question as an overlay of the board (or of the picker). Every text is escaped. */
export function questionHtml(q: GameQuestion): string {
  return `
    <div class="overlay game-question-overlay" id="${QUESTION_IDS.overlay}">
      <div class="modal game-question" role="alertdialog" aria-modal="true"
        aria-labelledby="game-question-title" aria-describedby="game-question-body">
        <div class="modal-title game-question-title" id="game-question-title">${esc(q.title)}</div>
        <p class="game-question-body" id="game-question-body">${esc(q.body)}</p>
        <div class="game-question-actions">
          <button type="button" id="${QUESTION_IDS.cancel}">${esc(q.cancel ?? 'Cancel')}</button>
          <button type="button" id="${QUESTION_IDS.confirm}" class="btn-danger">${esc(q.confirm)}</button>
        </div>
      </div>
    </div>
  `;
}

/**
 * Wires a drawn question: the confirm button calls `yes`, the cancel button, Escape and a press
 * on the dimmed board around it call `no`. The cancel button takes the focus, so Enter or Space
 * from the keyboard never gives up a game by accident.
 */
export function attachQuestion(root: ParentNode, yes: () => void, no: () => void): void {
  const overlay = root.querySelector<HTMLElement>(`#${QUESTION_IDS.overlay}`);
  if (!overlay) return;
  overlay.querySelector(`#${QUESTION_IDS.confirm}`)?.addEventListener('click', yes);
  overlay.querySelector(`#${QUESTION_IDS.cancel}`)?.addEventListener('click', no);
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) no();
  });
  overlay.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    no();
  });
  overlay.querySelector<HTMLElement>(`#${QUESTION_IDS.cancel}`)?.focus();
}
