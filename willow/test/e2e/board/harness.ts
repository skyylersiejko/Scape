// The game screen with full boards in set positions, for the board's browser suite (board.e2e.test.ts).
//
// Served by the e2e dev server at <base>test/e2e/board/index.html?scene=<scene>[&local][&name=<opponent>]
// [&ancient=<def>][&log=<lines>][&time=<time>][&around=casual|ranked[&notices][&as=guest|player|premium]]. No Firebase and no network: an online game on the seam tests'
// FakeOnlineController (test/match/local/fakes.ts), or with &local one against Willow on a LocalController.
// &around puts an online match's own items around the board (the chat, auto-pass, the stakes, the notices),
// as OnlineMatchScreen does, on stand-ins for the match and for a database with the settings and the match's chat in it; &notices
// shows what they say now and then: the opponent is gone, the player's time runs out, auto-pass explains itself. &as: who the
// player is for the chat, a guest unless it says otherwise, a player with an account, or one with premium, who can type.
// &log=<lines>: so many more lines at the log's end, each too long for a phone's.
// &time=<time>: the clocks of an online game (CLOCKS below): calm, rope, extra, up, idle, low, last; theirs: the other
// player's rope burns, in a turn of theirs. With &notices: idle.
//
//   play     the player's play 1, five landscapes and four beings a side
//   crowd    more than fits: ten beings, nine landscapes and ten cards in the hand, four in the ritual zone
//   tapped   what lies on its side: landscapes and beings of both sides
//   attack   the player's attackers step: two picked, one of them a flyer
//   buttons  the same with every button there is
//   charge   the attackers step with eight attackers picked
//   horde    with all ten, and every button there is: the narrowest the attack zone gets
//   block    the opponent attacks with three; one is blocked, a second blocker is selected
//   blocks   the opponent attacks with ten; the player blocks the first one, a flyer in the middle and the last two, one of them twice
//   blocked  the player's attack before the damage: two of the opponent's block the one attacker, one the other
//   overrun  the same with eight attackers and six blockers
//   answer   the opponent's turn: their card and the player's answer on the stack, the player's priority
//   cancel   the same with three cards: their Ignite, the player's Cancel for it, their Cancel for that one; the
//            player holds a second Cancel
//   choosing the same, that Cancel is on the stack too, for theirs, and the player has clicked a third one: with no card
//            of theirs left to take, the pile is open for the click on the card it takes
//   told     the opponent's turn: they have used their Ancient, and its message is still open; their Grow is on the stack, the player's priority
//   early    their Grow is on the stack and they still go first: the player's Cancel waits for their pass
//   wasp     as play, with a Wasp in the hand, which can be paid for in three ways
//   bare     the first turn: nothing in play, no Ancient left
//   waiting  as play, with every button there is: two landscapes wait in the ritual zone, ten cards lie in the yard
//   starting as play: one landscape waits in the ritual zone, on the way to three rituals (the longest line under it)
//   both     as play: two Wasps wait in the ritual zone, which make up two rituals (two gold buttons over it)
//   studying the opponent's Ignite on the stack, and what Study costs in the player's yard: spells and a being
//   strike   as play, at 0 WP: the player's final blow, with two Ignites and a Spike
//   over     as play, and the player has won
//
// window.__board: ready, the screen's state, and the moves that the screen has asked for (online only). Online only, too:
// put(change), the position with that change in it, as after a move; nudge(), the opponent's WP one less and a line more in the log;
// says('me' | 'them', text), a message in the match's chat (an emote as ':gg:').
import '../../../src/style.css';
import { createInitialGameState, getPlayerState } from '../../../src/game/engine';
import type { GameAction } from '../../../src/game/actions/types';
import { applyAction } from '../../../src/game/reducer';
import { LocalController } from '../../../src/match/LocalController';
import type { OnlineMatchController } from '../../../src/match/online/OnlineMatchController';
import type { Resilience } from '../../../src/match/online/resilience';
import type { OnlineMatchSession } from '../../../src/match/online/session';
import { getPending } from '../../../src/game/pending';
import { PROTOCOL_VERSION, emailKey, inboxPath, profilePath, type MatchMeta } from '../../../src/net/contract';
import type { FirebaseClient } from '../../../src/net/firebase';
import { onlineLimits } from '../../../src/net/limits';
import { SANCTION_FOREVER, mchatHeadPath, mchatMessagePath, premiumPath } from '../../../src/net/social-contract';
import { memoryStore } from '../../../src/net/store';
import { GameScreen } from '../../../src/screens/GameScreen';
import { MatchChrome, type MatchChromeItem } from '../../../src/screens/match/chrome';
import { matchChat, matchChatOver } from '../../../src/ui/MatchChat';
import { iconEl } from '../../../src/ui/icons';
import { AUTO_PASS_STORAGE_KEY, autoPassChip, mountAutoPass } from '../../../src/ui/match/AutoPassChip';
import { opponentStatus } from '../../../src/ui/match/OpponentStatus';
import { stakesLine } from '../../../src/ui/match/StakesLine';
import { mountTimeNotice, timeNoticeItem } from '../../../src/ui/match/TimeNotice';
import type { SideTab } from '../../../src/ui/RulesTab';
import CONFIG from '../../../tools/config/config.test.json';
import type { CardInstance, GameState, PlayerGameState } from '../../../src/types';
import { timed, type Stand } from '../../lib/timed';
import { snapshot } from '../../net/fakes';
import { WILLOW, FakeOnlineController, HUMAN, SEED, withPlayer } from '../../match/local/fakes';

