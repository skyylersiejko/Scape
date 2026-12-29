// Online lobby: the ways to play, through the Matchmaker, and what stands around them.
//
// The router mounts it on #/lobby once the guest is signed in, after setting presence to
// 'lobby'. From the top:
//
//   the bar      Back, Leaderboard, how many players are online; the player's picture and name with the connection,
//                which open the profile (on a phone's side the tabs are in it too, and on every phone the number
//                stands at the foot of the screen)
//   the banner   the logo and the news (lobby/LobbyBanner.ts)
//   the search   only while there is something to say: one line over everything, whatever is open
//   the columns  who is online | the tabs, Play first | the chat and the past games (layout.ts)
//
// Quick play goes through `mm` (CONTRACT.md §6.2), and so does Ranked (its own panel):
//
//   idle --Play Online--> joining --> searching --paired--> "Opponent found" --1.5 s--> #/match/<mid>
//                                         |-- Cancel --> idle
//                                         |-- Play Willow while you wait --> #/willow, still queued
//                                         '-- Play Willow as placement game N/10 --> #/willow/placement, the search over
//
// The last one is ranked's, for a player in placement, from the search's first second until it ends (N20.10; the
// owner, 24 Dec 2026: "you may play willow for your first 10 ranking matches if no opponents are available", and
// N20.14: "keep the button up during finding a match if applicable"). It asks first, then ends the search with the
// game's ticket (net/willowPlacement.ts). Back in the lobby the game is counted, and the line says so.
//
// While the player has an unfinished match (active/{me}, from the router's watchActiveMatch) that
// line offers the way back, and Quick play waits: the queue refuses a player with an active match.
//
// A challenge to a friend (N35, net/challenge.ts) has that line too: whom it waits for and how long still, Take it back, and
// what came of it. Quick play and Ranked wait meanwhile. The challenge is the page's, not the lobby's: it goes on when the
// player leaves for another page. A friend's challenge to this player is a popup over every page (ui/ChallengePopup.ts).
//
// The queue belongs to mm. Another tab of the lobby leaves a search alone. Leaving the lobby while
// queued leaves the queue, whichever way the player goes (Back, browser Back or Forward, an edited
// URL): destroy() cancels a search, except "Play Willow while you wait", which marks mm willow
// before it goes, and the match, which resets mm first. Names come from other players' presence
// rows: untrusted text, rendered as text nodes (ui/dom.ts), never as markup.
//
// Every other feature of the lobby (ranked, chat, friends, ...) is a panel of lobby/panels.ts, and
// which parts are on screen at which window size is lobby/layout.ts.
//
// How many players are online is in sight on every tab and in every window, so the lobby follows who is
// online for as long as it is open: one query, for the number, the list and the panels. A listener is the
// cheapest way: the rows come once, then only what changes (docs/multiplayer/OPERATIONS.md has what it costs).
// A count of its own in the database could not be proven when a connection drops (CONTRACT.md §4.1). The list
// itself is drawn only while it is on screen. Each row with a username has the friends' "Add friend" button
// (ui/friend-actions.ts), disposed with its row, and a friend's row the key that challenges them (ui/ChallengeKey.ts).

import '../styles/lobby.css';
import type { AppScreen, OnlineContext } from '../main';
import type { Account } from '../net/account';
import { willowLine } from '../net/achievementRecord';
import { achievementsOfPage } from '../net/achievements';
import { isUnderWay, type Challenges, type ChallengeState } from '../net/challenge';
import { isUsername, type NewsPlace } from '../net/contract';
import type { FirebaseClient } from '../net/firebase';
import { activityOf, friendsOf, type Activity } from '../net/friends';
import { isSearching, type Matchmaker, type MatchmakingState } from '../net/matchmaking';
import {
  LOBBY_LIST_LIMIT,
  LOBBY_ONLINE_LIMIT,
  subscribeOnline,
  type OnlineSnapshot,
  type OnlineUser,
  type PresenceStatus,
  type SubscribeOnlineOptions,
} from '../net/presence';
import { challengeKey, showChallengeKey, takeBackButton } from '../ui/ChallengeKey';
import { DIDNT_WORK, endedText, nameOfFriend } from '../ui/challengeText';
import { clockText } from '../ui/clockText';
import { countdown } from '../ui/countdown';
import { el } from '../ui/dom';
import type { LobbyPlacement, PlacementGame } from '../net/willowPlacement';
import { iconEl, type IconName } from '../ui/icons';
import { askFirst, mountFriendButton, showNotice } from '../ui/friend-actions';
import { picture, pictureOf, portrait } from '../ui/portrait';
import { syncList } from '../ui/syncList';
import { TabBar } from '../ui/TabBar';
import { updateBar } from '../ui/UpdateBar';
import { playCard } from './lobby/boxes';
import { LOW_QUERY, NARROW_QUERY, SIDEWAYS_QUERY, WIDE_QUERY, onScreen, type LobbyLayout, type LobbyTabOrPeople } from './lobby/layout';
import { LobbyBanner, type LobbyBannerOptions, type NewsSource, type SignUps } from './lobby/LobbyBanner';
import { LOBBY_SIDES, LOBBY_TABS, LobbyPanels, type LobbyPanel, type LobbySection, type LobbySide, type LobbyTab } from './lobby/panels';

/** subscribeOnline of net/presence, or a stand-in (tests, the visual harness). */
export type SubscribeOnline = (
  client: FirebaseClient,
  listener: (snapshot: OnlineSnapshot) => void,
  options?: SubscribeOnlineOptions,
) => () => void;

/** What the lobby asks of a media query: window.matchMedia's answer, or a stand-in (tests). */
export type MediaWatch = Pick<MediaQueryList, 'matches' | 'addEventListener' | 'removeEventListener'>;

