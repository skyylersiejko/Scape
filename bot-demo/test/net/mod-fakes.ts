// The rules of mutes, reports, the moderation log, lobby deletions, the switches, the news and premium
// as SOCIAL.md §4.8-§4.12 and CONTRACT.md §4.14 state them, for the fake database of chat-fakes.ts, and pages that can make push ids.
// Not a test file. The real rules are tested by test/rules and by mod.emulator.test.ts.
import type { OnlineContext } from '../../src/main';
import { emailKey, utcDay } from '../../src/net/contract';
import type { FirebaseClient } from '../../src/net/firebase';
import { RINGS, type Rings } from '../../src/net/social-contract';
import { chatReads, type Asked, type FakePage, type FakeServer } from './chat-fakes';
import { friendsRules } from './friends-fakes';

/** A poster in the fakes: poster() of chat-fakes claimed the inbox, and the page's token says verified. */
function isPoster(server: FakeServer, root: Asked['root'], uid: string): boolean {
  return root(`em/${emailKey(`${uid.toLowerCase()}@test.invalid`)}`) === uid
    && server.pages.some((page) => page.uid === uid && page.world.user?.token.verified === true);
}

const ACTS_OF_MODS = ['mute', 'unmute', 'del'];

/** friendsRules() plus moderation. */
export function modRules(server: FakeServer, rings: Rings = RINGS) {
  const friends = friendsRules(server, rings);
  return (asked: Asked): boolean => {
    if (!friends(asked)) return false;
    const { uid, updates, root, next, now } = asked;
    const admin = root(`admins/${uid}`) === true;
    const staff = admin || root(`mods/${uid}`) === true;
    const limit = (name: string): number => root(`config/limits/${name}`) ?? Number.NaN;
    const meta = (mid: string) => root(`matches/${mid}/meta`);
    const between = (x: unknown, y: unknown, tgt: string) => (x === uid && y === tgt) || (y === uid && x === tgt);
    const quoted = (base: string, report: Record<string, any>) => {
      const stored = root(base);
      return stored?.s === report.s && stored.by === report.tgt && stored.t === report.q;
    };
    for (const path of Object.keys(updates)) {
      const [top, a, b, c] = path.split('/');
      const value = next(path);
      if (top === 'mod' && a === 's') {
        if (!staff || value === null || b === uid || root(`admins/${b}`) === true || (!admin && root(`mods/${b}`) === true)) return false;
        const entry = next(`mod/log/${value.log}`);
        if (typeof value.log !== 'string' || value.log.startsWith('g') || root(`mod/log/${value.log}`) !== null) return false;
        if (!entry || entry.by !== uid || entry.tgt !== b || entry.mu !== value.mu || entry.why !== value.why) return false;
        if (entry.act !== (value.mu === now ? 'unmute' : 'mute') || value.mu < now || value.at !== now) return false;
      }
      if (top === 'mod' && a === 'log') {
        if (!staff || root(path) !== null || value === null || value.by !== uid || value.at !== now) return false;
        if (!admin && !ACTS_OF_MODS.includes(value.act)) return false;
        if (value.act === 'mute' || value.act === 'unmute') {
          const row = next(`mod/s/${value.tgt}`);
          if (!row || row.log !== b || row.mu !== value.mu || row.why !== value.why) return false;
        } else if (value.act === 'del') {
          const slot = `chat/g/m/${value.slot}`;
          if (b !== `g${value.s}` || value.slot !== `k${value.s % rings.lobby}` || next(slot) !== null || !quoted(slot, value)) return false;
        } else if (value.act === 'flag') {
          if (next(`config/flags/${value.tgt}`) !== value.v) return false;
        } else if (value.act === 'news') {
          const row = next(`config/news/${value.tgt}`);
          if (!row || row.log !== b || row.t !== value.t || row.end !== value.end) return false;
        } else if (value.act === 'prem') {
          const row = next(`premium/${value.tgt}`);
          if (!row || row.log !== b || row.until !== value.until || row.why !== value.why) return false;
        } else {
          return false; // the acts of other parts are not faked here
        }
      }
      if (top === 'chat' && a === 'g' && b === 'm' && value === null) {
        const stored = root(path);
        if (!staff || stored === null || next(`mod/log/g${stored.s}`)?.by !== uid) return false;
      }
      if (top === 'premium') {
        // Whole rows only, as the client writes them; the entry is checked from its own side above.
        if (!admin || b !== undefined || value === null || value.by !== uid || value.at !== now || value.until < now) return false;
        if (typeof value.log !== 'string' || root(`mod/log/${value.log}`) !== null || next(`mod/log/${value.log}`)?.act !== 'prem') return false;
      }
      if (top === 'config' && a === 'flags' && (!admin || value === null)) return false;
      if (top === 'config' && a === 'news' && (!admin || value === null || value.from > value.end || next(`mod/log/${value.log}`)?.act !== 'news')) return false;
      if (top === 'mod' && a === 'reports') {
        if (c === 'done') {
          if (!staff || root(path) !== null || root(`mod/reports/${b}`) === null || value?.by !== uid || value.at !== now || !['acted', 'dismissed'].includes(value.r)) return false;
          continue;
        }
        if (root(path) !== null || value === null || value.by !== uid || value.tgt === uid || value.at !== now || value.done !== undefined) return false;
        const [old, row] = [root(`rate/${uid}/rep`), next(`rate/${uid}/rep`)];
        const day = utcDay(now);
        if (!(row?.at === now && row.d === day && row.x === b && row.n === (old?.d === day ? old.n + 1 : 1) && row.n <= limit('repDay')
          && (!old || now - old.at >= limit('repMs')) && old?.at !== now)) return false;
        const poster = isPoster(server, root, uid);
        const ok = {
          lobby: () => poster && quoted(`chat/g/m/${value.slot}`, value),
          dm: () => poster && between(value.lo, value.hi, value.tgt) && quoted(`dm/${value.lo}/${value.hi}/m/${value.slot}`, value),
          mchat: () => between(meta(value.mid)?.a, meta(value.mid)?.b, value.tgt) && quoted(`mchat/${value.mid}/m/${value.slot}`, value),
          name: () => poster && root(`profiles/${value.tgt}/n`) === value.q,
          player: () => between(meta(value.mid)?.a, meta(value.mid)?.b, value.tgt),
        }[value.k as string];
        if (!ok?.()) return false;
      }
    }
    return true;
  };
}

