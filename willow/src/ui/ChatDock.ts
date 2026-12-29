// The chat dock, at the foot of every online page outside a match: a bar, "Chats", with the number of
// unread private messages. It opens the list of whom to write to: a box to find a player by username,
// the friend requests, the friends with what they do, the chats with other players, and the other
// players online. A name opens a small window at the foot of the page with that thread (DmThread.ts).
// Up to DOCK_WINDOWS are open at once; more wait as buttons beside the bar. Each window folds and
// closes. At the list's foot, "All friends" leads to #/friends, where requests are sent by username
// and blocks are undone: a wide lobby has no friends panel of its own.
//
// Beside that bar stands "Challenge" (N35): it opens the friends who are online, each with a key that challenges them to a
// match (ChallengePanel.ts), in the list's place: one of the two is open at a time. The list's friends have the same key.
//
// It hides against Willow, on the start page, and on a phone, whose lobby has the threads in People.
// In a match it is the Chats tab instead (matchTab()): its handle under the board's Rules tab, with the
// unread count and the bell, and the same list and windows in a panel over the left of the board, one
// window at a time; a phone's board has a button with the count in its top bar. A new message lights
// the handle once; nothing covers the board. Hidden it reads nothing: the unread count is there again
// when it comes back. Who is online is read only while the list is open. Names are other players'
// words: they only ever go into text nodes, through displayText().

import '../styles/dock.css';
import '../styles/friends.css';
import '../styles/chats.css';
import type { Uid } from '../game/actions/types';
import type { Route, ShellContext } from '../main';
import { watchMissing, type Missing } from '../net/account';
import type { Challenges } from '../net/challenge';
import { isUsername } from '../net/contract';
import { findPlayer, holdDmHeads, type DmHeads } from '../net/dm';
import { FriendStatuses, activityOf, friendsOf, statusText, type FriendStatus, type PageFriends } from '../net/friends';
import { ENDS_SEARCH, isSearching } from '../net/matchmaking';
import { LOBBY_ONLINE_LIMIT, subscribeOnline, type OnlineSnapshot } from '../net/presence';
import type { Rings } from '../net/social-contract';
import { challengeKey, ownObstacle, showChallengeKey, watchOwnSide } from './ChallengeKey';
import { challengePanel } from './ChallengePanel';
import { countdown } from './countdown';
import { mountDmThread, type MountedThread } from './DmThread';
import { byFinger, el, setText } from './dom';
import { iconEl } from './icons';
import { fillFriendRow, friendRow, keysOf, requestRow, unreadText } from './FriendsPanel';
import { gateLine } from './gate';
import type { SideTab } from './RulesTab';
import { displayText } from './sanitize';
import { syncList } from './syncList';

/** So many windows are open at once; more wait beside the bar. Fewer in a smaller window (DOCK_ROOM). */
export const DOCK_WINDOWS = 3;
/** Windows that fit beside the bar while the window is at most so wide. */
export const DOCK_ROOM: ReadonlyArray<readonly [query: string, windows: number]> = [['(max-width: 860px)', 1], ['(max-width: 1150px)', 2]];
/** The list asks for so many players online: as many as the lobby, so both are one query there. */
export const DOCK_ONLINE_LIMIT = LOBBY_ONLINE_LIMIT;
/** A phone, upright or on its side: its lobby has the threads in People, and its pages no room to lie under a bar. */
export const DOCK_PHONE_QUERY = '(max-width: 599.98px), (max-height: 500px)';
/** The pages that have the dock. */
const DOCK_ROUTES: ReadonlySet<Route['name']> = new Set(['lobby', 'account', 'profile', 'leaderboard', 'friends', 'admin']);
const UNKNOWN: FriendStatus = { activity: null, since: null };

export const DOCK_TEXT = {
  bar: 'Chats',
  challenge: 'Challenge',
  find: 'Find a player…',
  requests: 'Friend requests',
  friends: 'Friends',
  chats: 'Chats',
  online: 'Other players online',
  empty: 'Nobody here yet. Find a player by their username.',
  all: 'All friends',
  fold: 'Fold',
  unfold: 'Open',
  close: 'Close',
  /** The Chats tab of a match. */
  tab: 'Chats',
  closeTab: 'Close the chats',
  unread: (n: number) => (n === 1 ? '1 unread message' : `${n} unread messages`),
} as const;

