// Reload and rejoin (CONTRACT.md §6.10, §4.3) on an in-memory database that
// answers like the rules: a match that is gone cannot be read, and a lock can
// be deleted only once its match is gone or has a result (a void is one).
import { describe, expect, it } from 'vitest';
import type { FirebaseClient } from '../../../src/net/firebase';
import { PROTOCOL_VERSION, SECRET_STORAGE_PREFIX, activePath, metaPath } from '../../../src/net/contract';
import { memoryStore } from '../../../src/net/store';
import { readActiveMatch, resumeActiveMatch, watchActiveMatch } from '../../../src/match/online/rejoin';
import { SECRET_AT_STORAGE_PREFIX } from '../../../src/match/online/storage';
import { quietLog } from './fixtures';

const ME = 'alice1';
const MID = '-MmatchResRejoin0001';
const OTHER_MID = '-MmatchResRejoin0002';

type Listener = { cb: (snap: { val(): unknown }) => void; err?: (e: Error) => void };

const denied = () => Object.assign(new Error('PERMISSION_DENIED: Permission denied'), { code: 'PERMISSION_DENIED' });

/**
 * The paths rejoin touches. `matches` holds which matches exist (and whether
 * they have a result); reading a missing match's meta is refused, as the read
 * rule on matches/{mid} needs the meta.
 */