/**
 * Who may read what: staff the moderation lists, reports and the log only as their queries (not
 * one of them by its path), a player its own mute; admins premium, a player its own; the lobby as
 * its switch says; the rest anybody.
 */
export function modReads(server: FakeServer) {
  const lobby = chatReads(server);
  const admin = (uid: string) => server.value(`admins/${uid}`) === true;
  const staff = (uid: string) => admin(uid) || server.value(`mods/${uid}`) === true;
  return (path: string, uid: string): boolean => {
    if (path === 'premium' || path.startsWith('premium/')) return admin(uid) || path === `premium/${uid}`;
    if (['mod/reports', 'mod/log', 'mod/s'].includes(path)) return staff(uid);
    if (path.startsWith('mod/reports/') || path.startsWith('mod/log/')) return false;
    if (path.startsWith('mod/s/')) return staff(uid) || path === `mod/s/${uid}`;
    return lobby(path, uid);
  };
}

let pushes = 0;
/** A push id as the SDK makes them: 20 characters, beginning with '-'. */
export const nextPushId = (): string => `-Nmod${String(++pushes).padStart(15, '0')}`;

/** The page's client and context, with push() as the SDK has it. */
export function withPush(page: FakePage): { readonly client: FirebaseClient; readonly ctx: OnlineContext } {
  const database = { ...page.client.sdk.database, push: () => ({ key: nextPushId() }) };
  const client = { ...page.client, sdk: { ...page.client.sdk, database } } as unknown as FirebaseClient;
  return { client, ctx: { ...page.ctx, client } };
}