type Zone = 'hand' | 'battlefield' | 'yard' | 'ritualZone' | 'exile';
type Side = Partial<Record<Zone, string[]>> & { tapped?: string[]; noAncient?: boolean };

const params = new URLSearchParams(location.search);
const scene = params.get('scene') ?? 'play';
const local = params.has('local');
const name = params.get('name') ?? 'Bo';
const ancient = params.get('ancient') ?? 'smoldering_volcano';
const me = local ? HUMAN : 'boardHarnessAnn';
const them = local ? WILLOW : 'boardHarnessBo';

const many = (defId: string, n: number): string[] => Array<string>(n).fill(defId);

/** `cards` out of the deck into their zones; the hand starts empty. */
function laid(s: GameState, uid: string, side: Side): GameState {
  const ps = getPlayerState(s, uid);
  const deck = [...ps.hand, ...ps.deck];
  const take = (defId: string): CardInstance => {
    const at = deck.findIndex((c) => c.defId === defId);
    if (at < 0) throw new Error(`board harness: no ${defId} left in the deck`);
    return deck.splice(at, 1)[0];
  };
  const zones = { hand: [], battlefield: [], yard: [], ritualZone: [], exile: [], ...side } as Record<Zone, string[]>;
  const left = [...(side.tapped ?? [])];
  const laidOut = Object.fromEntries((['hand', 'battlefield', 'yard', 'ritualZone', 'exile'] as const).map((zone) =>
    [zone, zones[zone].map((defId) => {
      const card = take(defId);
      const at = zone === 'battlefield' ? left.indexOf(defId) : -1;
      if (at < 0) return card;
      left.splice(at, 1);
      return { ...card, exhausted: true };
    })])) as Pick<PlayerGameState, Zone>;
  return withPlayer(s, uid, (p) => ({ ...p, ...laidOut, deck, ancient: side.noAncient ? null : p.ancient }));
}

/** `s` after a move that the rules allow. */
function moved(s: GameState, by: string, action: GameAction): GameState {
  const r = applyAction(s, by, action, { now: Date.now(), online: !local });
  if (!r.ok) throw new Error(`board harness: ${r.reason}`);
  return r.state;
}

