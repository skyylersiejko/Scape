// Accounts (CONTRACT.md §4.11), without any screen.
//
// 1. What a player may do: firstMissing() names the first thing a player still needs for ranked,
//    the chat and so on, in the order of CONTRACT.md §6.12, and where to do something about it.
//    watchMissing() follows it live. Every feature asks here; nobody writes these conditions again.
// 2. The page's account, accountOf(ctx): what the player has so far (a username, a verified email,
//    its inbox) and everything that changes it. A guest who makes an account keeps the uid, and
//    with it every match.
//
// Whatever goes wrong is an AccountError, whose message is a sentence for the player. Email
// addresses, passwords and tokens are never logged and never stored by this file: an error of the
// Auth SDK can carry an address, so nothing but its code is ever passed on.

import type { User } from 'firebase/auth';
import type { OnlineContext, Route } from '../main';
import { readActiveMatch } from '../match/online/rejoin';
import { ACCOUNT_MARK_KEY, hasAccountMark } from './accountMark';
import { achievementsOfPage } from './achievements';
import { isPermissionDenied } from './answers';
import { endPlayer, getGuestName, getGuestPicture, keepGuestPicture, renewGuestName } from './auth';
import { applyConfigOf, configOf, limitsOf, type ClientConfig } from './config';
import {
  DAY_MS,
  USERNAME_RE,
  USERNAME_RESERVED,
  claimUsernameUpdate,
  emailKey,
  inboxClaimUpdate,
  inboxPath,
  isPicture,
  isPlainEmail,
  isSkin,
  isUsername,
  locksOf,
  profilePath,
  ratingPath,
  rkDzPath,
  rkPendPath,
  usernameKey,
  usernamePath,
  utcDay,
  type AchievementRows,
  type DzRow,
  type MatchId,
  type RatingRow,
} from './contract';
import type { FirebaseClient } from './firebase';
import { clearLineage } from './lineageRecord';
import { Listeners } from './listeners';
import type { Matchmaker } from './matchmaking';
import { ownPresence } from './presence';
import { timeText } from './rate';
import { NO_SKIN, keepSkin, keptSkin } from './skins';
import {
  FEATURE_LIMITS,
  SANCTION_FOREVER,
  mutePath,
  premiumPath,
  rankedBanPath,
  type MuteValue,
  type PremiumValue,
  type RankedBanValue,
} from './social-contract';
import { browserStore, type KeyValueStore } from './store';
import { NoAnswer, answered, inTime } from './waiting';
import { EMPTY_TEXT, displayText } from '../ui/sanitize';

// ── The account ───────────────────────────────────────────────────────────────

/**
 * The first step that is missing on the way from a guest to a full account:
 * - `loading`: the server has not answered yet
 * - `guest`: no account
 * - `username`: an account without a username
 * - `verify`: the email is not verified
 * - `inbox`: verified, but the account does not hold its inbox (see `inbox`)
 * - `ready`: nothing is missing
 */
export type AccountStep = 'loading' | 'guest' | 'username' | 'verify' | 'inbox' | 'ready';

/**
 * One inbox has one account (em/{ekey}). `checking` until it is clear whose it is; `character`: the
 * address has a character that Scape can't use; `taken`: another account holds it.
 */
export type InboxState = 'checking' | 'mine' | 'character' | 'taken';

export interface Account {
  readonly step: AccountStep;
  /** null for a guest and for an account that has not chosen one. */
  readonly username: string | null;
  /** The picture that the player chose, as a guest too (contract.ts PICTURE_RE); null when none was chosen. */
  readonly picture: string | null;
  /** The card back that the player chose, as a guest too (contract.ts SKIN_RE); null for the game's own. */
  readonly skin: string | null;
  /** The same as opponents see it. Parts that had to be earned need an account, which can prove that they were. */
  readonly shownSkin: string | null;
  /** The account's address, null for a guest. Only for its owner's own account page. */
  readonly email: string | null;
  /** What the sign-in token says, as the rules see it. */
  readonly verified: boolean;
  readonly inbox: InboxState;
  /** A guest whose browser had an account before, and nobody here pressed Sign out. */
  readonly signedOut: boolean;
}

/** May write text and play ranked, as far as the account goes: the rules' POSTER. */
const isPoster = (account: Account): boolean => account.verified && account.inbox === 'mine';

// ── What a player may do ──────────────────────────────────────────────────────

/**
 * `cup`: signing up for the Saturday Cup. `chat`: posts in the lobby. `matchText`: typed text in a match, for premium
 * members (emotes are for everybody).
 */
export type Feature = 'ranked' | 'cup' | 'chat' | 'dm' | 'matchText' | 'friends' | 'report';

