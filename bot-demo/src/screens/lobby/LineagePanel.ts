// The Play tab's "Willow learns from you" (N20.9; CONTRACT.md §4.19): for an account, the switch and how many moves
// Willow has learned from it, and Forget, which asks first. A guest sees nothing of it (the owner's answer 6, "no");
// an account whose address is not verified yet is told to verify it first. What she learns she learns after each
// game, never during one (match/local/learning.ts).
import { accountOf } from '../../net/account';
import { accountLineageOf } from '../../net/lineageRows';
import { el } from '../../ui/dom';
import { askFirst, showNotice } from '../../ui/friend-actions';
import { tile } from './boxes';
import { drawnFrom, type LobbyPanel, type LobbyPanelContext } from './panels';

export const LINEAGE_TEXT = {
  heading: 'Willow learns from you',
  off: "Off. Turn it on, and after each game Willow goes over your moves and keeps the ones that beat hers. Your Willow gets harder; nobody else's changes.",
  on: (learned: number) => (learned === 0
    ? 'On. After your next game against her, Willow goes over your moves.'
    : `On. Willow has learned ${learned} ${learned === 1 ? 'move' : 'moves'} from you.`),
  offKept: (learned: number) => `Off. Willow keeps the ${learned} ${learned === 1 ? 'move' : 'moves'} she learned from you, and plays as she did at first.`,
  verify: 'Verify your email first.',
  turnOn: 'Turn on',
  turnOff: 'Turn off',
  forget: 'Forget what she learned',
  forgetTitle: 'Forget what Willow learned?',
  forgetText: 'Willow forgets every move she has learned from you, on all your devices.',
  forgetYes: 'Forget',
  forgot: 'Willow has forgotten what she learned from you.',
  notForgot: "That didn't work. Try again in a moment.",
} as const;

export const lineagePanel: LobbyPanel = {
  id: 'lineage',
  place: 'play',
  order: 25,
  mount(ctx: LobbyPanelContext) {
    const account = accountOf(ctx);
    const lineage = accountLineageOf(ctx);
    const text = el('p', { attrs: { id: 'lobby-lineage-text' } });
    const toggle = el('button', { attrs: { id: 'btn-lineage-toggle', type: 'button' }, on: { click: () => lineage.setOn(!lineage.view.on) } });
    const forget = el('button', {
      class: 'lobby-tile-small',
      attrs: { id: 'btn-lineage-forget', type: 'button' },
      on: {
        click: async () => {
          const yes = await askFirst({ id: 'lineage-forget-dialog', title: LINEAGE_TEXT.forgetTitle, text: LINEAGE_TEXT.forgetText, confirm: LINEAGE_TEXT.forgetYes });
          if (yes) showNotice((await lineage.forget()) ? LINEAGE_TEXT.forgot : LINEAGE_TEXT.notForgot);
        },
      },
    }, LINEAGE_TEXT.forget);
    const buttons = el('div', { class: 'lobby-lineage-buttons' }, toggle, forget);
    const box = tile({ id: 'lobby-lineage', emblem: 'tree', heading: LINEAGE_TEXT.heading, text, button: buttons });
    return drawnFrom(ctx, box, [account, lineage], () => {
      const { step } = account.state;
      // Only an account sees it; one without a username or an inbox of its own yet has other things to do first.
      box.hidden = step !== 'ready' && step !== 'verify';
      if (box.hidden) return;
      if (step === 'verify') {
        text.textContent = LINEAGE_TEXT.verify;
        buttons.hidden = true;
        return;
      }
      const { on, learned, busy } = lineage.view;
      text.textContent = on ? LINEAGE_TEXT.on(learned) : learned > 0 ? LINEAGE_TEXT.offKept(learned) : LINEAGE_TEXT.off;
      buttons.hidden = false;
      toggle.textContent = on ? LINEAGE_TEXT.turnOff : LINEAGE_TEXT.turnOn;
      toggle.setAttribute('aria-pressed', String(on));
      forget.hidden = learned === 0;
      toggle.disabled = forget.disabled = busy;
    });
  },
};