type Watch = Pick<MediaQueryList, 'matches' | 'addEventListener' | 'removeEventListener'>;

export interface ChatDockDeps {
  /** The route on screen now. */
  readonly currentRoute: () => Route;
  /** Default: window.matchMedia. */
  readonly matchMedia?: (query: string) => Watch | null;
  /** Default: net/presence's. */
  readonly subscribeOnline?: typeof subscribeOnline;
  /** The ring sizes that the rules were built with. */
  readonly rings?: Rings;
}

export interface ChatDock {
  /** The dock; the caller puts it in the page (document.body). */
  readonly element: HTMLElement;
  /** Opens the window of the chat with `player`, as a name in the list does. */
  open(player: { readonly uid: Uid; readonly name: string | null }): void;
  /** Looks at the route and the window again (the router calls it after every change of route). */
  sync(): void;
  /**
   * The Chats tab of the match on screen, for its board (ui/RulesTab.ts SideTab): while it is there the list and
   * the windows are in its panel. Its dispose() gives them back. A second call takes them from the first tab.
   */
  matchTab(): SideTab;
  destroy(): void;
}

/** A player to write to, as the windows and the list know it. */
interface Who {
  readonly uid: Uid;
  readonly name: string | null;
}

interface DockWindow extends Who {
  /** Only its head is on screen. */
  readonly state: { folded: boolean };
  readonly el: HTMLElement;
  readonly thread: MountedThread;
  readonly badge: HTMLElement;
  readonly dot: HTMLElement;
  readonly foldButton: HTMLButtonElement;
}

/** What the dock holds while it is on screen. */
interface Live {
  readonly friends: PageFriends;
  readonly heads: DmHeads;
  readonly offs: Array<() => void>;
}