/** The first thing that is missing, in the player's words. */
export interface Missing {
  readonly what:
    | 'loading' | 'closed'
    | 'account' | 'username' | 'verify' | 'inbox'
    | 'ban' | 'mute' | 'disputes' | 'pending' | 'limit' | 'premium';
  /**
   * Says what to do or how long to wait, short enough for a button: "Create an account to play
   * ranked". May quote the reason staff gave for a ban, so show it as text, never as markup.
   */
  readonly text: string;
  /** Where the player can do something about it; null when only time or somebody else can. */
  readonly route: Route | null;
}

/** What firstMissing() goes by. Leave out what has not been read yet; null means there is none. */
export interface GateFacts {
  readonly account: Account;
  /** configOf(client).value, once settled. */
  readonly config?: ClientConfig;
  /** serverNow() */
  readonly now: number;
  /**
   * mod/s/{me}, mod/rb/{me}, rk/dz/{me}, rk/pend/{me}, ratings/{me} and premium/{me}. A mute, a ban and
   * premium count by their end alone, for the rules too: one that was written in the console can be
   * without a reason.
   */
  readonly mute?: Pick<MuteValue, 'mu'> & Partial<Pick<MuteValue, 'why'>> | null;
  readonly ban?: Pick<RankedBanValue, 'until'> & Partial<Pick<RankedBanValue, 'why'>> | null;
  readonly disputes?: Pick<DzRow, 'n'> | null;
  readonly pending?: MatchId | null;
  readonly rating?: Pick<RatingRow, 'dd' | 'dn'> | null;
  readonly premium?: Pick<PremiumValue, 'until'> | null;
}

type Need = 'account' | 'username' | 'verify' | 'inbox' | 'ban' | 'mute' | 'disputes' | 'pending' | 'limit' | 'premium';

interface FeatureRules {
  /** "Create an account to …" */
  readonly to: string;
  readonly closed: string;
  /** Everything the rules read in /config. A missing value closes the feature, for them too. */
  readonly open: (config: ClientConfig) => boolean;
  /** In the order in which the player meets them. */
  readonly needs: readonly Need[];
}

const FEATURES: Readonly<Record<Feature, FeatureRules>> = {
  ranked: {
    to: 'play ranked',
    closed: 'Ranked is unavailable right now',
    open: (c) => c.flags.ranked && applyConfigOf(c) !== null
      && limitsOf(c, ...FEATURE_LIMITS.ranked) !== null,
    needs: ['account', 'username', 'verify', 'inbox', 'ban', 'disputes', 'pending', 'limit'],
  },
  cup: {
    to: 'sign up for the cup',
    closed: 'There is no cup right now',
    open: (c) => c.cups !== null,
    needs: ['account', 'username', 'verify', 'inbox', 'ban'],
  },
  chat: {
    to: 'chat',
    closed: 'The chat is closed right now',
    open: (c) => c.flags.chat && limitsOf(c, ...FEATURE_LIMITS.chat) !== null,
    needs: ['account', 'username', 'verify', 'inbox', 'mute'],
  },
  dm: {
    to: 'write messages',
    closed: 'Private messages are closed right now',
    open: (c) => c.flags.dm && limitsOf(c, ...FEATURE_LIMITS.dm) !== null,
    needs: ['account', 'username', 'verify', 'inbox', 'mute'],
  },
  matchText: {
    to: 'type messages',
    closed: 'Typed messages are unavailable right now',
    open: (c) => limitsOf(c, ...FEATURE_LIMITS.mchat) !== null,
    needs: ['account', 'verify', 'inbox', 'mute', 'premium'],
  },
  friends: {
    to: 'add friends',
    closed: 'Friend requests are unavailable right now',
    open: (c) => limitsOf(c, ...FEATURE_LIMITS.fr) !== null,
    needs: ['account', 'username', 'verify', 'inbox'],
  },
  report: {
    to: 'report players',
    closed: 'Reports are unavailable right now',
    open: (c) => limitsOf(c, ...FEATURE_LIMITS.rep) !== null,
    needs: ['account', 'verify', 'inbox'],
  },
};

const ACCOUNT_PAGE: Route = { name: 'account' };
/** What is missing can't be said yet: the servers have not answered. */
export const LOADING: Missing = { what: 'loading', text: 'One moment…', route: null };
/** What a player without premium reads where it would type to its opponent. */
export const PREMIUM_LOCK = 'Premium members can write to their opponent';

/**
 * Whether a mute, a ban or premium with this end holds at `now`. As for the rules, only a number does: an end
 * that staff typed in the console in quotes is a text, which the rules take as none at all.
 */
const inForce = (end: unknown, now: number): boolean => typeof end === 'number' && end > now;

