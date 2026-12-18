// The staff screen's Mutes tab (#/admin, moderators and admins): the mutes that run, newest first,
// each with its end and its reason. Staff change a mute (a new one replaces it) or lift it, with
// the log entry in the same update (net/mod.ts). A mute that ends while the tab is open leaves
// the list then. The frame, and what happens when the role goes, is ReportsTab.ts's.

import { MUTES_LIST, type Mute } from '../../net/mod';
import { timeText } from '../../net/rate';
import { SANCTION_FOREVER } from '../../net/social-contract';
import { openLiftDialog, openMuteDialog } from '../../ui/ReportDialog';
import { el } from '../../ui/dom';
import { displayText } from '../../ui/sanitize';
import type { AdminTab, AdminTabContext, StaffRole } from '../registry';
import { dialogName, mountListTab, playerNode, rowButton, timeNode } from './ReportsTab';

export const MUTES_TEXT = {
  title: 'Mutes',
  intro: "The mutes that run, newest first. A muted player can't post in the lobby chat, send private messages or type in a match; emotes, friend requests, reports and blocks still work. The player sees the reason and the end, never who muted them.",
  empty: 'Nobody is muted.',
  summary: (n: number) => `${n} running`,
  until: (end: number, now: number) => (end >= SANCTION_FOREVER ? 'Muted for good' : `Muted until ${timeText(end, now)}`),
  since: 'since ',
  reason: 'Reason: ',
  yours: 'This is your own mute: another staff member changes or lifts it.',
  change: 'Change',
  lift: 'Lift',
} as const;

function drawMute(ctx: AdminTabContext, mute: Mute, role: StaffRole): HTMLElement {
  const now = ctx.serverNow();
  const mine = mute.uid === ctx.uid;
  const player = async () => ({ uid: mute.uid, name: await dialogName(ctx.client, mute.uid) });
  const buttons = mine ? [] : [
    rowButton(MUTES_TEXT.change, 'change', () => void player().then((who) => openMuteDialog(ctx, who, { role, change: true }))),
    rowButton(MUTES_TEXT.lift, 'lift', () => void player().then((who) => openLiftDialog(ctx, who)), 'btn-green'),
  ];
  return el('li', { class: 'mod-row mod-mute', attrs: { 'data-uid': mute.uid } },
    el('p', { class: 'mod-who' }, playerNode(ctx.client, mute.uid)),
    el('p', { class: 'mod-row-head' }, MUTES_TEXT.until(mute.mu, now), ', ', MUTES_TEXT.since, timeNode(mute.at, now)),
    el('p', { class: 'mod-note', attrs: { dir: 'auto' } }, MUTES_TEXT.reason, displayText(mute.why)),
    mine && el('p', { class: 'mod-dim' }, MUTES_TEXT.yours),
    buttons.length > 0 && el('div', { class: 'mod-row-buttons' }, buttons));
}

export const mutesTab: AdminTab = {
  id: 'mod-mutes',
  label: 'Mutes',
  order: 20,
  minRole: 'mod',
  mount: (ctx) => mountListTab(ctx, {
    id: 'mod-mutes',
    title: MUTES_TEXT.title,
    intro: MUTES_TEXT.intro,
    empty: MUTES_TEXT.empty,
    source: MUTES_LIST,
    key: (mute) => `${mute.uid} ${mute.at} ${mute.mu}`,
    draw: (mute, role) => drawMute(ctx, mute, role),
    summary: (mutes) => MUTES_TEXT.summary(mutes.length),
    visible(mutes) {
      const now = ctx.serverNow();
      const running = mutes.filter((mute) => mute.mu > now);
      const next = Math.min(...running.map((mute) => mute.mu).filter((end) => end < SANCTION_FOREVER));
      return { rows: running, againInMs: Number.isFinite(next) ? next - now + 1 : null };
    },
  }),
};
