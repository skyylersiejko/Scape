// The online part of the app: the page's one session on the servers, and every screen that needs it.
// main.ts fetches this file when an online route opens first, so the start page and a game against
// Willow never download it. The match and the screens that few visits need have files of their own.
//
// The session (openSession) signs the player in, then starts presence, the page's account
// (net/account.ts) with its achievements, the matchmaker, the match-found banner and the chat dock
// (ui/ChatDock.ts). Once the running
// match has been looked for, it also starts the resolver of a ranked result that is still open
// (rk/pend/{me}, CONTRACT.md §6.12). Before any of that, the page's guard (net/budget.ts) lets only
// one tab of the browser be online, gives an idle page's connection back, and covers a page that is too
// old for the servers.

import { createChallengeCall } from '../fx/call';
import type { AppScreen, Navigate, OnlineRoute, Route, ShellContext } from '../main';
import { resumeActiveMatch, watchActiveMatch } from '../match/online/rejoin';
import { resolvePending, type PendingResolver } from '../match/online/resolver';
import { accountOf } from '../net/account';
import { accountAchievementsOf } from '../net/achievementRows';
import { ensureGuest } from '../net/auth';
import { createOnlinePage } from '../net/budget';
import { atWillow, createChallenges, type Challenges } from '../net/challenge';
import { configOf } from '../net/config';
import { cupOf } from '../net/cup';
import { cupSignUpOf } from '../net/cupSignUp';
import { getFirebase, type FirebaseClient } from '../net/firebase';
import { friendsOf } from '../net/friends';
import { onlineLimits } from '../net/limits';
import { accountLineageOf } from '../net/lineageRows';
import { createMatchmaker, isSearching, type Matchmaker } from '../net/matchmaking';
import { startPresence, type PresenceHandle } from '../net/presence';
import { serverNow, watchServerTime } from '../net/serverTime';
import { lobbyPlacement } from '../net/willowPlacement';
import { LobbyScreen } from '../screens/LobbyScreen';
import * as lobbyPanels from '../screens/lobby/panel-items';
import { mountMatchFoundBanner, type MatchFoundBanner } from '../screens/MatchFoundBanner';
import { underWindow } from '../screens/StartScreen';
import { showAchievements } from '../ui/AchievementNotice';
import { mountChallengePopup } from '../ui/ChallengePopup';
import { mountChatDock, type ChatDock } from '../ui/ChatDock';
import { showCrown } from '../ui/crown';
import { closeToHome } from '../ui/signInWindow';
import { part } from './part';

export interface OnlinePart {
  /** Holds the connection for an online route. Call the returned function when it closes. */
  hold(): () => void;
  /**
   * A game against Willow begins in the lobby (N35): the page stays online, so that friends can challenge the player there
   * too. Call the returned function when it closes. Null for who can't be challenged: without a username, or without a friend.
   */
  besideWillow(): (() => void) | null;
  /**
   * Signs the player in, if need be, and gives what builds the route's screen. Null when it has sent the
   * player to their running match instead. `here` says whether the route is still the open one.
   */
  open(route: OnlineRoute, here: () => boolean): Promise<(() => AppScreen) | null>;
}

interface OnlineSession {
  readonly client: FirebaseClient;
  readonly uid: string;
  /** Its `name` is the player's name of now: a guest who makes an account gets a username meanwhile. */
  readonly presence: PresenceHandle;
  /**
   * The page's one matchmaker; two for one uid would fight over mm/q/{uid}. It outlives
   * the lobby screen: during "Willow while you wait" it keeps the player queued and holds
   * the connection itself. It sets presence 'queue' and 'lobby'; the lobby route sets 'lobby'
   * whenever it opens, a game against Willow that is played beside it 'willow' (besideWillow), and
   * a match's session 'match' while it is played.
   */
  readonly mm: Matchmaker;
  /** Challenges between friends, one for the page as the matchmaker is. */
  readonly challenges: Challenges;
  /** Takes the popup that shows them, and its sound, from the page. */
  readonly endPopup: () => void;
  /** "Opponent found" for a pairing away from the lobby, on document.body. */
  readonly banner: MatchFoundBanner;
  /** The private chats at the foot of every page outside a match, on document.body; in a match its Chats tab. */
  readonly dock: ChatDock;
  /**
   * Brings home a ranked result left unsettled (rk/pend/{me}, CONTRACT.md §6.12) while the page
   * lives. Null until the running match has been looked for (settlePending).
   */
  pending: PendingResolver | null;
  /** endSession() has run: another tab plays on as this player, or the page is going. */
  ended: boolean;
}

