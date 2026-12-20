// What limits a player (SOCIAL.md §4.1, §6.1 and §6.2): the player's own rate rows, how long until
// the next act of a kind, whether today's are used up, and limitedAct(), which makes one act of a
// limited kind from start to end. Lobby posts, messages in a match, private messages, friend
// requests, reports and blocks go through here.
//
// The rules decide. This keeps the page from asking for what they would refuse, and finds out what
// happened when they refuse all the same. Every time is server time.

import type { OnlineContext } from '../main';
import { configOf, limitsOf, type ClientConfig } from './config';
import { DAY_MS, utcDay, type ConfigLimits, type ServerStamp } from './contract';
import type { FirebaseClient } from './firebase';
import { isPermissionDenied } from './matchmaking';
import { ratePath, ratesPath, type RateKind, type RateRow, type RateRows, type ThreadMessage } from './social-contract';

/** What is needed of the page. */
export type ActContext = Pick<OnlineContext, 'client' | 'uid' | 'presence' | 'serverNow'>;

// ── Limits ────────────────────────────────────────────────────────────────────

export interface RateLimits {
  /** Shortest time between two acts, in ms. */
  readonly gap: number;
  /** Most acts on one UTC day. */
  readonly perDay: number;
}

const LIMIT_KEYS = {
  chat: ['chatMs', 'chatDay'],
  mchat: ['mchatMs', 'mchatDay'],
  dm: ['dmMs', 'dmDay'],
  fr: ['frMs', 'frDay'],
  rep: ['repMs', 'repDay'],
  blk: ['blkMs', 'blkDay'],
  disp: ['dispMs', 'dispDay'],
} as const satisfies Record<RateKind, readonly [gap: keyof ConfigLimits, perDay: keyof ConfigLimits]>;

/** The limits of a kind, or null while /config doesn't hold both: then it is closed, for the rules too. */
export function rateLimitsOf(config: ClientConfig, kind: RateKind): RateLimits | null {
  const [gap, perDay] = LIMIT_KEYS[kind];
  const limits = limitsOf(config, gap, perDay);
  return limits && { gap: limits[gap], perDay: limits[perDay] };
}

/** What a player's own row says about its next act of that kind. */
export interface Allowance {
  /** How many are left today. */
  readonly left: number;
  /** From when the next one may go out; a time that has passed means at once. With none left: when the next day begins. */
  readonly nextAt: number;
}

export function allowanceOf(row: RateRow | null | undefined, limits: RateLimits, now: number): Allowance {
  // The server has stamped this row, so its clock is at least there, whatever ours says.
  const today = Math.max(utcDay(now), row?.d ?? 0);
  const left = Math.max(0, limits.perDay - (row?.d === today ? row.n : 0));
  return { left, nextAt: left === 0 ? (today + 1) * DAY_MS : row ? row.at + limits.gap : 0 };
}

const NOUNS: Readonly<Record<RateKind, string>> = {
  chat: 'lobby messages', mchat: 'match messages', dm: 'private messages', fr: 'friend requests',
  rep: 'reports', blk: 'blocks', disp: 'match records',
};

/** "You've used up today's lobby messages (200). More from 16:00": for a kind with none left. */
export function dayUsedText(kind: RateKind, limits: RateLimits, allowance: Allowance, now: number): string {
  return `You've used up today's ${NOUNS[kind]} (${limits.perDay}). More from ${timeText(allowance.nextAt, now)}`;
}

/**
 * A time in the player's own zone: "14:30" today, "18 Dec, 14:30" on another day, "18 Dec 2027, 14:30"
 * in another year, so that a ban until next December doesn't read like one until this December.
 */
export function timeText(ms: number, now: number): string {
  const [at, today] = [new Date(ms), new Date(now)];
  const time = { hour: '2-digit', minute: '2-digit' } as const;
  const year = at.getFullYear() === today.getFullYear() ? {} : ({ year: 'numeric' } as const);
  const text = at.toDateString() === today.toDateString()
    ? at.toLocaleTimeString(undefined, time)
    : at.toLocaleString(undefined, { day: 'numeric', month: 'short', ...year, ...time });
  return text.replaceAll('\u202f', ' '); // browsers put one before PM, and no message may hold it
}

// ── The player's own rows ─────────────────────────────────────────────────────

