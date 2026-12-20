// Friends (SOCIAL.md §4.6, §4.7, §6.2 and §6.4): the player's friends, the requests it has received
// and sent, the players it has blocked, its switch for requests, and every act on them. One model
// per page, friendsOf(ctx), shared by the lobby's panel, #/friends, the actions at chat messages and
// the friend button of profiles and lists. Its listeners run while somebody holds it.
//
// What the database can't tell is kept on the device: the requests this player has sent (nobody can
// list them) and the names of the players it has blocked (a guest has no profile to read one from).
//
// Every act is one update from a builder of social-contract.ts. Requests and blocks are limited,
// so they go through limitedAct() of rate.ts; the others are written only while there is a
// connection. A refusal never says who blocked whom: "Couldn't send".
//
// FriendStatuses says who is online. It reads the lobby's own list of who is online wherever that
// list can tell, and single presence rows only where it can't: on #/friends, or when the list is
// full. It is for display only, like presence itself.

import type { Uid } from '../game/actions/types';
import type { OnlineContext } from '../main';
import { accountOf, watchMissing, type Missing, type PageAccount } from './account';
import { isPermissionDenied } from './answers';
import { isPlayerName, isUid, isUsername, presencePath, profilePath, usernameKey, usernamePath, type PresenceStatus } from './contract';
import { isPresenceStatus, type OnlineSnapshot } from './presence';
import { limitedAct, timeText } from './rate';
import {
  FREQ_QUERY_MAX,
  REQUEST_MAX_AGE_MS,
  acceptUpdate,
  blockUpdate,
  blocksPath,
  cancelUpdate,
  declineUpdate,
  friendPath,
  friendsPath,
  prefsPath,
  prefsUpdate,
  removeUpdate,
  requestPath,
  requestUpdate,
  requestsPath,
  unblockUpdate,
  type RequestValue,
} from './social-contract';
import { browserStore, memoryStore, type KeyValueStore } from './store';

// ── What there is to show ─────────────────────────────────────────────────────

export interface Friend {
  readonly uid: Uid;
  /** The username; null while it is being read, and when the player has none any more. */
  readonly name: string | null;
  /** Friends since (server time). */
  readonly since: number;
}

/** A request: received (`name` is the sender's username) or sent (`name` as this device knows it). */
export interface FriendRequest {
  readonly uid: Uid;
  readonly name: string;
  readonly at: number;
}

export interface Blocked {
  readonly uid: Uid;
  /** As this device remembers it or the profile says; null when neither knows. */
  readonly name: string | null;
  readonly at: number;
}

/** What this player is to another one. */
export type Relation = 'me' | 'friend' | 'asked-me' | 'sent' | 'blocked' | 'none';

export interface FriendsView {
  /** `failed`: the lists can't be read; retry() tries again. */
  readonly reading: 'loading' | 'open' | 'failed';
  /** By name. */
  readonly friends: readonly Friend[];
  /** Newest first, without those older than REQUEST_MAX_AGE_MS. */
  readonly incoming: readonly FriendRequest[];
  /** The requests this device has sent and that still stand, as far as it knows. Newest first. */
  readonly sent: readonly FriendRequest[];
  /** Newest first. */
  readonly blocked: readonly Blocked[];
  /** Nobody may send this player requests. */
  readonly frOff: boolean;
  /** What this player still needs before it may send or accept requests; null when it may. */
  readonly missing: Missing | null;
}

/** How an act ended. `text` says it to the player; names in it are usernames or guest names. */
export type FriendsResult =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly why: FriendsFailure; readonly text: string };

export type FriendsFailure =
  /** No connection: nothing was written. */
  | 'offline'
  /** What the player still needs (account, username, verified email, …), or a switch is off. */
  | 'gate'
  /** /config has no limits for it. */
  | 'closed'
  /** Today's are used up. */
  | 'day'
  /** It would have to wait too long. */
  | 'busy'
  /** The server said no, and nothing explains it: it may be a block. Never say so. */
  | 'refused'
  /** No such player, or the player itself. */
  | 'nobody'
  /** This player has blocked the other one: unblock first. */
  | 'blocked'
  /** The request is gone. */
  | 'gone'
  | 'error';

