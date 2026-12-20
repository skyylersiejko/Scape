// The lobby's tab `friends`: in one look which friends are online and what they do, the requests
// that wait, and unread messages; a box to add somebody by username; and a thread with one friend,
// right here. #/friends has everything else (sent requests, removing, blocking, the opt-out).
//
// Who is online comes from the lobby's own list (ctx.online), so the panel reads nothing more for
// it, except single rows when that list is full or missing (net/friends.ts, FriendStatuses).
// Names are other players' words: they only ever go into text nodes, through displayText().

import '../styles/friends.css';
import type { Uid } from '../game/actions/types';
import type { Route, ShellContext } from '../main';
import type { KeyValueStore } from '../match/online/storage';
import { DmHeads } from '../net/dm';
import { FriendStatuses, friendsOf, statusText, type Friend, type FriendStatus, type PageFriends } from '../net/friends';
import type { Rings } from '../net/social-contract';
import type { LobbyPanel, LobbyPanelContext } from '../screens/lobby/panels';
import type { MountedItem } from '../screens/match/chrome';
import { setText } from './chat-parts';
import { mountDmThread, type MountedThread } from './DmThread';
import { el } from './dom';
import { showNotice } from './friend-actions';
import { displayText } from './sanitize';

export const friendsPanel: LobbyPanel = {
  id: 'friends',
  place: 'friends',
  order: 10,
  mount: (ctx) => mountFriendsPanel(ctx),
};

/** The panel shows so many requests; #/friends shows them all. */
export const REQUESTS_SHOWN = 3;

export interface FriendsPanelOptions {
  /** Default: the page's, friendsOf(ctx). */
  readonly friends?: PageFriends;
  /** The ring sizes that the rules were built with. */
  readonly rings?: Rings;
  /** Where the unread marks are kept. Default: localStorage. */
  readonly store?: KeyValueStore | null;
}

export function mountFriendsPanel(ctx: LobbyPanelContext, options: FriendsPanelOptions = {}): MountedItem {
  const friends = options.friends ?? friendsOf(ctx);
  const release = friends.hold();
  const statuses = new FriendStatuses(ctx, friends, 'list');
  const heads = options.store === undefined ? new DmHeads(ctx, friends) : new DmHeads(ctx, friends, options.store);
  let thread: MountedThread | null = null;

  const summary = el('span', { class: 'friends-summary', attrs: { id: 'lobby-friends-summary' } });
  const reading = el('p', { class: 'friends-reading', attrs: { id: 'lobby-friends-status', role: 'status' } });
  const retry = el('button', { attrs: { id: 'btn-lobby-friends-retry', type: 'button' }, on: { click: () => friends.retry() } }, 'Try again');
  const gate = gateParts(ctx, 'lobby-friends', () => friends.view.missing?.route ?? null);

  const requestsList = el('ul', { class: 'friends-requests-list', attrs: { id: 'lobby-friends-requests-list' } });
  const requestsMore = el('p', { class: 'friends-more', attrs: { id: 'lobby-friends-requests-more' } });
  const requests = el('section', { class: 'friends-requests', attrs: { id: 'lobby-friends-requests', 'aria-labelledby': 'lobby-friends-requests-heading' } },
    el('h3', { class: 'friends-subheading', attrs: { id: 'lobby-friends-requests-heading' } }, 'Friend requests'),
    requestsList, requestsMore);

  const list = el('ul', { class: 'friends-list', attrs: { id: 'lobby-friends-list', 'aria-label': 'Friends' } });
  const empty = el('p', { class: 'friends-empty', attrs: { id: 'lobby-friends-empty' } }, 'No friends yet. Add somebody by their username.');
  const add = addForm('lobby-friends-add', friends);
  const all = el('button', { class: 'friends-all', attrs: { id: 'btn-lobby-friends-all', type: 'button' }, on: { click: () => ctx.navigate({ name: 'friends' }) } }, 'All friends');
  const allHint = el('p', { class: 'friends-hint', attrs: { id: 'lobby-friends-all-hint' } }, 'Going there ends your search');

  const listView = el('div', { class: 'friends-panel-list lobby-panel-content', attrs: { id: 'lobby-friends-list-view' } },
    el('div', { class: 'friends-state' }, reading, retry), gate.el, requests, list, empty, add.el, el('div', { class: 'friends-foot' }, all, allHint));
  const threadView = el('div', { class: 'friends-panel-thread', attrs: { id: 'lobby-friends-thread', hidden: true } });
  const root = el('section', { class: 'lobby-panel friends-panel', attrs: { id: 'lobby-friends', 'aria-labelledby': 'lobby-friends-heading' } },
    el('h2', { class: 'lobby-panel-header', attrs: { id: 'lobby-friends-heading' } }, 'Friends', summary),
    listView, threadView);

  function openThread(friend: Friend): void {
    closeThread();
    thread = mountDmThread(ctx, friend, {
      friends,
      heads,
      rings: options.rings,
      onBack: () => {
        closeThread();
        list.querySelector<HTMLElement>(`[data-uid="${friend.uid}"] .friends-open`)?.focus();
      },
      visible: () => ctx.visible,
      status: () => statusText(statuses.statusOf(friend.uid), ctx.serverNow()),
    });
    threadView.replaceChildren(thread.el);
    threadView.hidden = false;
    listView.hidden = true;
    thread.focus();
  }

  function closeThread(): void {
    thread?.dispose();
    thread = null;
    threadView.replaceChildren();
    threadView.hidden = true;
    listView.hidden = false;
  }

  function render(): void {
    const view = friends.view;
    const now = ctx.serverNow();
    const open = view.reading === 'open';
    setText(reading, view.reading === 'failed' ? "Your friends couldn't be loaded" : null);
    retry.hidden = view.reading !== 'failed';
    const missing = view.missing?.what === 'loading' ? null : view.missing;
    gate.show(missing, searching(ctx));

    const incoming = open ? view.incoming : [];
    requests.hidden = incoming.length === 0;
    syncList(requestsList, incoming.slice(0, REQUESTS_SHOWN), ({ uid }) => uid, (request) => requestRow('lobby-friends', friends, request), (row, request) => {
      setText(row.querySelector<HTMLElement>('.friends-name')!, displayText(request.name));
    });
    const more = incoming.length - REQUESTS_SHOWN;
    setText(requestsMore, more > 0 ? `${more} more on the friends page` : null);

    const rows = open ? sortByActivity(view.friends, (uid) => statuses.statusOf(uid)) : [];
    syncList(list, rows, ({ uid }) => uid, (friend) => friendRow(friend, () => openThread(friend)), (row, friend) => {
      fillFriendRow(row, friend, statuses.statusOf(friend.uid), heads.unread(friend.uid), now);
    });
    empty.hidden = !open || rows.length > 0 || view.missing !== null;
    add.el.hidden = view.missing !== null;
    allHint.hidden = !searching(ctx);

    const online = rows.filter(({ uid }) => isOn(statuses.statusOf(uid))).length;
    const unread = heads.total();
    const parts = [
      rows.length > 0 && `${online} online`,
      incoming.length > 0 && (incoming.length === 1 ? '1 request' : `${incoming.length} requests`),
      unread > 0 && `${unread > 99 ? '99+' : unread} unread`,
    ].filter((part): part is string => typeof part === 'string');
    setText(summary, parts.length > 0 ? parts.join(' · ') : null);

    // The friend may have gone: the thread stays, and says that messages are for friends.
    thread?.update();
  }

  const offs = [friends.subscribe(render), statuses.subscribe(render), heads.subscribe(render)];
  const ticking = setInterval(render, 30_000); // "Offline since …" and the like
  return {
    el: root,
    update() {
      statuses.setOnline(ctx.online, ctx.readsOnline);
      render();
    },
    dispose() {
      clearInterval(ticking);
      for (const off of offs) off();
      closeThread();
      add.dispose();
      statuses.dispose();
      heads.dispose();
      release();
    },
  };
}

