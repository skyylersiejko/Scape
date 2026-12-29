// What a challenge between friends (net/challenge.ts) looks like over the page, at its top, on every page that is online
// but a match that goes on:
//
//   a friend's challenge   "Juno challenges you to a Game", with the time that is left, Accept and Decline, and a
//                          call (fx/call.ts). Several stand one under the other, the first one first and the others
//                          smaller: none moves away from under a finger because another comes.
//   the player's own       whom they wait for and how long still, and Take it back; after a moment only the clock, which
//                          opens it again: a game against Willow has no room to spare. In the lobby its own line says it
//                          (screens/LobbyScreen.ts), as it does for a search, and where the chat dock is, its key does.
//   both have accepted     the two faces, each with its mark, and then the match opens.
//
// It asks, but it never takes the keyboard by itself, and for a moment after it has come it takes no press either: the
// player may be writing, or pressing what lies there. Nothing in it is lost by waiting: a challenge that nobody answers
// ends by itself, and one that ended while the page was in the background still says so when the player is back.
//
// parts/online.ts mounts it once, and it puts itself in the page. Names are other players' words: text nodes only.

import '../styles/challenge.css';
import { fxSettings } from '../fx/settings';
import type { Uid } from '../game/actions/types';
import type { Route, ShellContext } from '../main';
import { activeMatchOf } from '../net/activeMatch';
import { isUnderWay, type ChallengePlayer, type Challenges, type IncomingChallenge } from '../net/challenge';
import { isPicture, presencePath } from '../net/contract';
import { field } from '../net/rows';
import { ownObstacle, takeBackButton, type OwnObstacle } from './ChallengeKey';
import { DIDNT_WORK, endedText, nameOfFriend } from './challengeText';
import { clockText } from './clockText';
import { countdown } from './countdown';
import { el, say, setText } from './dom';
import { showNotice } from './friend-actions';
import { iconEl } from './icons';
import { picture, pictureOf } from './portrait';

/** For so long after it has come, a challenge takes no press. */
export const GUARD_MS = 500;
/** The two marks show for so long before the match opens. */
export const BOTH_MS = 1_800;
/** A yes that the servers have not answered after so long says that the connection is slow. It can't be taken back, and it still counts. */
export const SLOW_MS = 5_000;
/** How a challenge ended is on the screen for so long, while the page can be seen. */
export const ENDED_MS = 6_000;
/** The player's own challenge is written out for so long, then only its clock is there. */
export const UNFOLDED_MS = 4_000;
/** So many challenges have a row, and one on a phone on its side; the others wait until one has gone. */
export const MOST_ROWS = 3;
export const LOW_QUERY = '(max-height: 500px)';
const TICK_MS = 250;
/** The time that is left, in so many blocks. */
const BLOCKS = 20;

export interface ChallengePopupDeps {
  /** The route on screen now. */
  readonly currentRoute: () => Route;
  /** Sounds the call. */
  readonly ring: () => void;
}

export interface ChallengePopup {
  /** It stands in the page, or in the rulebook while that is open. */
  readonly element: HTMLElement;
  destroy(): void;
}

/** One friend's challenge on the screen. */
interface Row {
  readonly challenge: IncomingChallenge;
  readonly el: HTMLElement;
  readonly title: HTMLElement;
  readonly note: HTMLElement;
  readonly left: HTMLElement;
  readonly clock: HTMLElement;
  readonly keys: HTMLElement;
  readonly accept: HTMLButtonElement;
  /** 'over': it has gone without the player's answer, and says so for a while. */
  phase: 'asks' | 'answered' | 'over';
}

