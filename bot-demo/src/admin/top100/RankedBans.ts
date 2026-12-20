// The ranked bans that run, above the board of the Top 100 tab (#/admin, admins only), newest
// first, each with its end, its reason and "Lift". Only this list shows the ban of a player who has
// no row on the board. A ban that ends while the tab is open leaves the list then. The frame is
// tabs/ReportsTab.ts's, as for the mutes; what lifting writes is net/leaderboard.ts's.

import { BANS_LIST, liftRankedBan, type PlayerBan } from '../../net/leaderboard';
import { timeText } from '../../net/rate';
import { NOTE_MAX_LEN, SANCTION_FOREVER } from '../../net/social-contract';
import type { MountedItem } from '../../screens/match/chrome';
import { el } from '../../ui/dom';
import { showNotice } from '../../ui/friend-actions';
import { sendableText } from '../../ui/sanitize';
import type { AdminTabContext } from '../registry';
import { mountListTab, playerNode, rowButton, runningOf, sanctionLines } from '../tabs/ReportsTab';

export const BANS_TEXT = {
  title: 'Ranked bans',
  intro: 'The ranked bans that run, newest first, also of players who are not in the Top 100. The player sees the reason and the end, never who banned them.',
  empty: 'Nobody is banned from ranked.',
  summary: (n: number) => `${n} running`,
  until: (end: number, now: number) => (end >= SANCTION_FOREVER ? 'Banned from ranked for good' : `Banned from ranked until ${timeText(end, now)}`),
  yours: 'This is your own ban: another admin lifts it.',
  lift: 'Lift',
  why: `Why it is lifted (optional, at most ${NOTE_MAX_LEN} characters)`,
  cancel: 'Cancel',
  go: 'Lift the ban',
  lifted: 'The ban is lifted.',
} as const;

/** One ban. "Lift" asks for the reason in the row itself, which stays as it is while other rows come and go. */
function drawBan(ctx: AdminTabContext, ban: PlayerBan): HTMLElement {
  const now = ctx.serverNow();
  const id = `t100-bans-why-${ban.uid}`;
  const why = el('input', { class: 'mod-input', attrs: { id, type: 'text', maxlength: NOTE_MAX_LEN, autocomplete: 'off', spellcheck: 'true' } });
  const go = el('button', { class: 'btn-green', attrs: { type: 'submit', 'data-act': 'lift-go' } }, BANS_TEXT.go);
  const cancel = rowButton(BANS_TEXT.cancel, 'cancel', () => ask(false));
  const form = el('form', { class: 'mod-form', attrs: { hidden: true }, on: { submit: (event) => { event.preventDefault(); void run(); } } },
    el('div', { class: 'mod-field' }, el('label', { class: 'mod-label', attrs: { for: id } }, BANS_TEXT.why), why),
    el('div', { class: 'mod-row-buttons' }, cancel, go));
  const lift = rowButton(BANS_TEXT.lift, 'lift', () => ask(true), 'btn-green');
  const first = el('div', { class: 'mod-row-buttons' }, lift);

  function ask(open: boolean): void {
    form.hidden = !open;
    first.hidden = open;
    (open ? why : lift).focus();
  }
  async function run(): Promise<void> {
    if (go.disabled) return;
    why.disabled = cancel.disabled = go.disabled = true;
    const result = await liftRankedBan(ctx, ban.uid, sendableText(why.value));
    why.disabled = cancel.disabled = go.disabled = false;
    // A page sees its own write before the server has answered, so this row has left the list by
    // now, and after a refusal another one stands there: how it ended is said outside of the list.
    showNotice(result.ok ? BANS_TEXT.lifted : result.text);
  }

  return el('li', { class: 'mod-row mod-ban', attrs: { 'data-uid': ban.uid } },
    el('p', { class: 'mod-who' }, playerNode(ctx.client, ban.uid)),
    sanctionLines(BANS_TEXT.until(ban.until, now), ban, now),
    ban.uid === ctx.uid ? el('p', { class: 'mod-dim' }, BANS_TEXT.yours) : [first, form]);
}

export function mountRankedBans(ctx: AdminTabContext): MountedItem {
  return mountListTab(ctx, {
    id: 't100-bans',
    title: BANS_TEXT.title,
    intro: BANS_TEXT.intro,
    empty: BANS_TEXT.empty,
    source: BANS_LIST,
    key: (ban) => `${ban.uid} ${ban.at} ${ban.until} ${ban.why}`,
    draw: (ban) => drawBan(ctx, ban),
    summary: (bans) => BANS_TEXT.summary(bans.length),
    visible: (bans) => runningOf(bans, (ban) => ban.until, ctx.serverNow()),
  });
}
