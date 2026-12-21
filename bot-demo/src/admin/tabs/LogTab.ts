// The staff screen's Log tab (#/admin, moderators and admins): the moderation log, read only, the
// newest entries first and older ones a page at a time. Every staff act is there, written in the
// same update as the act: mutes and their lifting, deleted lobby messages, the switches, the
// banner's news, and the admins' acts of other screens (rulings, reviews, dispute counts, ranked
// bans of the Top 100 tab, premium given and ended in the Premium tab). Nobody can change or delete
// an entry. The frame, and what happens when the role goes, is ReportsTab.ts's.

import { timeText } from '../../net/rate';
import { isNumber } from '../../net/rows';
import { SANCTION_FOREVER } from '../../net/social-contract';
import { LOG_LIST, type LogEntry } from '../../net/staff';
import { el, type Child } from '../../ui/dom';
import { displayText } from '../../ui/sanitize';
import type { AdminTab, AdminTabContext } from '../registry';
import { mountListTab, playerNode, quoteNode, timeNode } from './ReportsTab';
import { SWITCH_WORDS, valueWords } from './SwitchesTab';

export const LOG_TEXT = {
  title: 'Log',
  intro: 'The newest 200 entries of the moderation log, newest first; Load older brings the ones before them. Every act of staff is here, written together with the act. Nobody can change or delete an entry.',
  empty: 'The log is empty.',
  summary: (n: number) => `${n} entries`,
  /** Before the log has been read to its end. */
  summaryNewest: (n: number) => `the newest ${n} entries`,
  reason: 'Reason: ',
} as const;

const isText = (value: unknown): value is string => typeof value === 'string';
const until = (end: number, now: number): string => (end >= SANCTION_FOREVER ? 'for good' : `until ${timeText(end, now)}`);

/** What an entry says was done, with the names of the players it names. */
function what(ctx: AdminTabContext, { act, tgt, at, fields }: LogEntry, now: number): Child[] {
  const player = () => playerNode(ctx.client, tgt);
  const { mu, why, s, q, v, w, n } = fields;
  const reason = isText(why) && why.trim() !== '' ? el('p', { class: 'mod-note', attrs: { dir: 'auto' } }, LOG_TEXT.reason, displayText(why)) : null;
  switch (act) {
    case 'mute':
      return [el('p', null, 'Muted ', player(), isNumber(mu) ? ` ${until(mu, now)}.` : '.'), reason];
    case 'unmute':
      return [el('p', null, 'Lifted the mute of ', player(), '.'), reason];
    case 'del':
      return [el('p', null, 'Deleted lobby message ', isNumber(s) ? `#${s}` : '', ' of ', player(), ':'), isText(q) && quoteNode(q)];
    case 'flag':
      return [el('p', null, 'Set the switch ', tgt in SWITCH_WORDS ? SWITCH_WORDS[tgt as keyof typeof SWITCH_WORDS] : tgt, ' to ', valueWords(v), '.')];
    case 'news': {
      const { t, end } = fields;
      const title = isText(t) ? quoteNode(t) : null;
      return isNumber(end) && end <= at
        ? [el('p', null, 'Took down the news ', tgt, ':'), title]
        : [el('p', null, 'Wrote the news ', tgt, isNumber(end) ? `, shown ${until(end, now)}:` : ':'), title];
    }
    case 'rban': {
      const end = fields.until;
      return [
        isNumber(end) && end > at
          ? el('p', null, 'Banned ', player(), ` from ranked ${until(end, now)}.`)
          : el('p', null, 'Lifted the ranked ban of ', player(), '.'),
        reason,
      ];
    }
    case 'ruling':
      return [isText(w) && w !== ''
        ? el('p', null, 'Ruled match ', tgt, ' for ', playerNode(ctx.client, w), '.')
        : el('p', null, 'Upheld the no contest of match ', tgt, '.')];
    case 'review':
      return [el('p', null, 'Reviewed the dispute ', tgt, '.')];
    case 'dz':
      return [el('p', null, 'Set the open disputes of ', player(), ' to ', isNumber(n) ? n : '?', '.')];
    case 'prem': {
      const end = fields.until;
      return [
        isNumber(end) && end > at
          ? el('p', null, 'Gave premium to ', player(), ` ${until(end, now)}.`)
          : el('p', null, 'Ended the premium of ', player(), '.'),
        reason,
      ];
    }
  }
}

function drawEntry(ctx: AdminTabContext, entry: LogEntry): HTMLElement {
  const now = ctx.serverNow();
  return el('li', { class: 'mod-row mod-entry', attrs: { 'data-id': entry.id, 'data-act': entry.act } },
    el('p', { class: 'mod-row-head' }, timeNode(entry.at, now), ' · ', playerNode(ctx.client, entry.by)),
    what(ctx, entry, now));
}

export const logTab: AdminTab = {
  id: 'mod-log',
  label: 'Log',
  order: 25,
  minRole: 'mod',
  mount: (ctx) => mountListTab(ctx, {
    id: 'mod-log',
    title: LOG_TEXT.title,
    intro: LOG_TEXT.intro,
    empty: LOG_TEXT.empty,
    source: LOG_LIST,
    key: (entry) => entry.id,
    draw: (entry) => drawEntry(ctx, entry),
    summary: (entries, all) => (all ? LOG_TEXT.summary : LOG_TEXT.summaryNewest)(entries.length),
  }),
};