// ── The model ─────────────────────────────────────────────────────────────────

export interface PageFriends {
  readonly view: FriendsView;
  /** Calls `listener` after every change of the view. Returns the function that stops it. */
  subscribe(listener: () => void): () => void;
  /**
   * Keeps the lists up to date until the returned function is called. After the last hold they
   * stay for RELEASE_MS, unless every hold that ended in that time was taken with `linger` false.
   */
  hold(linger?: boolean): () => void;
  /** After `failed`: reads the lists again. */
  retry(): void;
  /** Resolves once the lists have been read (or have failed, or after a while without an answer). */
  ready(): Promise<void>;

  relation(uid: Uid): Relation;
  /** The name this page knows for `uid`, or null. */
  nameOf(uid: Uid): string | null;

  /** Sends a request to the player with this username (as typed). */
  requestByName(typed: string): Promise<FriendsResult>;
  /** Sends a request; accepts instead when the other one has asked already. */
  request(player: { readonly uid: Uid; readonly name: string }): Promise<FriendsResult>;
  accept(from: Uid): Promise<FriendsResult>;
  decline(from: Uid): Promise<FriendsResult>;
  /** Takes back a request this player has sent. */
  cancel(to: Uid): Promise<FriendsResult>;
  /** Ends a friendship, for both. */
  remove(friend: Uid): Promise<FriendsResult>;
  /** Blocks a player: also ends the friendship and both requests. Guests may block too. */
  block(player: { readonly uid: Uid; readonly name?: string | null }): Promise<FriendsResult>;
  unblock(uid: Uid): Promise<FriendsResult>;
  /** true: nobody may send this player requests. */
  setFrOff(off: boolean): Promise<FriendsResult>;
  /** Forgets a sent request that is gone (#/friends follows each one). */
  forgetSent(to: Uid): void;
}

export interface FriendsOptions {
  /** localStorage when left out. */
  readonly store?: KeyValueStore | null;
}

const LOADING: Missing = { what: 'loading', text: 'One moment…', route: null };
/** An answer that takes longer counts as none. */
const ANSWER_MS = 15_000;
/** ready() gives up waiting after this long. */
const READY_MS = 10_000;
/** The listeners stay this long after the last hold, so that going from the lobby to #/friends reads nothing twice. */
export const RELEASE_MS = 5_000;
/** The device keeps at most so many sent requests and names. */
const KEPT = 200;

export const STORE_PREFIX = 'scape.friends.v1.';

const pageStore = memoryStore();
const models = new WeakMap<OnlineContext['client'], PageFriends>();

/** The page's one model. */
export function friendsOf(ctx: OnlineContext): PageFriends {
  let model = models.get(ctx.client);
  if (!model) models.set(ctx.client, (model = createFriends(ctx)));
  return model;
}

/** A name that may go into a sentence: usernames and guest names have only letters, digits, - and _. */
function said(name: string | null | undefined, first = false): string {
  if (isPlayerName(name)) return name;
  return first ? 'This player' : 'this player';
}

interface Memory {
  /** Requests sent from here: to → {n, at}. */
  sent: Record<string, { n: string; at: number }>;
  /** Names of players this player has blocked: uid → name. */
  names: Record<string, string>;
}

