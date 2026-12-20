// The staff screen's Reports tab (#/admin, moderators and admins): the newest reports, open ones
// first, each with what the reporter saw and wrote. From an open report staff mute the reported
// player, delete the reported lobby message, and close the report as acted on or dismissed.
//
// Also the frame of every staff list (Mutes, Log and the Top 100 tab's ranked bans use it too): a
// staff list is a query that the server ends without a word when the role goes (VERDICT-P1 B4), so
// the tab follows the role through StaffList (net/staff.ts) and closes, with a sentence, when the role
// no longer allows it. The rules decide what is allowed; the role only chooses what is offered. A
// list that is read a page at a time (Reports, Log) has "Load older" beside its summary, and until
// it has been read to its end the summary says how many rows it speaks of: "0 open among the newest
// 100".
//
// Every quote, note and name here was written by a player: text only, names inside <bdi>.

import '../../styles/admin.css';
import type { Uid } from '../../game/actions/types';
import type { FirebaseClient } from '../../net/firebase';
import { REASON_WORDS, readLobbyMessage } from '../../net/mod';
import { timeText } from '../../net/rate';
import { SANCTION_FOREVER, type ReportKind, type ReportResult } from '../../net/social-contract';
import { REPORTS_LIST, StaffList, closeReport, nameOf, type ListSource, type OlderReading, type Report } from '../../net/staff';
import type { MountedItem } from '../../screens/match/chrome';
import { closeDialogs, openDeleteDialog, openMuteDialog } from '../../ui/ReportDialog';
import { el, type Child } from '../../ui/dom';
import { showNotice } from '../../ui/friend-actions';
import { EMPTY_TEXT, displayText } from '../../ui/sanitize';
import type { AdminTab, AdminTabContext, StaffRole } from '../registry';

/** The sentences that every staff list tab shares. */
export const TAB_TEXT = {
  gone: 'This tab is for staff, and your staff role has been taken away.',
  goneAdmin: 'This tab is for admins, and your admin role has been taken away.',
  loading: 'Loading…',
  failed: "The list couldn't be read. Try again.",
  retry: 'Try again',
  noName: 'a player without a name',
  older: 'Load older',
  olderFailed: "Couldn't load older ones. Try again",
  since: ', since ',
  reason: 'Reason: ',
} as const;

/** The words of a list's "Load older" button: empty when there is nothing to load. */
export function olderWords(older: OlderReading): string {
  return { none: '', some: TAB_TEXT.older, loading: TAB_TEXT.loading, failed: TAB_TEXT.olderFailed }[older];
}

export const REPORTS_TEXT = {
  title: 'Reports',
  intro: 'The newest 100 reports, open ones first; Load older brings the ones before them. A report never sanctions anyone by itself: mute the player or delete the message here, then close the report.',
  empty: 'No reports.',
  summary: (open: number, all: number) => `${open} open, ${all} in all`,
  /** Before the list has been read to its end: of the `read` newest. */
  summaryAmong: (open: number, read: number) => `${open} open among the newest ${read}`,
  reported: 'Reported: ',
  by: 'By: ',
  note: 'Note: ',
  name: 'Name: ',
  match: 'Match: ',
  aboutYou: 'This report is about you.',
  closedBy: (r: ReportResult) => (r === 'acted' ? 'Closed: acted on, by ' : 'Closed: dismissed, by '),
  mute: 'Mute',
  delete: 'Delete the message',
  acted: 'Close: acted on',
  dismissed: 'Close: dismissed',
} as const;

/** What was reported, as staff read it. */
export const KIND_WORDS: Readonly<Record<ReportKind, string>> = {
  lobby: 'A message in the lobby chat',
  dm: 'A private message',
  mchat: 'A message in a match',
  name: 'A name',
  player: 'A player, after a match',
};

/** Timers wait at most this long: setTimeout() takes no more. */
const MAX_TIMER_MS = 2 ** 31 - 1;

// ── What the tabs share ───────────────────────────────────────────────────────