export function mountChatDock(ctx: ShellContext, deps: ChatDockDeps): ChatDock {
  const media = deps.matchMedia ?? ((query: string) => (typeof window.matchMedia === 'function' ? window.matchMedia(query) : null));
  const phone = media(DOCK_PHONE_QUERY);
  const room = DOCK_ROOM.map(([query, n]) => [media(query), n] as const);
  /** The Chats tab of the match on screen, while there is one: the list and the windows are in its panel. */
  let tab: MatchTab | null = null;
  /** The panel of a match has room for one window. */
  const capacity = () => (tab ? 1 : room.find(([watch]) => watch?.matches)?.[1] ?? DOCK_WINDOWS);
  const follow = deps.subscribeOnline ?? subscribeOnline;
  let live: Live | null = null;
  let listOpen = false;
  /** The friends to challenge are open, in the list's place. */
  let challengeOpen = false;
  let windows: DockWindow[] = [];
  /** Windows beyond DOCK_WINDOWS, newest first: buttons beside the bar. */
  let waiting: Who[] = [];
  /** While one of the two is open: who is online, and what the friends do. */
  let snapshot: OnlineSnapshot | null = null;
  let offOnline: (() => void) | null = null;
  let statuses: FriendStatuses | null = null;
  /** The last thing each friend was seen doing, for the windows' dots once the list is closed. */
  const lastSeen = new Map<Uid, FriendStatus>();
  let missing: Missing | null = null;
  let destroyed = false;

  const badge = el('span', { class: 'dock-badge', attrs: { id: 'chat-dock-unread', hidden: true } });
  const bar = el('button', {
    class: 'dock-bar',
    attrs: { id: 'btn-chat-dock', type: 'button', 'aria-expanded': 'false', 'aria-controls': 'chat-dock-list' },
    on: { click: () => setList(!listOpen) },
  }, el('span', { class: 'dock-bar-text' }, iconEl('chat'), ' ', DOCK_TEXT.bar), badge);

  const findInput = el('input', {
    class: 'dock-find-box',
    attrs: { id: 'chat-dock-find-input', type: 'text', 'aria-label': 'Username to write to', placeholder: DOCK_TEXT.find, autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false', maxlength: 32, enterkeyhint: 'go' },
    on: { input: () => setText(findNote, null) },
  });
  const findNote = el('p', { class: 'dock-find-note', attrs: { id: 'chat-dock-find-note', role: 'status' } });
  const findForm = el('form', {
    class: 'dock-find',
    attrs: { id: 'chat-dock-find', novalidate: true },
    on: { submit: (event) => { event.preventDefault(); void find(); } },
  }, findInput, findNote);
  const gate = gateLine(ctx, 'chat-dock', () => tab !== null);
  const group = (id: string, heading: string) => {
    const list = el('ul', { class: 'dock-rows', attrs: { 'aria-labelledby': `${id}-heading` } });
    return { list, el: el('section', { class: 'dock-group', attrs: { id } }, el('h4', { class: 'dock-heading', attrs: { id: `${id}-heading` } }, heading), list) };
  };
  const requests = group('chat-dock-requests', DOCK_TEXT.requests);
  const friendRows = group('chat-dock-friends', DOCK_TEXT.friends);
  const chatRows = group('chat-dock-chats', DOCK_TEXT.chats);
  const onlineRows = group('chat-dock-online', DOCK_TEXT.online);
  const empty = el('p', { class: 'dock-empty', attrs: { id: 'chat-dock-empty' } }, DOCK_TEXT.empty);
  const allHint = el('p', { class: 'dock-hint', attrs: { id: 'chat-dock-all-hint' } }, ENDS_SEARCH);
  const foot = el('div', { class: 'dock-foot' }, el('button', {
    class: 'dock-all',
    attrs: { id: 'btn-chat-dock-all', type: 'button' },
    on: {
      click: () => {
        setList(false);
        ctx.navigate({ name: 'friends' });
      },
    },
  }, DOCK_TEXT.all), allHint);
  const list = el('section', { class: 'dock-list', attrs: { id: 'chat-dock-list', 'aria-label': 'Whom to write to', hidden: true } },
    findForm, gate.el, requests.el, friendRows.el, chatRows.el, onlineRows.el, empty, foot);
  const more = el('div', { class: 'dock-more', attrs: { id: 'chat-dock-more' } });
  const windowsEl = el('div', { class: 'dock-windows', attrs: { id: 'chat-dock-windows' } });
  const { challenges } = ctx;
  const friendsToChallenge = challenges ? challengePanel(ctx, challenges, () => setChallenge(false, false)) : null;
  const challengeBar = friendsToChallenge && el('button', {
    class: 'dock-bar dock-challenge',
    attrs: { id: 'btn-chat-dock-challenge', type: 'button', 'aria-expanded': 'false', 'aria-controls': 'challenge-panel' },
    on: { click: (event) => setChallenge(!challengeOpen, event.detail === 0) },
  }, el('span', { class: 'dock-bar-text' }));
  /** The challenge that the key's words were written for: its own word, or while the player's challenge is out, the time that is left. */
  let challengeSays: number | 'word' | null = null;
  const side = el('div', { class: 'dock-side' }, list, friendsToChallenge?.el, el('div', { class: 'dock-bars' }, challengeBar, bar));
  const element = el('div', { class: 'chat-dock', attrs: { id: 'chat-dock', hidden: true } }, more, windowsEl, side);

  // ── On screen, or not ──

  function sync(): void {
    if (destroyed) return;
    const atFoot = DOCK_ROUTES.has(deps.currentRoute().name) && !phone?.matches;
    element.hidden = !atFoot;
    if (!atFoot && challengeOpen) setChallenge(false, false); // a match has begun: nobody is challenged there
    // A match keeps it reading from the lobby on, so that its tab takes over the windows that are open.
    const wanted = atFoot || tab !== null || deps.currentRoute().name === 'match';
    if (wanted && !live) start();
    else if (!wanted && live) stop();
  }

  function start(): void {
    const friends = friendsOf(ctx);
    const releaseFriends = friends.hold();
    const held = holdDmHeads(ctx, friends);
    live = { friends, heads: held.heads, offs: [releaseFriends, () => held.release()] };
    live.offs.push(
      friends.subscribe(render),
      held.heads.subscribe(render),
      watchMissing(ctx, 'dm', (now) => {
        missing = now;
        render();
      }),
      // Leaving the lobby ends a search: the list says so while one runs.
      ctx.mm.subscribe(() => {
        if (listOpen) render();
      }),
      watchOwnSide(ctx, render),
    );
    render();
  }

  function stop(): void {
    challengeOpen = false;
    setList(false);
    for (const win of [...windows]) close(win.uid);
    waiting = [];
    for (const off of live?.offs.splice(0) ?? []) off();
    live = null;
  }

  // ── The list ──

  /** Opens or closes the list; an open one takes the keyboard unless `focus` says no (a finger, whose keyboard would cover it). */
  function setList(open: boolean, focus = true): void {
    if (open && !live) return;
    listOpen = open;
    if (open) challengeOpen = false;
    showOpen();
    if (open && focus) findInput.focus();
  }

  /** Opens or closes the friends to challenge. From the keyboard they take it. */
  function setChallenge(open: boolean, focus: boolean): void {
    if (open && !live) return;
    challengeOpen = open;
    if (open) listOpen = false;
    showOpen();
    if (open && focus) friendsToChallenge?.el.focus();
  }

  /** Shows what is open, and reads who is online for as long as something is. */
  function showOpen(): void {
    const open = listOpen || challengeOpen;
    list.hidden = !listOpen;
    bar.setAttribute('aria-expanded', String(listOpen));
    if (friendsToChallenge) friendsToChallenge.el.hidden = !challengeOpen;
    challengeBar?.setAttribute('aria-expanded', String(challengeOpen));
    if (open && live && !offOnline) {
      statuses = new FriendStatuses(ctx, live.friends, 'list');
      statuses.subscribe(render);
      offOnline = follow(ctx.client, (next) => {
        snapshot = next;
        statuses?.setOnline(next);
        render();
      }, { limit: DOCK_ONLINE_LIMIT, onError: (error) => console.warn('[scape] chat dock: who is online could not be read:', error) });
    } else if (!open) {
      offOnline?.();
      offOnline = null;
      snapshot = null;
      statuses?.dispose();
      statuses = null;
    }
    render();
  }

  async function find(): Promise<void> {
    const typed = findInput.value;
    if (typed.trim() === '') return;
    const found = await findPlayer(ctx, typed);
    if (destroyed) return;
    if (!found.ok) {
      setText(findNote, found.text);
      return;
    }
    if (findInput.value === typed) findInput.value = '';
    open({ uid: found.uid, name: found.name });
  }

  function statusOf(uid: Uid): FriendStatus {
    const status = statuses?.statusOf(uid);
    if (status && status.activity !== null) lastSeen.set(uid, status);
    return status && status.activity !== null ? status : lastSeen.get(uid) ?? UNKNOWN;
  }

  /** The key beside the bar: dimmed while the player can't challenge anybody, gold with the time that is left while they wait for an answer. */
  function renderChallengeBar(key: HTMLElement, all: Challenges): void {
    key.hidden = !all.isOpen();
    if (key.hidden && challengeOpen) setChallenge(false, false);
    const state = all.state();
    const out = state.phase === 'sending' || state.phase === 'waiting';
    key.classList.toggle('is-idle', !out && ownObstacle(ctx) !== null);
    key.classList.toggle('is-out', out);
    const says = state.phase === 'waiting' ? state.until : 'word';
    if (says === challengeSays) return;
    challengeSays = says;
    key.firstElementChild!.replaceChildren(iconEl('attack'), ' ',
      ...(says === 'word' ? [DOCK_TEXT.challenge] : ['Waiting ', countdown(says, ctx.serverNow, 'dock-challenge-clock')]));
  }

  function render(): void {
    if (destroyed) return;
    const heads = live?.heads;
    const total = heads?.total() ?? 0;
    setText(badge, total > 0 ? unreadText(total) : null);
    bar.title = total > 0 ? DOCK_TEXT.unread(total) : '';
    tab?.show(total, heads?.newestUnreadAt() ?? 0);
    renderWindows();
    if (challengeBar && challenges) renderChallengeBar(challengeBar, challenges);
    if ((!listOpen && !challengeOpen) || !live || !heads) return;

    const { friends } = live;
    const view = friends.view;
    const now = ctx.serverNow();
    const read = view.reading === 'open';
    const mates = read ? [...view.friends].sort((x, y) => rank(statusOf(x.uid)) - rank(statusOf(y.uid))) : [];
    if (challengeOpen) {
      friendsToChallenge!.show({ friends: mates, statusOf, missing, read, elsewhere: deps.currentRoute().name !== 'friends' });
      return;
    }
    gate.show(missing);
    const incoming = read ? view.incoming : [];
    requests.el.hidden = incoming.length === 0;
    syncList(requests.list, incoming, ({ uid }) => uid, (request) => requestRow('chat-dock', friends, request), (row, request) => {
      setText(row.querySelector<HTMLElement>('.friends-name')!, displayText(request.name));
    });

    friendRows.el.hidden = mates.length === 0;
    syncList(friendRows.list, mates, ({ uid }) => uid, (friend) => friendRow(friend, () => open(friend), keysOf(challengeKey(ctx, friend, 'swords'))), (row, friend) => {
      const status = statusOf(friend.uid);
      fillFriendRow(row, friend, status, heads.unread(friend.uid), now);
      showChallengeKey(row, tab ? null : status.activity); // in a match nobody is challenged
    });

    const chats = heads.chats().map(({ uid, n }) => ({ uid, name: n }));
    chatRows.el.hidden = chats.length === 0;
    syncList(chatRows.list, chats, ({ uid }) => uid, (chat) => friendRow({ ...chat, since: 0 }, () => open(chat)), (row, chat) => {
      fillFriendRow(row, { ...chat, since: 0 }, onlineStatus(chat.uid), heads.unread(chat.uid), now);
    });

    const known = new Set([ctx.uid, ...mates.map(({ uid }) => uid), ...chats.map(({ uid }) => uid)]);
    // Guests can't get messages: only players with a username are offered.
    const others = (snapshot?.users ?? []).filter(({ uid, name }) => !known.has(uid) && friends.relation(uid) !== 'blocked' && isUsername(name));
    onlineRows.el.hidden = others.length === 0;
    syncList(onlineRows.list, others, ({ uid }) => uid, (user) => friendRow({ uid: user.uid, name: user.name, since: 0 }, () => open(user)), (row, user) => {
      fillFriendRow(row, { uid: user.uid, name: user.name, since: 0 }, { activity: activityOf(user.st), since: null }, 0, now);
    });
    empty.hidden = !read || missing !== null || incoming.length + mates.length + chats.length + others.length > 0;
    // In a match the way to #/friends would leave it.
    foot.hidden = deps.currentRoute().name === 'friends' || tab !== null;
    allHint.hidden = !isSearching(ctx.mm.state());
  }

  /** What the list of who is online says of a player who isn't a friend. */
  function onlineStatus(uid: Uid): FriendStatus {
    const user = snapshot?.users.find((one) => one.uid === uid);
    return user ? { activity: activityOf(user.st), since: null } : UNKNOWN;
  }

  // ── The windows ──

  function open(who: Who): void {
    if (!live) return;
    const there = windows.find(({ uid }) => uid === who.uid);
    if (there) {
      setFolded(there, false);
      there.thread.focus();
      return;
    }
    waiting = waiting.filter(({ uid }) => uid !== who.uid);
    const win = makeWindow(who, live);
    windows.push(win);
    windowsEl.prepend(win.el); // the newest next to the bar
    fit();
    render();
    win.thread.focus();
  }

  /** The oldest windows beyond what fits wait beside the bar. */
  function fit(): void {
    while (windows.length > capacity()) {
      const oldest = windows[0]!;
      close(oldest.uid);
      waiting.unshift({ uid: oldest.uid, name: oldest.name });
    }
  }

  function makeWindow(who: Who, { friends, heads }: Live): DockWindow {
    const id = `chat-dock-${who.uid}`;
    const name = () => displayText(friends.nameOf(who.uid) ?? who.name ?? '…');
    const nameEl = el('bdi', { class: 'dock-window-name', attrs: { id: `${id}-title` } });
    const dot = el('span', { class: 'activity-dot is-unknown', attrs: { 'aria-hidden': 'true' } });
    const winBadge = el('span', { class: 'dock-badge', attrs: { hidden: true } });
    const foldButton = el('button', { class: 'dock-window-fold', attrs: { id: `btn-${id}-fold`, type: 'button', 'aria-expanded': 'true' } });
    const closeButton = el('button', { class: 'dock-window-close', attrs: { id: `btn-${id}-close`, type: 'button', 'aria-label': `${DOCK_TEXT.close}` } }, iconEl('close'));
    const head = el('div', { class: 'dock-window-head' }, dot, nameEl, winBadge, foldButton, closeButton);
    const box = el('section', { class: 'dock-window', attrs: { id: `${id}-window`, 'data-uid': who.uid, 'aria-labelledby': `${id}-title` } }, head);
    const state = { folded: false };
    const thread = mountDmThread(ctx, who, {
      friends, heads, rings: deps.rings, id,
      visible: () => !state.folded && (tab ? tab.isOpen : !element.hidden),
      stays: () => tab !== null,
      status: () => statusText(statusOf(who.uid), ctx.serverNow()),
    });
    const win: DockWindow = { ...who, state, el: box, badge: winBadge, dot, foldButton, thread };
    box.append(thread.el);
    foldButton.addEventListener('click', () => setFolded(win, !state.folded));
    closeButton.addEventListener('click', () => {
      close(who.uid);
      render();
      if (!tab) bar.focus();
    });
    head.addEventListener('click', (event) => {
      if (state.folded && !(event.target as HTMLElement).closest('button')) setFolded(win, false);
    });
    setText(nameEl, name());
    setFolded(win, false);
    return win;
  }

  function setFolded(win: DockWindow, folded: boolean): void {
    win.state.folded = folded;
    win.el.classList.toggle('is-folded', folded);
    win.el.toggleAttribute('data-unfinished', !folded); // a conversation: no update restarts the app by itself (UpdateBar.ts)
    win.thread.el.hidden = folded;
    win.foldButton.replaceChildren(iconEl(folded ? 'caret-up' : 'caret-down'));
    win.foldButton.setAttribute('aria-label', `${folded ? DOCK_TEXT.unfold : DOCK_TEXT.fold}`);
    win.foldButton.setAttribute('aria-expanded', String(!folded));
    win.thread.update();
    renderWindows();
  }

  function close(uid: Uid): void {
    const win = windows.find((one) => one.uid === uid);
    if (!win) return;
    windows = windows.filter((one) => one !== win);
    win.thread.dispose();
    win.el.remove();
  }

  function renderWindows(): void {
    const heads = live?.heads;
    for (const win of windows) {
      const unread = win.state.folded ? heads?.unread(win.uid) ?? 0 : 0;
      setText(win.badge, unread > 0 ? unreadText(unread) : null);
      const status = statusOf(win.uid);
      win.dot.className = `activity-dot is-${status.activity ?? 'unknown'}`;
      win.thread.update();
    }
    syncList(more, waiting, ({ uid }) => uid, (who) => el('button', {
      class: 'dock-chip', attrs: { type: 'button', 'data-uid': who.uid }, on: { click: () => open(who) },
    }, el('bdi', { class: 'dock-chip-name' }), el('span', { class: 'dock-badge', attrs: { hidden: true } })), (chip, who) => {
      setText(chip.querySelector<HTMLElement>('.dock-chip-name')!, displayText(live?.friends.nameOf(who.uid) ?? who.name ?? '…'));
      const unread = heads?.unread(who.uid) ?? 0;
      setText(chip.querySelector<HTMLElement>('.dock-badge')!, unread > 0 ? unreadText(unread) : null);
    });
  }

  // ── The Chats tab of a match ──

  function matchTab(): SideTab {
    tab?.dispose();
    const made = makeTab();
    tab = made;
    sync();
    fit();
    render();
    return made;
  }

  /** The tab, its panel with the list and the windows, and the button of a board without the tab. */
  function makeTab(): MatchTab {
    let opened: (() => void) | null = null;
    // What was written before the match is no news, also when it is read only now: the light is for later messages.
    const since = ctx.serverNow();
    let shown = 0;
    const count = el('span', { class: 'chats-count', attrs: { hidden: true } });
    const barCount = el('span', { class: 'chats-count', attrs: { hidden: true } });
    const bell = el('span', { class: 'chats-bell', attrs: { hidden: true } }, iconEl('bell', { label: 'New message' }));
    const handle = el('button', {
      class: 'rules-handle chats-handle',
      attrs: { id: 'btn-chats-tab', type: 'button', 'aria-expanded': 'false', 'aria-controls': 'chats-panel', title: DOCK_TEXT.tab },
      on: { click: (event) => made.toggle(event.detail === 0), animationend: () => handle.classList.remove('is-new') },
    }, iconEl('chat'), el('span', { class: 'rules-handle-words' }, DOCK_TEXT.tab), bell, count);
    // The screen's click dispatcher presses it (screens/GameScreen.ts, btn-chats).
    const barButton = el('button', {
      class: 'btn-settings chats-button',
      attrs: { id: 'btn-chats', type: 'button', 'aria-expanded': 'false', 'aria-controls': 'chats-panel', title: DOCK_TEXT.tab },
      on: { animationend: () => barButton.classList.remove('is-new') },
    }, iconEl('chat', { label: DOCK_TEXT.tab }), barCount);
    const closeButton = el('button', {
      class: 'rules-close',
      attrs: { id: 'btn-chats-close', type: 'button', title: 'Close (Esc)' },
      on: { click: () => closePanel() },
    }, iconEl('close', { label: DOCK_TEXT.closeTab }));
    const panel = el('aside', {
      class: 'rules-panel side-panel chats-panel pixel-box',
      attrs: { id: 'chats-panel', 'aria-label': DOCK_TEXT.tab, hidden: true },
      on: {
        keydown: (event) => {
          if (event.key !== 'Escape' || event.defaultPrevented) return;
          event.preventDefault();
          closePanel();
        },
      },
    },
    el('div', { class: 'rules-head' }, el('h2', { class: 'rules-title' }, iconEl('chat'), ` ${DOCK_TEXT.tab}`), closeButton),
    el('div', { class: 'chats-body' }, list, more, windowsEl));
    const expanded = (open: boolean) => {
      for (const button of [handle, barButton]) button.setAttribute('aria-expanded', String(open));
    };

    function openPanel(byKeyboard: boolean): void {
      if (!panel.hidden) return;
      panel.hidden = false;
      expanded(true);
      opened?.();
      setList(true, byKeyboard || !byFinger());
    }
    /** Closes it. The keyboard, if it was in the panel, goes to the handle; a phone has none, and there it goes nowhere. */
    function closePanel(): void {
      if (panel.hidden) return;
      const active = document.activeElement;
      const inside = active instanceof HTMLElement && panel.contains(active);
      if (inside) active.blur();
      panel.hidden = true;
      expanded(false);
      setList(false);
      if (inside && (handle.checkVisibility?.() ?? true)) handle.focus();
    }
    /** Lights the handle and the button once. */
    function flash(): void {
      for (const button of [handle, barButton]) {
        button.classList.remove('is-new');
        void button.offsetWidth; // so that the light starts again
        button.classList.add('is-new');
      }
    }

    const made: MatchTab = {
      handle,
      panel,
      barButton,
      get isOpen() {
        return !panel.hidden;
      },
      toggle: (byKeyboard) => (panel.hidden ? openPanel(byKeyboard) : closePanel()),
      close: closePanel,
      attached: (listener) => {
        opened = listener;
      },
      show(unread, newestAt) {
        const text = unread > 0 ? unreadText(unread) : null;
        setText(count, text);
        setText(barCount, text);
        bell.hidden = unread === 0;
        const title = unread > 0 ? `${DOCK_TEXT.tab}: ${DOCK_TEXT.unread(unread)}` : DOCK_TEXT.tab;
        handle.title = barButton.title = title;
        if (unread > shown && newestAt >= since) flash();
        shown = unread;
      },
      dispose() {
        if (tab !== made) return;
        closePanel();
        tab = null;
        // The list and the windows go back to the foot of the page.
        element.prepend(more, windowsEl);
        side.prepend(list);
        for (const part of [handle, panel, barButton]) part.remove();
        sync();
        fit();
        render();
      },
    };
    return made;
  }

  const onRoute = () => sync();
  const onRoom = () => {
    fit();
    render();
  };
  window.addEventListener('hashchange', onRoute);
  phone?.addEventListener('change', onRoute);
  for (const [watch] of room) watch?.addEventListener('change', onRoom);
  const onKey = (event: KeyboardEvent) => {
    if (event.key === 'Escape' && listOpen && list.contains(document.activeElement)) {
      setList(false);
      bar.focus();
    } else if (event.key === 'Escape' && challengeOpen && side.contains(document.activeElement)) {
      setChallenge(false, false);
      challengeBar?.focus();
    }
  };
  element.addEventListener('keydown', onKey);
  sync();

  return {
    element,
    open,
    sync,
    matchTab,
    destroy() {
      if (destroyed) return;
      tab?.dispose();
      stop();
      destroyed = true;
      window.removeEventListener('hashchange', onRoute);
      phone?.removeEventListener('change', onRoute);
      for (const [watch] of room) watch?.removeEventListener('change', onRoom);
      element.remove();
    },
  };
}

/** The Chats tab as the dock keeps it: show() draws the unread count, and lights the tab when a message written since it was made adds to it. */
interface MatchTab extends SideTab {
  show(unread: number, newestAt: number): void;
}

/** Online first, then unknown, then offline. */
function rank({ activity }: FriendStatus): number {
  return activity === null ? 1 : activity === 'offline' ? 2 : 0;
}
