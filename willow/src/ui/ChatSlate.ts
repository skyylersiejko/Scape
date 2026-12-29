// What the two players of an online match say to each other, written in the player's ritual zone behind its cards
// (screens/match/chrome.ts, layInRitualZone; styles/slate.css): the newest at the foot and as large as there is room
// for, the ones before it smaller above, as many as fit whole. Each stands there for a few seconds, then it gets
// smaller and fades away (the owner, 29 Dec 2026), and the zone is the ritual's alone again.
//
// It is only looked at. Every click, tap and drop on it is the zone's, and a screen reader hears new words once,
// from the chat's own status line (ui/MatchChat.ts), not from here.
//
// The board is drawn anew at every move, and the zone with it. This element is kept and put back into the new zone
// before anything is painted, so what is written doesn't flicker, and what moves in it goes on moving.

import { fxSettings } from '../fx/settings';
import { el, setText } from './dom';

/** Something that one of the two players has said. Name and words are text and nothing else, as displayText() leaves them. */
export interface SlateLine {
  /** Its number in the chat; null while it is still on its way there. */
  readonly s: number | null;
  readonly name: string;
  readonly words: string;
  readonly emote: boolean;
  readonly mine: boolean;
}

/** So many are written at most; how many of them are seen is a matter of room. */
const KEPT = 6;
/** So long words stand there: a few seconds, longer the more there is to read. Then they go, in GOES_MS. */
const STANDS_MS = 4_000;
const PER_LETTER_MS = 40;
const STANDS_AT_MOST_MS = 8_000;
const GOES_MS = 1_200;
/**
 * The sizes that the newest words are tried in, the largest first. An emote is written in the game's block letters, and
 * where these would get small, in its plain ones, which are half as wide. What was typed is in the plain ones.
 */
const BLOCK_PX = [32, 28, 24, 20, 18, 16];
const EMOTE_PX = [28, 26, 24, 22, 20, 18, 16, 14, 12];
const TYPED_PX = [20, 18, 16, 15, 14, 13, 12];
/** Down to this size the newest words make room for the ones before them. */
const STILL_LARGE_PX = 16;
/**
 * How the newest are written: in block letters or in plain ones, under the name; `tight`: in plain ones behind the name,
 * which takes less room; `bare`: an emote without the name, whose colour alone says who it is from; `cut`: behind the
 * name, and with an ellipsis where the room ends.
 */
type Look = 'block' | 'plain' | 'tight' | 'bare' | 'cut';

/** A line on the slate, and when its time there is up (ChatSlate.clock): never as long as it is on its way. */
interface Standing {
  readonly line: SlateLine;
  readonly row: HTMLElement;
  readonly until: number;
}

/** Whether `newest` has only just been said: it isn't what was on its way and has arrived, nor what is left when a word goes away or was refused. */
function isNews(before: readonly Standing[], newest: SlateLine | undefined): boolean {
  if (!newest || before.some(({ line }) => line.s !== null && line.s === newest.s)) return false;
  const last = before.at(-1)?.line;
  if (last?.s === null) return newest.s !== null && !(newest.mine && newest.words === last.words);
  return newest.s === null || newest.s > (last?.s ?? 0);
}

