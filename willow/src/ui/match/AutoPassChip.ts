// Auto-pass on an online match's screen: the switch in the corner, its explanation the first
// time, the notice after an automatic pass, and the watcher itself (match/online/autopass.ts),
// which runs for as long as this item is up. Only online matches have match chrome: against
// Willow the switch is in the settings (screens/GameScreen.ts).
//
// Nothing is said of a pass where there was nothing new to see (autoPassSetting.ts): a turn has
// several of them.
//
// After a missed deadline the watcher passes nothing until the player acts by hand. For as long
// as that lasts the switch says "paused", to the eye and to a screen reader, and the notice says
// so once.
//
// The setting belongs to this device (AUTO_PASS_STORAGE_KEY) and is on until it is switched
// off. Where nothing can be stored it lasts until the page is closed. It is read each time it is
// needed: the board reads it too (goesBy), and it may have been changed in another tab.
import { attachAutoPass, type AutoPassSession } from '../../match/online/autopass';
import { readAutoPass, writeAutoPass } from '../../match/autoPassSetting';
import { LATE_PRESS_MS, latePresses } from './latePresses';
import type { KeyValueStore } from '../../net/store';
import type { MatchChromeItem, MountedItem } from '../../screens/match/chrome';
import '../../styles/autopass.css';
import { el } from '../dom';

export { AUTO_PASS_STORAGE_KEY } from '../../match/autoPassSetting';
export { LATE_PRESS_MS } from './latePresses';
/** How long the notice stays after an automatic pass. */
export const AUTO_PASS_NOTICE_MS = 2_000;

/** What it does: legal.ts stopReasons. */
const PASSES = 'The game passes for you when you have no response, and in steps where players rarely act';
/** After an automatic pass. */
const PASSED_NOTICE = 'Passed automatically: no response';
/** Once, when a missed deadline holds auto-pass. */
const PAUSED_NOTICE = 'Auto-pass paused: you missed a deadline';

export const autoPassChip: MatchChromeItem = {
  id: 'auto-pass',
  slot: 'corner',
  order: 10,
  mount: (ctx) => mountAutoPass(ctx.session),
};

/** The item for one match. `store` keeps the setting: this device's, or a test's own. */
export function mountAutoPass(session: AutoPassSession, store: KeyValueStore | null = null): MountedItem {
  const late = latePresses();
  let noticeTimer: ReturnType<typeof setTimeout> | undefined;
  /** A missed deadline holds auto-pass until the player acts by hand (autopass.ts onHold). */
  let held = false;

  // A screen reader hears the name and whether it is pressed; the words on it say the same.
  const chip = el('button', {
    class: 'auto-pass-chip', attrs: { id: 'btn-auto-pass', type: 'button', 'aria-label': 'Auto-pass' }, on: { click: toggle },
  });
  const hint = el('div', { class: 'auto-pass-hint', attrs: { id: 'auto-pass-hint', role: 'note' } },
    el('p', null, 'The game passes for you, and stops where it matters.', el('span', { class: 'if-room' }, ' Turn this off to stop at every step.')),
    el('button', { attrs: { id: 'btn-auto-pass-ok', type: 'button' }, on: { click: () => understood() } }, 'OK'));
  const notice = el('div', { class: 'auto-pass-notice', attrs: { id: 'auto-pass-notice', role: 'status', 'aria-live': 'polite' } });
  const root = el('div', { class: 'auto-pass' }, chip, el('div', { class: 'auto-pass-beside' }, hint, notice), late.shields);

  /** A press turns round what the switch says, whatever another tab has done meanwhile. */
  function toggle(): void {
    understood(chip.getAttribute('aria-pressed') !== 'true');
    autoPass.refresh();
  }

  function understood(on = readAutoPass(store).on): void {
    writeAutoPass({ on, explained: true }, store);
    draw();
  }

  function draw(): void {
    const { on, explained } = readAutoPass(store);
    // Still on, and pressed: a click switches it off. Paused is said in its name as well.
    const paused = on && held;
    chip.textContent = !on ? 'Auto-pass: off' : paused ? 'Auto-pass: paused' : 'Auto-pass: on';
    chip.title = !on
      ? 'The game always waits for you. Click to let it pass when you have no response, and in steps where players rarely act.'
      : paused
        ? 'You missed a deadline. Auto-pass starts again after your next move.'
        : `${PASSES}. Click to stop at every step.`;
    chip.setAttribute('aria-pressed', String(on));
    chip.setAttribute('aria-label', paused ? 'Auto-pass: paused' : 'Auto-pass');
    hint.hidden = explained === true;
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
    enabled: () => readAutoPass(store).on,
    onSend: (_seq, quiet) => {
      if (!quiet) late.hold();
    },
    onResult: (_seq, result, quiet) => {
      if (quiet) return;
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
      draw();
    },
    dispose() {
      autoPass.dispose();
      late.release(0);
      clearTimeout(noticeTimer);
    },
  };
}