const CHECKS: Readonly<Record<Need, (facts: GateFacts, to: string) => Missing | null>> = {
  account: ({ account }, to) =>
    account.step === 'loading' ? LOADING
      : account.email !== null ? null
        : { what: 'account', text: `${account.signedOut ? 'Sign in again' : 'Create an account'} to ${to}`, route: ACCOUNT_PAGE },
  username: ({ account }, to) =>
    account.username !== null ? null : { what: 'username', text: `Choose a username to ${to}`, route: ACCOUNT_PAGE },
  verify: ({ account }, to) =>
    account.verified ? null : { what: 'verify', text: `Verify your email to ${to}`, route: ACCOUNT_PAGE },
  inbox: ({ account }, to) =>
    account.inbox === 'mine' ? null
      : account.inbox === 'checking' ? LOADING
        : { what: 'inbox', text: `You can't ${to} with this email address`, route: ACCOUNT_PAGE },
  ban: ({ ban, now }, to) =>
    ban === undefined ? LOADING
      : ban === null || !inForce(ban.until, now) ? null
        : { what: 'ban', text: `You can't ${to} ${ban.until >= SANCTION_FOREVER ? 'any more' : `until ${timeText(ban.until, now)}`}${reason(ban.why)}`, route: null },
  mute: ({ mute, now }) =>
    mute === undefined ? LOADING
      : mute === null || !inForce(mute.mu, now) ? null
        : { what: 'mute', text: `You're muted ${mute.mu >= SANCTION_FOREVER ? 'permanently' : `until ${timeText(mute.mu, now)}`}${reason(mute.why)}`, route: null },
  disputes: ({ disputes, config }) => {
    if (disputes === undefined) return LOADING;
    const n = disputes?.n ?? 0;
    if (n < (config?.limits.maxOpenDisputes ?? 0)) return null;
    return { what: 'disputes', text: `Ranked is paused while ${n === 1 ? 'one of your games is' : `${n} of your games are`} being reviewed`, route: null };
  },
  pending: ({ pending }) =>
    pending === undefined ? LOADING
      : pending === null ? null
        : { what: 'pending', text: 'Your last ranked match is still being settled', route: null },
  limit: ({ rating, config, now }) => {
    if (rating === undefined) return LOADING;
    const perDay = config?.limits.rankedPerDay ?? 0;
    if (rating === null || rating.dd !== utcDay(now) || rating.dn < perDay) return null;
    const reset = (utcDay(now) + 1) * DAY_MS;
    return { what: 'limit', text: `You've played today's ${perDay} ranked games. More from ${timeText(reset, now)}`, route: null };
  },
  premium: ({ premium, now }) =>
    premium === undefined ? LOADING
      : premium !== null && inForce(premium.until, now) ? null
        : { what: 'premium', text: PREMIUM_LOCK, route: null },
};

/**
 * The first thing this player still needs for `feature`, or null: go ahead. The order is the one of
 * CONTRACT.md §6.12: is it open at all, an account, a username, a verified email, its inbox, and
 * then what stands in the way for a while. A null does not promise that the write will pass (the
 * rules also look at things the player can't see), so a refusal still needs its own answer.
 */
export function firstMissing(feature: Feature, facts: GateFacts): Missing | null {
  const { to, closed, open, needs } = FEATURES[feature];
  if (!facts.config) return LOADING;
  if (!open(facts.config)) return { what: 'closed', text: closed, route: null };
  for (const need of needs) {
    const missing = CHECKS[need](facts, to);
    if (missing) return missing;
  }
  return null;
}

/** Looks again this often, for what ends with time: a mute, a ban, the day's limit, premium. */
const LOOK_AGAIN_MS = 15_000;

type RowFact = 'mute' | 'ban' | 'disputes' | 'pending' | 'rating' | 'premium';
const ROWS: Readonly<Partial<Record<Need, { readonly fact: RowFact; readonly path: (uid: string) => string }>>> = {
  mute: { fact: 'mute', path: mutePath },
  ban: { fact: 'ban', path: rankedBanPath },
  disputes: { fact: 'disputes', path: rkDzPath },
  pending: { fact: 'pending', path: rkPendPath },
  limit: { fact: 'rating', path: ratingPath },
  premium: { fact: 'premium', path: premiumPath },
};

/**
 * Follows firstMissing() for this page's player: calls `listener` at once and whenever the answer
 * changes. The player's own rows are read only once the account itself is complete. Returns the
 * function that stops it.
 */
export function watchMissing(
  ctx: Pick<OnlineContext, 'client' | 'uid' | 'serverNow'>,
  feature: Feature,
  listener: (missing: Missing | null) => void,
): () => void {
  const { client, uid, serverNow } = ctx;
  const { onValue, ref } = client.sdk.database;
  const account = accountOf(ctx);
  const config = configOf(client);
  const rows: Partial<Record<RowFact, unknown>> = {};
  const offs: Array<() => void> = [];
  let last: string | null = null;
  let following = false;

  const followRows = () => {
    if (following || !isPoster(account.state)) return;
    following = true;
    for (const need of FEATURES[feature].needs) {
      const row = ROWS[need];
      if (!row) continue;
      const set = (value: unknown) => {
        rows[row.fact] = value;
        update();
      };
      offs.push(onValue(ref(client.db, row.path(uid)), (snap) => set(snap.val()), (error) => {
        console.warn(`[scape] ${row.fact} could not be read:`, error);
        set(null); // the rules still have the last word
      }));
    }
  };
  const update = () => {
    followRows();
    const missing = firstMissing(feature, {
      ...(rows as Partial<GateFacts>), // the rules keep their shape; what the console writes may lack a reason
      account: account.state,
      config: config.settled ? config.value : undefined,
      now: serverNow(),
    });
    const key = missing ? `${missing.what} ${missing.text}` : '';
    if (key === last) return;
    last = key;
    listener(missing);
  };

  offs.push(account.subscribe(update), config.subscribe(update));
  const timer = setInterval(update, LOOK_AGAIN_MS);
  return () => {
    clearInterval(timer);
    for (const off of offs.splice(0)) off();
  };
}