export interface OwnRates {
  /** Every row as the server has it: null for none, undefined before its first answer. */
  readonly rows: RateRows | null | undefined;
  /** Calls `listener` after every change, by whatever part of the page or other tab. Returns the function that stops it. */
  subscribe(listener: () => void): () => void;
  /** The rows, once the server has answered. Rejects when they can't be read. */
  ready(): Promise<RateRows | null>;
}

class Rates implements OwnRates {
  rows: RateRows | null | undefined;
  private following = false;
  private readonly listeners = new Set<{ readonly call: () => void }>();
  private waiting: Array<{ readonly resolve: (rows: RateRows | null) => void; readonly reject: (error: Error) => void }> = [];
  private readonly turns = new Map<RateKind, Promise<unknown>>();

  constructor(private readonly client: FirebaseClient, private readonly uid: string) {}

  subscribe(listener: () => void): () => void {
    const entry = { call: listener };
    this.listeners.add(entry);
    this.follow();
    return () => void this.listeners.delete(entry);
  }

  ready(): Promise<RateRows | null> {
    this.follow();
    const { rows } = this;
    if (rows !== undefined) return Promise.resolve(rows);
    return new Promise((resolve, reject) => void this.waiting.push({ resolve, reject }));
  }

  /** One act of a kind after another: the next stamp counts on from the one before it. */
  inTurn<T>(kind: RateKind, act: () => Promise<T>): Promise<T> {
    const turn = (this.turns.get(kind) ?? Promise.resolve()).then(act);
    this.turns.set(kind, turn.catch(() => {}));
    return turn;
  }

  /** One listener for the life of the page, from the first time anybody asks. */
  private follow(): void {
    if (this.following) return;
    this.following = true;
    const { onValue, ref } = this.client.sdk.database;
    const told = (rows: RateRows | null | undefined) => {
      this.rows = rows;
      for (const entry of [...this.listeners]) if (this.listeners.has(entry)) entry.call();
    };
    onValue(ref(this.client.db, ratesPath(this.uid)), (snap) => {
      const rows = snap.val() as RateRows | null; // the rules keep their shape
      told(rows);
      for (const wait of this.waiting.splice(0)) wait.resolve(rows);
    }, (error) => {
      this.following = false; // the next one who asks tries again
      told(undefined);
      for (const wait of this.waiting.splice(0)) wait.reject(error);
    });
  }
}

const shared = new WeakMap<FirebaseClient, Rates>();

/** The page's player's own rate rows: one listener for everybody who asks. */
export function ratesOf({ client, uid }: Pick<OnlineContext, 'client' | 'uid'>): OwnRates {
  return own(client, uid);
}

function own(client: FirebaseClient, uid: string): Rates {
  let rates = shared.get(client);
  if (!rates) shared.set(client, (rates = new Rates(client, uid)));
  return rates;
}

// ── One act ───────────────────────────────────────────────────────────────────

/** The head of a chat: the number and the time of its newest message. */
export interface RingHead {
  readonly s: number;
  readonly at: number;
}

/** What was just read, for the builder of the update. */
export interface Seen<H extends RingHead = RingHead> {
  readonly rates: RateRows | null;
  /** Today, by the server's clock. */
  readonly day: number;
  /** The chat's head; null while it has none, and for what is not a chat message. */
  readonly head: H | null;
}

/** A pause before the act goes out. */
export interface Wait {
  readonly until: number;
  /** It is the chat's gap, the same for everybody, and not the player's own. */
  readonly everybody: boolean;
}

/** The message that an act sends, in a chat that numbers its messages (SOCIAL.md §4.2). */
export interface RingMessage<H extends RingHead> {
  readonly text: string;
  /** The chat's head as the server has it now; null while there is none. */
  head(): Promise<H | null>;
  /** From when anybody may write the message after `head`. Leave it out where everybody may at once. */
  openAt?(head: H | null, now: number): number;
  /** Message s as it is stored; null when it isn't there any more. */
  read(s: number): Promise<Pick<ThreadMessage, 'by' | 't'> | null>;
}

