// /config (tools/config): the approved values, the committed JSON files, and
// the rules of the house for anything stored in the Realtime Database.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  CHAT_READ_MODES, CONFIG_FLAGS, LIMITS, PROTOCOL_VERSION, RANK_TITLES, RESERVED_USERNAMES, SEASON_KEY_RE, TOP_LEVEL_NAMES, usernameKey,
} from '../../src/net/contract';
import { eloRows } from '../../src/net/elo';
import { launchSeed, productionConfig, testConfig } from '../../tools/config/lib/config.mjs';

const DIR = new URL('../../tools/config/', import.meta.url);
const prod = productionConfig();
const test = testConfig();

/** Every leaf as 'a/b/c': value. */
function leaves(value: unknown, path = ''): Record<string, unknown> {
  if (value === null || typeof value !== 'object') return { [path]: value };
  return Object.assign({}, ...Object.entries(value).map(([k, v]) => leaves(v, path ? `${path}/${k}` : k)));
}

describe('/config', () => {
  it('production has the approved values (PLAN Appendix B)', () => {
    const { rows, ...elo } = prod.elo;
    expect({ ...prod, elo }).toEqual({
      version: { engine: 11 },
      season: { k: 'S1', name: 'Season 1', start: 0 },
      flags: { ranked: true, chat: true, dm: true, chatRead: 'all', challenge: true },
      elo: { start: 1200, floor: 100, place: 10, K: 32 },
      limits: {
        maxGap: 400, rankedPerDay: 20, pairPerDay: 3, pairingsPerDay: 6, maxOpenDisputes: 3,
        chatMs: 2000, chatDay: 200, chatMaxLen: 280, chatMinAgeMs: 0,
        lobbyGapMs: 250, lobbySoftDay: 1000, lobbySlowGapMs: 60000,
        dmMs: 2000, dmDay: 300, dmMaxLen: 280, dmnMs: 0, dmnDay: 20,
        mchatMs: 1000, mchatDay: 500, mchatMaxLen: 140, mchatOpenMs: 21600000,
        frMs: 10000, frDay: 20, repMs: 30000, repDay: 20, blkMs: 1000, blkDay: 30,
        dispMs: 600000, dispDay: 20, chalMs: 5000, chalDay: 100, chalAgainMs: 30000,
      },
      titles: {
        t0: { min: 0, name: 'Novice' }, t1: { min: 1100, name: 'Apprentice' }, t2: { min: 1250, name: 'Adept' },
        t3: { min: 1400, name: 'Expert' }, t4: { min: 1600, name: 'Master' }, t5: { min: 1800, name: 'Grand Master' },
      },
      sp: { game: 10, firstWin: 30 },
      shop: { bone: 200, ink: 200 },
      cup: { win: 3, run: 4, loss: 1 },
    });
    expect(rows).toEqual(eloRows());
    expect(prod.version.engine).toBe(PROTOCOL_VERSION);
    expect(prod.season.k).toMatch(SEASON_KEY_RE);
  });

  it('the test values differ only in the caps and gaps a test has to reach', () => {
    const [p, t] = [leaves(prod), leaves(test)];
    expect(Object.keys(t).sort()).toEqual(Object.keys(p).sort());
    expect(Object.fromEntries(Object.entries(t).filter(([k, v]) => v !== p[k]))).toEqual({
      'elo/place': 2,
      'limits/rankedPerDay': 4, 'limits/pairPerDay': 2, 'limits/pairingsPerDay': 3,
      'limits/chatMs': 300, 'limits/chatDay': 4,
      'limits/lobbyGapMs': 100, 'limits/lobbySoftDay': 6, 'limits/lobbySlowGapMs': 1000,
      'limits/dmMs': 300, 'limits/dmDay': 4, 'limits/dmnMs': 300, 'limits/dmnDay': 3,
      'limits/mchatMs': 300, 'limits/mchatDay': 4, 'limits/mchatOpenMs': 5000,
      'limits/frMs': 300, 'limits/frDay': 3, 'limits/repMs': 300, 'limits/repDay': 3,
      'limits/blkMs': 300, 'limits/blkDay': 3, 'limits/dispMs': 300, 'limits/dispDay': 3,
      'limits/chalMs': 300, 'limits/chalDay': 5, 'limits/chalAgainMs': 1000,
    });
  });

  it('every number is one the rules can compare, and every switch has its type', () => {
    for (const config of [prod, test]) {
      for (const [path, value] of Object.entries(leaves(config))) {
        if (typeof value === 'number') expect(Number.isSafeInteger(value), path).toBe(true);
      }
      // 0 switches a minimum age off, and new chats need no gap of their own: each is a DM, with the DMs' gap.
      for (const [key, value] of Object.entries(config.limits)) expect(value, key).toBeGreaterThanOrEqual(key === 'chatMinAgeMs' || key === 'dmnMs' ? 0 : 1);
      expect(Object.keys(config.flags).sort()).toEqual([...CONFIG_FLAGS].sort());
      for (const flag of ['ranked', 'chat', 'dm', 'challenge'] as const) expect(typeof config.flags[flag], flag).toBe('boolean');
      expect(CHAT_READ_MODES).toContain(config.flags.chatRead);
      // Fewer games than pairings with one opponent: a no-show doesn't use up the games.
      expect(config.limits.pairPerDay).toBeLessThan(config.limits.pairingsPerDay);
    }
  });

  it('holds no protocol timing: those are built in, because a live edit would desync running matches', () => {
    expect(Object.keys(prod.limits).filter((key) => key in LIMITS)).toEqual([]);
  });

  it('titles start at 0 and rise, so every rating has exactly one', () => {
    const titles = Object.values(RANK_TITLES);
    expect(titles[0].min).toBe(0);
    for (let i = 1; i < titles.length; i++) expect(titles[i].min, titles[i].name).toBeGreaterThan(titles[i - 1].min);
    expect(new Set(titles.map((t) => t.name)).size).toBe(titles.length);
  });
});

