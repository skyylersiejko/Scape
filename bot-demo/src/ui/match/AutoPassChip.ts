// Auto-pass on the match screen: the switch in the corner, its explanation the first time,
// the notice after each automatic pass, and the watcher itself (match/online/autopass.ts),
// which runs for as long as this item is up. Only online matches have match chrome, so
// Willow's games don't get it.
//
// After a missed deadline the watcher passes nothing until the player acts by hand. For as long
// as that lasts the switch says "paused", to the eye and to a screen reader, and the notice says
// so once.
//
// The setting belongs to this device (AUTO_PASS_STORAGE_KEY) and is on until it is switched
// off. Where nothing can be stored it lasts until the page is closed.
import { attachAutoPass, type AutoPassSession } from '../../match/online/autopass';
import { browserStore, memoryStore, type KeyValueStore } from '../../match/online/storage';
import type { MatchChromeItem, MountedItem } from '../../screens/match/chrome';
import '../../styles/autopass.css';
import { el } from '../dom';

export const AUTO_PASS_STORAGE_KEY = 'scape.autopass.v1';
/** How long the notice stays after an automatic pass. */
export const AUTO_PASS_NOTICE_MS = 2_000;
/** How long after an automatic pass a press may still have been meant for the window it closed. */
export const LATE_PRESS_MS = 500;

/** The board's buttons that pass: in the action bar, in the stack popup, and at blocks. */
const PASS_BUTTONS = '#btn-pass-priority, #btn-pass-in-stack, #btn-done-blocks';

/** After each automatic pass. */
const PASSED_NOTICE = 'Passed automatically: no response';
/** Once, when a missed deadline holds auto-pass. */
const PAUSED_NOTICE = 'Auto-pass paused: you missed a deadline';

export const autoPassChip: MatchChromeItem = {
  id: 'auto-pass',
  slot: 'corner',
  order: 10,
  mount: (ctx) => mountAutoPass(ctx.session, browserStore() ?? pageStore),
};

const pageStore = memoryStore();

/** The item for one match. `store` keeps the setting. */
export function mountAutoPass(session: AutoPassSession, store: KeyValueStore): MountedItem {
  const settings = readSettings(store);
  const late = latePresses();
  let noticeTimer: ReturnType<typeof setTimeout> | undefined;
  /** A missed deadline holds auto-pass until the player acts by hand (autopass.ts onHold). */
  let held = false;

  // A screen reader hears the name and whether it is pressed; the words on it say the same.
  const chip = el('button', {
    class: 'auto-pass-chip', attrs: { id: 'btn-auto-pass', type: 'button', 'aria-label': 'Auto-pass' }, on: { click: toggle },
  });
  const hint = el('div', { class: 'auto-pass-hint', attrs: { id: 'auto-pass-hint', role: 'note' } },
    el('p', null, 'When you have no response, the game passes for you.', el('span', { class: 'if-room' }, ' Turn this off to always stop.')),
    el('button', { attrs: { id: 'btn-auto-pass-ok', type: 'button' }, on: { click: understood } }, 'OK'));
  const notice = el('div', { class: 'auto-pass-notice', attrs: { id: 'auto-pass-notice', role: 'status', 'aria-live': 'polite' } });
  // Space is the board's key, also while the switch has the focus from a click. A button is pressed when the key comes up.
  const root = el('div', {
    class: 'auto-pass',
    on: {
      keyup: (event) => {
        if (event.code === 'Space') event.preventDefault();
      },
    },
  }, chip, el('div', { class: 'auto-pass-beside' }, hint, notice), late.shields);

  function toggle(): void {
    settings.on = !settings.on;
    understood();
    autoPass.refresh();
  }

  function understood(): void {
    settings.explained = true;
    writeSettings(store, settings);
    draw();
  }

  function draw(): void {
    // Still on, and pressed: a click switches it off. Paused is said in its name as well.
    const paused = settings.on && held;
    chip.textContent = !settings.on ? 'Auto-pass: off' : paused ? 'Auto-pass: paused' : 'Auto-pass: on';
    chip.title = !settings.on
      ? 'The game always waits for you. Click to let it pass when you have no response.'
      : paused
        ? 'You missed a deadline. Auto-pass starts again after your next move.'
        : 'The game passes for you when you have no response. Click to always stop.';
    chip.setAttribute('aria-pressed', String(settings.on));
    chip.setAttribute('aria-label', paused ? 'Auto-pass: paused' : 'Auto-pass');
    hint.hidden = settings.explained;
  }

  function say(text: string): void {
    clearTimeout(noticeTimer);
    notice.textContent = text;
    noticeTimer = setTimeout(() => {
      notice.textContent = '';
    }, AUTO_PASS_NOTICE_MS);
  }

  draw();
  const autoPass = attachAutoPass(session, {
    enabled: () => settings.on,
    onSend: () => late.hold(),
    onResult: (_seq, result) => {
      late.release(result.ok ? LATE_PRESS_MS : 0);
      if (result.ok) say(PASSED_NOTICE);
    },
    onHold: (now) => {
      held = now;
      draw();
      if (held) say(PAUSED_NOTICE);
      else if (notice.textContent === PAUSED_NOTICE) {
        clearTimeout(noticeTimer);
        notice.textContent = '';
      }
    },
  });

  return {
    el: root,
    update() {
      root.hidden = session.phase !== 'playing';
    },
    dispose() {
      autoPass.dispose();
      late.release(0);
      clearTimeout(noticeTimer);
    },
  };
}

