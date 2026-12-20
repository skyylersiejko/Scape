// The staff screen's Disputes tab (#/admin, admins only): the newest 100 dispute records, older
// ones a page at a time ("Load older"), and the replay of any match among them (ReplayView.ts),
// where an admin reviews a casual dispute or rules on a ranked no contest.
//
// Until a ruling, an open ranked dispute keeps its two players from being paired with each other,
// and counts against both: maxOpenDisputes of them keep a player out of the ranked queue. The list
// is looked at daily, so it shows first who waits for a ruling among the records read, those kept
// out of ranked first, and how long each dispute has been waiting. Then the open disputes, the
// longest waiting first; the reviewed ones; and who disputes often. Until the list has been read
// to its end, no sentence speaks of more than the records read ("among the newest 100"), and Load
// older stands beside it; who waits is worked out again from every page read.
//
// The list is drawn anew every minute and at each of its changes, also while somebody works in it. So
// "Open a match by its id" stands beside what is drawn anew, and every button in there has an id, by
// which the one that had the focus gets it back.
//
// The list is a query that the server ends without a word when the admin role goes (VERDICT-P1 B4):
// the tab follows the role through StaffList (net/staff.ts) and closes, with a sentence, when it
// goes, the replay of a match included. The rules decide what is allowed; the role only chooses
// what is offered. Names are players' words: text only, inside <bdi>.

import '../../styles/admin.css';
import '../../styles/admin-disputes.css';
import type { Uid } from '../../game/actions/types';
import { isMatchId, type MatchId } from '../../net/contract';
import { DISPUTES_LIST, disputersOf, readWaiting, type DisputeRow, type WaitingRead } from '../../net/disputes';
import { StaffList, type OlderReading } from '../../net/staff';
import type { MountedItem } from '../../screens/match/chrome';
import { append, el } from '../../ui/dom';
import { ACT_TEXT } from '../acts';
import type { AdminTab, AdminTabContext } from '../registry';
import { TAB_TEXT, olderWords, playerNode, rowButton, timeNode } from '../tabs/ReportsTab';
import { REVIEW_WORDS, ReplayView, WHY_WORDS, waitText } from './ReplayView';

export const DZ_TEXT = {
  title: 'Disputes',
  intro: 'The newest 100 disputes, open ones first; Load older brings the ones before them. A dispute says what a player\'s game saw: open the replay of the whole match to judge it. Until you rule on a ranked one, its two players are never paired with each other, and a player with as many waiting as the limit can\'t join ranked at all.',
  empty: 'No disputes.',
  summary: (open: number, all: number) => `${open} open, ${all} in all`,
  /** Before the list has been read to its end: of the `read` newest records. */
  summaryAmong: (open: number, read: number) => `${open} open among the newest ${read}`,
  waiting: 'Who waits for a ruling',
  noRanked: 'No ranked dispute is open: nobody waits for a ruling.',
  noRankedAmong: (read: number) => `No ranked dispute is open among the newest ${read}. Older ones may still keep players waiting for a ruling.`,
  waitingAmong: (read: number) => `From the newest ${read} disputes. Older ones may keep more players waiting.`,
  readingWaiting: 'Reading who waits for a ruling…',
  paused: (n: number, max: number) => ` can't join ranked: ${n} of ${max} ranked games wait for a ruling`,
  counted: (n: number | null, max: number | null) =>
    n === null ? ": the count can't be read" : max === null ? `: ${n} ranked ${n === 1 ? 'game waits' : 'games wait'} for a ruling` : `: ${n} of ${max} ranked games wait for a ruling`,
  oldest: (wait: string) => `, the oldest for ${wait}.`,
  open: 'Open disputes',
  noOpen: 'No open disputes.',
  noOpenAmong: (read: number) => `No open disputes among the newest ${read}.`,
  done: 'Reviewed',
  noDone: 'None reviewed in this list.',
  often: 'Who disputes often',
  noOften: 'Nobody has disputed more than once in this list.',
  find: 'Open a match by its id',
  findIntro: 'For a ranked match that ended void (too many moves, or left stale) after it started: a ruling can decide it too.',
  findButton: 'Open the replay',
  badId: 'A match id has 20 characters: letters, digits, - and _.',
  openReplay: 'Open the replay',
  by: 'By: ',
} as const;