/**
 * A sanction's reason in the player's sentence. Staff wrote it, and the rules take any string there,
 * so it is shown as every other stored text is (SOCIAL.md §6.5): through displayText(), which takes
 * out what could turn the sentence around. A reason with nothing left to see is no reason.
 */
const reason = (why: string | undefined): string => {
  const shown = typeof why === 'string' ? displayText(why).trim() : EMPTY_TEXT;
  return shown === EMPTY_TEXT ? '' : ` (${shown})`;
};

// ── What can go wrong ─────────────────────────────────────────────────────────

/** Passwords have at least this many characters. The server would take six. */
export const PASSWORD_MIN = 8;

const PROBLEMS = {
  email: "That doesn't look like an email address. Check it for typing mistakes.",
  'email-in-use': 'This email already has a Scape account. Sign in to that account instead.',
  'password-short': `A password needs ${PASSWORD_MIN} characters or more.`,
  'password-weak': 'That password is too easy to guess. Choose a longer one.',
  'username-format': 'A username has 3 to 16 letters, digits or _, and does not begin with "guest".',
  'username-taken': 'That name is taken, or looks too much like one that is. Try another.',
  'username-reserved': 'That name is reserved. Try another.',
  'username-kept': 'You already have a username. It stays with your account.',
  'wrong-login': 'That email and password do not match a Scape account. Check both, or use "Forgot your password?".',
  disabled: 'This account has been switched off. You can still play as a guest.',
  'too-many': 'Too many tries. Wait a few minutes, then try again.',
  quota: 'Scape has reached a limit for today. Try again later, tomorrow at the latest.',
  'mail-wait': 'An email is on its way. You can send another one in a minute.',
  offline: 'No connection. Check your internet and try again.',
  'match-running': 'You are in a match. Finish or concede it first.',
  'result-open': "Your last ranked match is still being settled. Try again in a moment, so that it isn't lost.",
  changed: 'Your sign-in has changed, perhaps in another tab. This page loads again in a moment.',
  unknown: 'Something went wrong. Try again.',
} as const;

export type AccountProblem = keyof typeof PROBLEMS;

/** Why something did not work. `message` is for the player, `problem` for the code. */
export class AccountError extends Error {
  readonly problem: AccountProblem;
  constructor(problem: AccountProblem, detail = '') {
    super(`${PROBLEMS[problem]}${detail}`);
    this.name = 'AccountError';
    this.problem = problem;
  }
}

/** The Auth SDK's codes. A wrong password and an unknown address get the same answer, on purpose. */
const AUTH_CODES: Readonly<Record<string, AccountProblem>> = {
  'auth/invalid-email': 'email',
  'auth/missing-email': 'email',
  'auth/email-already-in-use': 'email-in-use',
  'auth/credential-already-in-use': 'email-in-use',
  'auth/missing-password': 'password-short',
  'auth/weak-password': 'password-weak',
  'auth/password-does-not-meet-requirements': 'password-weak',
  'auth/invalid-credential': 'wrong-login',
  'auth/wrong-password': 'wrong-login',
  'auth/user-not-found': 'wrong-login',
  'auth/user-disabled': 'disabled',
  'auth/too-many-requests': 'too-many',
  'auth/quota-exceeded': 'quota', // the project's emails of the day, above all
  'auth/network-request-failed': 'offline',
  'auth/user-token-expired': 'changed', // the SDK signs the user out, and auth.ts loads the page again
};

/** Any error as an AccountError. An unknown one keeps its code, and nothing else of it. */
export function accountErrorOf(error: unknown): AccountError {
  if (error instanceof AccountError) return error;
  if (error instanceof NoAnswer) return new AccountError('offline');
  const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : '';
  const problem = AUTH_CODES[code];
  if (problem) return new AccountError(problem);
  return new AccountError('unknown', /^[\w/-]{1,60}$/.test(code) ? ` (${code})` : '');
}

// ── Asking the servers ────────────────────────────────────────────────────────

/** A call to the server, with its error in the player's words. */
export async function ask<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await answered(call());
  } catch (error) {
    throw accountErrorOf(error);
  }
}

/** The database keeps a write made offline and sends it later, when nobody expects it any more. */
export function needConnection(client: FirebaseClient): void {
  if (ownPresence(client)?.isConnected() === false) throw new AccountError('offline');
}