/** The screens in files of their own. */
const match = part(() => import('./match'));
const account = part(() => import('../screens/AccountScreen'));
const profile = part(() => import('../screens/ProfileScreen'));
const leaderboard = part(() => import('../screens/LeaderboardScreen'));
const friends = part(() => import('../screens/FriendsScreen'));
const admin = part(() => import('../screens/AdminScreen'));

/** One for each page. */
export function createOnline(app: { readonly navigate: Navigate; readonly currentRoute: () => Route }): OnlinePart {
  const page = createOnlinePage({ navigate: app.navigate });
  let opening: Promise<OnlineSession> | null = null;
  /** The same once it is open. */
  let current: OnlineSession | null = null;
  showAchievements();

  /**
   * Loads Firebase, signs the guest in and starts server time, presence, the account and
   * matchmaking, once. The session lasts as long as the page (see endSession). The page's
   * guard has admitted it: no other tab of this browser is online.
   */
  function openSession(): Promise<OnlineSession> {
    if (!opening) {
      const session = signIn();
      opening = session;
      session.catch(() => {
        if (opening === session) opening = null;
      });
    }
    return opening;
  }

  async function signIn(): Promise<OnlineSession> {
    const client = await getFirebase();
    const me = await ensureGuest(client);
    watchServerTime(client);
    const presence = startPresence(client, { ...me, status: 'lobby' });
    // The page's account follows the profile from now on, so presence carries a username that
    // is chosen in any screen or tab (net/account.ts), not only once the lobby has opened.
    accountOf({ client, uid: me.uid });
    accountAchievementsOf({ client, uid: me.uid });
    accountLineageOf({ client, uid: me.uid });
    showCrown(cupOf({ client, uid: me.uid }));
    const mm = createMatchmaker({ client, uid: me.uid, presence, serverNow }, { limits: onlineLimits() });
    mm.subscribe(({ phase }) => {
      if (phase === 'searching') match.load().catch(() => {}); // the match's route tries again, and says so
    });
    const banner = mountMatchFoundBanner(mm, app);
    document.body.append(banner.element);
    const challenges = createChallenges({ client, uid: me.uid, presence, serverNow }, {
      limits: onlineLimits(),
      search: { searching: () => isSearching(mm.state()), cancel: () => mm.cancel() },
    });
    challenges.subscribe(() => {
      if (challenges.state().phase === 'waiting' || challenges.incoming().length > 0) match.load().catch(() => {}); // as above
    });
    const ctx = { client, uid: me.uid, name: presence.name, presence, serverNow, navigate: app.navigate, mm, challenges };
    // It opens the match too, once both have accepted, wherever the player is.
    const call = createChallengeCall();
    const popup = mountChallengePopup(ctx, { currentRoute: app.currentRoute, ring: () => call.ring() });
    const endPopup = () => {
      popup.destroy();
      call.dispose();
    };
    const dock = mountChatDock(ctx, app);
    document.body.append(dock.element);
    const session: OnlineSession = { client, uid: me.uid, presence, mm, challenges, endPopup, banner, dock, pending: null, ended: false };
    window.addEventListener('pagehide', (event) => {
      if (!event.persisted) endSession(session);
    });
    // A tab that took over from another one opens that tab's running match before it goes on.
    const cancelSearch = async () => void (await Promise.all([mm.cancel(), challenges.takeBack()]));
    await page.opened({ client, uid: me.uid, cancelSearch, leave: () => endSession(session) });
    current = session;
    return session;
  }

  function contextOf(session: OnlineSession): ShellContext {
    return {
      client: session.client,
      uid: session.uid,
      name: session.presence.name, // a guest who makes an account gets a username while the page is open
      presence: session.presence,
      serverNow,
      navigate: app.navigate,
      mm: session.mm,
      challenges: session.challenges,
    };
  }

  /** Fetches the code of a route's screen. Rejects when offline, or when a new version replaced the files. */
  async function screenOf(route: OnlineRoute): Promise<(session: OnlineSession) => AppScreen> {
    switch (route.name) {
      case 'signin': {
        // Play Online's window over the start screen (N20.11): the account page in its window mode.
        const { AccountScreen } = await account.load();
        return (session) => underWindow(new AccountScreen(contextOf(session), undefined, {
          window: {
            onContinue: () => app.navigate({ name: 'lobby' }, { replace: true }),
            onClose: () => closeToHome(app.navigate),
          },
        }));
      }
      case 'lobby':
        return (session) => createLobby(session, contextOf(session));
      case 'match': {
        const { createMatchScreen } = await match.load();
        return (session) => {
          const { mm, challenges, ...ctx } = contextOf(session);
          return createMatchScreen(ctx, route.mid, accountOf(session).state, () => session.dock.matchTab());
        };
      }
      case 'account': {
        const { AccountScreen } = await account.load();
        return (session) => new AccountScreen(contextOf(session));
      }
      case 'profile': {
        const { ProfileScreen } = await profile.load();
        return (session) => new ProfileScreen(contextOf(session), route.uid ?? session.uid);
      }
      case 'leaderboard': {
        const { LeaderboardScreen } = await leaderboard.load();
        return (session) => new LeaderboardScreen(contextOf(session));
      }
      case 'friends': {
        const { FriendsScreen } = await friends.load();
        return (session) => new FriendsScreen(contextOf(session));
      }
      case 'admin': {
        const { AdminScreen } = await admin.load();
        return (session) => new AdminScreen(contextOf(session));
      }
    }
  }

  return {
    hold: () => page.hold(),
    besideWillow() {
      if (!current || current.ended || !current.challenges.isOpen() || !accountOf(current).state.username) return null;
      const { reading, friends: known } = friendsOf(contextOf(current)).view;
      if (reading === 'open' && known.length === 0) return null;
      const ends = [atWillow(current), page.holdBeside()];
      return () => { for (const end of ends) end(); };
    },
    async open(route, here) {
      // Only the lobby, or Play Online's window, that signs the guest in resumes an unfinished match:
      // later lobbies (e.g. after leaving a match that goes on) offer Return to match instead.
      const resume = (route.name === 'lobby' || route.name === 'signin') && opening === null;
      const screen = screenOf(route);
      screen.catch(() => {}); // heard below
      await page.admitted();
      const session = await openSession();
      // Never rejects: when active/{me} cannot be read, the lobby it is.
      const active = resume ? await resumeActiveMatch({ client: session.client, uid: session.uid }) : null;
      settlePending(session);
      if (active && here()) {
        app.navigate({ name: 'match', mid: active.mid }, { replace: true });
        return null;
      }
      // The window is for guests. An account goes on to the lobby: so does the page that loads again
      // after signing in there.
      if (route.name === 'signin' && accountOf(session).state.step !== 'guest') {
        if (here()) app.navigate({ name: 'lobby' }, { replace: true });
        return null;
      }
      const create = await screen;
      return () => create(session);
    },
  };
}