// ── Presses that come too late ────────────────────────────────────────────────

/**
 * Keeps a press that was meant for a window the game has just passed from doing something
 * else. People press Pass Priority or Space at about the time the automatic pass goes out,
 * and on their own turn both then mean something new: End Turn stands where Pass Priority
 * was, and Space ends the phase.
 *
 * From hold() until release() Space does nothing, and the places of the pass buttons take
 * no clicks. A shield is a little smaller than its button, so nothing that appears there is
 * ever covered completely.
 */
function latePresses() {
  const EDGE = 3;
  const shields = el('div', { attrs: { 'aria-hidden': 'true' } });
  let timer: ReturnType<typeof setTimeout> | undefined;

  const onKey = (event: KeyboardEvent): void => {
    const typing = event.target instanceof HTMLElement && event.target.matches('input, textarea, [contenteditable]');
    if (event.code !== 'Space' || typing) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  const drop = (): void => {
    window.removeEventListener('keydown', onKey, true);
    shields.replaceChildren();
  };

  return {
    shields,
    hold(): void {
      clearTimeout(timer);
      shields.replaceChildren(...[...document.querySelectorAll(PASS_BUTTONS)].map((button) => {
        const { left, top, width, height } = button.getBoundingClientRect();
        const shield = el('div', { class: 'auto-pass-shield' });
        Object.assign(shield.style, {
          left: `${left + EDGE}px`, top: `${top + EDGE}px`, width: `${width - 2 * EDGE}px`, height: `${height - 2 * EDGE}px`,
        });
        return shield;
      }));
      window.addEventListener('keydown', onKey, true);
    },
    release(inMs: number): void {
      clearTimeout(timer);
      if (inMs > 0) timer = setTimeout(drop, inMs);
      else drop();
    },
  };
}

// ── The setting on this device ────────────────────────────────────────────────

interface Settings {
  on: boolean;
  /** The explanation was read, or the switch used. */
  explained: boolean;
}

/** On, unless it was switched off here. Anything unreadable counts as nothing stored. */
function readSettings(store: KeyValueStore): Settings {
  let saved: Partial<Settings> | null = null;
  try {
    saved = JSON.parse(store.getItem(AUTO_PASS_STORAGE_KEY) ?? 'null') as Partial<Settings> | null;
  } catch {
    // not ours, or storage is blocked
  }
  return { on: saved?.on !== false, explained: saved?.explained === true };
}

function writeSettings(store: KeyValueStore, settings: Settings): void {
  try {
    store.setItem(AUTO_PASS_STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // full or blocked: the setting holds for this match
  }
}
