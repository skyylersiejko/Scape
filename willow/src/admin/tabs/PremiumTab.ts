// The staff screen's Premium tab (#/admin, admins only): premium membership (SOCIAL.md §4.12). With it a player
// writes words to its opponent in a match; everyone has the emotes. Players can't buy it yet, so admins give it
// here, by username, until a time or for good, with a reason that the log keeps; an admin may give it to itself.
// Below the form, the memberships that run, newest first, each with "End premium" and its reason. The list's
// frame is ReportsTab.ts's; what the acts write is net/staff.ts's.

import { timeText } from '../../net/rate';
import { NOTE_MAX_LEN, SANCTION_FOREVER } from '../../net/social-contract';
import { PREMIUM_LIST, endPremium, givePremium, playerNamed, type PlayerPremium } from '../../net/staff';
import type { MountedItem } from '../../screens/match/chrome';
import { el } from '../../ui/dom';
import { showNotice } from '../../ui/friend-actions';
import { sendableText } from '../../ui/sanitize';
import { controlsOff, forAdmins, runAct } from '../acts';
import { fieldTime, timeOfField } from '../dateField';
import type { AdminTab, AdminTabContext } from '../registry';
import { dialogName, mountListTab, playerNode, rowButton, runningOf, sanctionLines } from './ReportsTab';

/** A new membership runs this long unless the admin picks another end. */
export const DEFAULT_PREMIUM_MS = 30 * 86_400_000;

export const PREMIUM_TAB_TEXT = {
  give: 'Give premium',
  intro: "Players with premium write to their opponent in a match; everyone has the emotes. Players can't buy premium yet: give it here, by username, with a reason that the log keeps.",
  name: 'Username',
  untilLabel: 'Premium until',
  forGood: 'For good',
  why: `Reason, for the log (at most ${NOTE_MAX_LEN} characters)`,
  title: 'Premium members',
  listIntro: 'The memberships that run, newest first. Giving premium again to a member changes its end.',
  empty: 'Nobody has premium.',
  summary: (n: number) => `${n} running`,
  until: (end: number, now: number) => (end >= SANCTION_FOREVER ? 'Premium for good' : `Premium until ${timeText(end, now)}`),
  end: 'End premium',
  endWhy: `Why it ends (at most ${NOTE_MAX_LEN} characters)`,
  cancel: 'Cancel',
} as const;

const field = (label: string, input: HTMLElement): HTMLElement =>
  el('div', { class: 'mod-field' }, el('label', { class: 'mod-label', attrs: { for: input.id } }, label), input);

