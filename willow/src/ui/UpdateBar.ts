// The installed app brings itself up to date (electron/updates.cjs), and this is what the player sees of it: a bar of
// pixel blocks while the new version is downloaded, then ten seconds' notice, then the app restarts with it. The bar
// stands on the start screen, in the lobby's bar and on the cover of a page that is too old for the servers
// (net/budget.ts), and nowhere else, so never over a game. When the download fails it goes away without a word: the
// app tries again later, and only that cover speaks of it.
//
// When the app restarts is decided here and nowhere else: only where this bar stands, and only while nothing goes on
// that a restart would end. The app never does it by itself, so a page that hangs can't cost anybody a game.
// In a browser there is none of this.
import '../styles/updateBar.css';
import { appUpdates } from '../net/version';
import { el } from './dom';

/** So many seconds the player has for "Later". */
export const NOTICE_S = 10;
/** So many blocks make the whole bar. */
export const BLOCKS = 20;
/** In sessionStorage, which outlives a load of the page but not the app: "Later" was pressed. */
export const UPDATE_LATER_KEY = 'scape.update-later';

export interface UpdateBarOptions {
  /**
   * Something goes on that a restart would end, such as a search or a match: then there is no way to restart either.
   * Open windows, typed words and whatever says of itself that it is not finished (`data-unfinished`) are seen here.
   * They hold up only the restart by itself: the player may still press the button.
   */
  readonly isBusy?: () => boolean;
  /**
   * On the cover only `isBusy` counts: whatever lies under it can't be gone on with. And the way to restart is always
   * there, after "Later" and during a match too, because without a restart there is no online play.
   */
  readonly onCover?: boolean;
  /** Says it too when the app can't update itself because of where it is: that is for the player to put right, once. */
  readonly saysWhere?: boolean;
}

export interface UpdateBar {
  readonly el: HTMLElement;
  /** isBusy() may answer something else now. It is asked every second in any case. */
  check(): void;
  dispose(): void;
}

/** One for each place. Null in a browser. */
export function updateBar(options: UpdateBarOptions = {}): UpdateBar | null {
  const updates = appUpdates();
  return updates && buildBar(updates, options);
}

