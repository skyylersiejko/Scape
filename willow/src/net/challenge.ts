// Challenges to friends (docs/multiplayer/CONTRACT.md §4.20 and §6.13). One for the whole page, like
// the matchmaker: a challenge goes on while the player walks through the game.
//
// A challenge is one row, chal/{me}: writing it is the challenger's yes. The friend's yes is one update
// that makes the match, and the rules take it only while the row is there, so nobody comes into a match
// that they have not said yes to. The rules also keep it apart from the two queues.
//
// - Mine: the row goes out through limitedAct() (rate.ts). Then this page follows its own row, which
//   holds the friend's answer, and the friend's presence. Whatever ends the wait, the row is taken away
//   first, and only then does this page look for a match: a yes that the server took before the delete
//   counts, and only the server knows which of the two came first.
// - Theirs: one query for the rows that name this player, while the player has a username and
//   challenges are switched on. A yes leaves the queue before it goes out, and takes back a challenge
//   of the player's own in the same update.
// - Two friends who challenge each other have both said yes: the match starts without another press.
//
// The SDK shows this page its own writes before the server has answered (see matchmaking.ts), and a
// refused yes would look like a match for a moment. So nothing here goes by active/{me} or by a match
// while an update of its own is under way.
//
// A challenge ends with the connection: the server removes the row, and the SDK does the same to its
// own copy at once. The friend's yes may have been faster, so the page looks for the match as soon as
// the connection is back.

import type { Uid } from '../game/actions/types';
import type { OnlineContext } from '../main';
import { accountOf } from './account';
import { isPermissionDenied } from './answers';
import { configOf, limitsOf } from './config';
import {
  CHALLENGES_QUERY_MAX,
  CHALLENGE_NO,
  CHALLENGE_ROOT,
  LIMITS,
  MATCHES_ROOT,
  PRESENCE_GAP_MS,
  PROTOCOL_VERSION,
  acceptChallengeUpdate,
  activePath,
  challengePath,
  challengeUpdate,
  declineChallengeUpdate,
  isMatchId,
  isUid,
  metaPath,
  otherPlayer,
  presencePath,
  type Limits,
  type MatchId,
} from './contract';
import { retainOnline as retainPageConnection, type FirebaseClient } from './firebase';
import type { Activity } from './friends';
import { Listeners } from './listeners';
import type { Matchmaker } from './matchmaking';
import { metaOf } from './matchRows';
import type { PresenceHandle } from './presence';
import { limitedAct, ratesOf } from './rate';
import { childrenOf, field, numberAt, textAt } from './rows';
import { FEATURE_LIMITS } from './social-contract';
import { inTime } from './waiting';

// ── What there is to show ─────────────────────────────────────────────────────

export interface ChallengePlayer {
  readonly uid: Uid;
  readonly name: string | null;
}

/** Why a challenge came to nothing. */
export type ChallengeEnd =
  | 'declined'
  /** Nobody answered in time, or the yes came too late. */
  | 'expired'
  /** By whoever sent it. */
  | 'takenBack'
  /** The other one has a match or is searching for one. */
  | 'busy'
  /** The other one is not online any more. */
  | 'gone'
  | 'failed';

export type ChallengeState =
  | { readonly phase: 'idle' }
  | { readonly phase: 'sending'; readonly to: ChallengePlayer }
  /** Mine is out; the friend can accept until then (server time, ms). */
  | { readonly phase: 'waiting'; readonly to: ChallengePlayer; readonly until: number }
  | { readonly phase: 'accepting'; readonly from: ChallengePlayer }
  /**
   * Both have said yes: the page opens the match, then calls reset(). It can also come after 'ended',
   * when the connection was gone and the yes had been faster.
   */
  | { readonly phase: 'starting'; readonly with: ChallengePlayer; readonly mid: MatchId }
  /** `text` is there when the player can be told more than `why`: no connection, today's are used up, too soon. */
  | { readonly phase: 'ended'; readonly with: ChallengePlayer; readonly why: ChallengeEnd; readonly mine: boolean; readonly text?: string };

export interface IncomingChallenge {
  readonly from: ChallengePlayer;
  readonly at: number;
  readonly until: number;
}