/** A player's name, filled in when it has been read, in <bdi>, with the uid beside it. */
export function playerNode(client: FirebaseClient, uid: Uid): HTMLElement {
  const name = el('bdi', { class: 'mod-name' }, '…');
  void nameOf(client, uid).then((found) => {
    name.textContent = found === null ? TAB_TEXT.noName : displayText(found);
  });
  return el('span', { class: 'mod-player', attrs: { 'data-uid': uid } }, name, ' ', el('span', { class: 'mod-uid' }, uid));
}

/** A player's name for a dialog's title and its notice: as stored, or a stand-in. */
export async function dialogName(client: FirebaseClient, uid: Uid): Promise<string> {
  return (await nameOf(client, uid)) ?? 'this player';
}

/** A button of a row; `act` names it for the browser suite, as data-act. */
export function rowButton(label: string, act: string, run: () => void, kind?: 'btn-danger' | 'btn-green'): HTMLButtonElement {
  return el('button', { class: kind, attrs: { type: 'button', 'data-act': act }, on: { click: run } }, label);
}

/** A stored text as staff read it: a quote, as text, in its own direction. */
export const quoteNode = (text: string): HTMLElement => el('blockquote', { class: 'mod-quote', attrs: { dir: 'auto' } }, displayText(text));

/**
 * A sanction's stored reason as it may be shown: through displayText(), as every stored text (SOCIAL.md
 * §6.5), since the rules take any string there. '' when there is none, or nothing left to see in it.
 */
export function shownReason(why: string | null): string {
  const shown = why === null ? EMPTY_TEXT : displayText(why).trim();
  return shown === EMPTY_TEXT ? '' : shown;
}

/** A time as timeText() writes it, in a <time>. */
export const timeNode = (ms: number, now: number): HTMLElement =>
  el('time', { class: 'mod-time', attrs: { datetime: new Date(ms).toISOString() } }, timeText(ms, now));

/** What a mute or a ranked ban says in its row: `until` as given, since when and why. One from the console may have neither. */
export function sanctionLines(until: string, { at, why }: { readonly at: number | null; readonly why: string | null }, now: number): Child[] {
  const reason = shownReason(why);
  return [
    el('p', { class: 'mod-row-head' }, until, at !== null && [TAB_TEXT.since, timeNode(at, now)]),
    reason !== '' && el('p', { class: 'mod-note', attrs: { dir: 'auto' } }, TAB_TEXT.reason, reason),
  ];
}

/** For ListTab.visible(): the mutes or bans that still run, and when the first of them ends. */
export function runningOf<T>(rows: readonly T[], endOf: (row: T) => number, now: number): { readonly rows: readonly T[]; readonly againInMs: number | null } {
  const running = rows.filter((row) => endOf(row) > now);
  const next = Math.min(...running.map(endOf).filter((end) => end < SANCTION_FOREVER));
  return { rows: running, againInMs: Number.isFinite(next) ? next - now + 1 : null };
}

export interface ListTab<T> {
  /** The tab's section, its title and parts: `${id}-title`, `${id}-status`, `${id}-list`, `btn-${id}-retry`. */
  readonly id: string;
  readonly title: string;
  readonly intro: string;
  readonly empty: string;
  readonly source: ListSource<T>;
  /** Changes whenever the row must be drawn again. */
  key(row: T): string;
  /** One row; called again only when its key changes, or the role. */
  draw(row: T, role: StaffRole): HTMLElement;
  /**
   * Beside the title, from the rows on screen. `all`: the list has been read to its end; until
   * then Load older stands beside it, and the summary must not speak of the whole list.
   */
  summary?(rows: readonly T[], all: boolean): string;
  /** The rows to show now, and in how many ms to look again (a mute ends): the list's own rows by default. */
  visible?(rows: readonly T[]): { readonly rows: readonly T[]; readonly againInMs: number | null };
}