/** Most code wants friendsOf(). */
export function createFriends(ctx: OnlineContext, options: FriendsOptions = {}): PageFriends {
  const { client, uid: me } = ctx;
  const db = client.sdk.database;
  const store = options.store === undefined ? browserStore() ?? pageStore : options.store;
  const account: PageAccount = accountOf(ctx);
  const listeners = new Set<{ readonly call: () => void }>();

  let holds = 0;
  let releaseTimer: ReturnType<typeof setTimeout> | undefined;
  /** Until then the listeners stay after the last hold: one that lingers has ended not long ago. */
  let lingerUntil = 0;
  let offs: Array<() => void> = [];
  /** The account's listeners are on (they need a username). */
  let accountParts = false;

  // Server data; undefined until it has answered.
  let friends: Record<string, { at: number }> | undefined;
  let incoming: Record<string, RequestValue> | undefined;
  let blocks: Record<string, { at: number }> | undefined;
  let frOff: boolean | undefined;
  let failed = false;
  let gate: Missing | null = LOADING;
  const names = new Map<Uid, string | null>();
  const askedNames = new Set<Uid>();
  const expiredAsked = new Set<Uid>();
  let memory = readMemory();
  let view = build();
  const waiting = new Set<{ readonly test: () => boolean; readonly done: () => void }>();

  // ── Device memory ──

  function storeKey(): string {
    return `${STORE_PREFIX}${me}`;
  }
  function readMemory(): Memory {
    try {
      const raw: unknown = JSON.parse(store?.getItem(storeKey()) ?? '{}');
      const sent: Memory['sent'] = {};
      const kept: Memory['names'] = {};
      const at = (x: unknown, key: string): unknown => (x !== null && typeof x === 'object' ? (x as Record<string, unknown>)[key] : undefined);
      for (const [uid, row] of Object.entries((at(raw, 'sent') ?? {}) as object)) {
        const [n, when] = [at(row, 'n'), at(row, 'at')];
        if (isUid(uid) && typeof n === 'string' && typeof when === 'number') sent[uid] = { n, at: when };
      }
      for (const [uid, n] of Object.entries((at(raw, 'names') ?? {}) as object)) if (isUid(uid) && typeof n === 'string') kept[uid] = n;
      return { sent, names: kept };
    } catch {
      return { sent: {}, names: {} }; // not ours, or storage is blocked
    }
  }
  function saveMemory(): void {
    const newest = <T>(rows: Record<string, T>): Record<string, T> => Object.fromEntries(Object.entries(rows).slice(-KEPT));
    memory = { sent: newest(memory.sent), names: newest(memory.names) };
    try {
      store?.setItem(storeKey(), JSON.stringify(memory));
    } catch {
      // full or blocked: it holds for this page
    }
  }
  function rememberSent(to: Uid, n: string): void {
    delete memory.sent[to];
    memory.sent[to] = { n, at: ctx.serverNow() };
    saveMemory();
  }
  function forgetSent(to: Uid): void {
    if (!(to in memory.sent)) return;
    delete memory.sent[to];
    saveMemory();
    changed();
  }

  // ── The view ──

  function build(): FriendsView {
    const now = ctx.serverNow();
    const fresh = (at: number) => now - at < REQUEST_MAX_AGE_MS;
    const known = (uid: Uid): string | null => names.get(uid) ?? null;
    const friendRows: Friend[] = Object.entries(friends ?? {}).map(([uid, { at }]) => ({ uid, name: known(uid), since: at }));
    friendRows.sort((x, y) => byName(x.name, y.name) || (x.uid < y.uid ? -1 : 1));
    const isFriend = (uid: Uid) => friends !== undefined && uid in friends;
    return {
      reading: failed ? 'failed' : isRead() ? 'open' : 'loading',
      friends: friendRows,
      incoming: Object.entries(incoming ?? {})
        .filter(([uid, row]) => fresh(row.at) && !isFriend(uid) && !(blocks && uid in blocks))
        .map(([uid, row]) => ({ uid, name: row.n, at: row.at }))
        .sort((x, y) => y.at - x.at),
      sent: Object.entries(memory.sent)
        .filter(([uid, row]) => fresh(row.at) && !isFriend(uid))
        .map(([uid, row]) => ({ uid, name: row.n, at: row.at }))
        .sort((x, y) => y.at - x.at),
      blocked: Object.entries(blocks ?? {})
        .map(([uid, { at }]) => ({ uid, name: memory.names[uid] ?? known(uid), at }))
        .sort((x, y) => y.at - x.at),
      frOff: frOff === true,
      missing: gate,
    };
  }

  /** Everything this player can have has been read once. */
  function isRead(): boolean {
    if (blocks === undefined || account.state.step === 'loading') return false;
    if (account.state.username === null) return true;
    return accountParts && friends !== undefined && incoming !== undefined && frOff !== undefined;
  }

  function changed(): void {
    view = build();
    for (const entry of [...waiting]) if (entry.test() || failed) entry.done();
    for (const entry of [...listeners]) {
      try {
        if (listeners.has(entry)) entry.call();
      } catch (error) {
        console.error('[scape] a friends listener failed', error);
      }
    }
  }

  // ── Listening ──

  function attach(): void {
    if (offs.length > 0) return;
    failed = false;
    const { limitToLast, onValue, orderByChild, query, ref } = db;
    const fail = (what: string) => (error: Error) => {
      console.warn(`[scape] friends: ${what} could not be read:`, error);
      failed = true;
      changed();
    };
    offs.push(
      watchMissing(ctx, 'friends', (missing) => {
        gate = missing;
        changed();
      }),
      onValue(ref(client.db, blocksPath(me)), (snap) => {
        blocks = rows(snap.val()) as Record<string, { at: number }>;
        readNames(Object.keys(blocks).filter((uid) => !(uid in memory.names)));
        changed();
      }, fail('the players you blocked')),
      account.subscribe(() => syncAccountParts()),
    );
    syncAccountParts();

    function syncAccountParts(): void {
      // Only an account with a username can have friends or requests.
      if (accountParts || account.state.username === null) return;
      accountParts = true;
      offs.push(
        onValue(ref(client.db, friendsPath(me)), (snap) => {
          friends = rows(snap.val()) as Record<string, { at: number }>;
          readNames(Object.keys(friends));
          const answered = Object.keys(friends).filter((uid) => uid in memory.sent); // accepted
          for (const uid of answered) delete memory.sent[uid];
          if (answered.length > 0) saveMemory();
          changed();
        }, fail('your friends')),
        onValue(query(ref(client.db, requestsPath(me)), orderByChild('at'), limitToLast(FREQ_QUERY_MAX)), (snap) => {
          incoming = requestRows(snap.val());
          dropExpired();
          changed();
        }, fail('your friend requests')),
        onValue(ref(client.db, prefsPath(me)), (snap) => {
          frOff = (snap.val() as { frOff?: unknown } | null)?.frOff === true;
          changed();
        }, fail('your settings')),
      );
      changed();
    }
  }

  function detach(): void {
    for (const off of offs.splice(0)) off();
    accountParts = false;
  }

  /** "The recipient's client deletes them" (SOCIAL.md §6.4): requests older than REQUEST_MAX_AGE_MS. */
  function dropExpired(): void {
    const now = ctx.serverNow();
    for (const [from, row] of Object.entries(incoming ?? {})) {
      if (now - row.at < REQUEST_MAX_AGE_MS || expiredAsked.has(from)) continue;
      expiredAsked.add(from);
      void write(declineUpdate(me, from));
    }
  }

  /** Reads each name once per page. A name never changes; one that an admin removed reads null. */
  function readNames(uids: Uid[]): void {
    for (const uid of uids) {
      if (askedNames.has(uid)) continue;
      askedNames.add(uid);
      void read(`${profilePath(uid)}/n`).then((n) => {
        names.set(uid, typeof n === 'string' ? n : null);
        changed();
      }, () => askedNames.delete(uid)); // the next list asks again
    }
  }

  // ── Reading and writing ──

  async function read(path: string): Promise<unknown> {
    const { get, ref } = db;
    return (await answered(get(ref(client.db, path)))).val();
  }

  type Written = 'ok' | 'offline' | 'refused' | 'error';
  /** One update, only while there is a connection (SOCIAL.md §6.1). */
  async function write(updates: Record<string, unknown>): Promise<Written> {
    if (!ctx.presence.isConnected()) return 'offline';
    const { ref, update } = db;
    try {
      await answered(update(ref(client.db), updates));
      return 'ok';
    } catch (error) {
      if (isPermissionDenied(error)) return 'refused';
      console.warn('[scape] friends: a write failed:', error);
      return ctx.presence.isConnected() ? 'error' : 'offline';
    }
  }

  const OFFLINE = 'No connection. Try again when it is back';
  function failure(why: FriendsFailure, text: string): FriendsResult {
    return { ok: false, why, text };
  }
  function written(result: Written, verb: string, done: string): FriendsResult {
    switch (result) {
      case 'ok': return { ok: true, text: done };
      case 'offline': return failure('offline', OFFLINE);
      case 'refused': return failure('refused', `Couldn't ${verb}`);
      case 'error': return failure('error', `Couldn't ${verb}. Try again`);
    }
  }

  // ── Acts ──

  const me_ = (uid: Uid) => uid === me;

  function relation(uid: Uid): Relation {
    if (me_(uid)) return 'me';
    if (blocks && uid in blocks) return 'blocked';
    if (friends && uid in friends) return 'friend';
    if (view.incoming.some((row) => row.uid === uid)) return 'asked-me';
    if (view.sent.some((row) => row.uid === uid)) return 'sent';
    return 'none';
  }

  function nameOf(uid: Uid): string | null {
    return names.get(uid) ?? memory.sent[uid]?.n ?? memory.names[uid] ?? incoming?.[uid]?.n ?? null;
  }

  /** Accepting needs a poster (SOCIAL.md §4.6): the account steps, not the request limits. */
  function acceptGate(): Missing | null {
    if (account.state.step === 'ready') return null;
    return gate ?? LOADING;
  }

  async function request(player: { readonly uid: Uid; readonly name: string }): Promise<FriendsResult> {
    const { uid } = player;
    if (!isUid(uid) || me_(uid)) return failure('nobody', "That's you");
    await known();
    const name = said(player.name);
    if (gate) return failure('gate', gate.text);
    switch (relation(uid)) {
      case 'friend': return { ok: true, text: `${said(player.name, true)} is already your friend` };
      case 'blocked': return failure('blocked', `You have blocked ${name}. Unblock them first`);
      case 'asked-me': {
        const accepted = await accept(uid);
        return accepted.ok ? { ok: true, text: `${said(player.name, true)} had asked you too. You are friends now` } : accepted;
      }
    }
    // A request of this player's may stand already, or one so old that nobody sees it any more.
    let standing: unknown;
    try {
      standing = await read(requestPath(uid, me));
    } catch {
      return failure(ctx.presence.isConnected() ? 'error' : 'offline', ctx.presence.isConnected() ? "Couldn't send. Try again" : OFFLINE);
    }
    const at = (standing as Partial<RequestValue> | null)?.at;
    if (typeof at === 'number' && ctx.serverNow() - at < REQUEST_MAX_AGE_MS) {
      rememberSent(uid, player.name);
      changed();
      return { ok: true, text: `You have asked ${name} already` };
    }
    if (standing !== null) {
      const cancelled = await write(cancelUpdate(me, uid));
      if (cancelled !== 'ok') return written(cancelled, 'send', '');
    }
    const result = await limitedAct(ctx, {
      kind: 'fr',
      gate: () => gate?.text ?? null,
      build: ({ rates, day }, ts) => requestUpdate({ by: me, rates, day, to: uid, n: account.state.username ?? '' }, ts),
    });
    if (!result.ok) return failure(result.why === 'cancelled' ? 'error' : result.why, result.text);
    rememberSent(uid, player.name);
    changed();
    return { ok: true, text: `Friend request sent to ${name}` };
  }

  async function requestByName(typed: string): Promise<FriendsResult> {
    const name = typed.trim();
    await known();
    if (gate) return failure('gate', gate.text);
    if (!isUsername(name)) return failure('nobody', 'A username has 3 to 16 letters, digits or _');
    let owner: unknown;
    try {
      owner = await read(usernamePath(usernameKey(name)));
    } catch {
      return failure(ctx.presence.isConnected() ? 'error' : 'offline', ctx.presence.isConnected() ? "Couldn't look for that name. Try again" : OFFLINE);
    }
    // A reserved name is claimed by '-', which is not a uid.
    if (typeof owner !== 'string' || !isUid(owner)) return failure('nobody', `Nobody is called ${name}`);
    if (me_(owner)) return failure('nobody', "That's you");
    let real = name;
    try {
      const n = await read(`${profilePath(owner)}/n`);
      if (typeof n === 'string') real = n;
    } catch {
      // The name as typed: it points at the same player.
    }
    names.set(owner, real);
    return request({ uid: owner, name: real });
  }

  async function accept(from: Uid): Promise<FriendsResult> {
    await known();
    const missing = acceptGate();
    if (missing) return failure('gate', missing.text);
    const name = said(nameOf(from));
    const done: FriendsResult = { ok: true, text: `You and ${name} are friends now` };
    const result = await write(acceptUpdate(me, from, db.serverTimestamp()));
    if (result === 'ok') {
      forgetSent(from); // a request of ours that crossed theirs went with it
      return done;
    }
    if (result === 'refused') {
      // Both accepted at once, or the answer of the first try was lost: then the friendship is there.
      try {
        if (await read(friendPath(me, from)) !== null) {
          forgetSent(from);
          return done;
        }
        if (await read(requestPath(me, from)) === null) return failure('gone', 'This request is no longer there');
      } catch {
        // nothing more is known
      }
    }
    return written(result, 'accept', '');
  }

  async function decline(from: Uid): Promise<FriendsResult> {
    return written(await write(declineUpdate(me, from)), 'decline', 'Request declined');
  }

  async function cancel(to: Uid): Promise<FriendsResult> {
    const result = await write(cancelUpdate(me, to));
    if (result === 'ok') forgetSent(to);
    return written(result, 'take it back', 'Request taken back');
  }

  async function remove(friend: Uid): Promise<FriendsResult> {
    const name = said(nameOf(friend), true);
    return written(await write(removeUpdate(me, friend)), 'remove the friend', `${name} is no longer your friend`);
  }

  async function block(player: { readonly uid: Uid; readonly name?: string | null }): Promise<FriendsResult> {
    const { uid } = player;
    if (!isUid(uid) || me_(uid)) return failure('nobody', "That's you");
    const name = said(player.name ?? nameOf(uid));
    if (isPlayerName(player.name)) {
      memory.names[uid] = player.name;
      saveMemory();
    }
    await known();
    if (blocks && uid in blocks) return { ok: true, text: `You have blocked ${name}` };
    const result = await limitedAct(ctx, {
      kind: 'blk',
      build: ({ rates, day }, ts) => blockUpdate({ by: me, rates, day, uid }, ts),
    });
    if (!result.ok) return failure(result.why === 'cancelled' ? 'error' : result.why, result.text);
    if (uid in memory.sent) {
      delete memory.sent[uid];
      saveMemory();
    }
    changed();
    return { ok: true, text: `You have blocked ${name}` };
  }

  async function unblock(uid: Uid): Promise<FriendsResult> {
    const name = said(nameOf(uid), true);
    return written(await write(unblockUpdate(me, uid)), 'unblock', `${name} is no longer blocked`);
  }

  async function setFrOff(off: boolean): Promise<FriendsResult> {
    return written(await write(prefsUpdate(me, off)), 'save that', off ? 'Nobody can send you friend requests now' : 'Players can send you friend requests again');
  }

  /** Resolves once `test()` holds, the lists have failed, or after READY_MS. */
  function until(test: () => boolean): Promise<void> {
    if (test() || failed) return Promise.resolve();
    return new Promise((resolve) => {
      const entry = {
        test,
        done() {
          clearTimeout(timer);
          waiting.delete(entry);
          resolve();
        },
      };
      const timer = setTimeout(entry.done, READY_MS);
      waiting.add(entry);
    });
  }
  const ready = () => (holds === 0 ? Promise.resolve() : until(isRead));
  /** The lists and the answer of the gate: what an act goes by. */
  const known = async () => {
    await ready();
    await until(() => gate?.what !== 'loading');
  };

  function hold(linger = true): () => void {
    holds += 1;
    clearTimeout(releaseTimer);
    attach();
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      holds -= 1;
      if (linger) lingerUntil = Date.now() + RELEASE_MS;
      if (holds > 0) return;
      clearTimeout(releaseTimer);
      const left = lingerUntil - Date.now();
      if (left <= 0) detach();
      else releaseTimer = setTimeout(() => {
        if (holds === 0) detach();
      }, left);
    };
  }

  /** An act holds the lists itself while it runs, so that it can be called from anywhere. */
  function held<A extends unknown[]>(act: (...args: A) => Promise<FriendsResult>): (...args: A) => Promise<FriendsResult> {
    return async (...args) => {
      const release = hold();
      try {
        return await act(...args);
      } finally {
        release();
      }
    };
  }

  return {
    get view() { return view; },
    subscribe(listener) {
      const entry = { call: listener };
      listeners.add(entry);
      return () => void listeners.delete(entry);
    },
    hold,
    retry() {
      if (!failed) return;
      detach();
      if (holds > 0) attach();
      changed();
    },
    ready,
    relation,
    nameOf,
    requestByName: held(requestByName),
    request: held(request),
    accept: held(accept),
    decline: held(decline),
    cancel: held(cancel),
    remove: held(remove),
    block: held(block),
    unblock: held(unblock),
    setFrOff: held(setFrOff),
    forgetSent,
  };
}

