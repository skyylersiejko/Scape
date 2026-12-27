// The rules of friends, requests, blocks, preferences, private messages and the list of chats as
// SOCIAL.md §4.5-§4.7 state them, for the fake database of chat-fakes.ts. Not a test file. The real rules are tested by
// test/rules and by friends.emulator.test.ts.
import { emailKey, utcDay } from '../../src/net/contract';
import { RINGS, TEXT_RE, type Rings } from '../../src/net/social-contract';
import { chatRules, type Asked, type FakeServer } from './chat-fakes';

/** A poster in the fakes: poster() of chat-fakes claimed the inbox, and the page's token says verified. */
function isPoster(server: FakeServer, root: Asked['root'], uid: string): boolean {
  return root(`em/${emailKey(`${uid.toLowerCase()}@test.invalid`)}`) === uid
    && server.pages.some((page) => page.uid === uid && page.world.user?.token.verified === true);
}

/** chatRules() plus friends, requests, blocks, preferences and private messages. */
export function friendsRules(server: FakeServer, rings: Rings = RINGS) {
  const chat = chatRules(rings);
  return (asked: Asked): boolean => {
    if (!chat(asked)) return false;
    const { uid, updates, root, next, now } = asked;
    const limit = (name: string): number => root(`config/limits/${name}`) ?? Number.NaN;
    const day = utcDay(now);
    const stamped = (kind: string, x: string): boolean => {
      const [old, row] = [root(`rate/${uid}/${kind}`), next(`rate/${uid}/${kind}`)];
      return row?.at === now && row.d === day && row.n === (old?.d === day ? old.n + 1 : 1) && row.n <= limit(`${kind}Day`)
        && (!old || now - old.at >= limit(`${kind}Ms`)) && row.x === x && old?.at !== now;
    };
    const poster = isPoster(server, root, uid);
    for (const path of Object.keys(updates)) {
      const [top, a, b, part] = path.split('/');
      const value = next(path);
      if (top === 'freq') {
        const [to, from] = [a, b];
        if (value === null) {
          if (uid !== to && uid !== from) return false;
          continue;
        }
        if (root(path) !== null || uid !== from || to === from || !poster) return false;
        if (typeof root(`profiles/${to}/n`) !== 'string' || root(`prefs/${to}/frOff`) === true) return false;
        if (root(`blocks/${to}/${from}`) || root(`blocks/${from}/${to}`) || root(`friends/${from}/${to}`)) return false;
        if (value.at !== now || value.n !== root(`profiles/${uid}/n`) || !stamped('fr', to)) return false;
      }
      if (top === 'friends') {
        const [u, f] = [a, b];
        if (value === null) {
          if ((uid !== u && uid !== f) || next(`friends/${f}/${u}`) !== null) return false;
          continue;
        }
        const asked = (uid === u && root(`freq/${u}/${f}`)) || (uid === f && root(`freq/${f}/${u}`));
        if (root(path) !== null || !poster || !asked || next(`friends/${f}/${u}`) === null) return false;
        if (next(`freq/${u}/${f}`) !== null || next(`freq/${f}/${u}`) !== null || value.at !== now) return false;
      }
      if (top === 'blocks') {
        if (uid !== a || a === b) return false;
        if (value !== null && (value.at !== now || !stamped('blk', b))) return false;
      }
      if (top === 'prefs') {
        if (uid !== a || (value !== null && (typeof value.frOff !== 'boolean' || typeof value.onlyFriends !== 'boolean'))) return false;
      }
      if (top === 'dml') {
        const [u, o] = [a, b];
        if (value === null || (uid !== u && uid !== o) || u === o) return false;
        const head = next(`dm/${u < o ? u : o}/${u < o ? o : u}/h`);
        if (value.s !== head?.s || head.by !== uid || head.at !== now || value.by !== uid || value.at !== now) return false;
        if (next(`dml/${o}/${u}`)?.s !== value.s || value.n !== root(`profiles/${o}/n`)) return false;
        if (uid === u && root(path) === null && !stamped('dmn', o)) return false;
      }
      if (top === 'dm') {
        const [lo, hi] = [a, b];
        if ((uid !== lo && uid !== hi) || !(lo < hi)) return false;
        const head = next(`dm/${lo}/${hi}/h`);
        if (part === 'h') {
          if (head?.s !== (root(path)?.s ?? 0) + 1 || head.by !== uid || head.at !== now) return false;
          if (next(`dm/${lo}/${hi}/m/k${head.s % rings.dm}`)?.s !== head.s) return false;
        } else {
          if (value?.s !== head?.s || value.by !== uid || value.at !== now || path !== `dm/${lo}/${hi}/m/k${value.s % rings.dm}`) return false;
          if (!poster || root('config/flags/dm') !== true || (root(`mod/s/${uid}/mu`) ?? 0) > now) return false;
          if (root(`blocks/${lo}/${hi}`) || root(`blocks/${hi}/${lo}`)) return false;
          const friends = root(`friends/${lo}/${hi}`) && root(`friends/${hi}/${lo}`);
          const open = root(`prefs/${lo}/onlyFriends`) !== true && root(`prefs/${hi}/onlyFriends`) !== true
            && next(`dml/${lo}/${hi}`)?.s === value.s && next(`dml/${hi}/${lo}`)?.s === value.s;
          if (!friends && !open) return false;
          if (typeof value.t !== 'string' || value.t.length > limit('dmMaxLen') || !TEXT_RE.test(value.t)) return false;
          if (!stamped('dm', uid === lo ? hi : lo)) return false;
        }
      }
    }
    return true;
  };
}

/** Two posters who are friends, as if one had asked and the other accepted. */
export function befriend(server: FakeServer, u: string, v: string, at = server.now() - 60_000): void {
  server.put({ [`friends/${u}/${v}`]: { at }, [`friends/${v}/${u}`]: { at } });
}

/** A request from `from` to `to`, as the server keeps it. */
export function asks(server: FakeServer, from: string, to: string, at = server.now() - 60_000): void {
  server.put({ [`freq/${to}/${from}`]: { at, n: server.value(`profiles/${from}/n`) } });
}