/** The game with both Ancients chosen, then `mine` and `theirs` laid out; the player's play 1. */
function game(mine: Side, theirs: Side): GameState {
  let s = createInitialGameState(local ? 'local_game' : 'harness-match', me, them, { seed: SEED, now: Date.now() });
  for (const [by, defId] of [[me, ancient], [them, 'misty_isle']] as const) s = moved(s, by, { t: 'selectAncient', defId });
  s = laid(laid(s, me, mine), them, theirs);
  return { ...s, currentTurn: me, priorityPlayer: me, phase: 'play1', combatStep: 'none', turnNumber: 9, p1TurnCount: 5, p2TurnCount: 4, log: [
    ...s.log, `${them} drew 1 card(s).`, `${them} played a Landscape.`, `${them} played Merfolk (exhausted 2 landscape(s)) — on stack.`,
    'Merfolk entered the battlefield.', 'Combat resolved.', `--- Turn 9: ${me} ---`, `${me} drew 1 card(s).`,
  ] };
}

/** The ids of `defIds`' cards on `uid`'s battlefield, each card once. */
function ids(s: GameState, uid: string, defIds: string[]): string[] {
  const free = [...getPlayerState(s, uid).battlefield];
  return defIds.map((defId) => free.splice(free.findIndex((c) => c.defId === defId), 1)[0].id);
}

const FIVE = many('landscape', 5);
const CROWD = ['pondus', 'pondus', 'shroon', 'shroon', 'merfolk', 'merfolk', 'wasp', 'wasp', 'insect', 'insect'];
const HAND = ['ignite', 'landscape', 'pondus', 'merfolk', 'grow'];
const PLAY: Side = { hand: HAND, battlefield: [...FIVE, 'pondus', 'shroon', 'merfolk', 'wasp'], yard: ['spike'], exile: ['ignite'] };
/** Two landscapes wait in the ritual zone, ten cards lie in the yard: enough for a Last Breath, and spells to study. */
const EVERY_BUTTON: Side = { ritualZone: many('landscape', 2), yard: [...many('landscape', 5), 'spike', 'ignite', 'cancel', 'grow', 'insect'] };
const THEIRS: Side = { hand: ['landscape', 'ignite', 'insect', 'cancel'], battlefield: [...FIVE, 'cephalodon', 'cephalodon', 'merfolk', 'insect'], yard: ['ignite'] };