/** Puts `nodes` in `list` in this order. Only rows that move are taken out, so focus stays where it was. */
function arrange(list: HTMLElement, nodes: readonly HTMLElement[]): void {
  const keep = new Set<Element>(nodes);
  for (const child of [...list.children]) if (!keep.has(child)) child.remove();
  nodes.forEach((node, i) => {
    const at = list.children[i];
    if (at !== node) list.insertBefore(node, at ?? null);
  });
}

/**
 * A staff list on screen, live while the tab is open. When the role no longer allows it, the
 * tab says so instead, and the dialogs it opened close; when the role comes back, so does the list.
 */
export function mountListTab<T>(ctx: AdminTabContext, tab: ListTab<T>): MountedItem {
  const list = new StaffList(ctx, tab.source);
  const { id } = tab;
  const summary = el('p', { class: 'mod-summary', attrs: { id: `${id}-summary` } });
  const intro = el('p', { class: 'mod-intro' }, tab.intro);
  const status = el('p', { class: 'mod-tab-status', attrs: { id: `${id}-status`, role: 'status' } });
  const retry = el('button', { attrs: { id: `btn-${id}-retry`, type: 'button', hidden: true }, on: { click: () => list.retry() } }, TAB_TEXT.retry);
  const older = el('button', { class: 'mod-older', attrs: { id: `btn-${id}-older`, type: 'button', hidden: true }, on: { click: () => list.loadOlder() } });
  const rows = el('ul', { class: 'mod-list', attrs: { id: `${id}-list`, 'aria-labelledby': `${id}-title` } });
  const root = el('section', { class: 'mod-tab', attrs: { id, 'aria-labelledby': `${id}-title` } },
    el('div', { class: 'mod-tab-head' }, el('h2', { attrs: { id: `${id}-title` } }, tab.title), summary, older),
    intro, status, retry, rows);
  const drawn = new Map<string, HTMLElement>();
  let timer: ReturnType<typeof setTimeout> | null = null;

  const render = (): void => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    const { reading } = list.view;
    const role = list.staffRole;
    const open = reading === 'open' && role ? role : null;
    intro.hidden = reading === 'gone';
    retry.hidden = reading !== 'failed';
    rows.hidden = summary.hidden = open === null;
    const more = open === null ? 'none' : list.older;
    older.hidden = more === 'none';
    older.disabled = more === 'loading';
    older.textContent = olderWords(more);
    status.textContent = { loading: TAB_TEXT.loading, failed: TAB_TEXT.failed, gone: TAB_TEXT.gone, open: '' }[reading];
    if (reading === 'gone') {
      closeDialogs();
      drawn.clear();
      rows.replaceChildren();
    }
    if (open === null) return;
    const shown = tab.visible?.(list.view.rows) ?? { rows: list.view.rows, againInMs: null };
    if (shown.rows.length === 0) status.textContent = tab.empty;
    summary.textContent = tab.summary?.(shown.rows, more === 'none') ?? '';
    const nodes = shown.rows.map((row) => {
      const key = `${open} ${tab.key(row)}`;
      let node = drawn.get(key);
      if (!node) drawn.set(key, (node = tab.draw(row, open)));
      return node;
    });
    const used = new Set(nodes);
    for (const [key, node] of drawn) if (!used.has(node)) drawn.delete(key);
    arrange(rows, nodes);
    if (shown.againInMs !== null) timer = setTimeout(render, Math.min(Math.max(shown.againInMs, 0), MAX_TIMER_MS));
  };
  const off = list.subscribe(render);
  render();
  return {
    el: root,
    dispose() {
      off();
      if (timer !== null) clearTimeout(timer);
      list.dispose();
      closeDialogs();
    },
  };
}

// ── Reports ───────────────────────────────────────────────────────────────────