/** How often the waiting times are drawn again. */
const REDRAW_MS = 60_000;

class DisputesView {
  readonly root = el('div', { class: 'mod-tab dz-tab', attrs: { id: 'disputes' } });
  /** All that render() draws anew. */
  private readonly records = el('div', { class: 'mod-tab' });
  private readonly find = this.findPart();
  private readonly list: StaffList<DisputeRow>;
  private readonly off: () => void;
  private replay: ReplayView | null = null;
  private waiting: { readonly key: string; read: WaitingRead | null } = { key: '', read: null };
  private timer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  constructor(private readonly ctx: AdminTabContext) {
    this.list = new StaffList(ctx, DISPUTES_LIST);
    this.off = this.list.subscribe(() => this.render());
    this.render();
  }

  dispose(): void {
    this.disposed = true;
    this.off();
    this.list.dispose();
    this.closeReplay();
    this.clearTimer();
  }

  private clearTimer(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  private closeReplay(): void {
    this.replay?.dispose();
    this.replay = null;
  }

  private open(mid: MatchId, disputers: readonly Uid[]): void {
    this.closeReplay();
    this.clearTimer();
    const view = new ReplayView({ ctx: this.ctx, mid, disputers, back: () => { this.closeReplay(); this.render(); } });
    this.replay = view;
    this.root.replaceChildren(view.root);
  }

  private render(): void {
    if (this.disposed) return;
    const { reading, rows } = this.list.view;
    if (reading === 'gone') {
      this.closeReplay();
      this.clearTimer();
      this.root.replaceChildren(el('p', { class: 'mod-tab-status', attrs: { id: 'dz-status', role: 'status' } }, ACT_TEXT.adminGone));
      return;
    }
    if (this.replay) return; // the list waits behind the replay; Back draws it again
    this.clearTimer();
    const status = { loading: TAB_TEXT.loading, failed: TAB_TEXT.failed, open: rows.length === 0 ? DZ_TEXT.empty : '', gone: '' }[reading];
    const open = rows.filter((r) => !r.rv);
    const more = this.list.older;
    const all = more === 'none';
    const active = document.activeElement;
    const focused = this.records.contains(active) ? active!.id : '';
    if (this.find.parentNode !== this.root) this.root.replaceChildren(this.records, this.find);
    this.records.replaceChildren();
    append(this.records, [
      el('div', { class: 'mod-tab-head' },
        el('h2', { attrs: { id: 'dz-title' } }, DZ_TEXT.title),
        reading === 'open' && el('p', { class: 'mod-summary', attrs: { id: 'dz-summary' } }, (all ? DZ_TEXT.summary : DZ_TEXT.summaryAmong)(open.length, rows.length)),
        reading === 'open' && this.olderButton('btn-dz-older', more)),
      el('p', { class: 'mod-intro' }, DZ_TEXT.intro),
      el('p', { class: 'mod-tab-status', attrs: { id: 'dz-status', role: 'status' } }, status),
      reading === 'failed' && el('button', { attrs: { id: 'btn-dz-retry', type: 'button' }, on: { click: () => this.list.retry() } }, TAB_TEXT.retry),
      reading === 'open' && this.waitingPart(rows, more),
      reading === 'open' && this.rowsPart('dz-open', DZ_TEXT.open, open, all ? DZ_TEXT.noOpen : DZ_TEXT.noOpenAmong(rows.length)),
      reading === 'open' && this.rowsPart('dz-done', DZ_TEXT.done, rows.filter((r) => r.rv), DZ_TEXT.noDone),
      reading === 'open' && this.oftenPart(rows),
    ]);
    // Without scrolling: whoever has scrolled on since is not taken back to the button every minute.
    if (focused !== '') document.getElementById(focused)?.focus({ preventScroll: true });
    if (reading === 'open') this.timer = setTimeout(() => { this.timer = null; this.render(); }, REDRAW_MS);
  }

  /** "Open the replay" in a row; `row` names the row among all those of the tab. */
  private openButton(row: string, label: string, mid: MatchId, disputers: readonly Uid[]): HTMLButtonElement {
    const button = rowButton(label, 'open', () => this.open(mid, disputers));
    button.id = `btn-dz-open-${row}`;
    return button;
  }

  /** "Load older", while the list has not been read to its end. */
  private olderButton(id: string, more: OlderReading): HTMLElement | false {
    return more !== 'none'
      && el('button', { class: 'mod-older', attrs: { id, type: 'button', disabled: more === 'loading' }, on: { click: () => this.list.loadOlder() } }, olderWords(more));
  }

  /**
   * Whom open ranked disputes keep out of ranked, among every record read so far; read again
   * whenever the open ranked records change, a page more included.
   */
  private waitingPart(rows: readonly DisputeRow[], more: OlderReading): HTMLElement {
    const part = el('section', { class: 'dz-part dz-waiting', attrs: { id: 'dz-waiting', 'aria-labelledby': 'dz-waiting-title' } },
      el('h3', { attrs: { id: 'dz-waiting-title' } }, DZ_TEXT.waiting));
    const ranked = rows.filter((r) => r.mode === 'ranked' && !r.rv);
    const key = ranked.map((r) => r.key).sort().join(' ');
    if (more !== 'none') {
      part.append(el('p', { class: 'mod-dim dz-among' },
        ranked.length === 0 ? DZ_TEXT.noRankedAmong(rows.length) : DZ_TEXT.waitingAmong(rows.length), ' ',
        this.olderButton('btn-dz-waiting-older', more)));
    }
    if (ranked.length === 0) {
      if (more === 'none') part.append(el('p', { class: 'mod-dim' }, DZ_TEXT.noRanked));
      return part;
    }
    if (this.waiting.key !== key) {
      const waiting = { key, read: null as WaitingRead | null };
      this.waiting = waiting;
      void readWaiting(this.ctx, rows).then((read) => {
        waiting.read = read;
        if (this.waiting === waiting && !this.disposed && !this.replay) this.render();
      });
    }
    const read = this.waiting.read;
    if (!read) {
      part.append(el('p', { class: 'mod-dim' }, DZ_TEXT.readingWaiting));
      return part;
    }
    const now = this.ctx.serverNow();
    part.append(el('ul', { class: 'mod-list', attrs: { id: 'dz-waiting-list' } }, read.players.map((p) =>
      el('li', { class: ['mod-row', p.paused ? 'is-open dz-paused' : 'is-closed'], attrs: { 'data-uid': p.uid, 'data-paused': String(p.paused) } },
        el('p', { class: 'mod-who' }, playerNode(this.ctx.client, p.uid),
          p.paused && read.max !== null && p.open !== null ? DZ_TEXT.paused(p.open, read.max) : DZ_TEXT.counted(p.open, read.max),
          DZ_TEXT.oldest(waitText(now - p.since))),
        el('div', { class: 'mod-row-buttons' }, p.mids.map((mid) =>
          this.openButton(`waiting-${p.uid}-${mid}`, `${DZ_TEXT.openReplay}: ${mid}`, mid, rows.filter((r) => r.mid === mid).map((r) => r.uid)))),
      ))));
    return part;
  }

  private rowsPart(id: string, title: string, rows: readonly DisputeRow[], empty: string): HTMLElement {
    const now = this.ctx.serverNow();
    return el('section', { class: 'dz-part', attrs: { id, 'aria-labelledby': `${id}-title` } },
      el('h3', { attrs: { id: `${id}-title` } }, `${title} (${rows.length})`),
      rows.length === 0 ? el('p', { class: 'mod-dim' }, empty) : el('ul', { class: 'mod-list', attrs: { id: `${id}-list` } }, rows.map((r) =>
        el('li', { class: ['mod-row', r.rv ? 'is-closed' : 'is-open'], attrs: { 'data-key': r.key, 'data-mode': r.mode } },
          el('p', { class: 'mod-row-head' },
            el('span', { class: 'mod-kind' }, r.mode === 'ranked' ? 'Ranked' : 'Casual'), ' · ',
            el('span', { class: 'mod-why' }, `move ${r.seq}: ${WHY_WORDS[r.why]}`), ' · ',
            timeNode(r.at, now), r.rv ? '' : ` · waiting ${waitText(now - r.at)}`),
          el('p', { class: 'mod-who' }, DZ_TEXT.by, playerNode(this.ctx.client, r.uid)),
          el('p', { class: 'mod-dim' }, `Match ${r.mid}`),
          r.rv && el('p', { class: 'mod-closed' }, `${REVIEW_WORDS[r.rv.r]}, by `, playerNode(this.ctx.client, r.rv.by), ', ', timeNode(r.rv.at, now)),
          el('div', { class: 'mod-row-buttons' }, this.openButton(r.key, DZ_TEXT.openReplay, r.mid, [r.uid])),
        ))));
  }

  private oftenPart(rows: readonly DisputeRow[]): HTMLElement {
    const often = disputersOf(rows).filter((d) => d.total > 1);
    return el('section', { class: 'dz-part', attrs: { id: 'dz-often', 'aria-labelledby': 'dz-often-title' } },
      el('h3', { attrs: { id: 'dz-often-title' } }, DZ_TEXT.often),
      often.length === 0 ? el('p', { class: 'mod-dim' }, DZ_TEXT.noOften) : el('div', { class: 'dz-scroll' }, el('table', { class: 'dz-table', attrs: { id: 'dz-often-table' } },
        el('thead', null, el('tr', null, ['Player', 'Disputes', 'Open', 'Rejected', 'Ranked'].map((h) => el('th', { attrs: { scope: 'col' } }, h)))),
        el('tbody', null, often.map((d) => el('tr', { attrs: { 'data-uid': d.uid } },
          el('td', null, playerNode(this.ctx.client, d.uid)),
          el('td', { class: 'dz-num' }, d.total),
          el('td', { class: 'dz-num' }, d.open),
          el('td', { class: 'dz-num' }, d.rejected),
          el('td', { class: 'dz-num' }, d.ranked)))))));
  }

  /** "Open a match by its id". It depends on nothing in the list, so one is made for the tab, and it stays. */
  private findPart(): HTMLElement {
    const said = el('p', { class: 'mod-row-status', attrs: { id: 'dz-find-status', role: 'status' } });
    const input = el('input', { class: 'mod-input', attrs: { id: 'dz-find-mid', type: 'text', maxlength: 20, autocomplete: 'off', spellcheck: 'false' } });
    const go = () => {
      const mid = input.value.trim();
      said.textContent = isMatchId(mid) ? '' : DZ_TEXT.badId;
      if (isMatchId(mid)) this.open(mid, []);
    };
    return el('section', { class: 'dz-part', attrs: { id: 'dz-find', 'aria-labelledby': 'dz-find-title' } },
      el('h3', { attrs: { id: 'dz-find-title' } }, DZ_TEXT.find),
      el('p', { class: 'mod-dim' }, DZ_TEXT.findIntro),
      el('div', { class: 'dz-find-row' },
        el('label', { class: 'mod-label', attrs: { for: 'dz-find-mid' } }, 'Match id'),
        input,
        el('button', { attrs: { id: 'btn-dz-find', type: 'button' }, on: { click: go } }, DZ_TEXT.findButton)),
      said);
  }
}

export const disputesTab: AdminTab = {
  id: 'disputes',
  label: 'Disputes',
  order: 15,
  minRole: 'admin',
  mount(ctx): MountedItem {
    const view = new DisputesView(ctx);
    return { el: view.root, dispose: () => view.dispose() };
  },
};