export interface LobbyScreenOptions {
  /** Who is online, live. Default: subscribeOnline from net/presence. */
  readonly subscribeOnline?: SubscribeOnline;
  /** Media queries (the window's shape, less motion). Default: window.matchMedia. */
  readonly matchMedia?: (query: string) => MediaWatch | null;
  /** How long "Opponent found" shows before the match opens. Default PAIRED_DELAY_MS. */
  readonly pairedDelayMs?: number;
  /** With no connection this long after opening, say the servers are unreachable. Default 15000 ms. */
  readonly unreachableAfterMs?: number;
  /**
   * The player's unfinished match (active/{me}, CONTRACT.md §6.10): calls the listener with
   * its mid, or null, once read and on every change, and returns the unsubscribe function.
   * While it reports a mid, the lobby offers the way back to it. Default: none (the router
   * passes watchActiveMatch of match/online/rejoin.ts).
   */
  readonly watchActiveMatch?: (listener: (mid: string | null) => void) => () => void;
  /** The feature panels. Default: none (the router passes the listed ones, lobby/panel-items.ts). */
  readonly panels?: readonly LobbyPanel[];
  /** The banner's news. Default: none (the router passes the page's /config, net/config.ts). */
  readonly news?: NewsSource;
  /** The banner's clock. Default: none (the router passes net/cup.ts). */
  readonly cup?: LobbyBannerOptions['cup'];
  /** How many have signed up for the cup, under that clock. Default: not said (the router passes net/cupSignUp.ts). */
  readonly signUps?: SignUps;
  /**
   * The player's account, for the name and the picture in the bar: both can change while the lobby is
   * open. Default: none, the bar then shows what the page started with (the router passes net/account.ts).
   */
  readonly account?: { subscribe(listener: (account: Pick<Account, 'username' | 'picture'>) => void): () => void };
  /**
   * Placement games against Willow (N20.10): where the player stands, the count of what this device played as the
   * lobby opens, and the way into one. Default: none, then no offer (the router passes net/willowPlacement.ts).
   */
  readonly placement?: LobbyPlacement;
  /** Challenges between friends, the page's one. Default: none, then no keys for them (the router passes net/challenge.ts's). */
  readonly challenges?: Challenges;
}

/** How long "Opponent found: <name>" shows in the lobby before the match opens. */
export const PAIRED_DELAY_MS = 1500;
/** What the player agrees to before a placement game against Willow (N20.10). */
export const PLACEMENT_CONFIRM_TEXT = "Your search ends. Play it to the end: a game you leave or concede doesn't count.";
/** The offer, beside the search. */
export const placementOfferText = ({ game, of }: PlacementGame): string =>
  `No ranked opponent yet. You can play this placement game against Willow: it counts as game ${game} of ${of} and changes no rating.`;
/** What the line says when a placement game couldn't begin. */
export const PLACEMENT_ERRORS = Object.freeze({
  refused: "Couldn't start the placement game. Your search goes on.",
  failed: "Couldn't start the placement game. Play Ranked to search again.",
});
export { LOBBY_LIST_LIMIT };
const LESS_MOTION_QUERY = '(prefers-reduced-motion: reduce)';
const TAB_LABELS: Readonly<Record<LobbyTabOrPeople, string>> = {
  play: 'Play', cup: 'Cup', profile: 'Profile', achievements: 'Achievements', skins: 'Skins', premium: 'Premium', people: 'People',
};
/** On a phone, where seven tabs share the width: a picture, and under it a short word. */
const SHORT_TAB_LABELS: Partial<Record<LobbyTabOrPeople, string>> = { achievements: 'Badges' };
const TAB_ICONS: Readonly<Record<LobbyTabOrPeople, IconName>> = {
  play: 'attack', cup: 'trophy', profile: 'player', achievements: 'star', skins: 'deck', premium: 'crown', people: 'chat',
};
const SIDE_LABELS: Readonly<Record<LobbySide, string>> = { chat: 'Chat', past: 'Past games', friends: 'Friends', players: 'Online' };
const UNREACHABLE_AFTER_MS = 15000;
/** The faces in the bar and in the list, px wide: whole pixels of the painting (ui/portrait.ts). */
const ME_PICTURE_SIZE = 36;
const ROW_PICTURE_SIZE = 24;
const UNREACHABLE_TEXT = 'Servers are full or unreachable. You can play Willow offline.';
/** Refresh rate of the searching clock; the shown value changes once a second. */
const ELAPSED_TICK_MS = 250;

const STATUS_TEXT: Readonly<Record<PresenceStatus, string>> = {
  lobby: 'in lobby',
  queue: 'searching',
  match: 'in a match',
  willow: 'playing Willow',
};

type PlayView = 'idle' | 'joining' | 'searching' | 'paired' | 'error' | 'active' | 'challenge' | 'starting';
type Connection = 'connecting' | 'connected' | 'unreachable';

const isTab = (section: LobbySection | NewsPlace): section is LobbyTab => (LOBBY_TABS as readonly string[]).includes(section);
/** The places of the news that have a screen of their own. */
const isScreen = (place: NewsPlace): place is 'profile' | 'leaderboard' | 'friends' => place === 'profile' || place === 'leaderboard' || place === 'friends';

function windowMatchMedia(query: string): MediaWatch | null {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia(query) : null;
}

/** How many are online: "12", or "100+" when the query, which asks for one more than that, hit its limit. */
export function onlineNumber({ count, capped, limit }: OnlineSnapshot): string {
  return capped ? `${limit - 1}+` : String(count);
}

function errorText(error: unknown): string {
  const message = error instanceof Error ? error.message.trim() : '';
  return message || "Couldn't join the queue. Try again.";
}