export interface Challenges {
  state(): ChallengeState;
  /** What this player can accept now, the newest first. Empty without a connection. */
  incoming(): readonly IncomingChallenge[];
  /** Challenges a friend; accepts instead when they have asked already. No-op while another one is under way. */
  challenge(friend: ChallengePlayer): Promise<void>;
  /** Takes the own challenge back. A yes that was faster still counts. */
  takeBack(): Promise<void>;
  /** Ends a search and an own challenge, and starts the match. */
  accept(from: Uid): Promise<void>;
  decline(from: Uid): Promise<void>;
  /** The two are no friends any more: a challenge from this player gets a no, and one to them is taken back. */
  partWith(player: Uid): void;
  /** After 'ended' has been read, or the match has been opened. */
  reset(): void;
  /** Challenges are switched on. */
  isOpen(): boolean;
  /** From when this friend may be challenged again (server time), as far as this page knows; 0: at once. */
  readyAt(friend: Uid): number;
  /** Calls `listener` after every change. Returns the function that stops it. */
  subscribe(listener: () => void): () => void;
  /** Stops listeners and gives the connection back (page teardown). Leaves the own row to its onDisconnect. */
  dispose(): void;
}

// ── Whether a friend can be challenged now ────────────────────────────────────

/** Why a friend can't be challenged now: what the button says. */
export type Obstacle =
  /** Switched off in /config. */
  | 'closed'
  | 'notAFriend'
  | 'youPlay'
  | 'youSearch'
  /** A challenge of this player's, or a yes, is under way. */
  | 'youWait'
  /** This friend was challenged a moment ago (Challenges.readyAt). */
  | 'tooSoon'
  | 'offline'
  | 'inMatch'
  | 'searching';

export interface ObstacleFacts {
  readonly state: ChallengeState;
  /** Challenges.isOpen() */
  readonly open: boolean;
  /** friends.ts relation() is 'friend'. */
  readonly friend: boolean;
  /** What the friend's presence says (friends.ts); null while it isn't known. */
  readonly activity: Activity | null;
  /** This player has a match that is still running. */
  readonly playing: boolean;
  /** This player is searching for one. */
  readonly searching: boolean;
  /** Challenges.readyAt(friend) */
  readonly readyAt: number;
  /** serverNow() */
  readonly now: number;
}

/** What stands in the way, or null: go ahead. The rules check all of it again. */
export function obstacleOf(facts: ObstacleFacts): Obstacle | null {
  if (!facts.open) return 'closed';
  if (!facts.friend) return 'notAFriend';
  if (facts.playing) return 'youPlay';
  if (facts.searching) return 'youSearch';
  if (isUnderWay(facts.state)) return 'youWait';
  if (facts.activity === null || facts.activity === 'offline') return 'offline';
  if (facts.activity === 'match') return 'inMatch';
  if (facts.activity === 'searching') return 'searching'; // also while they play Willow meanwhile; else a game against her gives way
  return facts.now < facts.readyAt ? 'tooSoon' : null;
}

/**
 * The player is at Willow, where friends can challenge them (parts/online.ts): their presence says so, unless they search
 * meanwhile. Call the returned function when they leave her.
 */
export function atWillow({ presence, mm }: { readonly presence: Pick<PresenceHandle, 'getStatus' | 'setStatus'>; readonly mm: Pick<Matchmaker, 'subscribe'> }): () => void {
  const tell = () => {
    if (presence.getStatus() === 'lobby') void presence.setStatus('willow');
  };
  tell();
  const off = mm.subscribe(tell); // a search that ends there leaves 'lobby' behind
  return () => {
    off();
    if (presence.getStatus() === 'willow') void presence.setStatus('lobby');
  };
}

/** From the press until the match or the end: one at a time. */
export function isUnderWay(state: ChallengeState): boolean {
  return state.phase !== 'idle' && state.phase !== 'ended';
}

// ── The module ────────────────────────────────────────────────────────────────

/** What is needed of the page's matchmaker: whoever says yes leaves the queue first. */
export interface OwnSearch {
  searching(): boolean;
  /** Resolves once the server has taken the entry out of the queue. */
  cancel(): Promise<void>;
}

export interface ChallengeOptions {
  /** Defaults to LIMITS; tests pass TEST_LIMITS. */
  readonly limits?: Pick<Limits, 'challengeMs' | 'noShowMs'>;
  readonly search?: OwnSearch;
  /** The connection hold while a challenge is under way: the page may be anywhere meanwhile. Defaults to firebase.ts retainOnline. */
  readonly retainOnline?: () => () => void;
  /** Unexpected errors, with what was being done; console.warn when omitted. A refusal is none. */
  readonly onError?: (error: unknown, what: string) => void;
}