export function mountChallengePopup(ctx: ShellContext & { readonly challenges: Challenges }, deps: ChallengePopupDeps): ChallengePopup {
  const { challenges, mm, serverNow } = ctx;
  /** For a screen reader, once for each challenge. The words on the screen are not read out: they change every second. */
  const aloud = el('p', { class: 'challenge-unseen', attrs: { id: 'challenge-aloud', role: 'alert' } });
  const list = el('ul', { class: 'challenge-rows' });
  const more = el('p', { class: 'challenge-more', attrs: { id: 'challenge-more' } });
  const asks = el('section', {
    class: 'challenge-card',
    attrs: { id: 'challenge-asks', role: 'group', 'aria-label': 'Challenges', tabindex: -1, 'data-unfinished': true, hidden: true },
  }, list, more);
  const both = el('section', { class: 'challenge-card is-both', attrs: { id: 'challenge-both', role: 'status', 'data-unfinished': true, hidden: true } });
  const mine = el('section', { class: 'challenge-mine', attrs: { id: 'challenge-mine', role: 'status', hidden: true } });
  const badge = el('button', {
    class: 'challenge-badge',
    attrs: { id: 'btn-challenge-waiting', type: 'button', hidden: true },
    on: {
      click: () => {
        unfoldedAt = Date.now();
        update();
        mine.querySelector('button')?.focus({ preventScroll: true });
      },
    },
  });
  const element = el('div', { class: 'challenge-popup', attrs: { id: 'challenge-popup' }, on: { keydown: (event) => onOwnKey(event) } }, aloud, asks, both, mine, badge);

  let rows: Row[] = [];
  /** Those that were on the screen the last time, in their order. */
  let drawnRows: readonly Row[] = [];
  /** The challenges that have been shown, by their sender and time: each calls once. */
  const seen = new Set<string>();
  /** What `mine` and `both` were drawn for, and on which page `mine` was written out last. */
  let drawnMine: unknown = null;
  let drawnOn: Route['name'] | null = null;
  let unfoldedAt = 0;
  let drawnBoth: unknown = null;
  let ticker: ReturnType<typeof setInterval> | null = null;
  let opening: ReturnType<typeof setTimeout> | null = null;
  /** Hears when the player's match ends, from the first challenge on that finds them on a match's page. */
  let offRunning: (() => void) | null = null;
  /** Parts that take no press yet. */
  const guarded = new Map<HTMLElement, ReturnType<typeof setTimeout>>();
  /** What takes itself away after ENDED_MS of a page that can be seen: a row that is over, or the player's own news. */
  const leaving = new Map<object, { readonly go: () => void; timer: ReturnType<typeof setTimeout> | null }>();
  /** The pictures that the friends chose, once they have been read. */
  const chosen = new Map<Uid, string | null>();
  /** The next Tab leads to the challenge that has just come. */
  let tabLeadsHere = false;
  let cameFrom: Element | null = null;
  /** The page's own title, while it says that somebody asks. */
  let ownTitle: string | null = null;
  let destroyed = false;

  // ── What is on the screen ──

  function update(): void {
    if (destroyed) return;
    stand();
    const here = deps.currentRoute();
    const route = here.name;
    const state = challenges.state();
    if (state.phase === 'ended' && state.mine && state.why === 'takenBack') return challenges.reset(); // they know; what changes comes back here
    const starts = state.phase === 'accepting' || state.phase === 'starting';
    const news = starts || state.phase === 'ended' || rows.length > 0 || challenges.incoming().length > 0;
    // A match goes on, or begins now: nothing may cover it, and whoever asked hears from the servers that it is too late.
    const away = mm.state().phase === 'paired' || (here.name === 'match' && !(news && isOver(here.mid)));

    follow(away ? [] : challenges.incoming());
    if (away) for (const row of rows.splice(0)) drop(row);
    drawAsks(away || starts, route);
    drawBoth(away ? null : state.phase === 'accepting' ? { friend: state.from, mid: null } : state.phase === 'starting' ? { friend: state.with, mid: state.mid } : null);
    // On the page of a match that is over only how it ended: its clock would lie on the Chats tab.
    drawMine(away || route === 'lobby' || (route === 'match' && state.phase !== 'ended'), route);
    // In the lobby it stays until the player has read it: its line going by itself would move the page under a finger.
    if (state.phase === 'ended' && route !== 'lobby') leave(state, () => { if (challenges.state() === state) challenges.reset(); });
    drawTitle();

    const busy = rows.length > 0 || isUnderWay(state) || !mine.hidden;
    if (busy) ticker ??= setInterval(update, TICK_MS); // the clocks, and a route that changed
    else if (ticker !== null) {
      clearInterval(ticker);
      ticker = null;
    }
  }

  /** The open rulebook (ui/Rulebook.ts) lies over everything that is not in it, and the page under it takes no press. */
  function stand(): void {
    if (destroyed) return;
    const book = document.querySelector('dialog[open]');
    const place = book ?? document.body;
    if (element.parentElement === place) return;
    place.append(element);
    book?.addEventListener('close', stand, { once: true });
  }

  /** The match on the screen has its result: that is where a friend's wish for another one finds the player. */
  function isOver(mid: string): boolean {
    const running = activeMatchOf(ctx);
    offRunning ??= running.subscribe(update);
    return running.known && running.mid !== mid;
  }

  /** Rows for the challenges that are open; one that has gone without an answer says so. */
  function follow(incoming: readonly IncomingChallenge[]): void {
    const now = serverNow();
    const open = incoming.filter(({ until }) => until > now);
    const state = challenges.state();
    /** Whom the player plays now: their yes may have come from a key in a list (ChallengeKey.ts), or both have asked. */
    const taken = state.phase === 'accepting' ? state.from.uid : state.phase === 'starting' ? state.with.uid : null;
    for (const row of rows) {
      if (row.phase === 'over' || open.some((one) => key(one) === key(row.challenge))) continue;
      if (row.phase === 'answered' || row.challenge.from.uid === taken) {
        rows = rows.filter((one) => one !== row);
        drop(row);
        continue;
      }
      row.phase = 'over';
      const name = nameOfFriend(row.challenge.from);
      const who = el('bdi', null, name);
      row.title.replaceChildren(...(row.challenge.until - now < 1_000 ? ['You missed a challenge from ', who, '.'] : [who, "'s challenge has ended."]));
      row.el.classList.add('is-over');
      leave(row, () => {
        rows = rows.filter((one) => one !== row);
        drop(row);
        update();
      });
    }
    // The same friend again, or the same challenge once the connection is back: it takes the place of what the old one still says.
    for (const one of [...open].sort((x, y) => x.at - y.at)) {
      if (rows.some((row) => row.phase !== 'over' && key(row.challenge) === key(one))) continue;
      const old = rows.find(({ challenge }) => challenge.from.uid === one.from.uid);
      const row = makeRow(one);
      if (old) {
        rows = rows.map((other) => (other === old ? row : other));
        drop(old);
      } else rows.push(row);
    }
  }

  function drawAsks(hidden: boolean, route: Route['name']): void {
    const most = matchMedia(LOW_QUERY).matches ? 1 : MOST_ROWS;
    const shown = hidden ? [] : rows.slice(0, most);
    const before = drawnRows;
    drawnRows = shown;
    const wasHidden = asks.hidden;
    const fresh = hidden ? [] : rows.filter(({ challenge, phase }) => phase === 'asks' && !seen.has(key(challenge)));
    for (const child of [...list.children]) if (!shown.some((row) => row.el === child)) child.remove();
    // A row that stays is not taken out: it may have the keyboard.
    shown.forEach((row, i) => { if (list.children[i] !== row.el) list.insertBefore(row.el, list.children[i] ?? null); });
    asks.hidden = shown.length === 0;
    asks.classList.toggle('is-quiet', shown.every(({ phase }) => phase === 'over'));
    if (asks.hidden) {
      giveBack();
      say(aloud, ''); // so that the same words are read out again next time
    } else if (wasHidden) {
      guard(asks);
      asks.classList.toggle('is-moving', fxSettings().motion);
    } else for (const row of shown) if (before.indexOf(row) !== shown.indexOf(row)) guard(row.el);
    setText(more, !hidden && rows.length > shown.length ? `and ${rows.length - shown.length} more` : null);
    if (shown.length === 0) return;

    const now = serverNow();
    const own = ownObstacle(ctx);
    for (const row of shown) {
      const { until, at } = row.challenge;
      const left = until - Math.max(now, at); // the page's clock can be a little behind the servers'
      say(row.clock, clockText(left));
      row.left.style.width = `${(100 / BLOCKS) * Math.ceil(BLOCKS * Math.max(0, left / (until - at)))}%`;
      row.el.classList.toggle('is-late', left <= 10_000);
      setText(row.note, row.phase === 'over' ? null : costOf(own, route));
      row.accept.disabled = row.phase !== 'asks' || own === 'youPlay';
    }
    if (fresh.length === 0) return;
    for (const { challenge } of fresh) seen.add(key(challenge));
    tabLeadsHere = true;
    say(aloud, `${fresh.map(({ challenge }) => `${nameOfFriend(challenge.from)} challenges you to a Game.`).join(' ')} Press Tab to answer.`);
    deps.ring();
  }

  /** What accepting costs the player, before they do it. */
  function costOf(own: OwnObstacle | null, route: Route['name']): string | null {
    if (own === 'youPlay') return 'Finish your match first.';
    const state = challenges.state();
    const plays = document.querySelector('#win-overlay') === null; // a game that has its result can't end any more
    const ends = [own === 'youSearch' && 'your search', route === 'willow' && plays && 'your game against Willow', route === 'placement' && plays && 'your placement game, and it will not count'];
    const what = ends.filter((one) => one !== false).join(' and ');
    if (what) return `Accepting ends ${what}.`;
    return own === 'youWait' && state.phase === 'waiting' ? `Accepting takes your challenge to ${nameOfFriend(state.to)} back.` : null;
  }

  function makeRow(challenge: IncomingChallenge): Row {
    const { from } = challenge;
    const name = nameOfFriend(from);
    // Under the first challenge the others are only a name, a time and their keys (challenge.css).
    const title = el('p', { class: 'challenge-title' }, el('bdi', null, name), el('span', { class: 'challenge-asks' }, ' challenges you to a Game'));
    const note = el('p', { class: 'challenge-note', attrs: { hidden: true } });
    const left = el('span', { class: 'challenge-left' });
    const clock = el('span', { class: 'challenge-clock', attrs: { role: 'timer' } });
    const answer = (action: 'accept' | 'decline', words: string, label: string, look: string) => el('button', {
      class: look,
      attrs: { type: 'button', 'data-action': action, 'aria-label': label },
      on: { click: () => reply(row, action) },
    }, words);
    const accept = answer('accept', 'Accept', `Accept the challenge from ${name}`, 'btn-green');
    const keys = el('div', { class: 'challenge-keys' }, accept, answer('decline', 'Decline', `Decline the challenge from ${name}`, ''));
    const row: Row = {
      challenge, title, note, left, clock, keys, accept, phase: 'asks',
      el: el('li', { class: 'challenge-row', attrs: { 'data-uid': from.uid } },
        face(from.uid, 48),
        el('div', { class: 'challenge-words' }, title, note),
        el('div', { class: 'challenge-time' }, el('span', { class: 'challenge-bar', attrs: { 'aria-hidden': 'true' } }, left), clock),
        keys),
    };
    return row;
  }

  function reply(row: Row, action: 'accept' | 'decline'): void {
    if (row.phase !== 'asks') return;
    if (serverNow() >= row.challenge.until) return update(); // its time ran out under the finger, and now it says so
    row.phase = 'answered';
    for (const button of row.keys.querySelectorAll('button')) button.disabled = true;
    challenges[action](row.challenge.from.uid).catch((error: unknown) => {
      console.warn(`[scape] challenge: ${action} failed:`, error);
      showNotice(DIDNT_WORK);
      row.phase = 'asks';
      for (const button of row.keys.querySelectorAll('button')) button.disabled = false;
    }).finally(update);
    update();
  }

  /** The friend's picture. The one they chose takes the place of the game's own as soon as it has been read. */
  function face(uid: Uid, size: number): HTMLElement {
    const box = el('span', { class: 'challenge-face' }, picture(pictureOf(uid, chosen.get(uid) ?? null), size));
    if (!chosen.has(uid)) {
      const { get, ref } = ctx.client.sdk.database;
      get(ref(ctx.client.db, presencePath(uid))).then((snap) => {
        const code = field(snap.val(), 'i');
        chosen.set(uid, isPicture(code) ? code : null);
        if (isPicture(code)) box.firstElementChild?.replaceWith(picture(pictureOf(uid, code), size));
      }).catch(() => {}); // the game's own stays
    }
    return box;
  }

  /** Both have accepted, or this player has and the servers are asked: the friend's mark is there, whoever sent it. */
  function drawBoth(now: { readonly friend: ChallengePlayer; readonly mid: string | null } | null): void {
    const what = now ? `${now.friend.uid} ${now.mid}` : null;
    if (what === drawnBoth) return;
    const wasHidden = both.hidden;
    drawnBoth = what;
    both.hidden = now === null;
    if (opening !== null) clearTimeout(opening);
    opening = null;
    if (!now) return;
    const { friend, mid } = now;
    const note = el('p', { class: 'challenge-note' }, mid === null ? 'One moment…' : 'The match begins.');
    opening = mid === null
      ? setTimeout(() => setText(note, 'The connection is slow. Your yes is on its way.'), SLOW_MS)
      : setTimeout(() => open(mid), BOTH_MS); // before anything is drawn: that could fail, and the friend waits there
    const side = (of: HTMLElement, name: string, yes: boolean) => {
      if (yes) of.append(iconEl('check', { label: 'has accepted' }));
      return el('div', { class: ['challenge-side', yes && 'is-in'] }, of, el('bdi', null, name));
    };
    both.replaceChildren(
      el('p', { class: 'challenge-title' }, mid === null ? 'You accept…' : 'Both have accepted!'),
      el('div', { class: 'challenge-pair' },
        side(el('span', { class: 'challenge-face' }, picture(pictureOf(ctx.uid, ctx.presence.picture), 72)), 'You', mid !== null),
        iconEl('attack', { size: 32 }),
        side(face(friend.uid, 72), nameOfFriend(friend), true)),
      note);
    both.classList.toggle('is-moving', fxSettings().motion);
    both.classList.toggle('is-changed', !wasHidden);
  }

  function open(mid: string): void {
    if (destroyed) return;
    challenges.reset();
    try {
      ctx.navigate({ name: 'match', mid });
    } catch (error) {
      console.error('[scape] challenge: could not open the match:', error);
    }
  }

  /** The player's own challenge, on every page but the lobby: written out when it has news and on a new page, else its clock. */
  function drawMine(hidden: boolean, route: Route['name']): void {
    const state = challenges.state();
    const what = !hidden && (state.phase === 'sending' || state.phase === 'waiting' || state.phase === 'ended') ? state : null;
    if (what !== drawnMine || route !== drawnOn) unfoldedAt = Date.now();
    drawnOn = route;
    const folded = what?.phase === 'waiting' && Date.now() - unfoldedAt >= UNFOLDED_MS && !mine.contains(document.activeElement);
    mine.hidden = what === null || folded;
    badge.hidden = !folded || !asks.hidden || !both.hidden; // it would lie on them
    if (what === drawnMine) return;
    drawnMine = what;
    if (!what) return;
    mine.classList.toggle('is-waiting', what.phase !== 'ended');
    if (what.phase === 'ended') {
      mine.replaceChildren(el('p', null, endedText(what)));
      return;
    }
    const friend = () => el('bdi', null, nameOfFriend(what.to));
    const back = takeBackButton(challenges, 'btn-challenge-take-back');
    if (what.phase === 'sending') {
      mine.replaceChildren(el('p', null, 'Asking ', friend(), '…'), back);
      return;
    }
    const clock = () => countdown(what.until, serverNow, 'challenge-clock');
    mine.replaceChildren(el('p', null, 'Waiting for ', friend(), ' ', clock()), back);
    badge.replaceChildren(iconEl('attack'), clock());
    badge.setAttribute('aria-label', `Your challenge to ${nameOfFriend(what.to)}`);
  }

  /** The tab's title calls a player who is somewhere else, as it does when it is their turn (tabTitle.ts). */
  function drawTitle(): void {
    const asking = document.hidden && !asks.hidden ? rows.find(({ phase }) => phase === 'asks') : undefined;
    if (asking) {
      ownTitle ??= document.title;
      document.title = `(${nameOfFriend(asking.challenge.from)} challenges you) ${ownTitle}`;
    } else if (ownTitle !== null) {
      document.title = ownTitle;
      ownTitle = null;
    }
  }

  // ── The press that was meant for something else ──

  function guard(part: HTMLElement): void {
    clearTimeout(guarded.get(part));
    part.classList.add('is-fresh');
    guarded.set(part, setTimeout(() => {
      guarded.delete(part);
      part.classList.remove('is-fresh');
    }, GUARD_MS));
  }

  // ── The keyboard ──

  /** The first Tab after a challenge has come leads to it, wherever the keyboard is, but not out of a box that is written in. */
  const onKey = (event: KeyboardEvent): void => {
    if (!tabLeadsHere || event.key !== 'Tab' || event.shiftKey || asks.hidden || document.querySelector('[aria-modal="true"]')) return;
    const from = document.activeElement;
    if (from?.matches('input:not([type="checkbox"]), textarea, select')) return;
    tabLeadsHere = false;
    if (asks.contains(from)) return;
    event.preventDefault();
    event.stopPropagation();
    cameFrom = from;
    asks.focus({ preventScroll: true });
  };

  /** No key that is pressed in here reaches the board under it. Escape goes back to where the keyboard was: that is no answer. */
  function onOwnKey(event: KeyboardEvent): void {
    if (event.key === 'Tab') return;
    event.stopPropagation();
    if (event.key !== 'Escape') return;
    event.preventDefault();
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    giveBack();
  }

  function giveBack(): void {
    if (cameFrom instanceof HTMLElement && cameFrom.isConnected && (document.activeElement === document.body || element.contains(document.activeElement))) cameFrom.focus({ preventScroll: true });
    cameFrom = null;
    tabLeadsHere = false;
  }

  // ── What goes by itself ──

  /** `go` after ENDED_MS, once for each `thing`, counted from when the page can be seen. */
  function leave(thing: object, go: () => void): void {
    if (leaving.has(thing)) return;
    leaving.set(thing, { go, timer: null });
    count();
  }

  function count(): void {
    if (document.hidden) return;
    for (const [thing, entry] of leaving) {
      entry.timer ??= setTimeout(() => {
        leaving.delete(thing);
        entry.go();
      }, ENDED_MS);
    }
  }

  function drop(row: Row): void {
    const entry = leaving.get(row);
    if (entry?.timer) clearTimeout(entry.timer);
    leaving.delete(row);
    row.el.remove();
  }

  const onVisible = (): void => {
    count();
    update();
  };
  window.addEventListener('keydown', onKey, true);
  window.addEventListener('hashchange', update);
  document.addEventListener('visibilitychange', onVisible);
  const offs = [challenges.subscribe(update), mm.subscribe(update)];
  update();

  return {
    element,
    destroy() {
      if (destroyed) return;
      destroyed = true;
      for (const off of offs) off();
      offRunning?.();
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('hashchange', update);
      document.removeEventListener('visibilitychange', onVisible);
      if (ticker !== null) clearInterval(ticker);
      if (opening !== null) clearTimeout(opening);
      for (const timer of guarded.values()) clearTimeout(timer);
      for (const { timer } of leaving.values()) if (timer) clearTimeout(timer);
      if (ownTitle !== null) document.title = ownTitle;
      element.remove();
    },
  };
}

const key = ({ from, at }: IncomingChallenge): string => `${from.uid}:${at}`;
