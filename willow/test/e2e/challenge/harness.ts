// Challenges between friends as the players see them, for a browser without a server: the real lobby with its real panels,
// #/friends, the chat dock and the popup, on the unit tests' database in the page (test/net/chat-fakes.ts), and challenges
// that the test steers (test/ui/challenge-fakes.ts). Served by the e2e dev server at <base>test/e2e/challenge/index.html:
//
//   ?page=lobby | friends | leaderboard | profile | account | willow
//                                    where the page opens; for willow also &view=board, the mobile suite's board
//   &friends=none | offline          nobody added yet, or nobody there; default: five who are there and one who is not
//
// window.__challenge: the challenges, the matchmaker and the server to steer, open(page), what was opened and how often it
// called. The player is Skye; their friends are Juno (in the lobby), Maximilianus_XVI (in the lobby, the longest name),
// Sol (against Willow while they wait in the queue), Wren (in a match), Pip (searching) and Otto (offline). Ada is online and
// no friend.
import '../../../src/style.css';
import type { AppScreen, Route, ShellContext } from '../../../src/main';
import { SOUNDS } from '../../../src/fx/sounds';
import { accountOf } from '../../../src/net/account';
import type { PresenceStatus } from '../../../src/net/presence';
import { AccountScreen } from '../../../src/screens/AccountScreen';
import { FriendsScreen } from '../../../src/screens/FriendsScreen';
import { LeaderboardScreen } from '../../../src/screens/LeaderboardScreen';
import { LobbyScreen } from '../../../src/screens/LobbyScreen';
import * as lobbyPanels from '../../../src/screens/lobby/panel-items';
import { mountMatchFoundBanner } from '../../../src/screens/MatchFoundBanner';
import { ProfileScreen } from '../../../src/screens/ProfileScreen';
import { mountChallengePopup } from '../../../src/ui/ChallengePopup';
import { mountChatDock } from '../../../src/ui/ChatDock';
import { addRulebook } from '../../../src/ui/Rulebook';
import { befriend } from '../../net/friends-fakes';
import { FakeMatchmaker } from '../../screens/lobby-fakes';
import { FakeChallenges } from '../../ui/challenge-fakes';
import { player, world, writes } from '../../ui/friends-fixtures';

type Page = 'lobby' | 'friends' | 'leaderboard' | 'profile' | 'account' | 'willow' | 'match';

const params = new URLSearchParams(location.search);
const app = document.getElementById('app')!;
addRulebook(app);

const server = world();
// The live game's own switches and limits, so that Ranked and the chats are open here too.
server.put({ config: await (await fetch(`${import.meta.env.BASE_URL}tools/config/config.prod.json`)).json() });
const PEOPLE: ReadonlyArray<readonly [uid: string, name: string, st: PresenceStatus | null, picture: string]> = [
  ['juno', 'Juno', 'lobby', 'a2'], ['max', 'Maximilianus_XVI', 'lobby', 'c1'], ['sol', 'Sol', 'willow', 'e5'],
  ['wren', 'Wren', 'match', 'b3'], ['pip', 'Pip', 'queue', 'f4'], ['otto', 'Otto', null, 'd6'], ['ada', 'Ada', 'lobby', 'c4'],
];
const me = player(server, 'skye', 'Skye');
Object.assign(me.presence, { name: 'Skye', picture: 'd2' });
const presenceRow = (n: string, st: PresenceStatus, i: string) => ({ on: true, n, st, i, at: server.now() });
server.put({
  'config/flags/chat': true, 'config/flags/dm': true,
  'presence/skye': presenceRow('Skye', 'lobby', 'd2'),
  'ratings/skye': { r: 1240, g: 14, w: 8, l: 6, st: 2, bs: 3, best: 1260, dd: 0, dn: 0, at: 1 },
});
for (const [uid, name, st, picture] of PEOPLE) {
  player(server, uid, name);
  const there = st !== null && params.get('friends') !== 'offline';
  server.put({ [`presence/${uid}`]: there ? presenceRow(name, st, picture) : { on: false, n: name, i: picture, at: server.now() - 3 * 3_600_000 } });
  if (uid !== 'ada' && params.get('friends') !== 'none') befriend(server, 'skye', uid);
}
if (params.get('friends') !== 'none') writes(server, 'juno', 'skye', 1, 'one more round?');
const SAID = [['ada', 'Ada', 'Anybody for a quick one?'], ['sol', 'Sol', 'In ten minutes. Willow has me at 4 WP.'], ['juno', 'Juno', 'Good luck with that!']] as const;
SAID.forEach(([by, n, t], i) => server.put({ [`chat/g/m/k${i + 1}`]: { s: i + 1, by, n, t, at: server.now() - (4 - i) * 60_000 } }));
server.put({ 'chat/g/h': { s: SAID.length, at: server.now(), d: Math.floor(server.now() / 86_400_000), dn: SAID.length } });

const mm = new FakeMatchmaker();
const challenges = new FakeChallenges(() => server.now(), mm);
const routes: Route[] = [];
let route: Route = { name: 'lobby' };
let screen: AppScreen | null = null;
let calls = 0;

const navigate = (next: Route): void => {
  routes.push(next);
  route = next;
  open(next.name as Page);
};
const ctx = { ...me.ctx, name: 'Skye', navigate, mm, challenges } satisfies ShellContext;

function open(page: Page): void {
  screen?.destroy();
  screen = null;
  route = page === 'match' ? { name: 'match', mid: '-Nx_9harnessmatch001' } : { name: page };
  if (page === 'lobby') {
    screen = new LobbyScreen(ctx, mm, { panels: Object.values(lobbyPanels), account: accountOf(ctx), challenges });
  } else if (page === 'friends') screen = new FriendsScreen(ctx);
  else if (page === 'leaderboard') screen = new LeaderboardScreen(ctx);
  else if (page === 'profile') screen = new ProfileScreen(ctx, ctx.uid);
  else if (page === 'account') screen = new AccountScreen(ctx);
  if (screen) app.replaceChildren(screen.getElement());
  else if (page === 'match') app.replaceChildren('A match.');
  dock.sync();
}

const dock = mountChatDock(ctx, { currentRoute: () => route });
document.body.append(dock.element);
document.body.append(mountMatchFoundBanner(mm, { navigate, currentRoute: () => route }).element);
mountChallengePopup(ctx, { currentRoute: () => route, ring: () => { calls++; } });

const who = (uid: string) => ({ uid, name: PEOPLE.find(([id]) => id === uid)![1] });
Object.assign(window, { __challenge: { challenges, mm, server, who, open, routes, SOUNDS, calls: () => calls } });

const first = (params.get('page') ?? 'lobby') as Page;
open(first);
// A real game against Willow in the middle of a turn: the mobile suite's page puts it into #app by itself.
if (first === 'willow') await import('../mobile/harness');
document.documentElement.dataset.ready = 'yes';