/** The own row is taken away this long after its time is up: a yes in the last moment is still on its way. */
const EDGE_MS = 1_000;
/** A friend who is offline or in a match may be back this soon: a connection blinks, and a match that is over stays in the presence row for a gap. */
const AWAY_MS = PRESENCE_GAP_MS + 3_000;
/** When both have challenged each other, the greater uid waits this long for the other one's yes. */
const CROSSING_MS = 1_500;
/** The end of a challenge waits no longer than this for each answer: the lobby finds a running match by itself. */
const LOOK_MS = 5_000;
/** The friend's page takes a row away that is older than this many times its life: whoever wrote it never will. */
const LEFTOVER = 3;

const OFFLINE = 'No connection. Try again when it is back';
const IDLE: ChallengeState = Object.freeze({ phase: 'idle' });

/** One challenge of this player's or one yes, from the press to its end. */
interface Turn {
  /** This player's own challenge, not their yes to one. */
  readonly mine: boolean;
  /** Who was being waited for when this one began: their yes may be under way. */
  readonly before: ChallengePlayer | null;
  /** Aborted: nothing of it goes out any more. */
  readonly stop: AbortController;
  /** Ends what listens and waits for it. */
  readonly offs: Array<() => void>;
  /** The challenge on its way out. */
  sent: Promise<void> | null;
  /** The end of it, once it has begun: the row is being taken away. */
  leaving: Promise<void> | null;
}

const running = new WeakMap<FirebaseClient, Challenges>();

/** The page's one, for the panels; null before createChallenges and after dispose(). */
export function ownChallenges(client: FirebaseClient): Challenges | null {
  return running.get(client) ?? null;
}