export interface LimitedAct<H extends RingHead = RingHead> {
  readonly kind: RateKind;
  /** The complete update, from a builder of social-contract.ts. Asked again for every try. */
  build(seen: Seen<H>, ts: ServerStamp): Record<string, unknown>;
  readonly message?: RingMessage<H>;
  /**
   * Says what else is in the way right now, or null: usually the text of watchMissing()'s last
   * answer (a mute, a closed chat). Asked before every try, and so after every refusal.
   */
  gate?(): string | null;
  /** The act waits until then, or (null) it goes on. */
  onWait?(wait: Wait | null): void;
  /** Ends a wait: nothing goes out any more. An update that is under way can't be taken back. */
  readonly signal?: AbortSignal;
}

/** Why nothing happened. `text` says it to the player. */
export interface ActFailed {
  readonly ok: false;
  readonly why:
    /** No connection. Nothing was written, so nothing can go out later. */
    | 'offline'
    /** What gate() said. */
    | 'gate'
    /** /config holds no limits for this kind. */
    | 'closed'
    /** Today's are used up. */
    | 'day'
    /** Others were faster every time, or it would take too long. */
    | 'busy'
    /** The server said no, and nothing that can be read explains it. It may be a block: don't guess. */
    | 'refused'
    /** Anything else. */
    | 'error'
    /** Stopped by `signal` before it went out. No text. */
    | 'cancelled';
  readonly text: string;
}
export type ActResult = { readonly ok: true } | ActFailed;

/** A refused act is tried again this often, each time after a pause of 100 to 400 ms. */
export const RETRIES = 3;
/** An act that has not gone out after this long never will: nobody expects it any more. */
export const GIVE_UP_MS = 120_000;
/** Without an answer to a read for this long, the act ends. */
const ANSWER_MS = 10_000;
/** The end of a gap is waited for and this much longer, so that the server's clock is past it too. */
const EDGE_MS = 50;
/** A refusal this soon after the end of a gap, or this near to midnight, can be a difference between the two clocks. */
const GAP_SKEW_MS = 1_000;
const DAY_SKEW_MS = 5_000;

/**
 * Makes one act of a limited kind: waits for what is left of a gap, writes while there is a
 * connection, and after a refusal reads everything again and decides (SOCIAL.md §6.2). Acts of one
 * kind go one after the other. An act happens once or not at all: when an answer was lost with the
 * connection, the server's data says whether it counted. Never rejects.
 */
export function limitedAct<H extends RingHead = RingHead>(ctx: ActContext, act: LimitedAct<H>): Promise<ActResult> {
  const began = ctx.serverNow();
  return own(ctx.client, ctx.uid).inTurn(act.kind, () => run(ctx, act, began)).catch((error: unknown) => {
    console.error(`[scape] ${act.kind}: the act could not be made:`, error);
    return failed(act, 'error');
  });
}

/** The last try, which the server refused. */
interface Tried {
  readonly at: number;
  /** From when it was allowed, as far as this page knew. */
  readonly openAt: number;
  readonly row: RateRow | null;
  readonly head: RingHead | null;
  /** What the rate row's target was to become. */
  readonly x: string | undefined;
}

