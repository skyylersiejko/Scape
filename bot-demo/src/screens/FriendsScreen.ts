// #/friends: everything about friends on one page. Requests in and out, the friends with what each
// one is doing and Remove and Block, the players this one has blocked, the opt-out from requests,
// and the thread with one friend: beside the lists, and on a phone instead of them.
//
// Here every friend's presence row is read on its own (FriendStatuses `rows`), and each request
// this device has sent is followed until it is answered or taken back (freq/{to}/{me}). The router
// (main.ts) loads this file on demand and needs only the class and its constructor.

import '../styles/friends.css';
import type { Uid } from '../game/actions/types';
import type { AppScreen, ShellContext } from '../main';
import type { KeyValueStore } from '../match/online/storage';
import { accountOf } from '../net/account';
import { DmHeads } from '../net/dm';
import { FriendStatuses, friendsOf, statusText, type Friend, type FriendRequest, type PageFriends } from '../net/friends';
import { timeText } from '../net/rate';
import { requestPath, type Rings } from '../net/social-contract';
import { setText } from '../ui/chat-parts';
import { mountDmThread, type MountedThread } from '../ui/DmThread';
import { el } from '../ui/dom';
import { blockAsking, removeAsking, showNotice } from '../ui/friend-actions';
import { addForm, fillFriendRow, friendRow, gateParts, requestRow, searching, sortByActivity, syncList } from '../ui/FriendsPanel';
import { displayText } from '../ui/sanitize';

export interface FriendsScreenOptions {
  /** Default: the page's, friendsOf(ctx). */
  readonly friends?: PageFriends;
  /** The ring sizes that the rules were built with. */
  readonly rings?: Rings;
  /** Where the unread marks are kept. Default: localStorage. */
  readonly store?: KeyValueStore | null;
}

export class FriendsScreen implements AppScreen {
  private readonly root: HTMLElement;
  private readonly cleanups: Array<() => void> = [];
  private readonly friends: PageFriends;
  private readonly statuses: FriendStatuses;
  private readonly heads: DmHeads;
  /** The requests this device has sent, each followed until it is gone. */
  private readonly sentRows = new Map<Uid, () => void>();
  private thread: MountedThread | null = null;
  private destroyed = false;

  private readonly summary = el('p', { class: 'friends-screen-summary', attrs: { id: 'friends-screen-summary' } });
  private readonly reading = el('p', { class: 'friends-reading', attrs: { id: 'friends-screen-status', role: 'status' } });
  private readonly retry = el('button', { attrs: { id: 'btn-friends-screen-retry', type: 'button' } }, 'Try again');
  private readonly gate: ReturnType<typeof gateParts>;
  private readonly add: ReturnType<typeof addForm>;
  private readonly optOut = el('input', { attrs: { id: 'friends-fr-off', type: 'checkbox' } });
  private readonly optOutLine: HTMLElement;
  private readonly addSection: HTMLElement;
  private readonly incoming = this.section('friends-incoming', 'Requests for you');
  private readonly sent = this.section('friends-sent', 'Requests you sent');
  private readonly list = this.section('friends-list', 'Friends');
  private readonly blocked = this.section('friends-blocked', 'Blocked players');
  private readonly empty = el('p', { class: 'friends-empty', attrs: { id: 'friends-screen-empty' } }, 'No friends yet. Add somebody by their username, or from the chat in the lobby.');
  private readonly lists: HTMLElement;
  private readonly threadPane = el('div', { class: 'friends-screen-thread', attrs: { id: 'friends-screen-thread' } });
  private readonly threadEmpty = el('p', { class: 'friends-thread-empty', attrs: { id: 'friends-thread-empty' } }, 'Choose a friend to send them a message.');