/** "Give premium": a username, an end, a reason. The form says how it ended, and empties its name and reason after a gift. */
function giveForm(ctx: AdminTabContext): HTMLElement {
  const now = ctx.serverNow();
  const name = el('input', { class: 'mod-input', attrs: { id: 'premium-name', type: 'text', maxlength: 32, autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false' } });
  const until = el('input', { class: 'mod-input', attrs: { id: 'premium-until', type: 'datetime-local', value: fieldTime(now + DEFAULT_PREMIUM_MS), min: fieldTime(now) } });
  const forGood = el('input', { attrs: { id: 'premium-for-good', type: 'checkbox' }, on: { change: () => { until.disabled = forGood.checked; } } });
  const why = el('input', { class: 'mod-input', attrs: { id: 'premium-why', type: 'text', maxlength: NOTE_MAX_LEN, autocomplete: 'off', spellcheck: 'true' } });
  const result = el('p', { class: 'mod-row-status', attrs: { id: 'premium-result', role: 'status' } });
  const form: HTMLFormElement = el('form', { class: 'mod-form', attrs: { id: 'premium-give', novalidate: true }, on: { submit: (event) => { event.preventDefault(); void give(); } } },
    field(PREMIUM_TAB_TEXT.name, name),
    field(PREMIUM_TAB_TEXT.untilLabel, until),
    el('label', { class: 'mod-check' }, forGood, PREMIUM_TAB_TEXT.forGood),
    field(PREMIUM_TAB_TEXT.why, why),
    el('div', { class: 'mod-row-buttons' }, el('button', { class: 'btn-green', attrs: { id: 'btn-premium-give', type: 'submit' } }, PREMIUM_TAB_TEXT.give)),
    result);

  async function give(): Promise<void> {
    const answer = await runAct(form, result, async () => {
      const found = await playerNamed(ctx, name.value);
      if (!found.ok) return found;
      return givePremium(ctx, found, forGood.checked ? SANCTION_FOREVER : timeOfField(until.value), sendableText(why.value));
    });
    if (!answer.ok) return;
    name.value = '';
    why.value = '';
  }

  return el('section', { class: 'mod-tab mod-premium', attrs: { id: 'premium-give-part', 'aria-labelledby': 'premium-give-title' } },
    el('div', { class: 'mod-tab-head' }, el('h2', { attrs: { id: 'premium-give-title' } }, PREMIUM_TAB_TEXT.give)),
    el('p', { class: 'mod-intro' }, PREMIUM_TAB_TEXT.intro),
    form);
}

/** One membership. "End premium" asks for the reason in the row itself, which stays as it is while other rows come and go. */
function drawMember(ctx: AdminTabContext, member: PlayerPremium): HTMLElement {
  const now = ctx.serverNow();
  const id = `premium-end-why-${member.uid}`;
  const why = el('input', { class: 'mod-input', attrs: { id, type: 'text', maxlength: NOTE_MAX_LEN, autocomplete: 'off', spellcheck: 'true' } });
  const go = el('button', { class: 'btn-danger', attrs: { type: 'submit', 'data-act': 'end-go' } }, PREMIUM_TAB_TEXT.end);
  const cancel = rowButton(PREMIUM_TAB_TEXT.cancel, 'cancel', () => ask(false));
  const form = el('form', { class: 'mod-form', attrs: { hidden: true }, on: { submit: (event) => { event.preventDefault(); void run(); } } },
    field(PREMIUM_TAB_TEXT.endWhy, why),
    el('div', { class: 'mod-row-buttons' }, cancel, go));
  const end = rowButton(PREMIUM_TAB_TEXT.end, 'end', () => ask(true));
  const first = el('div', { class: 'mod-row-buttons' }, end);

  function ask(open: boolean): void {
    form.hidden = !open;
    first.hidden = open;
    (open ? why : end).focus();
  }
  async function run(): Promise<void> {
    if (go.disabled) return;
    const player = { uid: member.uid, name: await dialogName(ctx.client, member.uid) };
    const { text } = await controlsOff(form, () => endPremium(ctx, player, sendableText(why.value)));
    // A page sees its own write before the server has answered, so this row has left the list by now,
    // and after a refusal it may stand elsewhere: how it ended is said outside of the list.
    showNotice(text);
  }

  return el('li', { class: 'mod-row mod-member', attrs: { 'data-uid': member.uid } },
    el('p', { class: 'mod-who' }, playerNode(ctx.client, member.uid)),
    sanctionLines(PREMIUM_TAB_TEXT.until(member.until, now), member, now),
    first, form);
}

function mountPremium(ctx: AdminTabContext): MountedItem {
  const list = mountListTab(ctx, {
    id: 'premium-members',
    title: PREMIUM_TAB_TEXT.title,
    intro: PREMIUM_TAB_TEXT.listIntro,
    empty: PREMIUM_TAB_TEXT.empty,
    source: PREMIUM_LIST,
    key: (member) => `${member.uid} ${member.at} ${member.until} ${member.why}`,
    draw: (member) => drawMember(ctx, member),
    summary: (members) => PREMIUM_TAB_TEXT.summary(members.length),
    visible: (members) => runningOf(members, (member) => member.until, ctx.serverNow()),
  });
  return { el: el('div', { class: 'mod-premium-tab' }, giveForm(ctx), list.el ?? null), dispose: () => list.dispose() };
}

export const premiumTab: AdminTab = {
  id: 'premium',
  label: 'Premium',
  order: 35,
  minRole: 'admin',
  mount: (ctx) => forAdmins(ctx, () => mountPremium(ctx)),
};