describe('the launch seed', () => {
  const seed = launchSeed();

  it('opens the lobby chat and reserves every approved name under its folded key', () => {
    const { 'chat/g/h': head, ...names } = seed;
    expect(head).toEqual({ s: 0, at: 0, d: 0, dn: 0 });
    expect(Object.keys(names).sort()).toEqual(RESERVED_USERNAMES.map((name) => `usernames/${usernameKey(name)}`).sort());
    // '-' is not a uid, so no account owns the name.
    expect(new Set(Object.values(names))).toEqual(new Set(['-']));
    // The lookalikes of a reserved name are reserved with it.
    for (const name of ['Adm1n', 'WILL0W', 'vvillow', 'OffIcial', 'Moderat0r']) expect(names, name).toHaveProperty([`usernames/${usernameKey(name)}`]);
  });

  it('writes no player data and no admin', () => {
    for (const path of Object.keys(seed)) {
      expect(TOP_LEVEL_NAMES, path).toContain(path.split('/')[0]);
      expect(path).toMatch(/^(usernames\/|chat\/g\/h$)/);
    }
  });
});

describe('the committed files', () => {
  it.each([
    ['config.prod.json', prod],
    ['config.test.json', test],
    ['seed.json', launchSeed()],
  ])('%s is what the generator writes (node tools/config/build.mjs)', (name, value) => {
    const text = readFileSync(new URL(name, DIR), 'utf8');
    expect(text).toBe(`${JSON.stringify(value, null, 2)}\n`);
    // Keys that look like integers would come back from the database as an array, and these characters are not allowed in one.
    for (const path of Object.keys(leaves(JSON.parse(text)))) {
      for (const key of path.split('/')) expect(key, path).toMatch(/^(?![0-9]+$)[^.#$[\]/]+$/);
    }
  });

  it('--check agrees, and an unknown option writes nothing', () => {
    const run = (...args: string[]) => execFileSync(process.execPath, [fileURLToPath(new URL('build.mjs', DIR)), ...args], { encoding: 'utf8', stdio: 'pipe' });
    expect(run('--check')).toContain('up to date');
    expect(JSON.parse(run('--print', 'test'))).toEqual(test);
    expect(() => run('--print', 'live')).toThrow();
    expect(() => run('--chekc')).toThrow();
  });
});