  constructor(private readonly ctx: ShellContext, private readonly options: FriendsScreenOptions = {}) {
    this.friends = options.friends ?? friendsOf(ctx);
    this.cleanups.push(this.friends.hold());
    this.statuses = new FriendStatuses(ctx, this.friends, 'rows');
    this.heads = options.store === undefined ? new DmHeads(ctx, this.friends) : new DmHeads(ctx, this.friends, options.store);
    this.cleanups.push(() => this.statuses.dispose(), () => this.heads.dispose());

    this.retry.addEventListener('click', () => this.friends.retry());
    this.gate = gateParts(ctx, 'friends-screen', () => this.friends.view.missing?.route ?? null);
    this.add = addForm('friends-add', this.friends);
    this.cleanups.push(() => this.add.dispose());
    this.optOut.addEventListener('change', () => void this.setOptOut(this.optOut.checked));
    this.optOutLine = el('label', { class: 'friends-optout', attrs: { id: 'friends-fr-off-line' } }, this.optOut, ' Nobody may send me friend requests');

    this.addSection = el('section', { class: 'friends-section', attrs: { id: 'friends-add-section', 'aria-labelledby': 'friends-add-heading' } },
      el('h2', { class: 'friends-section-heading', attrs: { id: 'friends-add-heading' } }, 'Add a friend'),
      this.add.el, this.optOutLine);
    this.lists = el('div', { class: 'friends-screen-lists', attrs: { id: 'friends-screen-lists' } },
      el('div', { class: 'friends-state' }, this.reading, this.retry),
      this.gate.el,
      this.addSection,
      this.incoming.el, this.sent.el, this.list.el, this.empty, this.blocked.el);
    this.threadPane.append(this.threadEmpty);

    this.root = el('div', { class: 'friends-screen', attrs: { id: 'friends-screen' } },
      el('header', { class: 'friends-screen-bar' },
        el('button', {
          attrs: { id: 'btn-friends-back', type: 'button' },
          on: { click: () => ctx.navigate({ name: 'lobby' }, { replace: true }) },
        }, 'Back to Lobby'),
        el('h1', { class: 'friends-screen-title' }, 'Friends'),
        this.summary),
      el('div', { class: 'friends-screen-body' }, this.lists, this.threadPane));

    const render = () => this.render();
    this.cleanups.push(this.friends.subscribe(render), this.statuses.subscribe(render), this.heads.subscribe(render), accountOf(ctx).subscribe(render));
    const ticking = setInterval(render, 30_000); // "Offline since …" and the like
    this.cleanups.push(() => clearInterval(ticking));
    this.render();
  }

  getElement(): HTMLElement {
    return this.root;
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.closeThread();
    for (const off of this.sentRows.values()) off();
    this.sentRows.clear();
    for (const cleanup of this.cleanups.splice(0).reverse()) cleanup();
  }

  // ── Drawing ──

  private section(id: string, title: string): { readonly el: HTMLElement; readonly list: HTMLElement; readonly heading: HTMLElement } {
    const heading = el('h2', { class: 'friends-section-heading', attrs: { id: `${id}-heading` } }, title);
    const list = el('ul', { class: 'friends-list', attrs: { id: `${id}-rows` } });
    return { el: el('section', { class: 'friends-section', attrs: { id, 'aria-labelledby': `${id}-heading` } }, heading, list), list, heading };
  }

  private render(): void {
    if (this.destroyed) return;
    const { ctx, friends, statuses, heads } = this;
    const view = friends.view;
    const now = ctx.serverNow();
    const open = view.reading === 'open';
    setText(this.reading, view.reading === 'failed' ? "Your friends couldn't be loaded" : view.reading === 'loading' ? 'Loading your friends…' : null);
    this.retry.hidden = view.reading !== 'failed';
    this.gate.show(view.missing?.what === 'loading' ? null : view.missing, searching(ctx));
    const hasName = accountOf(ctx).state.username !== null;
    this.optOutLine.hidden = !open || !hasName;
    this.add.el.hidden = view.missing !== null;
    this.addSection.hidden = this.add.el.hidden && this.optOutLine.hidden;
    if (!this.optOut.disabled) this.optOut.checked = view.frOff;

    this.incoming.el.hidden = !open || view.incoming.length === 0;
    syncList(this.incoming.list, open ? view.incoming : [], ({ uid }) => uid,
      (request) => requestRow('friends', friends, request, [el('span', { class: 'friends-when' })]),
      (row, request) => setText(row.querySelector<HTMLElement>('.friends-when')!, `Sent ${timeText(request.at, now)}`));

    this.sent.el.hidden = !open || view.sent.length === 0;
    syncList(this.sent.list, open ? view.sent : [], ({ uid }) => uid, (request) => this.sentRow(request),
      (row, request) => setText(row.querySelector<HTMLElement>('.friends-when')!, `Sent ${timeText(request.at, now)}`));
    this.followSent(open ? view.sent : []);

    const rows = open ? sortByActivity(view.friends, (uid) => statuses.statusOf(uid)) : [];
    this.list.el.hidden = rows.length === 0;
    setText(this.list.heading, `Friends (${rows.length})`);
    syncList(this.list.list, rows, ({ uid }) => uid, (friend) => friendRow(friend, () => this.openThread(friend), [
      el('span', { class: 'friends-buttons' },
        el('button', { attrs: { type: 'button', 'data-action': 'remove' }, on: { click: () => void removeAsking(friends, this.current(friend)) } }, 'Remove'),
        el('button', { attrs: { type: 'button', 'data-action': 'block' }, on: { click: () => void blockAsking(friends, this.current(friend)) } }, 'Block')),
    ]), (row, friend) => {
      fillFriendRow(row, friend, statuses.statusOf(friend.uid), heads.unread(friend.uid), now);
      row.classList.toggle('is-open', this.thread?.friend === friend.uid);
    });
    this.empty.hidden = !open || rows.length > 0 || view.missing !== null;

    this.blocked.el.hidden = !open || view.blocked.length === 0;
    syncList(this.blocked.list, open ? view.blocked : [], ({ uid }) => uid, (player) => el('li', { class: 'friends-blocked', attrs: { 'data-uid': player.uid } },
      el('span', { class: 'friends-who' }, el('bdi', { class: 'friends-name' }), el('span', { class: 'friends-when' })),
      el('span', { class: 'friends-buttons' },
        el('button', { attrs: { type: 'button', 'data-action': 'unblock' }, on: { click: () => void this.unblock(player.uid) } }, 'Unblock'))),
    (row, player) => {
      setText(row.querySelector<HTMLElement>('.friends-name')!, player.name === null ? 'A player' : displayText(player.name));
      setText(row.querySelector<HTMLElement>('.friends-when')!, `Blocked ${timeText(player.at, now)}`);
    });

    const unread = heads.total();
    const online = rows.filter(({ uid }) => { const { activity } = statuses.statusOf(uid); return activity !== null && activity !== 'offline'; }).length;
    const parts = [
      rows.length > 0 && `${online} of ${rows.length} online`,
      view.incoming.length > 0 && (view.incoming.length === 1 ? '1 request' : `${view.incoming.length} requests`),
      unread > 0 && `${unread > 99 ? '99+' : unread} unread`,
    ].filter((part): part is string => typeof part === 'string');
    setText(this.summary, parts.length > 0 ? parts.join(' · ') : null);
    this.thread?.update();
  }