function fakeDb(init: { lock?: string | null; matches?: Record<string, { result?: boolean; void?: boolean }> } = {}) {
  let lock: string | null = init.lock ?? null;
  const matches = new Map(Object.entries(init.matches ?? {}));
  const listeners = new Set<Listener>();
  /** On matches/{mid}/result/void, by mid. */
  const voidListeners = new Map<string, Set<Listener>>();
  const log: string[] = [];
  let offline = false;
  const fire = () => {
    for (const l of [...listeners]) l.cb({ val: () => lock });
  };
  const voidOf = (mid: string) => (matches.get(mid)?.void ? { why: 'noshow', at: 1 } : null);
  const database = {
    ref: (_db: unknown, path: string) => ({ path }),
    get: async (r: { path: string }) => {
      log.push(`get ${r.path}`);
      if (offline) throw new Error('Error: Client is offline.');
      if (r.path === activePath(ME)) return { val: () => lock };
      const m = /^matches\/([^/]+)\/meta$/.exec(r.path);
      if (m) {
        if (!matches.has(m[1])) throw denied();
        return { val: () => ({ a: ME, b: 'bob2', mode: 'casual', v: PROTOCOL_VERSION, at: 1 }) };
      }
      throw new Error(`unexpected get ${r.path}`);
    },
    remove: async (r: { path: string }) => {
      log.push(`remove ${r.path}`);
      if (r.path !== activePath(ME)) throw new Error(`unexpected remove ${r.path}`);
      // §4.3: the owner may delete it once the match is gone or has a result.
      if (lock !== null && matches.has(lock) && !matches.get(lock)!.result && !matches.get(lock)!.void) throw denied();
      lock = null;
      fire();
    },
    onValue: (r: { path: string }, cb: Listener['cb'], err?: Listener['err']) => {
      const l: Listener = { cb, err };
      const voided = /^matches\/([^/]+)\/result\/void$/.exec(r.path);
      if (voided) {
        // As the read rule on matches/{mid}: refused (and the listener cancelled) once the match is gone.
        const mid = voided[1];
        const all = voidListeners.get(mid) ?? new Set<Listener>();
        voidListeners.set(mid, all);
        all.add(l);
        queueMicrotask(() => {
          if (!all.has(l)) return;
          if (matches.has(mid)) cb({ val: () => voidOf(mid) });
          else {
            all.delete(l);
            err?.(denied());
          }
        });
        return () => void all.delete(l);
      }
      if (r.path !== activePath(ME)) throw new Error(`unexpected listener ${r.path}`);
      listeners.add(l);
      queueMicrotask(() => {
        if (listeners.has(l)) cb({ val: () => lock });
      });
      return () => void listeners.delete(l);
    },
  };
  const client = { sdk: { database }, db: {} } as unknown as FirebaseClient;
  return {
    ctx: { client, uid: ME },
    log,
    lock: () => lock,
    setLock(mid: string | null) {
      lock = mid;
      fire();
    },
    matches,
    setOffline(on: boolean) {
      offline = on;
    },
    /** The match gets its void (the opponent's session, or a deadline). */
    setVoid(mid: string) {
      matches.set(mid, { ...matches.get(mid), void: true });
      for (const l of [...(voidListeners.get(mid) ?? [])]) l.cb({ val: () => voidOf(mid) });
    },
    /** Every listener: on active/{me}, and on the voids of matches. */
    listenerCount: () => listeners.size + [...voidListeners.values()].reduce((n, all) => n + all.size, 0),
    voidListeners: (mid: string) => voidListeners.get(mid)?.size ?? 0,
  };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe('readActiveMatch', () => {
  it('no lock: null, and nothing else is read', async () => {
    const db = fakeDb();
    expect(await readActiveMatch(db.ctx)).toBeNull();
    expect(db.log).toEqual([`get ${activePath(ME)}`]);
  });

  it('a lock to a live match: its mid, the lock kept', async () => {
    const db = fakeDb({ lock: MID, matches: { [MID]: {} } });
    expect(await readActiveMatch(db.ctx)).toBe(MID);
    expect(db.lock()).toBe(MID);
    expect(db.log).toEqual([`get ${activePath(ME)}`, `get ${metaPath(MID)}`]);
  });

  it('a lock whose match is gone (its meta cannot be read): deleted, null', async () => {
    const db = fakeDb({ lock: MID });
    expect(await readActiveMatch(db.ctx)).toBeNull();
    expect(db.lock()).toBeNull();
    expect(db.log).toContain(`remove ${activePath(ME)}`);
  });

  it('a lock to a match with a result: its mid, kept for the session (it confirms, then clears the lock)', async () => {
    const db = fakeDb({ lock: MID, matches: { [MID]: { result: true } } });
    expect(await readActiveMatch(db.ctx)).toBe(MID);
    expect(db.lock()).toBe(MID);
    expect(db.log.some((l) => l.startsWith('remove'))).toBe(false);
  });

  it('a refused delete means the match exists after all: its mid', async () => {
    const db = fakeDb({ lock: MID, matches: { [MID]: {} } });
    // The meta read is refused once (a race with the pairing write cannot happen, but the rule decides).
    const get = (db.ctx.client.sdk.database as unknown as { get: (r: { path: string }) => Promise<unknown> }).get;
    let first = true;
    (db.ctx.client.sdk.database as unknown as { get: unknown }).get = async (r: { path: string }) => {
      if (first && r.path === metaPath(MID)) {
        first = false;
        throw denied();
      }
      return get(r);
    };
    expect(await readActiveMatch(db.ctx)).toBe(MID);
    expect(db.lock()).toBe(MID);
  });

  it('network errors reject', async () => {
    const db = fakeDb({ lock: MID, matches: { [MID]: {} } });
    db.setOffline(true);
    await expect(readActiveMatch(db.ctx)).rejects.toThrow(/offline/);
  });
});

describe('resumeActiveMatch', () => {
  it('{mid} for a lock to an existing match, null without one', async () => {
    expect(await resumeActiveMatch(fakeDb({ lock: MID, matches: { [MID]: {} } }).ctx)).toEqual({ mid: MID });
    expect(await resumeActiveMatch(fakeDb().ctx)).toBeNull();
    expect(await resumeActiveMatch(fakeDb({ lock: MID }).ctx)).toBeNull();
  });

  it('never rejects: an unreadable lock goes to the lobby, with a warning', async () => {
    const db = fakeDb({ lock: MID, matches: { [MID]: {} } });
    db.setOffline(true);
    const log = quietLog();
    expect(await resumeActiveMatch(db.ctx, { logger: log })).toBeNull();
    expect(log.lines.join('\n')).toMatch(/could not read your active match/);
  });
});

describe('watchActiveMatch', () => {
  it('reports the lock, its clearing, and only changes; a lock to a gone match is deleted', async () => {
    const db = fakeDb({ lock: MID, matches: { [MID]: {} } });
    const seen: Array<string | null> = [];
    const off = watchActiveMatch(db.ctx, (mid) => seen.push(mid));
    await tick();
    expect(seen).toEqual([MID]);
    // The session cleared the lock after the result.
    db.matches.set(MID, { result: true });
    db.setLock(null);
    await tick();
    expect(seen).toEqual([MID, null]);
    db.setLock(null);
    await tick();
    expect(seen).toEqual([MID, null]);
    // A lock whose match is gone: deleted, still null.
    db.setLock(OTHER_MID);
    await tick();
    await tick();
    expect(db.lock()).toBeNull();
    expect(seen).toEqual([MID, null]);
    off();
    off();
    expect(db.listenerCount()).toBe(0);
    db.matches.set(OTHER_MID, {});
    db.setLock(OTHER_MID);
    await tick();
    expect(seen).toEqual([MID, null]);
  });

  it('reports the mid as read when the check fails, and tells onError', async () => {
    const db = fakeDb({ lock: MID, matches: { [MID]: {} } });
    db.setOffline(true);
    const errors: unknown[] = [];
    const seen: Array<string | null> = [];
    const off = watchActiveMatch(db.ctx, (mid) => seen.push(mid), { onError: (e) => errors.push(e) });
    await tick();
    expect(seen).toEqual([MID]);
    expect(errors).toHaveLength(1);
    off();
  });

  describe("a match that is void (the lobby's Match in progress goes by itself, review client C1)", () => {
    /** This browser's storage, with the secret of MID and of another match. */
    const browser = () => memoryStore({
      [SECRET_STORAGE_PREFIX + MID]: 'a'.repeat(64),
      [SECRET_AT_STORAGE_PREFIX + MID]: '1',
      [SECRET_STORAGE_PREFIX + OTHER_MID]: 'b'.repeat(64),
    });

    it('once the opponent voids it: the lock is deleted, null reported, and its secret forgotten', async () => {
      const db = fakeDb({ lock: MID, matches: { [MID]: {} } });
      const store = browser();
      const seen: Array<string | null> = [];
      const off = watchActiveMatch(db.ctx, (mid) => seen.push(mid), { store });
      await tick();
      expect(seen).toEqual([MID]);
      expect(db.voidListeners(MID)).toBe(1);
      db.setVoid(MID); // noShowMs after the pairing, by the opponent, who deletes only their own lock
      await tick();
      expect(seen).toEqual([MID, null]);
      expect(db.lock()).toBeNull();
      expect(db.log).toContain(`remove ${activePath(ME)}`);
      expect(store.keys()).toEqual([SECRET_STORAGE_PREFIX + OTHER_MID]);
      expect(db.voidListeners(MID)).toBe(0);
      off();
      expect(db.listenerCount()).toBe(0);
    });

    it('void when it is read: never reported, and the lock goes at once', async () => {
      const db = fakeDb({ lock: MID, matches: { [MID]: { void: true } } });
      const store = browser();
      const seen: Array<string | null> = [];
      const off = watchActiveMatch(db.ctx, (mid) => seen.push(mid), { store });
      await tick();
      await tick();
      expect(seen).toEqual([null]);
      expect(db.lock()).toBeNull();
      expect(store.keys()).toEqual([SECRET_STORAGE_PREFIX + OTHER_MID]);
      off();
    });

    it('a delete that is refused leaves the match reported and its secret kept, for its screen to settle', async () => {
      // As when this page's own void is refused (the opponent joined just then): it is heard here before the
      // server has answered, and the match goes on. Without its secret the player would lose it by noreveal.
      const db = fakeDb({ lock: MID, matches: { [MID]: {} } });
      const database = db.ctx.client.sdk.database as unknown as { remove: unknown };
      database.remove = async () => {
        throw denied();
      };
      const store = browser();
      const kept = store.keys();
      const seen: Array<string | null> = [];
      const off = watchActiveMatch(db.ctx, (mid) => seen.push(mid), { store });
      await tick();
      db.setVoid(MID);
      await tick();
      expect(seen).toEqual([MID]);
      expect(db.lock()).toBe(MID);
      expect(store.keys()).toEqual(kept);
      off();
    });

    it('the secret goes only once the server has let the lock go', async () => {
      const db = fakeDb({ lock: MID, matches: { [MID]: {} } });
      const database = db.ctx.client.sdk.database as unknown as { remove: (r: { path: string }) => Promise<void> };
      const remove = database.remove;
      let answer!: () => void;
      const answered = new Promise<void>((resolve) => { answer = resolve; });
      database.remove = async (r) => {
        await remove(r); // heard here at once, as the SDK's own writes are
        await answered;
      };
      const store = browser();
      const seen: Array<string | null> = [];
      const off = watchActiveMatch(db.ctx, (mid) => seen.push(mid), { store });
      await tick();
      db.setVoid(MID);
      await tick();
      expect(seen).toEqual([MID, null]);
      expect(store.keys()).toContain(SECRET_STORAGE_PREFIX + MID);
      off(); // the player has left the lobby meanwhile
      answer();
      await tick();
      expect(store.keys()).toEqual([SECRET_STORAGE_PREFIX + OTHER_MID]);
    });

    it('a delete that fails tells onError, and leaves the match reported', async () => {
      const db = fakeDb({ lock: MID, matches: { [MID]: {} } });
      const database = db.ctx.client.sdk.database as unknown as { remove: unknown };
      database.remove = async () => {
        throw new Error('Error: Client is offline.');
      };
      const errors: unknown[] = [];
      const seen: Array<string | null> = [];
      const off = watchActiveMatch(db.ctx, (mid) => seen.push(mid), { store: null, onError: (e) => errors.push(e) });
      await tick();
      db.setVoid(MID);
      await tick();
      expect(seen).toEqual([MID]);
      expect(errors).toHaveLength(1);
      off();
    });

    it('a match that ends otherwise is left alone: its claim is for the match screen to check', async () => {
      const db = fakeDb({ lock: MID, matches: { [MID]: { result: true } } });
      const seen: Array<string | null> = [];
      const off = watchActiveMatch(db.ctx, (mid) => seen.push(mid), { store: null });
      await tick();
      await tick();
      expect(seen).toEqual([MID]);
      expect(db.lock()).toBe(MID);
      expect(db.log.some((l) => l.startsWith('remove'))).toBe(false);
      off();
    });

    it('follows only the match the lock names, and nothing once stopped', async () => {
      const db = fakeDb({ lock: MID, matches: { [MID]: {}, [OTHER_MID]: {} } });
      const seen: Array<string | null> = [];
      const off = watchActiveMatch(db.ctx, (mid) => seen.push(mid), { store: null });
      await tick();
      db.setLock(OTHER_MID);
      await tick();
      expect([db.voidListeners(MID), db.voidListeners(OTHER_MID)]).toEqual([0, 1]);
      db.setVoid(MID); // not the player's match any more
      await tick();
      expect(seen).toEqual([MID, OTHER_MID]);
      expect(db.lock()).toBe(OTHER_MID);
      off();
      expect(db.listenerCount()).toBe(0);
      db.setVoid(OTHER_MID);
      await tick();
      expect(seen).toEqual([MID, OTHER_MID]);
      expect(db.lock()).toBe(OTHER_MID);
    });
  });
});