export class LobbyScreen implements AppScreen {
  private readonly root: HTMLElement;
  private readonly faceEl = el('span', { class: 'lobby-me-face' });
  private readonly nameEl = el('bdi', { attrs: { id: 'lobby-you-name' } });
  private readonly dotEl = el('span', { class: 'online-dot is-offline', attrs: { 'aria-hidden': 'true' } });
  private readonly connectionEl = el('span', { class: 'lobby-connection', attrs: { id: 'lobby-connection' } }, 'Connecting…');
  private readonly unreachableEl = el('p', { class: 'lobby-unreachable', attrs: { id: 'lobby-unreachable', role: 'status' } });
  /** "12 players online", in sight on every tab. */
  private readonly numberEl = el('span', { class: 'lobby-number', attrs: { id: 'lobby-online', hidden: true } });
  private readonly countEl = el('span', { class: 'lobby-online-count', attrs: { id: 'lobby-online-count' } }, '…');
  private readonly listEl = el('div', { class: 'lobby-panel-content lobby-player-list', attrs: { id: 'lobby-players' } });
  private readonly cappedEl = el('div', { class: 'lobby-capped-note', attrs: { id: 'lobby-capped-note', hidden: true } }, `Showing the first ${LOBBY_LIST_LIMIT} players online.`);
  private readonly searchEl = el('div', { class: 'lobby-search', attrs: { id: 'lobby-matchmaking', 'aria-live': 'polite' } });
  private readonly playButton = el('button', {
    class: 'btn-green lobby-card-button',
    attrs: { id: 'btn-lobby-play', type: 'button' },
    on: { click: () => this.playOnline() },
  }, 'Play Online');
  private readonly willowButton = el('button', {
    class: 'lobby-card-button',
    attrs: { id: 'btn-lobby-willow', type: 'button' },
    on: { click: () => this.playWillow() },
  }, 'Play Willow');
  /** "You: 12 games, 5 wins", from this device's record. */
  private readonly willowRecordEl = el('span', { class: 'lobby-willow-record', attrs: { id: 'lobby-willow-record' } });
  private readonly columnsEl = el('div', { class: 'lobby-columns' });
  /** A search or a match goes on, or that isn't known yet. */
  private busy = true;
  /** The installed app's own update. It doesn't restart the app out of a search or a match. */
  private readonly updateBar = updateBar({ isBusy: () => this.busy });
  private readonly banner: LobbyBanner;
  private readonly signUps: SignUps | null;
  private readonly panels: LobbyPanels;
  private readonly tabs: TabBar<LobbyTabOrPeople>;
  private readonly sideTabs: TabBar<LobbySide>;
  /** The element of each section that this lobby has. */
  private readonly sections = new Map<LobbySection, HTMLElement>();
  private layout: LobbyLayout = 'wide';
  private low = false;
  private sideways = false;
  /** What the player opened last, with the tabs and with the switch. */
  private tab: LobbyTabOrPeople = 'play';
  private side: LobbySide = 'chat';
  /** The tab on screen (layout.ts). */
  private openTab: LobbyTabOrPeople = 'play';
  /** Who is online, as last read; null before the first answer. */
  private online: OnlineSnapshot | 'failed' | null = null;
  /** The list of who is online is on screen. */
  private listShown = false;
  /** The "Add friend" buttons of the list's rows, by uid. */
  private readonly friendButtons = new Map<string, ReturnType<typeof mountFriendButton>>();
  /** The keys that challenge the friends in those rows, by uid, with what each friend was last seen doing. */
  private readonly challengeKeys = new Map<string, { readonly el: HTMLElement; activity: Activity }>();
  private readonly challenges: Challenges | null;
  /** Who is a friend, for those keys: followed from the first one on. */
  private offFriends: (() => void) | null = null;
  private readonly pairedDelayMs: number;
  private readonly cleanups: Array<() => void> = [];
  private destroyed = false;
  private state: MatchmakingState;
  private connection: Connection = 'connecting';
  /** A join() started here that has not settled. */
  private joinInFlight: Promise<void> | null = null;
  /** Why the last join() failed, shown while mm is idle (mm's own 'error' wins). */
  private joinError: string | null = null;
  private cancelling = false;
  private cancelError: string | null = null;
  /** This screen has asked mm to leave the queue (Back or destroy()); a new join resets it. */
  private leftQueue = false;
  private elapsedEl: HTMLElement | null = null;
  private elapsedTimer: ReturnType<typeof setInterval> | null = null;
  private pairedTimer: ReturnType<typeof setTimeout> | null = null;
  private pairedMid: string | null = null;
  /** The player's unfinished match, as watchActiveMatch last reported it. */
  private activeMid: string | null = null;
  private readonly placement: LobbyPlacement | null;
  /** The next placement game, or null when the player is placed or it isn't known. */
  private placementNext: PlacementGame | null = null;
  /** The question before a placement game, while it is open. */
  private placementAsk: AbortController | null = null;
  /** The placement game is being started. */
  private placementStarting = false;
  /** Why the last one couldn't begin, until the next search. */
  private placementError: string | null = null;
  /** The placement game counted as this lobby opened, until the next search. */
  private placementCounted: PlacementGame | null = null;

