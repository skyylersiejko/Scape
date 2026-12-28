// What Willow made of a game against her (match/local/learning.ts): "Willow is going over the game…", then what she
// learned. One for the whole page. It only tells, after the game: it lets clicks through, goes by itself, and is not
// shown while a game is being played, here or online (the owner: "just make sure teaching doesnt intterupt gameplay
// flow"). What comes during a game is left unsaid: the start page and the lobby show the count.
import '../styles/willowNotice.css';
import { onLearning, type LearningNews } from '../match/local/learning';
import { el } from './dom';

/** How long what she learned stays. */
export const WILLOW_NOTICE_MS = 5_000;
/** How often a notice on screen looks whether a game has begun under it. */
const LOOK_MS = 250;

export const WILLOW_NOTICE_TEXT = {
  studying: 'Willow is going over the game…',
  learned: (learned: number, total: number) => `Willow learned ${learned} ${learned === 1 ? 'move' : 'moves'} from you (${total} in all)`,
  nothing: 'Nothing new to learn this time.',
} as const;

/** A board with a game that is not over: the notice keeps out of its way. */
export function gameInPlay(doc: Document = document): boolean {
  return doc.querySelector('.game-screen') !== null && doc.querySelector('#win-overlay') === null;
}

const textOf = (news: LearningNews): string | null =>
  news.phase === 'studying' ? WILLOW_NOTICE_TEXT.studying
    : news.phase === 'learned' ? WILLOW_NOTICE_TEXT.learned(news.learned, news.total)
      : news.phase === 'nothing' ? WILLOW_NOTICE_TEXT.nothing : null;

let shown = false;

/** For the page, from the first game against Willow on. */
export function showWillowNotice(): void {
  if (shown) return;
  shown = true;
  mountWillowNotice();
}

/** Puts the notice onto the page; `listen` is what it hears from. Returns its end. */
export function mountWillowNotice(listen: (hear: (news: LearningNews) => void) => () => void = onLearning, doc: Document = document): () => void {
  const root = el('div', { class: 'willow-notice', attrs: { id: 'willow-notice', role: 'status' } });
  doc.body.append(root);
  let gone: ReturnType<typeof setTimeout> | null = null;
  let look: ReturnType<typeof setInterval> | null = null;
  const hide = () => {
    if (gone !== null) clearTimeout(gone);
    if (look !== null) clearInterval(look);
    gone = look = null;
    root.replaceChildren();
  };
  const off = listen((news) => {
    hide();
    root.toggleAttribute('data-unfinished', news.phase === 'studying'); // a restart for an update would end it (UpdateBar.ts)
    const text = textOf(news);
    if (text === null || gameInPlay(doc)) return;
    root.append(el('div', { class: 'willow-notice-box' }, el('p', null, text)));
    look = setInterval(() => { if (gameInPlay(doc)) hide(); }, LOOK_MS);
    // "Going over the game" stays until she is done; what she learned goes by itself.
    if (news.phase !== 'studying') gone = setTimeout(hide, WILLOW_NOTICE_MS);
  });
  return () => {
    off();
    hide();
    root.remove();
  };
}