// ── Parts that #/friends uses too ─────────────────────────────────────────────

/** The player is looking for an opponent: going to another page ends that (but not Willow). */
export function searching(ctx: ShellContext): boolean {
  const { phase } = ctx.mm.state();
  return phase === 'joining' || phase === 'searching';
}

/** A friend counts as online while their presence says so. */
export function isOn(status: FriendStatus): boolean {
  return status.activity !== null && status.activity !== 'offline';
}

/** Online first, then unknown, then offline; by name within each. */
export function sortByActivity(rows: readonly Friend[], statusOf: (uid: Uid) => FriendStatus): Friend[] {
  const rank = (uid: Uid) => {
    const { activity } = statusOf(uid);
    return activity === null ? 1 : activity === 'offline' ? 2 : 0;
  };
  return rows.map((row, i) => ({ row, i, rank: rank(row.uid) })).sort((x, y) => x.rank - y.rank || x.i - y.i).map(({ row }) => row);
}

/** "3", or "9+" for more. */
export function unreadText(n: number): string {
  return n > 9 ? '9+' : String(n);
}

/**
 * Keeps `list`'s children in the order of `items`, one element per key: an element that is there
 * stays (and with it the keyboard), a new one is made, one that has gone is taken out.
 */
export function syncList<T>(list: HTMLElement, items: readonly T[], key: (item: T) => string, make: (item: T) => HTMLElement, fill: (row: HTMLElement, item: T) => void): void {
  const old = new Map<string, HTMLElement>();
  for (const child of [...list.children] as HTMLElement[]) if (child.dataset.key !== undefined) old.set(child.dataset.key, child);
  let before: Element | null = list.firstElementChild;
  for (const item of items) {
    const id = key(item);
    let row = old.get(id);
    old.delete(id);
    if (!row) {
      row = make(item);
      row.dataset.key = id;
    }
    fill(row, item);
    if (row !== before) list.insertBefore(row, before);
    else before = before.nextElementSibling;
  }
  for (const row of old.values()) row.remove();
}

