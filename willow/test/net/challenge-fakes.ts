// Pages that challenge each other, on the small database of chat-fakes.ts. Not a test file.
//
// What it adds to that database: push(), an onDisconnect().remove() that the server carries out when a
// page's connection ends, and the page in its own copy, and the conditions of CONTRACT.md §4.20 as a
// client meets them. The real
// rules are tested by test/rules/challenge.test.ts and by challenge.emulator.test.ts.
import { vi } from 'vitest';
import { createChallenges, type Challenges } from '../../src/net/challenge';
import { CHALLENGE_NO, LIMITS, PROTOCOL_VERSION, isMatchId, utcDay } from '../../src/net/contract';
import { productionConfig } from '../../tools/config/lib/config.mjs';
import { FakeServer, guest, poster, settle, type Asked, type FakePage } from './chat-fakes';

export { settle };
export const { challengeMs } = LIMITS;

let mids = 0;

/** One player with a page, in the lobby. */
export interface Player {
  readonly uid: string;
  readonly name: string;
  readonly page: FakePage;
  readonly challenges: Challenges;
  /** The page's matchmaker. `on`: it is searching. */
  readonly search: { on: boolean; cancel: ReturnType<typeof vi.fn<() => Promise<void>>> };
  /** Holds on the connection. */
  holds: number;
  /** What the module reported. */
  readonly errors: Array<readonly [error: unknown, what: string]>;
  /** Ends the connection; the server hears of it at once, or only when told: `late()`. */
  drop(o?: { late?: boolean }): Promise<void>;
  late(): void;
  back(): Promise<void>;
}

export class Friends {
  readonly server = new FakeServer();
  private readonly uids: string[] = [];

  constructor() {
    this.server.rule = challengeRules;
    this.server.put({ config: productionConfig() });
  }

  /** A player with an account, who is friends with everybody in the test; or a guest. */
  async player(name: string, account = true): Promise<Player> {
    const { server } = this;
    const uid = `u${name}`;
    const page = (account ? poster : guest)(server, uid, name);
    const online = (on: boolean) => server.put({ [`presence/${uid}`]: { on, at: server.now(), n: name, st: 'lobby' } });
    const armed = new Set<string>();
    let left: string[] = [];
    Object.assign(page.client.sdk.database, {
      push: () => ({ key: `-Mfake${String(++mids).padStart(14, '0')}` }),
      onDisconnect: ({ path }: { path: string }) => ({
        remove: async () => {
          page.log.push(`armed ${path}`);
          armed.add(path);
        },
        update: async () => {},
        cancel: async () => void armed.delete(path),
      }),
    });
    const search: Player['search'] = { on: false, cancel: vi.fn(async () => { search.on = false; }) };
    const player: Player = {
      uid, name, page, search, holds: 0, errors: [],
      challenges: undefined as unknown as Challenges,
      drop: async ({ late = false } = {}) => {
        left = [...armed];
        armed.clear();
        page.setConnected(false);
        page.playAlone(Object.fromEntries(left.map((path) => [path, null])));
        if (!late) player.late();
        await settle(0);
      },
      late: () => {
        server.put(Object.fromEntries(left.map((path) => [path, null])));
        if (!page.presence.isConnected()) online(false);
        left = [];
      },
      back: async () => {
        page.setConnected(true);
        online(true);
        await settle();
      },
    };
    const challenges = createChallenges(page.ctx, {
      search: { searching: () => search.on, cancel: search.cancel },
      retainOnline: () => {
        player.holds += 1;
        return () => void (player.holds -= 1);
      },
      onError: (error, what) => void player.errors.push([error, what]),
    });
    Object.assign(player, { challenges });
    online(true);
    server.put(Object.fromEntries(this.uids.flatMap((other) => [[`friends/${uid}/${other}`, { at: 1 }], [`friends/${other}/${uid}`, { at: 1 }]])));
    this.uids.push(uid);
    await settle();
    return player;
  }

  /** Every match that was made: its id and its two players. */
  matches(): Array<[mid: string, a: string, b: string]> {
    return Object.entries((this.server.value('matches') ?? {}) as Record<string, any>).map(([mid, { meta }]) => [mid, meta.a, meta.b]);
  }
}

/** What the server asks of a challenge, of the answer, of the match and of a join (test/rules has the rest). */
export function challengeRules({ uid, updates, root, next, now }: Asked): boolean {
  const limit = (name: string): number => root(`config/limits/${name}`) ?? Number.NaN;
  const open = root('config/flags/challenge') === true;
  const waits = (read: Asked['root'], who: string) => read(`mm/q/${who}`) !== null || read(`mm/r/${who}`) !== null;
  const friends = (x: string, y: string) => root(`friends/${x}/${y}`) !== null && root(`friends/${y}/${x}`) !== null;
  return Object.keys(updates).every((path) => {
    const [top, id, child, last] = path.split('/');
    const [old, row] = [root(path), next(path)];
    if (top === 'chal' && child === undefined) {
      if (row === null) return uid === id || old?.to === uid || old === null && uid === id;
      const [before, stamp] = [root(`rate/${uid}/chal`), next(`rate/${uid}/chal`)];
      const day = utcDay(now);
      return open && uid === id && row.at === now && row.v === PROTOCOL_VERSION && row.r === undefined && row.n === root(`profiles/${uid}/n`)
        && friends(uid, row.to) && root(`active/${uid}`) === null && root(`active/${row.to}`) === null
        && !waits(next, uid) && !waits(root, row.to)
        && stamp?.at === now && stamp.x === row.to && stamp.d === day && stamp.n === (before?.d === day ? before.n + 1 : 1) && stamp.n <= limit('chalDay')
        && (!before || now - before.at >= limit('chalMs')) && (before?.x !== row.to || now - before!.at >= limit('chalAgainMs'));
    }
    if (top === 'chal' && child === 'r') {
      if (old !== null || root(`chal/${id}/to`) !== uid) return false;
      return row === CHALLENGE_NO || (isMatchId(row) && next(`matches/${row}/meta/a`) === uid && next(`matches/${row}/meta/b`) === id);
    }
    if (top === 'matches' && child === 'meta') {
      const asked = root(`chal/${row.b}`);
      return open && old === null && row.a === uid && row.mode === 'casual' && row.v === PROTOCOL_VERSION
        && asked?.to === uid && asked.r === undefined && now - asked.at < challengeMs && next(`chal/${row.b}/r`) === id
        && friends(uid, row.b) && root(`presence/${row.b}/on`) === true
        && [uid, row.b].every((who) => root(`active/${who}`) === null && next(`active/${who}`) === id && !waits(next, who));
    }
    if (top === 'mm') return row === null ? uid === child : uid === child && last === undefined && root(`active/${uid}`) === null && next(`chal/${uid}`) === null;
    return true;
  });
}