export class ChatSlate {
  readonly el: HTMLElement;
  private readonly list = el('ol', { class: 'slate-lines' });
  private readonly note = el('p', { class: 'slate-note', attrs: { hidden: true } });
  /** The lines that stand there now, the oldest first. None goes before the one above it. */
  private standing: readonly Standing[] = [];
  /** The number of the last line whose time is over. Null: what is in the chat now is over, once it is known (skip). */
  private over: number | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** How long the page has been out of sight, and since when it is now: the time of the words stands still then. */
  private away = 0;
  private awaySince: number | null = document.hidden ? performance.now() : null;
  /** The room for the words changes: a card is laid into the zone, the window gets another size, the letters arrive. */
  private readonly sizes = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => this.fit());

  constructor() {
    this.el = el('div', { class: 'slate', attrs: { id: 'match-slate', 'aria-hidden': 'true' } }, this.list, this.note);
    this.sizes?.observe(this.el);
    document.addEventListener('visibilitychange', this.turned);
  }

  /**
   * `said`: everything in the chat, the oldest first; null before that is known. What has come since the last time
   * comes up. `note`: a word about the chat itself, under the lines for as long as it is given.
   */
  show(said: readonly SlateLine[] | null, note: string | null): void {
    this.over ??= said && Math.max(0, ...said.map(({ s }) => s ?? 0));
    const lines = (said ?? []).filter(({ s }) => s === null || s > this.over!).slice(-KEPT);
    const before = this.standing;
    const now = this.clock();
    let last = 0;
    this.standing = lines.map((line) => {
      const stands = before.find((one) => one.line.s === line.s && one.line.words === line.words && one.line.name === line.name)
        ?? { line, row: lineEl(line), until: line.s === null ? Infinity : Math.max(last, now + Math.min(STANDS_AT_MOST_MS, STANDS_MS + PER_LETTER_MS * line.words.length)) };
      last = stands.until;
      return stands;
    });
    if (before.length !== lines.length || before.some((one, i) => one !== this.standing[i]) || note !== (this.note.hidden ? null : this.note.textContent)) {
      this.list.replaceChildren(...this.standing.map(({ row }) => row));
      setText(this.note, note);
      this.fit();
      if (isNews(before, lines.at(-1))) this.arrive();
    }
    this.run();
  }

  /** What is in the chat by now doesn't come up any more. */
  skip(): void {
    this.over = null;
  }

  /** What was said from number `s` on comes up once more. */
  again(s: number): void {
    this.over = s - 1;
    this.standing = [];
  }

  dispose(): void {
    clearTimeout(this.timer);
    this.sizes?.disconnect();
    document.removeEventListener('visibilitychange', this.turned);
  }

  /** Milliseconds in which the page was in sight: nothing goes by while nobody can see it. */
  private clock(): number {
    return (this.awaySince ?? performance.now()) - this.away;
  }

  private readonly turned = (): void => {
    if (document.hidden) this.awaySince ??= performance.now();
    else if (this.awaySince !== null) {
      this.away += performance.now() - this.awaySince;
      this.awaySince = null;
    }
    this.run();
  };

  /** Lets go the lines whose time is up, and comes back for the next one. The others stay as they are: no word grows in the middle of its time. */
  private run(): void {
    clearTimeout(this.timer);
    const now = this.clock();
    const goes = fxSettings().motion ? GOES_MS : 0;
    for (const { line, row, until } of this.standing) {
      if (until + goes <= now) {
        this.over = line.s;
        row.remove();
      } else if (until <= now && !row.matches('.is-going')) this.go(row);
    }
    this.standing = this.standing.filter(({ until }) => until + goes > now);
    const next = Math.min(...this.standing.map(({ until }) => (until > now ? until : until + goes)));
    if (next < Infinity && this.awaySince === null) this.timer = setTimeout(() => this.run(), next - now);
  }

  /** It gets smaller where it stands, and fades away. */
  private go(row: HTMLElement): void {
    row.classList.add('is-going');
    if (typeof row.animate !== 'function') return;
    const [box, words] = [row, row.querySelector('.slate-words')!].map((one) => one.getBoundingClientRect());
    row.style.transformOrigin = `${words.left + words.width / 2 - box.left}px ${words.top + words.height / 2 - box.top}px`;
    row.animate({ opacity: 0, transform: 'scale(.25)' }, { duration: GOES_MS, easing: 'ease-in', fill: 'forwards' });
  }

  private fit(): void {
    const rows = [...this.list.children] as HTMLElement[];
    const newest = rows.pop();
    const room = this.list.clientHeight;
    if (!newest || room === 0) return; // nothing is written, or it isn't on the page
    for (const row of [...rows, newest]) {
      row.hidden = false;
      // Only the newest is large (slate.css): one that was it until now has the size of the older ones again.
      row.removeAttribute('data-look');
      row.style.fontSize = row.style.webkitLineClamp = '';
    }
    const words = newest.querySelector<HTMLElement>('.slate-words')!;
    const fits = (px: number, look: Look, height: number): boolean => {
      newest.dataset.look = look;
      newest.style.fontSize = `${px}px`;
      return newest.offsetHeight <= height && isWhole();
    };
    /** No word is cut at the side: an emote's words are never broken. */
    const isWhole = (): boolean => words.scrollWidth <= words.clientWidth && newest.scrollWidth <= newest.clientWidth;
    const inBlock = (height: number): boolean => BLOCK_PX.some((px) => fits(px, 'block', height));
    const inPlain = (sizes: readonly number[], height: number): boolean =>
      sizes.some((px) => fits(px, 'plain', height) || fits(px, 'tight', height));
    const isBare = (): boolean => EMOTE_PX.some((px) => fits(px, 'bare', room));
    const emote = newest.classList.contains('is-emote');
    const plain = emote ? EMOTE_PX : TYPED_PX;
    const beside = room - (rows.at(-1)?.offsetHeight ?? 0); // with the words before them still over them
    if (!(emote && (inBlock(beside) || inBlock(room))) && !inPlain(plain.filter((px) => px >= STILL_LARGE_PX), beside) && !inPlain(plain, room) && !(emote && isBare())) {
      // What is too long even in the smallest letters ends in an ellipsis: all of it is in the chat's list. And where not
      // one line has room, or a word would be cut, nothing is written.
      newest.dataset.look = 'cut';
      const line = Number.parseFloat(getComputedStyle(newest).lineHeight);
      newest.style.webkitLineClamp = String(Math.max(1, Math.floor(room / line)));
      newest.hidden = newest.offsetHeight > room || !isWhole();
    }
    let left = newest.hidden ? 0 : room - newest.offsetHeight; // an older line never stands there as if it were the newest
    for (const row of rows.reverse()) {
      left -= row.offsetHeight;
      row.hidden = left < 0;
    }
  }

  /** The new words come up from the foot and push the others before them. */
  private arrive(): void {
    const newest = this.list.lastElementChild as HTMLElement;
    if (!fxSettings().motion || typeof this.list.animate !== 'function') return;
    this.list.animate([{ transform: `translateY(${newest.offsetHeight}px)` }, { transform: 'none' }], { duration: 200, easing: 'cubic-bezier(.2, .8, .3, 1)' });
  }
}

const lineEl = ({ s, name, words, emote, mine }: SlateLine): HTMLElement =>
  el('li', { class: ['slate-line', mine ? 'is-mine' : 'is-theirs', emote && 'is-emote', s === null && 'is-on-its-way'] },
    el('bdi', { class: 'slate-name' }, name), ' ', el('bdi', { class: 'slate-words' }, words));