/** A friend's row: the dot, the name, the status and the unread mark, all in one button. */
export function friendRow(friend: Friend, open: () => void, extra: readonly HTMLElement[] = []): HTMLElement {
  return el('li', { class: 'friends-row', attrs: { 'data-uid': friend.uid } },
    el('button', { class: 'friends-open', attrs: { type: 'button' }, on: { click: open } },
      el('span', { class: 'friends-dot', attrs: { 'aria-hidden': 'true' } }),
      el('span', { class: 'friends-who' },
        el('bdi', { class: 'friends-name', attrs: { 'data-name-of': friend.uid } }),
        el('span', { class: 'friends-activity' })),
      el('span', { class: 'friends-unread', attrs: { hidden: true } })),
    extra);
}

export function fillFriendRow(row: HTMLElement, friend: Friend, status: FriendStatus, unread: number, now: number): void {
  const name = displayText(friend.name ?? '…');
  setText(row.querySelector<HTMLElement>('.friends-name')!, name);
  const words = statusText(status, now);
  setText(row.querySelector<HTMLElement>('.friends-activity')!, words || null);
  row.querySelector('.friends-dot')!.className = `friends-dot is-${status.activity ?? 'unknown'}`;
  const mark = row.querySelector<HTMLElement>('.friends-unread')!;
  setText(mark, unread > 0 ? unreadText(unread) : null);
  mark.title = unread === 1 ? '1 unread message' : `${unread} unread messages`;
  row.querySelector('.friends-open')!.setAttribute('aria-label', `${name}${words ? `, ${words}` : ''}${unread > 0 ? `, ${mark.title}` : ''}. Open messages`);
}

/** A request for this player: the sender's name, Accept and Decline. */
export function requestRow(prefix: string, friends: PageFriends, request: { readonly uid: Uid; readonly name: string }, extra: readonly HTMLElement[] = []): HTMLElement {
  const act = (run: () => Promise<{ readonly text: string }>) => async () => {
    const buttons = [...row.querySelectorAll('button')];
    for (const button of buttons) button.disabled = true;
    const { text } = await run();
    for (const button of buttons) button.disabled = false;
    showNotice(text);
  };
  const row = el('li', { class: 'friends-request', attrs: { 'data-uid': request.uid, id: `${prefix}-request-${request.uid}` } },
    el('span', { class: 'friends-who' }, el('bdi', { class: 'friends-name', attrs: { 'data-name-of': request.uid } }, displayText(request.name)), extra),
    el('span', { class: 'friends-buttons' },
      el('button', { class: 'btn-green', attrs: { type: 'button', 'data-action': 'accept' }, on: { click: act(() => friends.accept(request.uid)) } }, 'Accept'),
      el('button', { attrs: { type: 'button', 'data-action': 'decline' }, on: { click: act(() => friends.decline(request.uid)) } }, 'Decline')));
  return row;
}

/** What the player still needs, and the way there: a button when there is a page for it, else a line. */
export function gateParts(ctx: ShellContext, prefix: string, route: () => Route | null): {
  readonly el: HTMLElement;
  show(missing: { readonly text: string; readonly route: unknown } | null, searching: boolean): void;
} {
  const button = el('button', {
    attrs: { id: `btn-${prefix}-gate`, type: 'button' },
    on: {
      click: () => {
        const to = route();
        if (to) ctx.navigate(to);
      },
    },
  });
  const text = el('p', { class: 'friends-gate-text', attrs: { id: `${prefix}-gate` } });
  const box = el('div', { class: 'friends-gate' }, button, text);
  return {
    el: box,
    show(missing, isSearching) {
      box.hidden = missing === null;
      if (!missing) return;
      setText(button, missing.route ? missing.text : null);
      setText(text, !missing.route ? missing.text : isSearching ? 'Going there ends your search' : null);
    },
  };
}

/** The box to add somebody by username, and what came of it. */
export function addForm(prefix: string, friends: PageFriends): { readonly el: HTMLFormElement; dispose(): void } {
  const input = el('input', {
    class: 'friends-add-box',
    attrs: { id: `${prefix}-input`, type: 'text', 'aria-label': 'Username to add', placeholder: 'Username', autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false', maxlength: 32, enterkeyhint: 'send' },
    on: { input: () => setText(note, null) },
  });
  const button = el('button', { attrs: { id: `btn-${prefix}`, type: 'submit' } }, 'Add');
  const note = el('p', { class: 'friends-add-note', attrs: { id: `${prefix}-note`, role: 'status' } });
  let disposed = false;
  const form = el('form', {
    class: 'friends-add',
    attrs: { id: `${prefix}-form`, novalidate: true },
    on: {
      submit: (event) => {
        event.preventDefault();
        void submit();
      },
    },
  }, el('div', { class: 'friends-add-row' }, input, button), note);
  setText(note, null);

  async function submit(): Promise<void> {
    const typed = input.value;
    if (typed.trim() === '' || button.disabled) return;
    button.disabled = true;
    const result = await friends.requestByName(typed);
    if (disposed) return;
    button.disabled = false;
    setText(note, result.text);
    note.classList.toggle('is-bad', !result.ok);
    if (result.ok && input.value === typed) input.value = '';
  }

  return {
    el: form,
    dispose() {
      disposed = true;
    },
  };
}