  constructor(
    private readonly ctx: OnlineContext,
    private readonly mm: Matchmaker,
    options: LobbyScreenOptions = {},
  ) {
    this.pairedDelayMs = options.pairedDelayMs ?? PAIRED_DELAY_MS;
    this.placement = options.placement ?? null;
    this.challenges = options.challenges ?? null;
    this.signUps = options.signUps ?? null;
    const media = options.matchMedia ?? windowMatchMedia;

    // Back from "Willow while you wait": the router has just set presence to 'lobby' and
    // the player is still queued, so mm puts them back to 'queue'.
    if (mm.state().phase === 'searching') {
      try {
        mm.setWillow(false);
      } catch (error) {
        console.warn('[scape] lobby: setWillow(false) failed:', error);
      }
    }
    this.state = mm.state();

    const lessMotion = media(LESS_MOTION_QUERY);
    this.banner = new LobbyBanner({
      news: options.news ?? null,
      cup: options.cup ?? null,
      serverNow: ctx.serverNow,
      canGo: (place) => this.canGo(place),
      go: (place) => this.go(place),
      lessMotion: () => lessMotion?.matches === true,
    });
    this.cleanups.push(() => this.banner.dispose());
    this.tabs = new TabBar<LobbyTabOrPeople>({
      tabs: [...LOBBY_TABS, 'people' as const].map((id) => ({ id, label: TAB_LABELS[id], short: SHORT_TAB_LABELS[id], icon: TAB_ICONS[id], controls: id === 'people' ? undefined : `lobby-section-${id}` })),
      selected: this.tab,
      onSelect: (tab) => this.showTab(tab),
      label: 'Lobby',
      class: 'lobby-tabs',
    });
    this.sideTabs = new TabBar<LobbySide>({
      tabs: LOBBY_SIDES.map((id) => ({ id, label: SIDE_LABELS[id], controls: `lobby-section-${id}` })),
      selected: this.side,
      onSelect: (side) => this.showSide(side),
      label: 'People',
      class: 'lobby-switch',
    });

    // The panels hear what is on screen before they are mounted: one that is not must not start reading.
    const listed = options.panels ?? [];
    this.panels = new LobbyPanels(listed, { ...ctx, mm, challenges: options.challenges }, (tab) => {
      this.showTab(tab);
      this.tabs.focus(); // what was pressed is off screen now
    });
    this.cleanups.push(() => this.panels.dispose());
    const [wide, narrow, low, sideways] = [WIDE_QUERY, NARROW_QUERY, LOW_QUERY, SIDEWAYS_QUERY].map((query) => media(query));
    const measure = () => {
      this.layout = narrow?.matches ? 'narrow' : wide === null || wide.matches ? 'wide' : 'medium';
      this.low = low?.matches === true;
      this.sideways = sideways?.matches === true;
    };
    measure();
    this.panels.show(this.onScreen(new Set(LOBBY_SIDES.filter((side) => side === 'players' || listed.some(({ place }) => place === side)))).sections);

    const pages = el('main', { class: 'lobby-pages' });
    for (const tab of LOBBY_TABS) {
      const content = tab === 'play' ? this.playPage() : this.panels.mount(tab);
      if (content.length > 0) pages.append(this.section(tab, 'lobby-page', content));
    }
    const sides = LOBBY_SIDES.flatMap((side) => {
      const content = [...(side === 'players' ? [this.playersPanel()] : []), ...this.panels.mount(side)];
      return content.length > 0 ? [this.section(side, 'lobby-side', content)] : [];
    });

    this.root = el('div', { class: 'lobby-screen lobby-online', attrs: { id: 'lobby-screen' } },
      el('nav', { class: 'navbar lobby-navbar' },
        el('button', { class: 'navbar-btn', attrs: { id: 'btn-lobby-back', type: 'button' }, on: { click: () => this.back() } }, 'Back'),
        el('button', {
          class: 'navbar-btn',
          attrs: { id: 'btn-lobby-board', type: 'button' },
          on: { click: () => ctx.navigate({ name: 'leaderboard' }) },
        }, iconEl('ranks'), el('span', { class: 'lobby-bar-word' }, 'Leaderboard')),
        this.numberEl,
        el('h1', { class: 'lobby-unseen', attrs: { id: 'lobby-title' } }, 'Online Lobby'),
        el('div', { class: 'lobby-bar-end' },
          this.panels.mount('bar'),
          el('button', {
            class: 'lobby-me',
            attrs: { id: 'btn-lobby-me', type: 'button', title: 'Your profile' },
            on: { click: () => this.go('profile') },
          },
          this.faceEl,
          el('span', { class: 'lobby-me-text' },
            el('span', { class: 'lobby-you', attrs: { id: 'lobby-you' } }, el('span', { class: 'lobby-unseen' }, 'You are '), this.nameEl),
            el('span', { class: 'lobby-link-line' }, this.dotEl, this.connectionEl)))),
        this.updateBar?.el, // a row of its own under the others, but in the widest windows (updateBar.css)
      ),
      this.banner.el,
      this.unreachableEl,
      this.searchEl,
      this.columnsEl,
    );
    this.columnsEl.append(this.tabs.el, pages, this.sideTabs.el, ...sides);

    this.showMe(ctx.name, ctx.presence.picture);
    const record = achievementsOfPage();
    const showRecord = () => {
      const line = willowLine(record.record, 'You');
      this.willowRecordEl.textContent = line;
      this.willowRecordEl.hidden = line === null;
    };
    showRecord();
    this.cleanups.push(record.subscribe(showRecord));
    if (options.account) this.cleanups.push(options.account.subscribe(({ username, picture: chosen }) => this.showMe(username ?? ctx.presence.name, chosen)));
    this.cleanups.push(() => this.updateBar?.dispose());
    this.render();
    this.cleanups.push(mm.subscribe((state) => this.onState(state)));
    if (this.challenges) {
      this.cleanups.push(this.challenges.subscribe(() => this.render()), () => this.offFriends?.());
    }
    if (options.watchActiveMatch) {
      this.cleanups.push(options.watchActiveMatch((mid) => {
        if (this.destroyed) return;
        this.activeMid = mid;
        this.render();
      }));
    }
    if (this.placement) {
      // As with the panels, what fails here costs the offer and the count, never the lobby.
      const placement = this.placement;
      try {
        this.cleanups.push(placement.watch((next) => {
          if (this.destroyed) return;
          this.placementNext = next;
          this.render();
        }));
      } catch (error) {
        console.warn('[scape] lobby: placement games could not be followed:', error);
      }
      // What this device played since: counted, or let go (net/willowPlacement.ts).
      Promise.resolve().then(() => placement.settle()).then((counted) => {
        if (this.destroyed || counted === null) return;
        this.placementCounted = counted;
        this.render();
      }, (error: unknown) => console.warn('[scape] lobby: the placement game could not be counted:', error));
    }

    this.cleanups.push(
      (options.subscribeOnline ?? subscribeOnline)(ctx.client, (snapshot) => this.setOnline(snapshot), {
        limit: LOBBY_ONLINE_LIMIT,
        onError: (error) => {
          console.warn('[scape] lobby: who is online could not be read:', error);
          this.setOnline('failed');
        },
      }),
      () => this.showList(false),
    );
    const onShape = () => {
      measure();
      this.applySections();
    };
    for (const watch of [wide, narrow, low, sideways]) {
      watch?.addEventListener('change', onShape);
      this.cleanups.push(() => watch?.removeEventListener('change', onShape));
    }
    this.applySections();

    const unreachable = setTimeout(() => {
      if (!ctx.presence.isConnected()) this.showConnection('unreachable');
    }, options.unreachableAfterMs ?? UNREACHABLE_AFTER_MS);
    this.cleanups.push(() => clearTimeout(unreachable));
    this.cleanups.push(ctx.presence.onConnectionChange((connected) => {
      if (connected) this.showConnection('connected');
      else if (this.connection !== 'unreachable') this.showConnection('connecting');
    }));
  }

  private showMe(name: string, chosen: string | null): void {
    this.nameEl.textContent = name;
    this.faceEl.replaceChildren(picture(pictureOf(this.ctx.uid, chosen), ME_PICTURE_SIZE));
  }

  /** A section's element, which the tabs and the switch show and hide. */
  private section(section: LobbySection, className: string, content: readonly HTMLElement[]): HTMLElement {
    const node = el('div', { class: className, attrs: { id: `lobby-section-${section}` } }, content);
    this.sections.set(section, node);
    return node;
  }

  private playersPanel(): HTMLElement {
    return el('section', { class: 'lobby-panel lobby-players-panel', attrs: { 'aria-labelledby': 'lobby-players-heading' } },
      el('h2', { class: 'lobby-panel-header', attrs: { id: 'lobby-players-heading' } }, 'Online', this.countEl),
      this.listEl, this.cappedEl);
  }

  /** The Play tab: the ways to play, as big cards, and the panels' small boxes under them. */
  private playPage(): HTMLElement[] {
    const quick = playCard({
      id: 'lobby-quick', heading: 'Quick play', color: 'green',
      art: [portrait('pondus', 72), portrait('merfolk', 72)],
      text: el('p', null, 'You get the next player who is looking for a game.'),
      button: this.playButton,
    });
    const willow = playCard({
      id: 'lobby-willow', heading: 'Willow', color: 'cyan',
      art: portrait('shroon', 72),
      text: el('p', null, 'Practice against Willow. Works without a connection.', this.willowRecordEl),
      button: this.willowButton,
    });
    return [
      el('div', { class: 'lobby-cards' }, quick, this.panels.mount('card'), willow),
      el('div', { class: 'lobby-tiles' }, this.panels.mount('play')),
    ];
  }

