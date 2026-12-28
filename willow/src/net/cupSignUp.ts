// Signing up for the Saturday Cup (docs/multiplayer/CONTRACT.md §4.17) as this page knows it: how many
// have, which everybody may see, and whether this player has. It says that a player is coming, no more:
// every ranked game in the cup's hours counts, and the first one that is handed in signs its player up
// (cup.ts).
//
// One per page. It reads only while somebody listens: one number, and for an account its own row.

import type { OnlineContext } from '../main';
import { accountOf } from './account';
import { isPermissionDenied } from './answers';
import type { Cup } from './config';
import { CUP_SIGN_UP_GAP_MS, cupCountPath, cupEntryPath, cupSignUpUpdate, cupStampPath, cupTakeBackUpdate } from './contract';
import { cupOf, type CupsNow } from './cup';
import { Listeners } from './listeners';
import { NoAnswer, answered } from './waiting';

/** Why nothing came of it: no connection, less than a minute since the last sign-up, or the server said no. */
export type SignUpProblem = 'offline' | 'early' | 'refused';

export interface CupSignUp {
  /** The cup to sign up for; null when none is planned. */
  readonly cup: Cup | null;
  /** How many have; null while it isn't known. */
  readonly count: number | null;
  /** Whether the player has; null while it isn't known, and for a guest. */
  readonly isIn: boolean | null;
  /** A change of the player's own is on its way: until then there is no other one. */
  readonly busy: boolean;
  /** The server has not answered it in time. The SDK keeps it, and sends it again once the line is back. */
  readonly unanswered: boolean;
  /** Calls `listener` on every change. Returns the function that stops it. */
  subscribe(listener: () => void): () => void;
  /** Signs the player up, or takes it back. Resolves with what went wrong, or null, also when it is `unanswered`. Never rejects. */
  change(isIn: boolean): Promise<SignUpProblem | null>;
  /** For tests; a page keeps it. */
  stop(): void;
}

/** The one that is on, until its hours are over, and then the next one. */
export const cupToJoin = ({ begun, next }: CupsNow, now: number): Cup | null => (begun && now < begun.to ? begun : next);

/** A change takes at least this long, so that a double click doesn't take back at once what it has done. */
const DOUBLE_CLICK_MS = 500;

type Context = Pick<OnlineContext, 'client' | 'uid' | 'presence' | 'serverNow'>;
const pages = new WeakMap<OnlineContext['client'], CupSignUp>();

/** This page's one, for all its screens. Made on the first call. */
export function cupSignUpOf(ctx: Context): CupSignUp {
  let signUp = pages.get(ctx.client);
  if (!signUp) pages.set(ctx.client, (signUp = openSignUp(ctx)));
  return signUp;
}

function openSignUp({ client, uid, presence, serverNow }: Context): CupSignUp {
  const { get, onValue, ref, serverTimestamp, update } = client.sdk.database;
  const page = cupOf({ client, uid });
  const account = accountOf({ client, uid });
  const listeners = new Listeners('the cup\'s sign-ups');
  let cup: Cup | null = null;
  let count: number | null = null;
  let isIn: boolean | null = null;
  let changing = false;
  let unanswered = false;
  /** What is read now: the cup, and whether the player's row too. */
  let reading = '';
  const offs: Array<() => void> = [];

  function follow(path: string, take: (value: unknown) => void): void {
    offs.push(onValue(ref(client.db, path), (snap) => {
      take(snap.val());
      listeners.tell();
    }, (error) => console.warn(`[scape] cup: ${path} could not be read:`, error)));
  }

  /** Another cup, another account, or the first or the last listener. */
  function look(): void {
    const next = cupToJoin(page.now, serverNow());
    if (next?.k !== cup?.k) count = isIn = null;
    cup = next;
    const { step } = account.state;
    const k = listeners.size > 0 ? cup?.k : undefined;
    const own = k !== undefined && step !== 'loading' && step !== 'guest';
    if (reading !== `${k} ${own}`) {
      reading = `${k} ${own}`;
      for (const off of offs.splice(0)) off();
      if (k !== undefined) follow(cupCountPath(k), (n) => { count = typeof n === 'number' ? Math.max(0, n) : 0; });
      if (own) follow(cupEntryPath(k, uid), (at) => { isIn = at !== null; });
    }
    listeners.tell();
  }

  async function send(k: string, to: boolean): Promise<SignUpProblem | null> {
    let sent: Promise<void> | null = null;
    try {
      if (to) {
        const last: unknown = (await answered(get(ref(client.db, `${cupStampPath(uid)}/at`)))).val();
        if (typeof last === 'number' && serverNow() - last < CUP_SIGN_UP_GAP_MS) return 'early';
      }
      sent = update(ref(client.db), to ? cupSignUpUpdate(k, uid, serverTimestamp()) : cupTakeBackUpdate(k, uid));
      await answered(sent);
      return null;
    } catch (error) {
      if (!isPermissionDenied(error)) console.warn('[scape] cup: your sign-up could not be changed:', error);
      if (sent !== null && error instanceof NoAnswer) {
        unanswered = true;
        const over = () => {
          unanswered = false;
          listeners.tell();
        };
        void sent.then(over, over);
        return null;
      }
      // In another tab the player may have done the same a moment ago.
      return isIn === to ? null : presence.isConnected() ? 'refused' : 'offline';
    }
  }

  const stops = [page.subscribe(look), account.subscribe(look)];
  return {
    get cup() { return cup; },
    get count() { return count; },
    get isIn() { return isIn; },
    get busy() { return changing || unanswered; },
    get unanswered() { return unanswered; },
    subscribe(listener) {
      const off = listeners.add(listener);
      look();
      return () => {
        off();
        look();
      };
    },
    async change(to) {
      if (cup === null || changing || unanswered) return null;
      if (!presence.isConnected()) return 'offline'; // the SDK would keep it, and send it when nobody expects it any more
      changing = true;
      listeners.tell();
      const [problem] = await Promise.all([send(cup.k, to), new Promise((resolve) => setTimeout(resolve, DOUBLE_CLICK_MS))]);
      changing = false;
      listeners.tell();
      return problem;
    },
    stop() {
      for (const off of [...stops, ...offs.splice(0)]) off();
    },
  };
}