function buildBar(updates: NonNullable<ReturnType<typeof appUpdates>>, { isBusy = () => false, onCover = false, saysWhere = false }: UpdateBarOptions): UpdateBar {
  /** Seconds until the restart; null while nothing counts down. */
  let left: number | null = null;
  let ticker: ReturnType<typeof setInterval> | undefined;
  /** "Later" was pressed, here or on another screen. */
  let away = false;
  let restarting = false;

  // Two sentences, so that a narrow place breaks the line between them.
  const what = el('span');
  const when = el('span');
  const percent = el('span', { class: 'update-percent' });
  const blocks = Array.from({ length: BLOCKS }, () => el('i'));
  const bar = el('div', { class: 'update-blocks', attrs: { role: 'progressbar', 'aria-valuemin': 0, 'aria-valuemax': 100 } }, blocks);
  const restartButton = el('button', { class: 'btn-flat btn-green update-restart', attrs: { type: 'button' }, on: { click: restart } }, 'Restart now');
  const laterButton = el('button', { class: 'btn-flat update-later', attrs: { type: 'button' }, on: { click: later } }, 'Later');
  const buttons = el('div', { class: 'update-buttons' }, restartButton, laterButton);
  const box = el('div', { class: 'update-box', attrs: { hidden: true } },
    el('div', { class: 'update-main' }, el('div', { class: 'update-line' }, el('p', null, what, ' ', when), percent), bar),
    buttons);
  /** For a screen reader, which hears of the start, the notice and a failure, not of every block and second. */
  const spoken = el('p', { class: 'update-spoken', attrs: { role: 'status' } });
  const root = el('div', { class: ['update-bar', onCover && 'is-on-cover'] }, box, spoken);

  const isFree = () => !document.hidden && !isBusy() && (onCover || !isInTheMiddle());

  /** Begins the notice, always with the full ten seconds, or stops it. */
  function check(): void {
    away ||= isPutAway();
    const waits = updates.now.state === 'ready' && !away && !restarting;
    if (!waits || !isFree()) left = null;
    else if (left === null) {
      left = NOTICE_S;
      clearInterval(ticker);
      ticker = undefined;
    }
    if (waits) {
      ticker ??= setInterval(tick, 1000);
    } else {
      clearInterval(ticker);
      ticker = undefined;
    }
    draw();
  }

  function tick(): void {
    if (left === null || !isFree()) {
      check();
    } else if (left > 1) {
      left -= 1;
      draw();
    } else {
      restart();
    }
  }

  function restart(): void {
    restarting = updates.restart();
    if (restarting) check();
    else later(); // it is installed when the app closes
  }

  function later(): void {
    const hadFocus = root.contains(document.activeElement);
    away = true;
    try {
      sessionStorage.setItem(UPDATE_LATER_KEY, 'later');
    } catch {
      // Not remembered: it comes back with the next screen.
    }
    check();
    if (!hadFocus) return;
    // The button is gone, and the keys would lead nowhere: they go on with the one beside it.
    const others = [...root.parentElement?.querySelectorAll<HTMLElement>('button:not([disabled])') ?? []].filter((button) => !root.contains(button));
    (onCover ? restartButton : others.at(-1))?.focus();
  }

  function draw(): void {
    const now = updates.now;
    const misplaced = now.state === 'misplaced' && saysWhere;
    box.hidden = !(misplaced || now.state === 'loading' || (now.state === 'ready' && (!away || onCover)));
    bar.hidden = percent.hidden = misplaced;
    if (misplaced) {
      what.textContent = "Scape can't update itself from here.";
      when.textContent = 'Move it to your Applications folder.';
      box.classList.remove('is-ready');
      buttons.hidden = true;
      say(`${what.textContent} ${when.textContent}`);
      return;
    }
    if (now.state !== 'loading' && now.state !== 'ready') {
      if (said !== '') say(now.state === 'looking' ? '' : 'The update did not work. Scape tries again later.');
      return;
    }
    const ready = now.state === 'ready';
    const full = ready ? 100 : now.percent;
    what.textContent = ready ? `Scape ${now.version} is ready.` : `Updating Scape to ${now.version}`;
    when.textContent = !ready ? ''
      : restarting ? 'It restarts now.'
      : left !== null ? `It restarts in ${left} ${left === 1 ? 'second' : 'seconds'}.`
      : away ? 'It is installed when you close Scape.'
      : 'It waits until you are done.';
    percent.textContent = ready ? '' : `${full}%`;
    bar.setAttribute('aria-valuenow', String(full));
    bar.setAttribute('aria-label', what.textContent);
    blocks.forEach((block, i) => block.classList.toggle('is-full', i < Math.floor((full * BLOCKS) / 100)));
    box.classList.toggle('is-ready', ready);
    buttons.hidden = restarting || !ready || (left === null && !onCover && isBusy());
    laterButton.hidden = left === null;
    if (!ready || left === null || left === NOTICE_S) say(`${what.textContent} ${when.textContent}`.trim());
  }

  function say(words: string): void {
    if (words === said || root.closest('[inert]')) return; // under the cover nobody hears it
    said = words;
    setTimeout(() => { spoken.textContent = words; }, 100); // a screen reader hears only what changes on the page
  }

  const off = updates.subscribe(check);
  check();
  return {
    el: root,
    check,
    dispose() {
      off();
      clearInterval(ticker);
    },
  };
}

/** What was said last, by whichever bar: on another screen it is no news. */
let said = '';

/**
 * A window is open, or in what the player sees something is typed or a part says that it is not finished
 * (`data-unfinished`, which the whole page has for a message that was not sent: ui/chat-parts.ts). The cover of a page
 * that nobody uses is no window (net/budget.ts): there is no better moment.
 */
function isInTheMiddle(): boolean {
  return document.querySelector('dialog[open], [role="dialog"], [role="alertdialog"]:not([data-cover="resting"])') !== null
    || [...document.querySelectorAll<HTMLElement>('[data-unfinished]')].some((part) => part.checkVisibility())
    || [...document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input, textarea')]
      .some((box) => box.value !== '' && /^(text|textarea|search|email|password|tel|url|number)$/.test(box.type) && box.checkVisibility());
}

function isPutAway(): boolean {
  try {
    return sessionStorage.getItem(UPDATE_LATER_KEY) !== null;
  } catch {
    return false;
  }
}