  getElement(): HTMLElement {
    return this.root;
  }

  /**
   * Stops every listener and timer of this screen. A player still queued from here leaves the
   * queue, as with Back: only "Play Willow while you wait" (mm willow) keeps it, and opening the
   * match resets mm first.
   */
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    if (this.queuedHere()) this.leaveQueue();
    for (const cleanup of this.cleanups.splice(0)) {
      try {
        cleanup();
      } catch (error) {
        console.warn('[scape] lobby: cleanup failed:', error);
      }
    }
    this.stopElapsedTimer();
    this.stopPairedTimer();
    this.placementAsk?.abort();
  }

  // ── Matchmaking ─────────────────────────────────────────────────────────────

  private onState(state: MatchmakingState): void {
    if (this.destroyed) return;
    this.state = state;
    if (state.phase !== 'idle') this.joinError = null;
    if (state.phase !== 'searching') this.cancelError = null;
    if (state.phase === 'joining') {
      this.placementError = this.placementCounted = null; // a new search
      if (this.challenges?.state().phase === 'ended') this.challenges.reset();
    }
    if (!this.rankedSearch()) this.placementAsk?.abort(); // what it asked about is over
    this.render();
  }

  /** A ranked search, not into "Willow while you wait". */
  private rankedSearch(): boolean {
    const state = this.state;
    return state.phase === 'searching' && state.mode === 'ranked' && !state.willow;
  }

  /** The placement game a ranked search may become, from its first second; null while there is no offer. */
  private placementOffer(): PlacementGame | null {
    if (!this.placement || this.placementNext === null || !this.rankedSearch()) return null;
    return this.placementNext;
  }

  /** Asks first; the search goes on meanwhile, and a pairing closes the question. */
  private askPlacement(): void {
    const next = this.placementOffer();
    if (next === null || this.placementAsk || this.placementStarting || this.cancelling) return;
    const ask = new AbortController();
    this.placementAsk = ask;
    void askFirst({
      id: 'lobby-placement-dialog',
      title: `Play placement game ${next.game} of ${next.of} against Willow?`,
      text: PLACEMENT_CONFIRM_TEXT,
      confirm: 'Play',
      cancel: 'Keep searching',
    }, { signal: ask.signal }).then((yes) => {
      if (this.placementAsk === ask) this.placementAsk = null;
      if (yes && !this.destroyed) this.startPlacement();
    });
  }

  private startPlacement(): void {
    const placement = this.placement;
    if (!placement || this.placementStarting || this.placementOffer() === null) return;
    this.placementStarting = true;
    this.placementError = null;
    this.render();
    void placement.start().then((answer) => {
      this.placementStarting = false;
      if (this.destroyed) return;
      if (answer === 'started') {
        this.ctx.navigate({ name: 'placement' }, { replace: true });
        return;
      }
      // A pairing that came first shows itself; anything else is said.
      if (this.state.phase !== 'paired') this.placementError = PLACEMENT_ERRORS[answer];
      this.render();
    });
  }

  private playOnline(): void {
    const { phase } = this.mm.state();
    if (this.joinInFlight || (phase !== 'idle' && phase !== 'error')) return;
    this.joinError = null;
    this.leftQueue = false;
    let pending: Promise<void>;
    try {
      pending = Promise.resolve(this.mm.join());
    } catch (error) {
      pending = Promise.reject(error);
    }
    this.joinInFlight = pending;
    pending.then(
      () => this.joinSettled(pending, true),
      (error: unknown) => this.joinSettled(pending, false, error),
    );
    this.render();
  }

  private joinSettled(pending: Promise<void>, ok: boolean, error?: unknown): void {
    if (this.joinInFlight === pending) this.joinInFlight = null;
    if (this.destroyed) return;
    if (!ok) {
      console.warn('[scape] lobby: joining the queue failed:', error);
      // mm normally reports the failure as its 'error' phase; show it here if it did not.
      if (this.mm.state().phase === 'idle') this.joinError = errorText(error);
    }
    this.render();
  }

  private cancelSearch(): void {
    if (this.cancelling || this.placementStarting || this.mm.state().phase !== 'searching') return;
    this.cancelling = true;
    this.cancelError = null;
    this.render();
    this.callCancel().then(
      () => {
        this.cancelling = false;
        if (!this.destroyed) this.render();
      },
      (error: unknown) => {
        console.warn('[scape] lobby: leaving the queue failed:', error);
        this.cancelling = false;
        if (this.destroyed) return;
        this.cancelError = "Couldn't leave the queue. Try again.";
        this.render();
      },
    );
  }

  private willowWhileWaiting(): void {
    if (this.cancelling || this.placementStarting || this.mm.state().phase !== 'searching') return;
    this.mm.setWillow(true);
    this.ctx.navigate({ name: 'willow' });
  }

  /** A search goes on meanwhile. */
  private playWillow(): void {
    if (this.mm.state().phase === 'searching') this.willowWhileWaiting();
    else this.ctx.navigate({ name: 'willow' });
  }

  private back(): void {
    if (isSearching(this.mm.state()) || this.joinInFlight) this.leaveQueue();
    // The start page is offline: a friend who accepted would find nobody.
    if (this.challenges?.state().phase === 'waiting') void this.challenges.takeBack().catch(() => {});
    this.ctx.navigate({ name: 'start' }, { replace: true });
  }

  /** Joining or searching (not into "Willow while you wait"), or a join from here still pending. */
  private queuedHere(): boolean {
    const state = this.mm.state();
    if (state.phase === 'searching') return !state.willow;
    return state.phase === 'joining' || this.joinInFlight !== null;
  }

  /** Leaves the queue once, including a join from this screen that has not landed yet. */
  private leaveQueue(): void {
    if (this.leftQueue) return;
    this.leftQueue = true;
    const warn = (error: unknown) => console.warn('[scape] lobby: leaving the queue failed:', error);
    this.callCancel().catch(warn);
    const pending = this.joinInFlight;
    if (!pending) return;
    pending.then(
      () => {
        if (this.mm.state().phase === 'searching') this.callCancel().catch(warn);
      },
      () => {},
    );
  }

  private callCancel(): Promise<void> {
    try {
      return Promise.resolve(this.mm.cancel());
    } catch (error) {
      return Promise.reject(error);
    }
  }

  private openMatch(mid: string): void {
    this.pairedTimer = null;
    if (this.destroyed) return;
    const state = this.mm.state();
    if (state.phase !== 'paired' || state.mid !== mid) return;
    this.mm.reset();
    try {
      this.ctx.navigate({ name: 'match', mid });
    } catch (error) {
      console.error('[scape] lobby: could not open the match:', error);
      if (this.destroyed) return;
      this.joinError = "Couldn't open the match.";
      this.render();
    }
  }

  // ── Rendering ───────────────────────────────────────────────────────────────

  private render(): void {
    if (this.destroyed) return;
    this.syncTimers();
    const [view, line] = this.buildSearch();
    this.searchEl.dataset.phase = view;
    this.searchEl.replaceChildren(...(line ? [line] : []));
    this.updateElapsed();

    const ranked = 'mode' in this.state && this.state.mode === 'ranked';
    this.busy = view !== 'idle' && view !== 'error';
    this.playButton.disabled = this.busy;
    this.updateBar?.check();
    this.playButton.textContent = view === 'joining' && !ranked ? 'Joining…' : view === 'searching' && !ranked ? 'Searching…'
      : view === 'challenge' ? 'Waiting…' : view === 'starting' ? 'Starting…' : 'Play Online';
    this.willowButton.disabled = view === 'joining' || view === 'paired' || this.cancelling;
    this.banner.update();
    this.drawChallengeKeys();
  }

  /** What the line over the columns says: nothing while idle. */
  private buildSearch(): [PlayView, HTMLElement | null] {
    const state = this.state;
    if (state.phase === 'idle' || state.phase === 'error') {
      if (this.joinInFlight) return ['joining', this.joiningLine()];
      const challenge = this.challenges?.state() ?? { phase: 'idle' };
      // Before the running match: once both have accepted there is one, and it opens by itself (ui/ChallengePopup.ts).
      if (this.activeMid !== null && !isUnderWay(challenge)) return ['active', this.activeLine(this.activeMid)];
      const line = this.challengeLine(challenge);
      if (line) return line;
    }
    switch (state.phase) {
      case 'idle':
        if (this.joinError !== null) return ['error', this.errorLine(this.joinError)];
        if (this.placementError !== null) return ['error', this.line(el('span', { class: 'is-bad', attrs: { id: 'lobby-placement-error', role: 'alert' } }, this.placementError), null)];
        return this.placementCounted === null ? ['idle', null] : ['idle', this.countedLine(this.placementCounted)];
      case 'joining':
        return ['joining', this.joiningLine()];
      case 'searching':
        return ['searching', this.searchingLine()];
      case 'paired':
        return ['paired', this.pairedLine(state.opponent.name)];
      case 'error':
        return ['error', this.errorLine(state.message)];
    }
  }

  /** The line: what is going on, a smaller sentence about it, and what can be done. */
  private line(title: HTMLElement | readonly HTMLElement[], about: HTMLElement | null, ...buttons: HTMLElement[]): HTMLElement {
    return el('div', { class: 'lobby-search-line' },
      el('div', { class: 'lobby-search-text' }, el('div', { class: 'lobby-search-title' }, title), about),
      buttons.length > 0 ? el('div', { class: 'lobby-search-buttons' }, buttons) : null);
  }

  private activeLine(mid: string): HTMLElement {
    return this.line(el('span', null, 'Match in progress'), el('p', null, 'Your online match is still on.'),
      el('button', {
        class: 'btn-green',
        attrs: { id: 'btn-lobby-return', type: 'button' },
        on: { click: () => this.ctx.navigate({ name: 'match', mid }) },
      }, 'Return to match'));
  }

  /** The player's own challenge, told as a search is; null while there is none. */
  private challengeLine(state: ChallengeState): [PlayView, HTMLElement | null] | null {
    const name = (friend: Parameters<typeof nameOfFriend>[0]) => el('bdi', { class: 'lobby-opponent-name' }, nameOfFriend(friend));
    const status = (...words: Array<HTMLElement | string>) => el('span', { attrs: { id: 'lobby-challenge' } }, words);
    switch (state.phase) {
      case 'idle':
        return null;
      case 'sending':
      case 'waiting': // as tall as each other: the page under the line stays where it is
        return ['challenge', this.line(
          state.phase === 'sending' ? [this.sword(), status('Asking ', name(state.to), '…')]
            : [this.sword(), status('Waiting for ', name(state.to)), countdown(state.until, this.ctx.serverNow, 'lobby-search-elapsed')],
          el('p', null, "The match begins when they accept. Until then you can't search for another one."),
          takeBackButton(this.challenges!, 'btn-lobby-challenge-back', 'btn-danger'))];
      case 'accepting':
        return ['starting', null]; // the two marks over the page say it (ui/ChallengePopup.ts)
      case 'starting':
        return ['starting', this.line(status('You and ', name(state.with), ' have accepted'), el('p', null, 'Starting the match…'))];
      case 'ended': {
        const { with: friend, why, mine } = state;
        if (mine && why === 'takenBack') return null; // they know
        const again = mine && (why === 'expired' || why === 'failed');
        return ['idle', this.line(status(endedText(state)), null,
          ...(again ? [el('button', { attrs: { id: 'btn-lobby-challenge-again', type: 'button' }, on: { click: () => void this.challenges?.challenge(friend).catch(() => showNotice(DIDNT_WORK)) } }, 'Challenge again')] : []),
          el('button', { attrs: { id: 'btn-lobby-challenge-ok', type: 'button' }, on: { click: () => this.challenges?.reset() } }, 'OK'))];
      }
    }
  }

  private joiningLine(): HTMLElement {
    return this.line([this.sword(), el('span', { attrs: { id: 'lobby-mm-status' } }, 'Joining the queue…')], null);
  }

  private searchingLine(): HTMLElement {
    this.elapsedEl = el('span', { class: 'lobby-search-elapsed', attrs: { id: 'lobby-search-elapsed', role: 'timer' } });
    const ranked = this.state.phase === 'searching' && this.state.mode === 'ranked';
    const offer = this.placementOffer();
    const busy = this.cancelling || this.placementStarting;
    const error = this.cancelError ?? this.placementError;
    return this.line(
      [this.sword(),
        el('span', { attrs: { id: 'lobby-mm-status' } },
          this.cancelling ? 'Leaving the queue…' : this.placementStarting ? 'Starting the placement game…' : 'Searching for an opponent…'),
        this.elapsedEl],
      error !== null
        ? el('p', { class: 'is-bad', attrs: { id: this.cancelError !== null ? 'lobby-cancel-error' : 'lobby-placement-error', role: 'alert' } }, error)
        : offer !== null
          ? el('p', { attrs: { id: 'lobby-search-about' } }, placementOfferText(offer))
          : el('p', { attrs: { id: 'lobby-search-about' } },
            ranked ? 'You will be paired with a ranked player near your rating.' : 'You will be paired with the next player who presses Play Online.',
            ' Leaving the lobby ends the search.'),
      ...(offer !== null ? [el('button', {
        class: 'btn-gold',
        attrs: { id: 'btn-lobby-placement', type: 'button', disabled: busy },
        on: { click: () => this.askPlacement() },
      }, `Play Willow as placement game ${offer.game}/${offer.of}`)] : []),
      el('button', {
        attrs: { id: 'btn-lobby-willow-wait', type: 'button', disabled: busy },
        on: { click: () => this.willowWhileWaiting() },
      }, 'Play Willow while you wait'),
      el('button', {
        class: 'btn-danger',
        attrs: { id: 'btn-lobby-cancel', type: 'button', disabled: busy },
        on: { click: () => this.cancelSearch() },
      }, 'Cancel'),
    );
  }

  /** A placement game against Willow was counted as the lobby opened. */
  private countedLine({ game, of }: PlacementGame): HTMLElement {
    return this.line(el('span', { attrs: { id: 'lobby-placement-counted' } }, `Placement game ${game} of ${of} counted.`), null);
  }

  private pairedLine(name: string | null): HTMLElement {
    return this.line(
      el('span', { attrs: { id: 'lobby-opponent' } }, 'Opponent found: ', el('bdi', { class: 'lobby-opponent-name' }, name ?? 'another player')),
      el('p', { attrs: { id: 'lobby-mm-status' } }, 'Starting the match…'));
  }

  private errorLine(message: string): HTMLElement {
    return this.line(el('span', { class: 'is-bad', attrs: { id: 'lobby-error', role: 'alert' } }, message), null,
      el('button', {
        class: 'btn-green',
        attrs: { id: 'btn-lobby-retry', type: 'button' },
        on: { click: () => this.playOnline() },
      }, 'Try again'));
  }

  private sword(): HTMLElement {
    return el('span', { class: 'lobby-search-sword', attrs: { 'aria-hidden': 'true' } }, iconEl('attack'));
  }

  private updateElapsed(): void {
    const state = this.state;
    if (!this.elapsedEl || state.phase !== 'searching') return;
    this.elapsedEl.textContent = clockText(this.ctx.serverNow() - state.since, Math.floor);
  }

  private syncTimers(): void {
    const state = this.state;
    if (state.phase === 'searching') {
      if (this.elapsedTimer === null) this.elapsedTimer = setInterval(() => this.updateElapsed(), ELAPSED_TICK_MS);
    } else {
      this.stopElapsedTimer();
      this.elapsedEl = null;
    }
    if (state.phase === 'paired') {
      if (this.pairedMid !== state.mid) {
        this.stopPairedTimer();
        const mid = state.mid;
        this.pairedMid = mid;
        this.pairedTimer = setTimeout(() => this.openMatch(mid), this.pairedDelayMs);
      }
    } else {
      this.stopPairedTimer();
      this.pairedMid = null;
    }
  }

  private stopElapsedTimer(): void {
    if (this.elapsedTimer !== null) clearInterval(this.elapsedTimer);
    this.elapsedTimer = null;
  }

  private stopPairedTimer(): void {
    if (this.pairedTimer !== null) clearTimeout(this.pairedTimer);
    this.pairedTimer = null;
  }

  // ── What is on screen ───────────────────────────────────────────────────────

  private onScreen(sides: ReadonlySet<LobbySide>): ReturnType<typeof onScreen> {
    return onScreen({ layout: this.layout, low: this.low, tab: this.tab, side: this.side }, sides);
  }

  /** Open a tab. A search goes on. */
  private showTab(tab: LobbyTabOrPeople): void {
    this.tab = tab;
    this.applySections();
    const pages = tab === 'people' ? null : this.sections.get(tab)?.parentElement;
    if (pages) pages.scrollTop = 0;
  }

  private showSide(side: LobbySide): void {
    this.side = side;
    this.applySections();
  }

  /** Shows what layout.ts says and tells the panels. */
  private applySections(): void {
    if (this.destroyed) return;
    const { tab, shared, side, sections } = this.onScreen(new Set(LOBBY_SIDES.filter((part) => this.sections.has(part))));
    this.openTab = tab;
    Object.assign(this.root.dataset, { layout: this.layout, tab, low: String(this.low), chat: shared.includes('chat') ? 'shared' : 'own' });
    const narrow = this.layout === 'narrow';
    // A phone on its side has the tabs in its bar: they would take a row of the little height there is.
    const beside = this.root.querySelector(this.sideways ? '.lobby-bar-end' : '.lobby-pages')!;
    if (this.tabs.el.nextElementSibling !== beside) beside.before(this.tabs.el);
    this.tabs.show([...LOBBY_TABS.filter((id) => this.sections.has(id)), ...(narrow && shared.length > 0 ? ['people' as const] : [])]);
    this.tabs.select(tab);
    this.sideTabs.show(narrow && tab !== 'people' ? [] : shared);
    if (side !== null) this.sideTabs.select(side);
    // A narrow window has the past games at the foot of the Profile tab, right after its page.
    const [past, profile] = [this.sections.get('past'), this.sections.get('profile')];
    if (past && narrow && profile && profile.nextElementSibling !== past) profile.after(past);
    else if (past && !(narrow && profile) && past.parentElement !== this.columnsEl) this.columnsEl.append(past);
    for (const [section, node] of this.sections) {
      node.classList.toggle('lobby-off', !sections.has(section));
      // What a bar on screen shows and hides is that tab's panel.
      const chosen = isTab(section) ? !this.tabs.el.hidden : !this.sideTabs.el.hidden && shared.includes(section);
      if (chosen) {
        node.setAttribute('role', 'tabpanel');
        node.setAttribute('aria-labelledby', `lobby-tab-${section}`);
      } else {
        node.removeAttribute('role');
        node.removeAttribute('aria-labelledby');
      }
    }
    this.panels.show(sections);
    this.showList(sections.has('players'));
    this.banner.follow(narrow ? null : this.signUps); // a narrow lobby has no clock there (lobby.css)
    this.banner.update();
  }

  /** A piece of news may lead there now: a tab that this lobby has, or another screen, which would end a search. */
  private canGo(place: NewsPlace): boolean {
    if (isTab(place) && this.sections.has(place)) return place !== this.openTab;
    return isScreen(place) && !this.queuedHere();
  }

  private go(place: NewsPlace): void {
    if (isTab(place) && this.sections.has(place)) this.showTab(place);
    else if (isScreen(place)) this.ctx.navigate({ name: place });
  }

  // ── Who is online ───────────────────────────────────────────────────────────

  private setOnline(online: OnlineSnapshot | 'failed'): void {
    if (this.destroyed) return;
    this.online = online;
    this.drawNumber();
    if (this.listShown) this.drawList();
    this.panels.setOnline(online === 'failed' ? null : online);
  }

  /**
   * How many are online, in the bar and over the list: nothing while it isn't known (with nobody there, the player's own
   * row is still on its way), and no old number without a connection.
   */
  private drawNumber(): void {
    const { online } = this;
    const known = online !== null && online !== 'failed' && online.count > 0 && this.connection === 'connected';
    const number = known ? onlineNumber(online) : null;
    this.numberEl.hidden = number === null;
    this.numberEl.replaceChildren(...(number === null ? [] : [
      el('span', { class: 'activity-dot is-online', attrs: { 'aria-hidden': 'true' } }),
      // Where there is little room the word is there for a screen reader only (lobby.css).
      el('span', null, `${number} `, el('span', { class: 'lobby-number-word' }, number === '1' ? 'player ' : 'players '), 'online'),
    ]));
    this.countEl.hidden = online === 'failed';
    this.countEl.textContent = number === null ? '…' : `${number} online`;
  }

  private showList(shown: boolean): void {
    if (shown === this.listShown) return;
    this.listShown = shown;
    this.drawList();
  }

  /** The list of who is online: off screen it has no rows and no buttons. */
  private drawList(): void {
    const { online } = this;
    const users = this.listShown && online !== null && online !== 'failed' ? online.users : [];
    const me = users.find((user) => user.uid === this.ctx.uid);
    const others = users.filter((user) => user.uid !== this.ctx.uid);
    const shown = (me ? [me, ...others] : others).slice(0, LOBBY_LIST_LIMIT);
    this.dropFriendButtons(new Set(shown.map((user) => user.uid)));
    for (const uid of this.challengeKeys.keys()) if (!shown.some((user) => user.uid === uid)) this.challengeKeys.delete(uid);
    this.listEl.querySelector('.lobby-empty')?.remove();
    syncList(this.listEl, shown, ({ uid }) => uid, (user) => el('div', { class: ['lobby-player-row', user === me && 'is-me'], attrs: { 'data-uid': user.uid } }), (row, user) => this.fillRow(row, user, user === me));
    if (this.listShown && others.length === 0) this.listEl.append(this.noOthers(me !== undefined));
    this.cappedEl.hidden = users.length <= LOBBY_LIST_LIMIT;
  }

  /** What the list says when it has nobody but the player. */
  private noOthers(meListed: boolean): HTMLElement {
    if (this.online === null) return el('div', { class: 'lobby-empty' }, 'Loading players…');
    if (this.online === 'failed') return el('div', { class: 'lobby-empty lobby-online-error', attrs: { id: 'lobby-players-error' } }, "Couldn't load who is online.");
    return el('div', { class: 'lobby-empty', attrs: { id: 'lobby-players-empty' } }, meListed ? 'No one else is online right now.' : 'No players online.');
  }

  /** Draws a player's row anew, but for its keys: one that is taken out loses the press that is on it, and the keyboard. */
  private fillRow(row: HTMLElement, user: OnlineUser, isMe: boolean): void {
    const status = user.st;
    const keys = isMe || !isUsername(user.name) ? [] : [this.challengeKey(user), this.friendButton(user)].filter((key) => key !== null);
    for (const part of [...row.children]) if (!keys.some((key) => key === part)) part.remove();
    if (row.childElementCount < keys.length) row.append(...keys);
    row.prepend(
      picture(pictureOf(user.uid, user.picture), ROW_PICTURE_SIZE),
      el('div', { class: 'lobby-player-info' },
        el('div', { class: 'lobby-player-name' },
          el('span', { class: 'lobby-player-name-text', attrs: { 'data-name-of': user.uid } }, user.name),
          isMe ? el('span', { class: 'lobby-player-you' }, ' (you)') : null),
        el('div', { class: 'lobby-player-status' },
          el('span', { class: `activity-dot is-${activityOf(status)}`, attrs: { 'aria-hidden': 'true' } }), status ? STATUS_TEXT[status] : 'online'),
      ),
    );
  }

  /** The row's key to challenge a friend, kept while the player is in the list. */
  private challengeKey(user: OnlineUser): HTMLElement | null {
    if (!this.challenges) return null;
    let key = this.challengeKeys.get(user.uid);
    if (!key) {
      const made = challengeKey({ ...this.ctx, challenges: this.challenges, mm: this.mm }, { uid: user.uid, name: user.name });
      if (!made) return null;
      this.offFriends ??= friendsOf(this.ctx).subscribe(() => this.drawChallengeKeys());
      key = { el: made, activity: 'offline' };
      this.challengeKeys.set(user.uid, key);
    }
    key.activity = activityOf(user.st);
    showChallengeKey(key.el, key.activity);
    return key.el;
  }

  /** The friends, the search or the player's own challenge have changed. */
  private drawChallengeKeys(): void {
    for (const { el: key, activity } of this.challengeKeys.values()) showChallengeKey(key, activity);
  }

  /** The row's "Add friend" (friends' change 4), kept while the player is in the list. */
  private friendButton(user: OnlineUser): HTMLElement | null {
    let button = this.friendButtons.get(user.uid);
    if (!button) {
      try {
        button = mountFriendButton(this.ctx, { uid: user.uid, name: user.name }, { compact: true });
      } catch (error) {
        console.warn('[scape] lobby: the friend button could not be made:', error);
        return null;
      }
      this.friendButtons.set(user.uid, button);
    }
    return button.el;
  }

  /** Disposes the friend buttons of everyone not in `keep`. */
  private dropFriendButtons(keep: ReadonlySet<string>): void {
    for (const [uid, button] of this.friendButtons) {
      if (keep.has(uid)) continue;
      this.friendButtons.delete(uid);
      button.dispose();
    }
  }

  private showConnection(next: Connection): void {
    if (this.destroyed) return;
    this.connection = next;
    this.root.dataset.connection = next;
    this.connectionEl.textContent = next === 'connected' ? 'Connected' : next === 'unreachable' ? 'No connection' : 'Connecting…';
    this.connectionEl.classList.toggle('is-connected', next === 'connected');
    this.connectionEl.classList.toggle('is-unreachable', next === 'unreachable');
    this.dotEl.classList.toggle('is-offline', next !== 'connected');
    this.unreachableEl.textContent = next === 'unreachable' ? UNREACHABLE_TEXT : '';
    this.drawNumber();
  }
}