function rows(raw: unknown): Record<string, unknown> {
  if (raw === null || typeof raw !== 'object') return {};
  return Object.fromEntries(Object.entries(raw).filter(([uid, row]) => isUid(uid) && row !== null && typeof row === 'object'
    && typeof (row as { at?: unknown }).at === 'number'));
}

function requestRows(raw: unknown): Record<string, RequestValue> {
  return Object.fromEntries(Object.entries(rows(raw)).filter(([, row]) => typeof (row as { n?: unknown }).n === 'string')) as Record<string, RequestValue>;
}

function byName(x: string | null, y: string | null): number {
  if (x === y) return 0;
  if (x === null) return 1;
  if (y === null) return -1;
  return x.localeCompare(y, undefined, { sensitivity: 'base' });
}

/** Rejects when the server has not answered in time: without a connection the SDK never does. */
function answered<T>(asked: Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no answer')), ANSWER_MS);
    asked.finally(() => clearTimeout(timer)).then(resolve, reject);
  });
}

// ── Who is online ─────────────────────────────────────────────────────────────

/** What a friend is doing, as its presence says. */
export type Activity = 'online' | 'searching' | 'match' | 'willow' | 'offline';

export interface FriendStatus {
  /** null while it isn't known. */
  readonly activity: Activity | null;
  /** For `offline`: since when, when known. */
  readonly since: number | null;
}