function state(): GameState {
  switch (scene) {
    case 'play': return game(PLAY, THEIRS);
    case 'crowd': return game(
      { hand: ['ignite', 'ignite', 'landscape', 'landscape', 'pondus', 'merfolk', 'grow', 'cancel', 'spike', 'insect'], battlefield: [...many('landscape', 9), ...CROWD], yard: many('landscape', 10), ritualZone: ['landscape', 'landscape', 'insect', 'ignite'], tapped: many('landscape', 3) },
      { hand: ['landscape', 'ignite', 'insect', 'cancel', 'landscape', 'grow', 'spike', 'spike', 'spike', 'landscape'], battlefield: [...many('landscape', 9), ...CROWD], yard: ['ignite', 'ignite'], tapped: [...many('landscape', 4), 'shroon'] });
    case 'tapped': return game(
      { ...PLAY, tapped: [...many('landscape', 5), 'pondus', 'shroon'] }, { ...THEIRS, tapped: [...many('landscape', 5), 'cephalodon', 'insect'] });
    case 'strike': {
      const s = game({ ...PLAY, hand: ['ignite', 'ignite', 'spike', 'landscape'] }, THEIRS);
      return { ...withPlayer(withPlayer(s, me, (p) => ({ ...p, willPower: 0 })), them, (p) => ({ ...p, willPower: 4 })), finalBlow: { uid: me, both: false } };
    }
    case 'attack': case 'buttons': case 'charge': case 'horde': {
      const crowd = scene === 'charge' || scene === 'horde';
      const s = game(crowd ? { ...PLAY, battlefield: [...FIVE, ...CROWD], ...(scene === 'horde' && EVERY_BUTTON) } : scene === 'buttons' ? { ...PLAY, ...EVERY_BUTTON } : PLAY, THEIRS);
      const picked = ids(s, me, scene === 'horde' ? CROWD : crowd ? CROWD.slice(0, 8) : ['pondus', 'wasp']);
      return { ...withPlayer(s, me, (p) => ({ ...p, attackers: picked })), phase: 'combat', combatStep: 'attackers' };
    }
    case 'block': {
      const s = game(PLAY, { ...THEIRS, battlefield: [...FIVE, 'cephalodon', 'cephalodon', 'merfolk', 'wasp'] });
      const attackers = ids(s, them, ['cephalodon', 'merfolk', 'wasp']);
      const [blocker] = ids(s, me, ['shroon']);
      return { ...withPlayer(withPlayer(s, them, (p) => ({ ...p, attackers })), me, (p) => ({ ...p, blockers: { [blocker]: attackers[0] } })),
        currentTurn: them, priorityPlayer: me, phase: 'combat', combatStep: 'blocks' };
    }
    case 'blocks': {
      const s = game({ ...PLAY, battlefield: [...FIVE, ...CROWD] }, { ...THEIRS, battlefield: [...FIVE, ...CROWD] });
      const attackers = ids(s, them, CROWD);
      const [a, b, c, d, e] = ids(s, me, ['pondus', 'shroon', 'wasp', 'merfolk', 'insect']);
      const blockers = { [a]: attackers[0], [c]: attackers[6], [d]: attackers[8], [b]: attackers[9], [e]: attackers[9] };
      return { ...withPlayer(withPlayer(s, them, (p) => ({ ...p, attackers })), me, (p) => ({ ...p, blockers })),
        currentTurn: them, priorityPlayer: me, phase: 'combat', combatStep: 'blocks' };
    }
    case 'blocked': case 'overrun': {
      const crowd = scene === 'overrun';
      const s = game(crowd ? { ...PLAY, battlefield: [...FIVE, ...CROWD] } : PLAY, { ...THEIRS, battlefield: [...FIVE, ...(crowd ? CROWD : ['cephalodon', 'insect', 'merfolk', 'wasp'])] });
      const attackers = ids(s, me, crowd ? CROWD.slice(0, 8) : ['pondus', 'wasp']);
      const by = ids(s, them, crowd ? CROWD.slice(2, 8) : ['cephalodon', 'insect', 'wasp']);
      const blockers = Object.fromEntries(by.map((id, i) => [id, attackers[crowd ? [0, 2, 3, 5, 6, 7][i] : Math.floor(i / 2)]]));
      return { ...withPlayer(withPlayer(s, me, (p) => ({ ...p, attackers })), them, (p) => ({ ...p, blockers })), phase: 'combat', combatStep: 'pre-damage' };
    }
    case 'answer': case 'cancel': case 'choosing': {
      const cancels = scene !== 'answer';
      let s: GameState = { ...game(cancels ? { ...PLAY, hand: [...(scene === 'choosing' ? ['cancel'] : []), 'cancel', 'cancel', ...HAND] } : PLAY, THEIRS), currentTurn: them, priorityPlayer: them };
      // Whoever casts a card keeps priority: they pass before the other one answers.
      const play = (by: string, defId: string, target: string) => {
        if (s.priorityPlayer !== by) s = moved(s, s.priorityPlayer, { t: 'passPriority' });
        s = moved(s, by, { t: 'playCard', cardId: getPlayerState(s, by).hand.find((c) => c.defId === defId)!.id, target });
      };
      play(them, 'ignite', ids(s, me, ['merfolk'])[0]);
      if (!cancels) {
        play(me, 'ignite', 'opponent');
        return s;
      }
      play(me, 'cancel', s.stack.at(-1)!.id);
      play(them, 'cancel', s.stack.at(-1)!.id);
      s = moved(s, them, { t: 'passPriority' });
      if (scene === 'choosing') play(me, 'cancel', s.stack.at(-1)!.id);
      return s;
    }
    case 'told': case 'early': return { ...game({ ...PLAY, hand: ['cancel', ...HAND] }, { ...THEIRS, hand: ['grow', ...THEIRS.hand!] }), currentTurn: them, priorityPlayer: them };
    case 'waiting': return game({ ...PLAY, ...EVERY_BUTTON }, THEIRS);
    case 'starting': return game({ ...PLAY, ritualZone: ['landscape'] }, THEIRS);
    case 'both': return game({ ...PLAY, ritualZone: ['wasp', 'wasp'] }, THEIRS);
    case 'studying': {
      const s: GameState = { ...game({ ...PLAY, yard: ['ignite', 'spike', 'cancel', 'grow', 'pondus', 'landscape', 'landscape'] }, THEIRS), currentTurn: them, priorityPlayer: them };
      const ignite = getPlayerState(s, them).hand.find((c) => c.defId === 'ignite')!;
      return moved(moved(s, them, { t: 'playCard', cardId: ignite.id, target: ids(s, me, ['merfolk'])[0] }), them, { t: 'passPriority' });
    }
    case 'over': return { ...game(PLAY, THEIRS), winner: me, endReason: 'concede' };
    case 'wasp': return game({ ...PLAY, hand: ['wasp', ...HAND] }, THEIRS);
    case 'bare': return game({ hand: [...HAND, 'spike', 'insect'], noAncient: true }, { hand: many('landscape', 7), noAncient: true });
    default: throw new Error(`board harness: no scene ${scene}`);
  }
}

