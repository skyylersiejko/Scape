// The staff screen's News tab (#/admin, admins only): what the lobby's banner says (config/news,
// CONTRACT.md §4.14). There are five places. Each holds one piece of plain text with a start and an
// end, and may have a button to a place inside the game. A write replaces the place and adds its
// log entry in one update (net/staff.ts, writeNews); nothing is deleted, so taking a piece down is
// writing it with an end that has come.
//
// A form is filled when its own place changes, and at no other time: what is typed stays when
// other settings arrive. The admin role can go while the tab is open, as in the Switches tab.

import '../../styles/admin.css';
import { configOf } from '../../net/config';
import { NEWS_PLACES, NEWS_SLOTS, NEWS_TEXT_MAX, NEWS_TITLE_MAX, type NewsPlace, type NewsRow, type NewsSlot } from '../../net/contract';
import { watchRole, type RoleWatch } from '../../net/mod';
import { NEWS_GO, type NewsItem } from '../../net/news';
import { timeText } from '../../net/rate';
import { writeNews } from '../../net/staff';
import type { MountedItem } from '../../screens/match/chrome';
import { el } from '../../ui/dom';
import { sendableText } from '../../ui/sanitize';
import type { AdminTab, AdminTabContext } from '../registry';
import { TAB_TEXT } from './ReportsTab';

export const NEWS_TAB_TEXT = {
  title: 'News',
  intro: 'What the lobby says beside the logo. Each piece is there from its start until its end, and several take turns. Times are in your own time zone.',
  name: 'Title',
  text: 'Text',
  go: 'Button',
  noGo: 'No button',
  from: 'From',
  end: 'Until',
  save: 'Save',
  take: 'Take down',
  empty: 'Nothing here.',
  shown: (until: string) => `In the lobby until ${until}.`,
  comes: (from: string) => `In the lobby from ${from} on.`,
  over: (since: string) => `Not in the lobby since ${since}.`,
  noTitle: 'It needs a title.',
  noTimes: 'It needs a start and an end.',
  wrongOrder: 'The end must come after the start.',
  endPassed: 'That end has passed already.',
} as const;

/** An empty form suggests this long. */
const USUAL_MS = 7 * 86_400_000;
/** "In the lobby from … on" turns into "until …" by itself. */
const LOOK_AGAIN_MS = 30_000;