const ACTIVITY: Readonly<Record<PresenceStatus, Activity>> = { lobby: 'online', queue: 'searching', match: 'match', willow: 'willow' };
const UNKNOWN: FriendStatus = { activity: null, since: null };

/** What somebody who is online is doing, from the status in their row (null: one this version doesn't know). */
export function activityOf(st: PresenceStatus | null): Activity {
  return st === null ? 'online' : ACTIVITY[st];
}

/** "Online", "Searching", "In a match", "Playing Willow", "Offline since 14:30", "Offline"; '' while unknown. */
export function statusText(status: FriendStatus, now: number): string {
  switch (status.activity) {
    case null: return '';
    case 'online': return 'Online';
    case 'searching': return 'Searching';
    case 'match': return 'In a match';
    case 'willow': return 'Playing Willow';
    case 'offline': return status.since === null ? 'Offline' : `Offline since ${timeText(status.since, now)}`;
  }
}

/** The status in a presence row, from the lobby's list or from presence/{uid}. */
export function statusOfRow(row: unknown): FriendStatus {
  if (row === null || typeof row !== 'object') return { activity: 'offline', since: null };
  const { on, at, st } = row as { on?: unknown; at?: unknown; st?: unknown };
  if (on !== true) return { activity: 'offline', since: typeof at === 'number' ? at : null };
  return { activity: activityOf(isPresenceStatus(st) ? st : null), since: null };
}