async function run<H extends RingHead>(ctx: ActContext, act: LimitedAct<H>, began: number): Promise<ActResult> {
  const { client, uid, presence } = ctx;
  const { ref, serverTimestamp, update } = client.sdk.database;
  const rates = own(client, uid);
  let tried: Tried | null = null;
  let refusals = 0;
  let behind = 0;

  for (;;) {
    if (!tried && !presence.isConnected()) return failed(act, 'offline');
    let rows: RateRows | null;
    let head: H | null = null;
    try {
      rows = await answered(rates.ready());
      // Before anything else, also without a connection: the player's own rows are at hand, and
      // they say whether the refused try counted.
      if (tried && await landed(act, uid, tried, rows?.[act.kind] ?? null)) return { ok: true };
      if (act.message && presence.isConnected()) head = await answered(act.message.head());
    } catch (error) {
      console.warn(`[scape] ${act.kind}: could not read what the act depends on:`, error);
      return failed(act, presence.isConnected() ? 'error' : 'offline');
    }
    if (act.signal?.aborted) return failed(act, 'cancelled');
    if (!presence.isConnected()) return failed(act, 'offline');
    const row = rows?.[act.kind] ?? null;

    const gate = act.gate?.();
    if (gate) return { ok: false, why: 'gate', text: gate };
    const limits = rateLimitsOf(configOf(client).value, act.kind);
    if (!limits) return failed(act, 'closed');
    // The server's clock is at least where the rows are that it has stamped. Ours may be behind that.
    behind = Math.max(behind, (row?.at ?? 0) - ctx.serverNow(), (head?.at ?? 0) - ctx.serverNow());
    const now = ctx.serverNow() + behind;
    const allowance = allowanceOf(row, limits, now);
    if (allowance.left === 0) return { ok: false, why: 'day', text: dayUsedText(act.kind, limits, allowance, now) };
    if (tried && !worthAnotherTry(tried, row, head)) return failed(act, 'refused');

    const chatOpenAt = act.message?.openAt?.(head, now) ?? 0;
    const openAt = Math.max(allowance.nextAt, chatOpenAt);
    const wait = Math.max(0, openAt - now);
    if (refusals > RETRIES || ctx.serverNow() - began + wait > GIVE_UP_MS) return tooBusy(act, wait);
    if (wait > 0) {
      act.onWait?.({ until: ctx.serverNow() + wait, everybody: chatOpenAt > allowance.nextAt });
      await pause(wait + EDGE_MS, act.signal);
      act.onWait?.(null);
      if (act.signal?.aborted) return failed(act, 'cancelled');
      continue;
    }

    // There is a connection, as checked above: without one the SDK would keep this, and send it when it is stale.
    const updates = act.build({ rates: rows, day: utcDay(now), head }, serverTimestamp());
    tried = { at: now, openAt, row, head, x: (updates[ratePath(uid, act.kind)] as RateRow | undefined)?.x };
    try {
      await update(ref(client.db), updates);
      return { ok: true };
    } catch (error) {
      if (!isPermissionDenied(error)) {
        console.warn(`[scape] ${act.kind}: the write failed:`, error);
        return failed(act, 'error');
      }
    }
    refusals += 1;
    await pause(100 + Math.random() * 300, act.signal);
  }
}

/**
 * Whether the refused try counted all the same: its answer was lost with the connection, the SDK
 * sent it again, and the second time it was one too many. The stamp goes with the act, so nothing
 * has happened while the player's own row stands where it stood.
 */
async function landed<H extends RingHead>(act: LimitedAct<H>, uid: string, tried: Tried, row: RateRow | null): Promise<boolean> {
  if (!row || row.at === tried.row?.at || row.x !== tried.x) return false;
  if (!act.message) return true;
  try {
    const message = await answered(act.message.read((tried.head?.s ?? 0) + 1));
    return message === null || (message.by === uid && message.t === act.message.text);
  } catch {
    return true; // it can't be read any more. Better not seen than sent twice
  }
}

/** Something has changed since the refused try, or it was made where the two clocks may disagree. */
function worthAnotherTry(tried: Tried, row: RateRow | null, head: RingHead | null): boolean {
  const pastMidnight = tried.at % DAY_MS;
  return head?.s !== tried.head?.s
    || row?.at !== tried.row?.at
    || tried.at - tried.openAt < GAP_SKEW_MS
    || Math.min(pastMidnight, DAY_MS - pastMidnight) < DAY_SKEW_MS;
}

function failed({ kind }: { readonly kind: RateKind }, why: Exclude<ActFailed['why'], 'gate' | 'day' | 'busy'>): ActFailed {
  const refused = kind === 'blk' ? "That didn't work" : "Couldn't send";
  const text = {
    offline: 'No connection. Try again when it is back',
    closed: 'This is unavailable right now',
    refused,
    error: `${refused}. Try again`,
    cancelled: '',
  }[why];
  return { ok: false, why, text };
}

function tooBusy(act: { readonly kind: RateKind; readonly message?: unknown }, waitMs: number): ActFailed {
  if (!act.message) return { ...failed(act, 'error'), why: 'busy' };
  const minutes = Math.ceil(waitMs / 60_000);
  return { ok: false, why: 'busy', text: `Chat is busy, try again${minutes > 1 ? ` in ${minutes} minutes` : ''}` };
}

/** Rejects when the server has not answered in time, so that nothing stands still for ever. */
function answered<T>(read: Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no answer')), ANSWER_MS);
    read.finally(() => clearTimeout(timer)).then(resolve, reject);
  });
}

/** Resolves after `ms`, or as soon as `signal` says stop. */
function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const end = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', end);
      resolve();
    };
    const timer = setTimeout(end, ms);
    signal?.addEventListener('abort', end);
    if (signal?.aborted) end();
  });
}
