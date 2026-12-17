// Reload and rejoin (CONTRACT.md §6.10, §4.3) on an in-memory database that
// answers like the rules: a match that is gone cannot be read, and a lock can
// be deleted only once its match is gone or has a result.
import { describe, expect, it } from 'vitest';
import type { FirebaseClient } from '../../../src/net/firebase';
import { PROTOCOL_VERSION, activePath, metaPath } from '../../../src/net/contract';
import { readActiveMatch, resumeActiveMatch, watchActiveMatch } from '../../../src/match/online/rejoin';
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
function fakeDb(init: { lock?: string | null; matches?: Record<string, { result?: boolean }> } = {}) {
  let lock: string | null = init.lock ?? null;
  const matches = new Map(Object.entries(init.matches ?? {}));
  const listeners = new Set<Listener>();
  const log: string[] = [];
  let offline = false;
  const fire = () => {
    for (const l of [...listeners]) l.cb({ val: () => lock });
  };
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
      if (lock !== null && matches.has(lock) && !matches.get(lock)!.result) throw denied();
      lock = null;
      fire();
    },
    onValue: (r: { path: string }, cb: Listener['cb'], err?: Listener['err']) => {
      if (r.path !== activePath(ME)) throw new Error(`unexpected listener ${r.path}`);
      const l: Listener = { cb, err };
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
    listenerCount: () => listeners.size,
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
});