/** The Chats tab of an online match (ui/ChatDock.ts), or its button in the bar of a small board: only their places, with no chats behind them. */
function chats(): SideTab {
  const button = (id: string, className: string, ...inside: Node[]) => {
    const made = Object.assign(document.createElement('button'), { id, className, type: 'button' });
    made.append(...inside);
    return made;
  };
  const words = Object.assign(document.createElement('span'), { className: 'rules-handle-words', textContent: 'Chats' });
  return {
    handle: button('btn-chats-tab', 'rules-handle chats-handle', iconEl('chat'), words),
    panel: Object.assign(document.createElement('aside'), { id: 'chats-panel', className: 'rules-panel side-panel chats-panel pixel-box', hidden: true }),
    barButton: button('btn-chats', 'btn-settings chats-button', iconEl('chat', { label: 'Chats' })),
    isOpen: false, toggle: () => {}, close: () => {}, attached: () => {}, dispose: () => {},
  };
}

/** The match's id, for its chat. */
const MID = '-NboardHarness000001';
const MAIL = 'ann@example.com';

/** A database on this page, with the settings, who the player is, and what the two have said. */
const database = (() => {
  type Tree = { [key: string]: Tree | unknown };
  const tree: Tree = { config: { ...CONFIG, limits: { ...CONFIG.limits, mchatOpenMs: 21_600_000, mchatMs: 1_000, mchatDay: 500 } } };
  const heard = new Set<{ readonly path: string; readonly hear: (snap: ReturnType<typeof snapshot>) => void }>();
  /** Null for a query too, which is no path here: nothing that asks for one is in these pictures. */
  const read = (path: unknown): unknown => (typeof path === 'string' ? path.split('/').reduce<unknown>((node, key) => (node as Tree | null)?.[key] ?? null, tree) : null);
  const write = (updates: Record<string, unknown>): void => {
    for (const [path, value] of Object.entries(updates)) {
      const keys = path.split('/');
      const last = keys.pop()!;
      keys.reduce<Tree>((node, key) => (node[key] ??= {}) as Tree, tree)[last] = value;
    }
    for (const { path, hear } of heard) if (Object.keys(updates).some((at) => at.startsWith(path))) hear(snapshot(read(path)));
  };
  const as = params.get('as') ?? 'guest';
  if (as !== 'guest') write({ [profilePath(me)]: { n: 'Ann' }, [inboxPath(emailKey(MAIL))]: me });
  if (as === 'premium') write({ [premiumPath(me)]: { until: SANCTION_FOREVER, by: me, why: 'harness', at: 1, log: 'x' } });
  return {
    write, read,
    user: as === 'guest' ? null : {
      uid: me, isAnonymous: false, email: MAIL, emailVerified: true, getIdToken: async () => '', reload: async () => {},
      getIdTokenResult: async () => ({ claims: { email_verified: true }, signInProvider: 'password' }),
    },
    sdk: {
      ref: (_db: unknown, path?: string) => path ?? '',
      get: async (path: string) => snapshot(read(path)),
      onValue: (path: string, hear: (snap: ReturnType<typeof snapshot>) => void) => {
        const listener = { path, hear };
        heard.add(listener);
        queueMicrotask(() => { if (heard.has(listener)) hear(snapshot(read(path))); });
        return () => heard.delete(listener);
      },
      update: async (_root: string, updates: Record<string, unknown>) => {
        await new Promise((done) => setTimeout(done, 60)); // the way to a server and back
        write(updates);
      },
      serverTimestamp: () => Date.now(),
      onIdTokenChanged: (_auth: unknown, hear: (user: unknown) => void) => (queueMicrotask(() => hear(database.user)), () => {}),
    },
  };
})();