// ── The page's account ────────────────────────────────────────────────────────

export interface NewAccount {
  readonly email: string;
  readonly password: string;
  readonly username: string;
}

/** The account was made. What did not work belongs to the steps after that, and can be done later. */
export interface Created {
  /** null when the email with the link is on its way. */
  readonly mail: AccountError | null;
  /** null when the username is the player's. */
  readonly username: AccountError | null;
}

export type MailKind = 'verify' | 'reset';

export interface PageAccount {
  /** The account as it is now. */
  readonly state: Account;
  /** Calls `listener` at once and on every change. Returns the function that stops it. */
  subscribe(listener: (account: Account) => void): () => void;

  /** Why this username can't be claimed, or null when it is free. For a hint beside the field. */
  checkUsername(name: string): Promise<AccountProblem | null>;
  /**
   * Makes the guest an account: same uid, so every match stays. Rejects when there is no account
   * yet; once there is one, resolves and says what is left to do.
   */
  create(input: NewAccount): Promise<Created>;
  /** Claims a username, for good, and shows it to the others. */
  claimUsername(name: string): Promise<void>;
  /** Sends the email with the link again, at most once a minute. */
  sendVerification(): Promise<void>;
  /** Asks whether the link has been opened. The inbox is claimed by itself after that. */
  checkVerified(): Promise<boolean>;
  /**
   * Asks at once, then every 15 s for 10 minutes, for as long as the email is not verified.
   * (Coming back to the tab asks too, always.) Returns the function that stops it.
   */
  followVerification(): () => void;
  /** Chooses the player's picture: in the profile, or on this device while there is none. The others see it too. */
  setPicture(picture: string): Promise<void>;
  /** Chooses the player's card back, or with null the game's own: in the profile, or on this device while there is none. */
  setSkin(skin: string | null): Promise<void>;
  /**
   * Puts the card back that this browser's guest had made into the new account's profile, once `rows`
   * (ach/{me}) has what its parts ask for. Does nothing when there is none, or when the account has its own.
   */
  handInSkin(rows: AchievementRows): Promise<void>;

  /**
   * Both refuse while a match is running or a ranked result is open. Only when nothing stands in
   * the way any more (for a sign-in, when the password was right) they end the search, take the
   * player offline and change the user. Then the page loads again. A sign-out also gives the
   * browser a new guest name (auth.ts renewGuestName); a sign-in keeps it.
   */
  signIn(email: string, password: string, mm: Pick<Matchmaker, 'cancel'>): Promise<void>;
  signOut(mm: Pick<Matchmaker, 'cancel'>): Promise<void>;
  /** Sends the link for a new password, at most once a minute. Never says whether the address is known. */
  forgotPassword(email: string): Promise<void>;
  /** ms until the next email of this kind may be sent; 0 when it may. */
  mailWait(kind: MailKind): number;
  /** The player knows that the account is signed out and plays on as a guest. */
  stayGuest(): void;
  /** Ends every listener. The page's own account (accountOf) never needs it. */
  stop(): void;
}

export interface AccountOptions {
  /** localStorage when omitted, null for none. */
  readonly store?: Pick<KeyValueStore, 'getItem' | 'setItem' | 'removeItem'> | null;
  /** Loads the page again for the next player; auth.ts endPlayer when omitted. */
  readonly reload?: () => void;
}

/** How long to wait between two emails, between two looks at the verification, and how long to look. */
export const MAIL_WAIT_MS = 60_000;
export const VERIFY_LOOK_MS = 15_000;
export const VERIFY_LOOK_FOR_MS = 600_000;
/** How long taking the player offline may hold up a sign-in or sign-out. Closing the connection does the same. */
const OFFLINE_WAIT_MS = 5_000;
/** The claim of the inbox is tried again this long after it got no answer. */
const INBOX_AGAIN_MS = 10_000;
export { ACCOUNT_MARK_KEY } from './accountMark';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

interface OwnProfile { readonly n: string; readonly i: string | null; readonly s: string | null }

const accounts = new WeakMap<FirebaseClient, PageAccount>();

/** This page's account, one for all its screens. Made on the first call; it lives as long as the page. */
export function accountOf(ctx: Pick<OnlineContext, 'client' | 'uid'>): PageAccount {
  let account = accounts.get(ctx.client);
  if (!account) accounts.set(ctx.client, (account = createAccount(ctx)));
  return account;
}