export function createChallenges(ctx: Pick<OnlineContext, 'client' | 'uid' | 'presence' | 'serverNow'>, options: ChallengeOptions = {}): Challenges {
  const { client, uid: me, presence, serverNow } = ctx;
  const { challengeMs, noShowMs } = options.limits ?? LIMITS;
  const { search } = options;
  const retain = options.retainOnline ?? retainPageConnection;
  const report = options.onError ?? ((error: unknown, what: string) => console.warn(`[scape] challenges (${what}):`, error));
  const db = client.sdk.database;
  const at = (path: string) => db.ref(client.db, path);
  const account = accountOf(ctx);
  const config = configOf(client);
  const listeners = new Listeners('the challenges');

  let state: ChallengeState = IDLE;
  let turn: Turn | null = null;
  let release: (() => void) | null = null;
  /** Looks for a match that wait for the connection (lookAgain). */
  let looks = 0;
  /** Connections of this page so far, and the one that the server removes the own row with. */
  let connections = 0;
  let armedOn = 0;
  /** The challenges to this player, also those whose time is up. */
  let rows: readonly IncomingChallenge[] = [];
  let offRows: (() => void) | null = null;
  const cleared = new Set<Uid>();
  let lookTimer: ReturnType<typeof setTimeout> | undefined;
  let crossingTimer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;

  function show(next: ChallengeState): void {
    state = next;
    hold();
    listeners.tell();
  }

  /** Keeps the connection while something is under way. */
  function hold(): void {
    if (!disposed && (isUnderWay(state) || looks > 0)) release ??= retain();
    else {
      release?.();
      release = null;
    }
  }

  const isOpen = (): boolean => config.value.flags.challenge && limitsOf(config.value, ...FEATURE_LIMITS.chal) !== null;

  function readyAt(friend: Uid): number {
    const last = ratesOf(ctx).rows?.chal;
    return last?.x === friend ? last.at + (config.value.limits.chalAgainMs ?? 0) : 0;
  }

  // ── Turns ──

  /** Starts a new one in place of the one before it, whose row goes with this one's update. */
  function begin(next: ChallengeState): Turn {
    const before = state.phase === 'sending' || state.phase === 'waiting' ? state.to : null;
    turn?.stop.abort();
    if (turn) hush(turn);
    turn = { mine: next.phase === 'sending', before, stop: new AbortController(), offs: [], sent: null, leaving: null };
    show(next);
    return turn;
  }

  function hush(mine: Turn): void {
    for (const off of mine.offs.splice(0)) off();
    clearTimeout(crossingTimer);
  }

  function finish(mine: Turn, last: ChallengeState): void {
    if (turn !== mine) return;
    hush(mine);
    turn = null;
    show(last);
  }
  const end = (mine: Turn, player: ChallengePlayer, why: ChallengeEnd, text?: string): void =>
    finish(mine, { phase: 'ended', with: player, why, mine: mine.mine, ...(text ? { text } : {}) });

  /** Takes the own row away. Harmless where none is. */
  const clear = (): Promise<void> => db.remove(at(challengePath(me))).catch((error: unknown) => report(error, 'clear'));

  // ── What the server knows ──

  async function read(path: string): Promise<unknown> {
    try {
      return (await inTime(db.get(at(path)), LOOK_MS))?.val();
    } catch (error) {
      report(error, 'read');
      return undefined;
    }
  }

  /** The running match, when it is one with one of these players; undefined when nobody can say now. */
  async function matchWith(...players: Array<ChallengePlayer | null>): Promise<{ readonly with: ChallengePlayer; readonly mid: MatchId } | null | undefined> {
    const mid = presence.isConnected() ? await read(activePath(me)) : undefined;
    if (mid === undefined) return undefined;
    if (!isMatchId(mid)) return null;
    const row = await read(metaPath(mid));
    if (row === undefined) return undefined;
    const meta = metaOf(row);
    const player = meta && players.find((one) => one?.uid === otherPlayer(meta, me));
    return player ? { with: player, mid } : null;
  }

  /** What the presence of the other one explains. */
  async function awayOf(player: Uid): Promise<'gone' | 'busy' | null> {
    const row = await read(presencePath(player));
    if (row === undefined) return null;
    if (field(row, 'on') !== true) return 'gone';
    return ['queue', 'match'].includes(textAt(row, 'st') ?? '') ? 'busy' : null;
  }

  // ── Mine ──

  async function challenge(to: ChallengePlayer): Promise<void> {
    if (disposed || isUnderWay(state)) return;
    if (openRows().some((row) => row.from.uid === to.uid)) return accept(to.uid); // they have asked already: this is the yes
    const mine = begin({ phase: 'sending', to });
    mine.sent = send(mine, to);
    await mine.sent;
  }

  async function send(mine: Turn, to: ChallengePlayer): Promise<void> {
    const result = await limitedAct(ctx, {
      kind: 'chal',
      signal: mine.stop.signal,
      gate: () => inTheWay(to),
      build: ({ rates, day }, ts) => {
        // The server takes things in the order in which they are sent: the row never stands there
        // without what removes it.
        arm();
        return challengeUpdate({ from: me, n: account.state.username ?? '', to: to.uid, day, rate: rates?.chal ?? null }, ts);
      },
    });
    if (turn !== mine) return; // a yes has taken over, and its update takes the row away
    if (result.ok) {
      if (mine.stop.signal.aborted) await leave(mine, to, 'takenBack');
      else follow(mine, to);
    } else if (result.why === 'cancelled') {
      end(mine, to, 'takenBack');
    } else {
      const why = result.why === 'refused' ? await awayOf(to.uid) : null;
      // What rate.ts says of those two is about a message.
      end(mine, to, why ?? 'failed', result.why === 'refused' || result.why === 'error' ? undefined : result.text);
    }
  }

  /** What this page knows to stand in the way, in the player's words. */
  function inTheWay(to: ChallengePlayer): string | null {
    if (!isOpen()) return 'Challenges are unavailable right now';
    if (search?.searching()) return "You're searching for a match";
    const left = readyAt(to.uid) - serverNow();
    return left > 0 ? `You can challenge ${to.name ?? 'this player'} again in ${Math.ceil(left / 1000)} s` : null;
  }

  /** The server removes the row when this connection ends. */
  function arm(): void {
    armedOn = connections;
    db.onDisconnect(at(challengePath(me))).remove().catch((error: unknown) => report(error, 'onDisconnect'));
  }

  /** The row is there: waits for the answer, for the end of its time, and for the friend to go. */
  function follow(mine: Turn, to: ChallengePlayer): void {
    if (armedOn !== connections) arm(); // it went out on a new connection
    const listen = (path: string, hear: (value: unknown) => void) => {
      mine.offs.push(db.onValue(at(path), (snap) => hear(snap.val()), (error) => report(error, path.split('/', 1)[0])));
    };
    const later = (ms: number, act: () => void) => {
      const timer = setTimeout(act, Math.max(0, ms));
      const stop = () => clearTimeout(timer);
      mine.offs.push(stop);
      return stop;
    };

    listen(challengePath(me), (row) => {
      const [answer, sentAt] = [textAt(row, 'r'), numberAt(row, 'at')];
      if (isMatchId(answer)) {
        void clear();
        finish(mine, { phase: 'starting', with: to, mid: answer });
      } else if (answer === CHALLENGE_NO) {
        void clear();
        end(mine, to, 'declined');
      } else if (sentAt === null) {
        // Not taken away here: it went with the connection, or the player searches now, here or on
        // another device.
        void leave(mine, to, search?.searching() ? 'takenBack' : 'failed', presence.isConnected() ? undefined : OFFLINE);
      } else if (state.phase === 'sending') {
        const until = Math.min(sentAt, serverNow()) + challengeMs; // the page's clock can be a little behind the servers'
        later(until + EDGE_MS - serverNow(), () => void leave(mine, to, 'expired'));
        show({ phase: 'waiting', to, until });
        cross();
      }
    });

    let stopAway: (() => void) | null = null;
    listen(presencePath(to.uid), (row) => {
      stopAway?.();
      const away = field(row, 'on') !== true ? 'gone' : textAt(row, 'st') === 'match' ? 'busy' : null;
      stopAway = away && later(AWAY_MS, () => void leave(mine, to, away));
    });
  }

  /**
   * Takes the row away, then says why. A yes that the server took before that has made a match, which
   * counts, so the look for one comes after the delete has been answered. Without a connection the
   * player hears why at once, and the look comes later.
   */
  function leave(mine: Turn, to: ChallengePlayer, why: ChallengeEnd, text?: string): Promise<void> {
    mine.leaving ??= (async () => {
      hush(mine);
      const gone = clear();
      if (presence.isConnected()) await inTime(gone, LOOK_MS);
      const made = await matchWith(to);
      if (made) return finish(mine, { phase: 'starting', ...made });
      if (made === undefined) void lookAgain(to, gone);
      end(mine, to, why, text);
    })();
    return mine.leaving;
  }

  /**
   * The SDK sends the delete when the connection is back, so its answer says when to look. A match
   * that nobody has joined by the end of noShowMs is void: there is nothing to open any more.
   */
  async function lookAgain(to: ChallengePlayer, gone: Promise<void>): Promise<void> {
    looks += 1;
    await inTime(gone, noShowMs);
    const made = disposed ? null : await matchWith(to);
    looks -= 1;
    if (made && !disposed && !isUnderWay(state)) show({ phase: 'starting', ...made });
    else hold();
  }

  async function takeBack(): Promise<void> {
    const mine = turn;
    if (!mine) return;
    if (state.phase === 'waiting') return leave(mine, state.to, 'takenBack');
    if (state.phase !== 'sending') return;
    mine.stop.abort(); // send() does the rest: what is under way can't be stopped, but taken away right after
    await mine.sent;
  }

  // ── Theirs ──

  /** The challenges that can still be accepted. Without a connection nobody can accept any. */
  const openRows = (): readonly IncomingChallenge[] => (presence.isConnected() ? rows.filter((row) => serverNow() < row.until) : []);

  /** Without whoever is being waited for or answered: there is nothing more to ask about them. */
  function incoming(): readonly IncomingChallenge[] {
    const other = 'to' in state ? state.to : 'from' in state ? state.from : null;
    return openRows().filter((row) => row.from.uid !== other?.uid);
  }

  /** Listens while this player can be challenged at all: only accounts have friends. */
  function sync(): void {
    const wanted = !disposed && account.state.username !== null && isOpen();
    if (wanted === (offRows !== null)) return;
    if (!wanted) {
      offRows?.();
      offRows = null;
      hear([]);
      return;
    }
    const mine = db.query(at(CHALLENGE_ROOT), db.orderByChild('to'), db.equalTo(me), db.limitToFirst(CHALLENGES_QUERY_MAX));
    offRows = db.onValue(mine, (snap) => hear(childrenOf(snap)), (error) => {
      report(error, 'incoming');
      offRows = null; // the next change of the account or of /config tries again
      hear([]);
    });
  }

  function hear(children: ReadonlyArray<readonly [string, unknown]>): void {
    rows = children.flatMap(([from, row]): IncomingChallenge[] => {
      const [name, sentAt] = [textAt(row, 'n'), numberAt(row, 'at')];
      if (!isUid(from) || name === null || sentAt === null) return [];
      if (serverNow() - sentAt > LEFTOVER * challengeMs) clearLeftover(from);
      // Answered, or from a page of another version, which can't play with this one.
      if (textAt(row, 'r') !== null || field(row, 'v') !== PROTOCOL_VERSION) return [];
      return [{ from: { uid: from, name }, at: sentAt, until: sentAt + challengeMs }];
    }).sort((x, y) => y.at - x.at);
    look();
    cross();
    listeners.tell();
  }

  function clearLeftover(from: Uid): void {
    if (cleared.has(from)) return;
    cleared.add(from);
    db.remove(at(challengePath(from))).catch((error: unknown) => report(error, 'leftover'));
  }

  /** Tells when the next challenge has run out: nothing else says so. */
  function look(): void {
    clearTimeout(lookTimer);
    const ends = rows.map((row) => row.until - serverNow()).filter((left) => left > 0);
    if (ends.length === 0) return;
    lookTimer = setTimeout(() => {
      look();
      listeners.tell();
    }, Math.min(...ends));
  }

  /** Each has challenged the other. One of them accepts first, or both would, and one of the two updates would fail. */
  function cross(): void {
    clearTimeout(crossingTimer);
    if (state.phase !== 'waiting') return;
    const { uid } = state.to;
    if (openRows().some((row) => row.from.uid === uid)) crossingTimer = setTimeout(() => void accept(uid), me < uid ? 0 : CROSSING_MS);
  }

  async function accept(from: Uid): Promise<void> {
    const asked = openRows().find((row) => row.from.uid === from);
    if (disposed || !asked || state.phase === 'accepting' || state.phase === 'starting') return;
    const mine = begin({ phase: 'accepting', from: asked.from });
    if (search?.searching()) await search.cancel(); // the update leaves the queue too, but the matchmaker must know
    if (turn !== mine) return;
    if (!presence.isConnected()) return end(mine, asked.from, 'failed', OFFLINE);
    const mid = db.push(at(MATCHES_ROOT)).key as MatchId;
    try {
      // No end to the wait: once it has been sent it can't be taken back, and the SDK sends it again.
      await db.update(db.ref(client.db), acceptChallengeUpdate(mid, me, from, db.serverTimestamp()));
      return finish(mine, { phase: 'starting', with: asked.from, mid });
    } catch (error) {
      if (!isPermissionDenied(error)) report(error, 'accept');
    }
    // There can be a match all the same: the answer to the first try was lost with the connection, or
    // the other one was faster, or whoever was being waited for has just said yes.
    const made = await matchWith(asked.from, mine.before);
    const why = made ? null : await whyNot(asked);
    if (turn !== mine) return;
    if (mine.before) void clear(); // the refused update would have taken it back
    if (made) finish(mine, { phase: 'starting', ...made });
    else end(mine, asked.from, why ?? 'failed');
  }

  /** Why the server refused a yes to `asked`. */
  async function whyNot(asked: IncomingChallenge): Promise<ChallengeEnd | null> {
    if (serverNow() >= asked.until) return 'expired';
    const away = await awayOf(asked.from.uid);
    return away ?? (rows.some((row) => row.from.uid === asked.from.uid && row.at === asked.at) ? null : 'takenBack');
  }

  async function decline(from: Uid): Promise<void> {
    if (!openRows().some((row) => row.from.uid === from)) return;
    try {
      // The SDK shows the answer at once, so the row leaves incoming() with the press.
      await db.update(db.ref(client.db), declineChallengeUpdate(from));
    } catch (error) {
      if (!isPermissionDenied(error)) report(error, 'decline'); // taken back meanwhile
    }
  }

  // ── The life of the page ──

  const offs = [
    account.subscribe(sync),
    config.subscribe(sync),
    presence.onConnectionChange((connected) => {
      if (connected) connections += 1;
      if (rows.length > 0) listeners.tell();
    }),
  ];
  sync();

  const challenges: Challenges = {
    state: () => state,
    incoming,
    challenge,
    takeBack,
    accept,
    decline,
    partWith(player) {
      void decline(player);
      if ('to' in state && state.to.uid === player) void takeBack();
    },
    reset() {
      if (state.phase === 'ended' || state.phase === 'starting') show(IDLE);
    },
    isOpen,
    readyAt,
    subscribe: (listener) => listeners.add(listener),
    dispose() {
      if (disposed) return;
      disposed = true;
      listeners.clear();
      for (const off of offs) off();
      offRows?.();
      offRows = null;
      clearTimeout(lookTimer);
      turn?.stop.abort();
      if (turn) hush(turn);
      turn = null;
      state = IDLE;
      hold();
      if (running.get(client) === challenges) running.delete(client);
    },
  };
  running.set(client, challenges);
  return challenges;
}