function createLobby(session: OnlineSession, { mm, challenges, ...ctx }: ShellContext): AppScreen {
  const me = { client: session.client, uid: session.uid };
  if (session.presence.getStatus() !== 'lobby') void session.presence.setStatus('lobby');
  return new LobbyScreen(ctx, mm, {
    watchActiveMatch: (listener) => watchActiveMatch(me, listener, {
      onError: (error) => console.warn('[scape] lobby: could not read your active match:', error),
    }),
    panels: Object.values(lobbyPanels),
    news: configOf(session.client),
    cup: cupOf(me),
    signUps: cupSignUpOf({ ...me, presence: session.presence, serverNow }),
    account: accountOf(me),
    placement: lobbyPlacement({ ...me, serverNow }, mm),
    challenges,
  });
}

/**
 * Starts the page's one resolver of the ranked lock, on the first online start after the running
 * match was looked for (CONTRACT.md §6.10 step 1, §6.12): the lobby that signs the player in
 * reads active/{me} first; a match or another screen as the first route needs no such look. The
 * player of a page never changes without a reload (net/auth.ts), so one resolver lasts as long as
 * the page.
 */
function settlePending(session: OnlineSession): void {
  if (session.ended) return;
  session.pending ??= resolvePending(session.client, { uid: session.uid, serverNow, limits: onlineLimits() });
}

/**
 * The page is going away (not into the back/forward cache), or another tab plays on as this
 * player: stop the banner, the popup, the dock, the challenges, the matchmaker and the resolver. A
 * queue entry left behind goes with its onDisconnect, and so does a challenge.
 */
function endSession(session: OnlineSession): void {
  if (session.ended) return;
  session.ended = true;
  session.banner.destroy();
  session.endPopup();
  session.dock.destroy();
  session.challenges.dispose();
  session.mm.dispose();
  session.pending?.stop();
}