/** Most code wants accountOf(). */
export function createAccount(
  { client, uid }: Pick<OnlineContext, 'client' | 'uid'>,
  options: AccountOptions = {},
): PageAccount {
  const { auth: authSdk, database: db } = client.sdk;
  const store = options.store === undefined ? browserStore() : options.store;
  const reload = options.reload ?? (() => endPlayer(client));
  const root = () => db.ref(client.db);

  const signedIn = client.auth.currentUser;
  let isAccount = signedIn?.isAnonymous === false;
  let email: string | null = isAccount ? signedIn!.email : null;
  /** Nothing about an account is certain before its token has been read. */
  let tokenRead = !isAccount;
  let verified = false;
  let inbox: InboxState = 'checking';
  /** undefined until the server has answered. */
  let profile: OwnProfile | null | undefined;
  let stopped = false;
  const mailAt: Record<MailKind, number> = { verify: 0, reset: 0 };

  const listeners = new Listeners<[Account]>('the account');
  let state = read();

  function read(): Account {
    const step: AccountStep =
      !tokenRead ? 'loading'
        : !isAccount ? 'guest'
          : profile === undefined ? 'loading'
            : profile === null ? 'username'
              : !verified ? 'verify'
                : inbox === 'mine' ? 'ready' : 'inbox';
    const kept = keptSkin(store);
    // An account without a card back has the one that this browser's guest had made, until it is handed in.
    const skin = profile?.s ?? (profile && kept.of !== null ? null : kept.skin);
    return {
      step,
      username: profile?.n ?? null,
      // Until the server has answered, the one that the page started with (auth.ts).
      picture: profile ? profile.i : isAccount && profile === undefined ? ownPresence(client)?.picture ?? null : getGuestPicture(store),
      skin,
      shownSkin: skin !== null && (kept.of === uid || locksOf(skin).length === 0) ? skin : null,
      email,
      verified,
      inbox,
      signedOut: !isAccount && readMark(),
    };
  }

  function publish(): void {
    const next = read();
    if (stopped || JSON.stringify(next) === JSON.stringify(state)) return;
    state = next;
    listeners.tell(state);
  }

  // ── The mark of a signed-in browser ──

  function readMark(): boolean {
    return hasAccountMark(store);
  }
  function setMark(on: boolean): void {
    try {
      if (on) store?.setItem(ACCOUNT_MARK_KEY, '1');
      else store?.removeItem(ACCOUNT_MARK_KEY);
    } catch {
      // Not remembered; nothing depends on it.
    }
  }

  /** The signed-in user, if it is still this page's player. */
  function me(): User {
    const user = client.auth.currentUser;
    if (!user || user.uid !== uid) throw new AccountError('changed');
    return user;
  }

  // ── The token: an account or not, verified or not ──

  async function readToken(user: User): Promise<void> {
    const { claims, signInProvider } = await user.getIdTokenResult();
    isAccount = signInProvider === 'password';
    email = isAccount ? user.email : null;
    // The token's claim, never user.emailVerified, which is ahead of it (VERDICT-P1 B1).
    verified = isAccount && claims.email_verified === true;
    tokenRead = true;
    if (isAccount) setMark(true);
    publish();
    if (verified && inbox === 'checking') void claimInbox();
  }

  // A new token, here or from another tab. (Another player: auth.ts has the page loaded again.)
  const offToken = authSdk.onIdTokenChanged(client.auth, (user) => {
    if (user?.uid !== uid || stopped) return;
    readToken(user).catch((error: unknown) => {
      console.warn('[scape] account: the sign-in could not be read:', accountErrorOf(error).message);
    });
  });

  let checking: Promise<boolean> | null = null;
  function checkVerified(): Promise<boolean> {
    checking ??= (async () => {
      const user = me();
      await ask(() => user.reload());
      // This only tells whether a new token is worth asking for; the token decides.
      if (!user.emailVerified) return false;
      await ask(() => user.getIdToken(true));
      await readToken(user);
      return verified;
    })().finally(() => { checking = null; });
    return checking;
  }

  /** Asks without anybody waiting for it: the next look, or the button, tells what is wrong. */
  function look(): void {
    if (isAccount && !verified && !stopped) checkVerified().catch(() => {});
  }
  const onVisible = () => { if (document.visibilityState !== 'hidden') look(); };
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible);

  // ── The profile: username, picture and card back ──

  /** While a claim is under way the SDK already shows our own write, so what it says waits here. */
  let held: { profile: OwnProfile | null | undefined } | null = null;
  /** The same for the card back: the device's copy waits for the answer, or a refusal would cost a guest's. */
  let savingSkin = false;

  const offProfile = db.onValue(
    db.ref(client.db, profilePath(uid)),
    (snap) => {
      const value: unknown = snap.val();
      const { n, i, s } = (value ?? {}) as { n?: unknown; i?: unknown; s?: unknown };
      const next = typeof n === 'string' && USERNAME_RE.test(n) ? { n, i: isPicture(i) ? i : null, s: isSkin(s) ? s : null } : null;
      if (held) held.profile = next;
      else void setProfile(next);
    },
    (error) => console.warn('[scape] account: your profile could not be read:', error),
  );

  async function setProfile(next: OwnProfile | null): Promise<void> {
    profile = next;
    if (next && !savingSkin && (next.s !== null || keptSkin(store).of !== null)) keepSkin({ of: uid, skin: next.s }, store);
    publish();
    await tellOthers();
  }

  /** Presence carries the name and the picture too, and those of the guest again should the profile ever go. */
  async function tellOthers(): Promise<void> {
    const presence = ownPresence(client);
    if (presence?.uid !== uid) return;
    const name = profile?.n ?? getGuestName();
    const { picture } = read();
    await Promise.all([ // in one write
      presence.name === name ? null : presence.setName(name),
      presence.picture === picture ? null : presence.setPicture(picture),
    ]);
  }

  async function checkUsername(name: string): Promise<AccountProblem | null> {
    const wanted = name.trim();
    if (!isUsername(wanted)) return 'username-format';
    const path = usernamePath(usernameKey(wanted));
    const owner: unknown = (await ask(() => db.get(db.ref(client.db, path)))).val();
    return owner === null ? null : owner === USERNAME_RESERVED ? 'username-reserved' : 'username-taken';
  }

  async function claimUsername(name: string): Promise<void> {
    const wanted = name.trim();
    const user = me();
    needConnection(client);
    const hold = (held = { profile });
    try {
      for (let attempt = 1; ; attempt++) {
        const problem = await checkUsername(wanted);
        if (problem) throw new AccountError(problem);
        try {
          await answered(db.update(root(), claimUsernameUpdate(uid, wanted, db.serverTimestamp(), getGuestPicture(store) ?? undefined)));
          keepGuestPicture(null, store); // the account has it now
          return;
        } catch (error) {
          if (!isPermissionDenied(error)) throw accountErrorOf(error);
          // No reason is given. This account may have a name by now (another tab), somebody may have
          // been faster (the next check tells), or the connection still had the guest's token.
          if (hold.profile) throw new AccountError('username-kept');
          if (attempt === 2) throw new AccountError('unknown');
          await ask(() => user.getIdToken(true));
        }
      }
    } finally {
      // The server has answered by now. Only after that may presence carry the name (CONTRACT.md §4.1).
      if (held === hold) held = null;
      if (hold.profile !== undefined) await setProfile(hold.profile);
    }
  }

  async function setSkin(skin: string | null): Promise<void> {
    if (skin !== null && !isSkin(skin)) throw new AccountError('unknown');
    if (profile) {
      needConnection(client);
      savingSkin = true;
      try {
        await ask(() => db.set(db.ref(client.db, `${profilePath(uid)}/s`), skin)); // offProfile hears it at once
      } finally {
        savingSkin = false;
      }
    }
    keepSkin({ of: profile ? uid : null, skin }, store);
    publish();
  }

  async function handInSkin(rows: AchievementRows): Promise<void> {
    const { of, skin } = keptSkin(store);
    if (of !== null || skin === null || profile?.s) return; // not a guest's, or the player was faster
    if (locksOf(skin).every((lock) => 'rows' in lock && lock.rows.every((id) => rows[id] !== undefined))) await setSkin(skin);
  }

  async function setPicture(picture: string): Promise<void> {
    if (!isPicture(picture)) throw new AccountError('unknown');
    if (profile) {
      needConnection(client);
      await ask(() => db.set(db.ref(client.db, `${profilePath(uid)}/i`), picture)); // offProfile hears it at once
    } else {
      keepGuestPicture(picture, store);
      publish();
      await tellOthers();
    }
  }

  // ── The inbox ──

  let inboxTimer: ReturnType<typeof setTimeout> | undefined;
  let claimingInbox = false;

  async function claimInbox(): Promise<void> {
    if (claimingInbox || stopped || email === null) return;
    claimingInbox = true;
    clearTimeout(inboxTimer);
    try {
      inbox = await claimedInbox(email);
    } catch {
      inboxTimer = setTimeout(() => void claimInbox(), INBOX_AGAIN_MS); // no answer: not a refusal
    } finally {
      claimingInbox = false;
      publish();
    }
  }

  async function claimedInbox(address: string): Promise<InboxState> {
    if (!isPlainEmail(address)) return 'character';
    const path = inboxPath(emailKey(address));
    // Only its owner can read it, so a refusal means: free, or somebody else's.
    const isMine = async () => {
      try {
        return (await answered(db.get(db.ref(client.db, path)))).val() === uid;
      } catch (error) {
        if (isPermissionDenied(error)) return false;
        throw error;
      }
    };
    if (await isMine()) return 'mine';
    try {
      await answered(db.update(root(), inboxClaimUpdate(uid, address)));
      return 'mine';
    } catch (error) {
      if (!isPermissionDenied(error)) throw error;
      return (await isMine()) ? 'mine' : 'taken'; // another tab of this account may have been faster
    }
  }

  // ── Emails ──

  const mailWait = (kind: MailKind) => Math.max(0, mailAt[kind] + MAIL_WAIT_MS - Date.now());

  async function sendMail(kind: MailKind, send: () => Promise<void>): Promise<void> {
    if (mailWait(kind) > 0) throw new AccountError('mail-wait');
    await ask(send);
    mailAt[kind] = Date.now();
  }

  const sendVerification = () => sendMail('verify', () => authSdk.sendEmailVerification(me()));

  async function forgotPassword(address: string): Promise<void> {
    const to = address.trim();
    if (!EMAIL_RE.test(to)) throw new AccountError('email');
    await sendMail('reset', () => authSdk.sendPasswordResetEmail(client.auth, to).catch((error: unknown) => {
      // Saying so would tell anybody who has an account here.
      if (accountErrorOf(error).problem !== 'wrong-login') throw error;
    }));
  }

  // ── Making an account ──

  async function create(input: NewAccount): Promise<Created> {
    const address = input.email.trim();
    if (!isUsername(input.username.trim())) throw new AccountError('username-format');
    if (!EMAIL_RE.test(address)) throw new AccountError('email');
    if (input.password.length < PASSWORD_MIN) throw new AccountError('password-short');
    const user = me();
    needConnection(client);
    // Before the account is made, while the player can still change anything in the form.
    const problem = await checkUsername(input.username);
    if (problem) throw new AccountError(problem);

    await ask(() => authSdk.linkWithCredential(user, authSdk.EmailAuthProvider.credential(address, input.password)));

    // The account exists. From here on nothing undoes it.
    const left = async (step: () => Promise<unknown>) => {
      try {
        await step();
        return null;
      } catch (error) {
        return accountErrorOf(error);
      }
    };
    await left(async () => {
      await ask(() => user.getIdToken(true));
      await readToken(user);
    });
    const mail = await left(sendVerification);
    const username = await left(() => claimUsername(input.username));
    return { mail, username };
  }

  // ── Another player on this page ──

  async function mayLeave(): Promise<void> {
    const [match, result] = await ask(() => Promise.all([
      readActiveMatch({ client, uid }),
      db.get(db.ref(client.db, rkPendPath(uid))).then((snap): unknown => snap.val()),
    ]));
    if (match !== null) throw new AccountError('match-running');
    if (result !== null) throw new AccountError('result-open');
  }

  async function changePlayer(mm: Pick<Matchmaker, 'cancel'>, change: () => Promise<unknown>): Promise<void> {
    me();
    await mayLeave();
    let refusal: unknown = null;
    let left = false;
    // The SDK calls this when the change is certain (the password was right) but not made yet. What is
    // taken back now is taken back by the old player. Afterwards it would be too late (VERDICT-P1 B2).
    const off = authSdk.beforeAuthStateChanged(client.auth, async () => {
      try {
        await mm.cancel();
        await mayLeave(); // the search may have ended in a match
        left = true;
        await inTime(Promise.resolve(ownPresence(client)?.stop()), OFFLINE_WAIT_MS);
        db.goOffline(client.db);
      } catch (error) {
        refusal = error;
        throw error;
      }
    });
    try {
      await ask(change);
    } catch (error) {
      if (left) reload(); // offline already, and perhaps half changed: the page starts afresh
      throw refusal ? accountErrorOf(refusal) : error;
    } finally {
      off();
    }
    reload();
  }

  return {
    get state() { return state; },
    subscribe(listener) {
      const off = listeners.add(listener);
      listener(state);
      return off;
    },
    checkUsername,
    create,
    claimUsername,
    sendVerification,
    checkVerified,
    followVerification() {
      const until = Date.now() + VERIFY_LOOK_FOR_MS;
      look();
      const timer = setInterval(() => {
        if (verified || Date.now() > until) clearInterval(timer);
        else look();
      }, VERIFY_LOOK_MS);
      return () => clearInterval(timer);
    },
    setPicture,
    setSkin,
    handInSkin,
    signIn(address, password, mm) {
      const to = address.trim();
      if (!EMAIL_RE.test(to)) return Promise.reject(new AccountError('email'));
      if (password === '') return Promise.reject(new AccountError('wrong-login'));
      return changePlayer(mm, () => authSdk.signInWithEmailAndPassword(client.auth, to, password));
    },
    async signOut(mm) {
      if (!isAccount) throw new AccountError('unknown'); // a guest could never come back
      await changePlayer(mm, async () => {
        setMark(false);
        // The lobby saw the guest name turn into the username: the next guest gets another one.
        // Kept should the sign-out fail after all: a new guest name is never wrong.
        renewGuestName(store);
        await authSdk.signOut(client.auth);
        achievementsOfPage().clear(); // the next guest has none yet
        clearLineage(store); // nor what Willow learned from the account
        keepSkin(NO_SKIN, store);
      }).catch((error: unknown) => {
        setMark(true);
        throw error;
      });
    },
    forgotPassword,
    mailWait,
    stayGuest() {
      setMark(false);
      achievementsOfPage().clear(); // they were the account's
      clearLineage(store); // as was what Willow learned
      keepSkin(NO_SKIN, store);
      publish();
    },
    stop() {
      if (stopped) return;
      stopped = true;
      listeners.clear();
      clearTimeout(inboxTimer);
      offToken();
      offProfile();
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible);
    },
  };
}