/** A time as a datetime-local field holds it: in the admin's own zone, to the minute. */
export function fieldTime(ms: number): string {
  return new Date(ms - new Date(ms).getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

function stateText(item: NewsItem | undefined, now: number): string {
  if (!item) return NEWS_TAB_TEXT.empty;
  if (now >= item.end) return NEWS_TAB_TEXT.over(timeText(item.end, now));
  return now < item.from ? NEWS_TAB_TEXT.comes(timeText(item.from, now)) : NEWS_TAB_TEXT.shown(timeText(item.end, now));
}

type Row = Omit<NewsRow, 'log'>;

const time = () => el('input', { class: 'mod-input', attrs: { type: 'datetime-local' } });

/** The form of one place. */
class PlaceForm {
  readonly el: HTMLFormElement;
  private readonly title = el('input', { class: 'mod-input', attrs: { type: 'text', maxlength: NEWS_TITLE_MAX, autocomplete: 'off' } });
  private readonly text = el('textarea', { class: 'mod-input', attrs: { rows: 2, maxlength: NEWS_TEXT_MAX } });
  private readonly go = el('select', { class: 'mod-input' },
    el('option', { attrs: { value: '' } }, NEWS_TAB_TEXT.noGo),
    NEWS_PLACES.map((place) => el('option', { attrs: { value: place } }, NEWS_GO[place])));
  private readonly from = time();
  private readonly end = time();
  private readonly state = el('p', { class: 'mod-switch-now' });
  private readonly note: HTMLElement;
  private readonly take: HTMLButtonElement;
  private item: NewsItem | undefined;
  /** What the fields were last filled with. */
  private filled: string | null = null;

  constructor(readonly slot: NewsSlot, number: number, write: (form: PlaceForm, row: Row) => void, private readonly now: () => number) {
    const id = `mod-news-${slot}`;
    const field = (name: string, label: string, input: HTMLElement): HTMLElement => {
      input.id = `${id}-${name}`;
      return el('div', { class: 'mod-field' }, el('label', { class: 'mod-label', attrs: { for: input.id } }, label), input);
    };
    this.note = el('p', { class: 'mod-row-status', attrs: { id: `${id}-note`, role: 'status' } });
    this.take = el('button', {
      attrs: { id: `btn-${id}-take`, type: 'button' },
      on: { click: () => { if (this.item) write(this, this.over(this.item)); } },
    }, NEWS_TAB_TEXT.take);
    this.el = el('form', {
      class: 'mod-switch',
      attrs: { id, novalidate: true, 'aria-labelledby': `${id}-heading` },
      on: {
        submit: (event) => {
          event.preventDefault();
          const row = this.read();
          if (typeof row === 'string') this.say(row);
          else write(this, row);
        },
      },
    },
    el('h3', { attrs: { id: `${id}-heading` } }, `${NEWS_TAB_TEXT.title} ${number}`),
    this.state,
    field('title', NEWS_TAB_TEXT.name, this.title),
    field('text', NEWS_TAB_TEXT.text, this.text),
    field('go', NEWS_TAB_TEXT.go, this.go),
    el('div', { class: 'mod-news-times' }, field('from', NEWS_TAB_TEXT.from, this.from), field('end', NEWS_TAB_TEXT.end, this.end)),
    el('div', { class: 'mod-switch-buttons' }, el('button', { class: 'btn-green', attrs: { id: `btn-${id}-save`, type: 'submit' } }, NEWS_TAB_TEXT.save), this.take),
    this.note);
  }

  say(text: string): void {
    this.note.textContent = text;
  }

  show(item: NewsItem | undefined, busy: boolean): void {
    const now = this.now();
    this.item = item;
    this.state.textContent = stateText(item, now);
    this.take.hidden = !item || now >= item.end;
    for (const button of this.el.querySelectorAll('button')) button.disabled = busy;
    const next = JSON.stringify(item ?? null);
    if (next === this.filled) return;
    this.filled = next;
    this.title.value = item?.title ?? '';
    this.text.value = item?.text ?? '';
    this.go.value = item?.go ?? '';
    this.from.value = fieldTime(item?.from ?? now);
    this.end.value = fieldTime(item?.end ?? now + USUAL_MS);
  }

  /** The row to write, or what is wrong with it. */
  private read(): Row | string {
    const [t, b, go] = [sendableText(this.title.value), sendableText(this.text.value), this.go.value as NewsPlace | ''];
    const [from, end] = [this.from, this.end].map(({ value }) => new Date(value).getTime());
    if (t === '') return NEWS_TAB_TEXT.noTitle;
    if (!Number.isFinite(from) || !Number.isFinite(end)) return NEWS_TAB_TEXT.noTimes;
    if (end <= from) return NEWS_TAB_TEXT.wrongOrder;
    if (end <= this.now()) return NEWS_TAB_TEXT.endPassed;
    return { t, b, ...(go === '' ? {} : { go }), from, end };
  }

  /** The piece as it is, with its end now. */
  private over({ title: t, text: b, go, from }: NewsItem): Row {
    const end = this.now();
    return { t, b, ...(go === null ? {} : { go }), from: Math.min(from, end), end };
  }
}

function mountNewsTab(ctx: AdminTabContext): MountedItem {
  const config = configOf(ctx.client);
  const status = el('p', { class: 'mod-tab-status', attrs: { id: 'mod-news-status', role: 'status' } });
  const intro = el('p', { class: 'mod-intro' }, NEWS_TAB_TEXT.intro);
  const forms = NEWS_SLOTS.map((slot, i) => new PlaceForm(slot, i + 1, (form, row) => void write(form, row), ctx.serverNow));
  const list = el('div', { class: 'mod-news' }, forms.map((form) => form.el));
  const root = el('section', { class: 'mod-tab', attrs: { id: 'mod-news', 'aria-labelledby': 'mod-news-title' } },
    el('div', { class: 'mod-tab-head' }, el('h2', { attrs: { id: 'mod-news-title' } }, NEWS_TAB_TEXT.title)),
    intro, status, list);
  let busy = false;
  let disposed = false;
  /** Null until watchRole() has returned: it may answer before that. */
  let watch: RoleWatch | null = null;

  async function write(form: PlaceForm, row: Row): Promise<void> {
    if (busy || watch?.role !== 'admin') return;
    busy = true;
    form.say(TAB_TEXT.loading);
    render();
    const { text } = await writeNews(ctx, form.slot, row);
    busy = false;
    if (disposed) return;
    form.say(text);
    render();
  }

  function render(): void {
    if (disposed) return;
    const role = watch?.role;
    const reading = role === undefined || !config.settled;
    status.textContent = reading ? TAB_TEXT.loading : role === 'admin' ? '' : TAB_TEXT.goneAdmin;
    intro.hidden = list.hidden = status.textContent !== '';
    if (list.hidden) return;
    for (const form of forms) form.show(config.value.news.find(({ slot }) => slot === form.slot), busy);
  }

  watch = watchRole(ctx, () => render());
  render();
  const offConfig = config.subscribe(() => render());
  const timer = setInterval(render, LOOK_AGAIN_MS);
  return {
    el: root,
    dispose() {
      disposed = true;
      watch?.stop();
      offConfig();
      clearInterval(timer);
    },
  };
}

export const newsTab: AdminTab = {
  id: 'mod-news',
  label: 'News',
  order: 85,
  minRole: 'admin',
  mount: mountNewsTab,
};