/** One report: what it is about, who sent it, what they saw and wrote; for an open one, what staff can do. */
function drawReport(ctx: AdminTabContext, report: Report, role: StaffRole): HTMLElement {
  const now = ctx.serverNow();
  const status = el('p', { class: 'mod-row-status', attrs: { role: 'status' } });
  const evidence: Child[] = [];
  if (report.k === 'name' && report.q !== null) evidence.push(el('p', null, REPORTS_TEXT.name, el('bdi', null, displayText(report.q))));
  else if (report.q !== null) evidence.push(quoteNode(report.q));
  if (report.mid !== null) evidence.push(el('p', { class: 'mod-dim' }, REPORTS_TEXT.match, report.mid));
  if (report.note !== null) evidence.push(el('p', { class: 'mod-note', attrs: { dir: 'auto' } }, REPORTS_TEXT.note, displayText(report.note)));

  const buttons: HTMLButtonElement[] = [];
  const act = (run: () => Promise<void>) => () => {
    for (const button of buttons) button.disabled = true;
    status.textContent = '';
    void run().finally(() => {
      for (const button of buttons) button.disabled = false;
    });
  };
  if (report.done === null) {
    if (report.tgt !== ctx.uid) {
      buttons.push(rowButton(REPORTS_TEXT.mute, 'mute', act(async () => {
        const { k, s, tgt } = report;
        const badge = k === 'lobby' && s !== null
          ? async () => { const stored = await readLobbyMessage(ctx.client, s); return stored?.by === tgt && stored.st === true; }
          : false;
        await openMuteDialog(ctx, { uid: tgt, name: await dialogName(ctx.client, tgt) }, { role, badge });
      }), 'btn-danger'));
    }
    if (report.k === 'lobby' && report.s !== null && report.q !== null) {
      const { s, q, tgt } = report;
      buttons.push(rowButton(REPORTS_TEXT.delete, 'delete', act(async () => {
        await openDeleteDialog(ctx, { s, by: tgt, name: await dialogName(ctx.client, tgt), text: q });
      }), 'btn-danger'));
    }
    for (const r of ['acted', 'dismissed'] as const) {
      buttons.push(rowButton(r === 'acted' ? REPORTS_TEXT.acted : REPORTS_TEXT.dismissed, r, act(async () => {
        const result = await closeReport(ctx, report, r);
        if (result.ok) showNotice(result.text);
        else status.textContent = result.text; // the list redraws the row once it is closed
      })));
    }
  }

  return el('li', { class: ['mod-row', 'mod-report', report.done ? 'is-closed' : 'is-open'], attrs: { 'data-id': report.id, 'data-kind': report.k } },
    el('p', { class: 'mod-row-head' },
      el('span', { class: 'mod-kind' }, KIND_WORDS[report.k]), ' · ',
      el('span', { class: 'mod-why' }, REASON_WORDS[report.why]), ' · ',
      timeNode(report.at, now)),
    el('p', { class: 'mod-who' }, REPORTS_TEXT.reported, playerNode(ctx.client, report.tgt)),
    el('p', { class: 'mod-who' }, REPORTS_TEXT.by, playerNode(ctx.client, report.by)),
    evidence,
    report.tgt === ctx.uid && el('p', { class: 'mod-dim' }, REPORTS_TEXT.aboutYou),
    report.done && el('p', { class: 'mod-closed' }, REPORTS_TEXT.closedBy(report.done.r), playerNode(ctx.client, report.done.by), ', ', timeNode(report.done.at, now)),
    buttons.length > 0 && el('div', { class: 'mod-row-buttons' }, buttons),
    status);
}

export const reportsTab: AdminTab = {
  id: 'mod-reports',
  label: 'Reports',
  order: 10,
  minRole: 'mod',
  mount: (ctx) => mountListTab(ctx, {
    id: 'mod-reports',
    title: REPORTS_TEXT.title,
    intro: REPORTS_TEXT.intro,
    empty: REPORTS_TEXT.empty,
    source: REPORTS_LIST,
    key: (report) => `${report.id} ${report.done ? 'closed' : 'open'}`,
    draw: (report, role) => drawReport(ctx, report, role),
    summary: (reports, all) => (all ? REPORTS_TEXT.summary : REPORTS_TEXT.summaryAmong)(reports.filter((report) => report.done === null).length, reports.length),
  }),
};