/** One of the two players says something in the match's chat. */
function says(who: 'me' | 'them', text: string): void {
  const s = ((database.read(mchatHeadPath(MID)) as { s?: number } | null)?.s ?? 0) + 1;
  const by = who === 'me' ? me : them;
  database.write({ [mchatHeadPath(MID)]: { s, by, at: Date.now() }, [mchatMessagePath(MID, s)]: { s, by, t: text, at: Date.now() } });
}

/** `board` as OnlineMatchScreen puts it on the page, with the match's items around it. */
function around(board: GameScreen): HTMLElement {
  const sdk = new Proxy(database.sdk as Record<string, unknown>, { get: (fns, name: string) => fns[name] ?? (() => () => {}) });
  const ranked = params.get('around') === 'ranked';
  const soon = Date.now() + 45_000;
  const session = {
    mid: MID, phase: scene === 'over' ? 'ended' : 'playing', viewerUid: me, opponent: { uid: them, name }, limits: onlineLimits(), isConnected: true,
    meta: () => ({ a: me, b: them, mode: ranked ? 'ranked' : 'casual', v: PROTOCOL_VERSION, at: Date.now(), ra: 1250, rb: 1180, ga: 14, gb: 30, sa: 13, sb: 19, pl: false }) as unknown as MatchMeta,
    state: () => ctl.state, seq: () => 0, head: () => null, result: () => null, serverNow: () => Date.now(), onChange: () => () => {}, submit: () => new Promise(() => {}), opponentPresence: () => null,
  } as unknown as OnlineMatchSession;
  const resilience = {
    view: () => ({ abandon: { opponentOff: notices, claimAt: notices ? soon : null, willClaim: notices } }),
    subscribe: () => () => {},
  } as unknown as Resilience;
  const store = memoryStore();
  if (!notices) store.setItem(AUTO_PASS_STORAGE_KEY, '{"on":true,"explained":true}');
  const items: MatchChromeItem[] = [opponentStatus,
    { ...timeNoticeItem, mount: (ctx) => mountTimeNotice({ session: Object.assign(Object.create(ctx.session) as typeof ctx.session, { phase: 'playing' }) }) }, { ...autoPassChip, mount: (ctx) => mountAutoPass(ctx.session, store) }, matchChat, matchChatOver, stakesLine];
  const chrome = new MatchChrome(items, {
    client: { db: {}, auth: { currentUser: database.user }, sdk: { database: sdk, auth: sdk } } as unknown as FirebaseClient, uid: me, name: me, serverNow: () => Date.now(), navigate: () => {},
    presence: { uid: me, name: me, isConnected: () => true, getStatus: () => 'match', setStatus: async () => {}, onConnectionChange: () => () => {}, stop: async () => {} } as never,
    session, controller: {} as OnlineMatchController, board, resilience: () => resilience,
  });
  const page = document.createElement('div');
  page.id = 'online-match';
  page.style.display = 'contents';
  page.append(board.getElement(), ...chrome.mount());
  return page;
}