/** How long a lobby list that hasn't come yet is waited for before single rows are read instead. */
export const LIST_WAIT_MS = 5_000;

/** What the lobby's list says of a player; one it leaves out is offline, unless the list is full. */
function statusInList(list: OnlineSnapshot | null, uid: Uid): FriendStatus {
  const user = list?.users.find((one) => one.uid === uid);
  if (user) return { activity: activityOf(user.st), since: null };
  return !list || list.capped ? UNKNOWN : { activity: 'offline', since: null };
}

/**
 * The status of each friend. `rows` (#/friends): every friend's presence row. `list` (the lobby):
 * the lobby's list of who is online, setOnline(); single rows only for the friends that it can't
 * tell about: all of them while there is no list, and those missing from a full one.
 */
export class FriendStatuses {
  private snapshot: OnlineSnapshot | null = null;
  private waitedFor = false;
  private waitTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly rows = new Map<Uid, { readonly off: () => void; status: FriendStatus }>();
  private readonly listeners = new Set<() => void>();
  private readonly offFriends: () => void;
  private disposed = false;

  constructor(private readonly ctx: OnlineContext, private readonly friends: PageFriends, private readonly mode: 'rows' | 'list') {
    this.offFriends = friends.subscribe(() => this.sync());
    if (mode === 'list') this.startWaiting();
    this.sync();
  }