  /** The friend as the list has it now: the name may have come since the row was made. */
  private current(friend: Friend): Friend {
    return this.friends.view.friends.find(({ uid }) => uid === friend.uid) ?? friend;
  }

  private sentRow(request: FriendRequest): HTMLElement {
    const row = el('li', { class: 'friends-request', attrs: { 'data-uid': request.uid } },
      el('span', { class: 'friends-who' }, el('bdi', { class: 'friends-name' }, displayText(request.name)), el('span', { class: 'friends-when' })),
      el('span', { class: 'friends-buttons' },
        el('button', {
          attrs: { type: 'button', 'data-action': 'cancel' },
          on: {
            click: async () => {
              const button = row.querySelector('button')!;
              button.disabled = true;
              const { text } = await this.friends.cancel(request.uid);
              button.disabled = false;
              showNotice(text);
            },
          },
        }, 'Take back')));
    return row;
  }

  /** A sent request that is gone was answered or has expired: the device forgets it. */
  private followSent(sent: readonly FriendRequest[]): void {
    const wanted = new Set(sent.map(({ uid }) => uid));
    for (const [uid, off] of this.sentRows) {
      if (wanted.has(uid)) continue;
      off();
      this.sentRows.delete(uid);
    }
    const { onValue, ref } = this.ctx.client.sdk.database;
    for (const uid of wanted) {
      if (this.sentRows.has(uid)) continue;
      this.sentRows.set(uid, onValue(ref(this.ctx.client.db, requestPath(uid, this.ctx.uid)), (snap) => {
        if (snap.val() === null) queueMicrotask(() => this.friends.forgetSent(uid));
      }, (error) => {
        console.warn('[scape] friends: a sent request could not be read:', error);
      }));
    }
  }

  private async setOptOut(off: boolean): Promise<void> {
    this.optOut.disabled = true;
    const result = await this.friends.setFrOff(off);
    this.optOut.disabled = false;
    showNotice(result.text);
    this.render();
  }

  private async unblock(uid: Uid): Promise<void> {
    const result = await this.friends.unblock(uid);
    showNotice(result.text);
  }

  // ── The thread ──

  private openThread(friend: Friend): void {
    this.closeThread();
    const { ctx, statuses } = this;
    this.thread = mountDmThread(ctx, this.current(friend), {
      friends: this.friends,
      heads: this.heads,
      rings: this.options.rings,
      onBack: () => {
        this.closeThread();
        this.list.list.querySelector<HTMLElement>(`[data-uid="${friend.uid}"] .friends-open`)?.focus();
      },
      status: () => statusText(statuses.statusOf(friend.uid), ctx.serverNow()),
    });
    this.threadPane.replaceChildren(this.thread.el);
    this.root.classList.add('is-thread');
    this.render();
    this.thread.focus();
  }

  private closeThread(): void {
    if (!this.thread) return;
    this.thread.dispose();
    this.thread = null;
    this.threadPane.replaceChildren(this.threadEmpty);
    this.root.classList.remove('is-thread');
    if (!this.destroyed) this.render();
  }
}