/** Where the player's clocks stand (test/lib/timed.ts). */
const CLOCKS: Record<string, Stand> = {
  calm: { turn: 48, game: 702, extra: 2 },
  rope: { turn: 21, game: 640, extra: 1 },
  extra: { turn: -4, game: 560, extra: 2 },
  up: { turn: 0, game: 480 },
  idle: { turn: 19, game: 655, idle: 140 },
  low: { turn: 44, game: 250, extra: 4 },
  last: { turn: 41, game: 12 },
  theirs: { turn: 17, game: 290, extra: 3 },
};

/** `s` with the clocks of an online game: those of the player who is asked as `time` says, whose turn clock runs from now on. */
function withTime(s: GameState, time: string): GameState {
  const limits = onlineLimits();
  const asked = getPending(s)?.actors[0];
  const other: Stand = { turn: 36, game: 583, extra: 1 };
  return timed(s, Date.now() - limits.clockDelayMs, { [me]: asked === me ? CLOCKS[time] : other, [them]: asked === them ? CLOCKS[time] : other }, limits);
}

const notices = params.has('notices');
const time = params.get('time') ?? (notices ? 'idle' : null);
const place = time === 'theirs' ? { ...state(), currentTurn: them, priorityPlayer: them } : state();
const position = time ? withTime(place, time) : place;
const start = { ...position, log: [...position.log, ...Array.from({ length: Number(params.get('log') ?? 0) }, (_, i) => `${i + 1}: ${me} put a Landscape into the Ritual Zone, and then another one.`)] };
// Against Willow the game would pass for the player who has nothing to do: here every window stays until it is pressed.
if (local) localStorage.setItem(AUTO_PASS_STORAGE_KEY, '{"on":false,"explained":true}');
const ctl = local ? new LocalController(start, HUMAN, { now: () => Date.now() }) : new FakeOnlineController(start, me);
const screen = new GameScreen(() => {}, { controller: ctl, ...(local ? {} : { opponentName: name }), ...(params.has('around') ? { side: chats() } : {}) });
document.getElementById('app')!.replaceChildren(params.has('around') ? around(screen) : screen.getElement());
// The screen drew itself before it was in the page: draw it again, as the next move would.
(screen as unknown as { render(): void }).render();
if (scene === 'block') {
  // The second blocker is selected, its attacker not clicked yet.
  screen.getElement().querySelector<HTMLElement>('#my-being-zone .card[data-def="pondus"]')!.click();
}
if ((scene === 'told' || scene === 'early') && ctl instanceof FakeOnlineController) {
  const grow = getPlayerState(ctl.state, them).hand.find((c) => c.defId === 'grow')!;
  if (scene === 'told') ctl.arrive(them, { t: 'useAncient' });
  ctl.arrive(them, { t: 'playCard', cardId: grow.id });
  if (scene === 'told') ctl.arrive(them, { t: 'passPriority' });
}
if (scene === 'choosing' || scene === 'early') screen.getElement().querySelector<HTMLElement>('#hand-cards .card[data-def="cancel"]')!.click();
(window as unknown as { __board: unknown }).__board = {
  ready: true, state: () => ctl.state, moves: () => (ctl instanceof FakeOnlineController ? ctl.acts.map((move) => move.t) : []), screen, says,
  put: (change: Partial<GameState>) => {
    if (ctl instanceof FakeOnlineController) ctl.snapshot({ ...ctl.state, ...change });
  },
  nudge: () => {
    if (ctl instanceof FakeOnlineController) ctl.snapshot({ ...withPlayer(ctl.state, them, (p) => ({ ...p, willPower: p.willPower - 1 })), log: [...ctl.state.log, `${them} took 1 damage.`] });
  },
};