  /** The lobby's list as it is now; null while it has none. One that the lobby doesn't read (`reads`) isn't waited for. */
  setOnline(snapshot: OnlineSnapshot | null, reads = true): void {
    const before = this.snapshot;
    if (snapshot === before && (reads || this.waitedFor)) return;
    if (!reads) this.stopWaiting();
    else if (snapshot === null) this.startWaiting();
    this.snapshot = snapshot;
    this.sync(before);
    this.changed();
  }

  statusOf(uid: Uid): FriendStatus {
    return this.rows.get(uid)?.status ?? statusInList(this.snapshot, uid);
  }

  /** The uids whose presence rows are read one by one now. */
  get following(): readonly Uid[] {
    return [...this.rows.keys()];
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    clearTimeout(this.waitTimer);
    this.offFriends();
    for (const { off } of this.rows.values()) off();
    this.rows.clear();
    this.listeners.clear();
  }

  private startWaiting(): void {
    this.waitedFor = false;
    clearTimeout(this.waitTimer);
    this.waitTimer = setTimeout(() => {
      this.waitedFor = true;
      this.sync();
    }, LIST_WAIT_MS);
  }

  private stopWaiting(): void {
    this.waitedFor = true;
    clearTimeout(this.waitTimer);
  }

  private wanted(): Set<Uid> {
    const uids = this.friends.view.friends.map(({ uid }) => uid);
    const { snapshot } = this;
    if (this.mode === 'rows') return new Set(uids);
    if (!snapshot) return new Set(this.waitedFor ? uids : []);
    if (!snapshot.capped) return new Set();
    const listed = new Set(snapshot.users.map(({ uid }) => uid));
    return new Set(uids.filter((uid) => !listed.has(uid)));
  }

  /** Reads the rows that are wanted now, and no others. Until a row comes, what `before` said of the friend counts. */
  private sync(before: OnlineSnapshot | null = null): void {
    if (this.disposed) return;
    const wanted = this.wanted();
    let moved = false;
    for (const [uid, { off }] of this.rows) {
      if (wanted.has(uid)) continue;
      off();
      this.rows.delete(uid);
      moved = true;
    }
    const { onValue, ref } = this.ctx.client.sdk.database;
    for (const uid of wanted) {
      if (this.rows.has(uid)) continue;
      const entry = { off: () => {}, status: statusInList(before, uid) };
      this.rows.set(uid, entry);
      entry.off = onValue(ref(this.ctx.client.db, presencePath(uid)), (snap) => {
        entry.status = statusOfRow(snap.val());
        this.changed();
      }, (error) => {
        console.warn('[scape] friends: a presence row could not be read:', error);
      });
      moved = true;
    }
    if (moved) this.changed();
  }

  private changed(): void {
    if (this.disposed) return;
    for (const listener of [...this.listeners]) listener();
  }
}
