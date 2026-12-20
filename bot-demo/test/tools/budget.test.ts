// The budget model (tools/budget/budget.mjs): what it takes from a probe run, and the month it makes of it.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  ASSUMPTIONS, CITED, HOURS, OVERHEAD, RANKED_ESTIMATE, SPARK, answer, carriedByDownload, chatPostsPerHour, distill, fit, hosting,
  matchPerPlayer, month, perPlayerHour, storage, storedPerMatch, tables, wireOf,
} from '../../tools/budget/budget.mjs';
import { ONLINE_QUERY_LIMIT } from '../../src/net/presence';
import { LOBBY_LIST_LIMIT } from '../../src/screens/LobbyScreen';

const area = (inBytes: number, frames = 1) => ({ in: inBytes, out: 10, frames });
const player = (matchOnly: number, wire: number, images = 0) => ({ matchOnly: area(matchOnly), matchOnlyWire: area(wire), images: { n: 1, bytes: images } });

/** A bytes.json as the probe writes it, small and round. */
const probeRun = {
  when: '2026-12-17T00:00:00.000Z',
  lobby: { rows: 10, chatWindow: 20 },
  lobbyGuestEntry: { total: area(5_000), 'lobby list': area(1_000), 'lobby chat': area(2_000), config: area(1_500), connection: area(400) },
  lobbyGuestEntryWire: { total: area(5_500), 'lobby list': area(1_100), 'lobby chat': area(2_100), config: area(1_600), connection: area(500) },
  lobbyAccountEntry: { total: area(6_000) },
  lobbyAccountEntryWire: { total: area(7_000), 'lobby list': area(1_200), 'lobby chat': area(2_200), config: area(1_600), connection: area(500) },
  presenceChanges: [{ in: 100, wireIn: 130 }, { in: 140, wireIn: 170 }],
  idle: { seconds: 100, in: 10, out: 2, frames: 2 },
  search: { rows: 10, list: area(1_000), listWire: area(1_050), change: { in: 250, wireIn: 310 } },
  post60: { reader: { in: 200, wire: { in: 230 } } },
  post280: { reader: { in: 420, wire: { in: 450 } } },
  chatWindow: { short: area(2_000), long: area(6_000), shortWire: area(2_100), longWire: area(6_200) },
  matches: [
    { k: 0, seq: 100, turns: 9, stored: { total: 20_000, perAction: 150, setup: 600 }, players: [player(50_000, 60_000, 300_000), player(52_000, 62_000, 320_000)] },
    { k: 1, seq: 200, turns: 11, stored: { total: 40_000, perAction: 160, setup: 700 }, players: [player(90_000, 100_000, 50_000), player(88_000, 98_000, 70_000)] },
  ],
  page: {
    lobby: { document: { bytes: 600, gzip: 300, brotli: 200 }, script: { bytes: 700_000, gzip: 200_000, brotli: 170_000 } },
    build: { js: { bytes: 800_000, gzip: 240_000 }, cards: { bytes: 1_500_000 } },
  },
};

describe('distill: the numbers the model needs from a probe run', () => {
  const m = distill(probeRun);

  it('a match: wire and payload per player, on average and as a line through the matches\' lengths', () => {
    expect(m.match).toEqual({
      perPlayer: 80_000,
      perPlayerPayload: 70_000,
      // (100 actions, 61,000 bytes a player) and (200, 99,000): 23,000 + 380 an action.
      wire: { fixed: 23_000, perAction: 380 },
      payload: { fixed: 13_000, perAction: 380 },
      actions: 150,
      actionsEach: [100, 200],
      turns: 10,
      perActionPerPlayer: Math.round((600 + 620 + 500 + 490) / 4),
      stored: 30_000,
      storedFit: { fixed: 0, perAction: 200 },
      storedPerAction: 155,
      setup: 650,
      imagesFirstMatch: 310_000,
      imagesLater: 60_000,
    });
  });

  it('fit: least squares; one length alone gives everything per action', () => {
    expect(fit([[100, 1_100], [200, 2_100], [300, 3_100]])).toEqual({ fixed: 100, perAction: 10 });
    expect(fit([[100, 1_000], [200, 2_200], [300, 3_000]])).toEqual({ fixed: 67, perAction: 10 });
    expect(fit([[100, 5_000]])).toEqual({ fixed: 0, perAction: 50 });
    expect(fit([])).toEqual({ fixed: 0, perAction: 0 });
  });

  it('the list, the chat, the entries and an idle hour', () => {
    expect(m.list).toEqual({ perChange: 150, perChangePayload: 120, perRow: 110, perRowPayload: 100 });
    expect(m.chat).toEqual({
      post: 230, postPayload: 200, post280: 450, post280Payload: 420, window: 2_100, windowPayload: 2_000, window280: 6_200, window280Payload: 6_000,
    });
    // Once per connection: /config and the connection; every entry: what the account entry has besides list, chat, config, connection.
    expect(m.entry).toEqual({ guest: 5_500, guestPayload: 5_000, account: 7_000, accountPayload: 6_000, perConnection: 2_100, rest: 1_500 });
    expect(m.idlePerHour).toBe(360);
    expect(m.ranked).toBeNull();
    expect(m.source.matches).toBe(2);
  });

  it('a search: the list read again, per row, and a change while both lists are attached', () => {
    expect(m.search).toEqual({ rows: 10, list: 1_050, listPayload: 1_000, perRow: 105, perRowPayload: 100, changeWhileSearching: 310 });
    expect(distill({}).search).toBeNull();
  });

  it('the page: sums by type, compressed and not', () => {
    expect(m.page).toEqual({
      firstVisit: 700_600, firstVisitGzip: 200_300, firstVisitBrotli: 170_200, scripts: 700_000, scriptsGzip: 200_000,
      buildJs: 800_000, buildJsGzip: 240_000, cardImages: 1_500_000,
    });
  });

  it('a ranked result: both players after the ok with the apply, the claimer after the window', () => {
    const ranked = distill({
      ranked: {
        start: { xWire: { in: 4_000 }, yWire: { in: 5_000 } },
        okWithApply: { winner: { total: { in: 2_500 } }, winnerWire: { in: 2_800 }, loser: { total: { in: 1_800 } }, loserWire: { in: 2_000 } },
        inACup: { winnerWire: { in: 3_100 }, loserWire: { in: 2_100 } },
        afterWindow: { claimer: { total: { in: 1_500 } }, claimerWire: { in: 1_700 }, waitedSeconds: 180.2, duringWait: { in: 0 } },
        stored: { history: 150 },
      },
    }).ranked;
    expect(ranked).toEqual({
      perPlayer: 2_400,
      okWithApply: { winner: 2_800, loser: 2_000, winnerPayload: 2_500, loserPayload: 1_800 },
      inACup: { winner: 3_100, loser: 2_100 },
      afterWindow: { claimer: 1_700, claimerPayload: 1_500, waitedSeconds: 180.2, duringWait: 0 },
      start: 4_500,
      stored: { history: 150 },
    });
  });

  it('a run without a part gives zeros, not an exception', () => {
    const empty = distill({});
    expect(empty.match.perPlayer).toBe(0);
    expect(empty.list.perRow).toBe(0);
    expect(empty.page).toBeNull();
  });
});

describe('the month', () => {
  const m = distill(probeRun);

  it('lobby posts: everybody\'s wish until the day\'s 1,000, then one a minute for everybody', () => {
    expect(chatPostsPerHour(10)).toBe(20); // 480 a day
    expect(chatPostsPerHour(20)).toBe(40); // 960 a day
    // 50 players want 100 an hour: 1,000 posts in 10 hours, then 60 an hour for 14 hours.
    expect(chatPostsPerHour(50)).toBeCloseTo((1_000 + 60 * 14) / 24, 9);
    let last = 0;
    for (const n of [1, 5, 20, 21, 30, 50, 100, 1_000]) {
      const now = chatPostsPerHour(n);
      expect(now).toBeGreaterThanOrEqual(last);
      expect(now).toBeLessThanOrEqual(2 * n);
      expect(now * 24).toBeLessThanOrEqual(1_000 + 60 * 24);
      last = now;
    }
  });

  it('one player-hour, row by row', () => {
    const h = perPlayerHour(m, 10);
    const a = ASSUMPTIONS;
    expect(matchPerPlayer(m)).toBe(23_000 + 380 * 200);
    expect(h.rows.matches).toBe(1.5 * (23_000 + 380 * 200));
    expect(h.rows.list).toBe(0.5 * 8 * 10 * 150 + 2 * 10 * 110);
    expect(h.rows.search).toBe(1.5 * 10 * 105);
    expect(h.rows.chat).toBe(0.5 * 20 * 230 + 2 * 2_100);
    expect(h.rows.social).toBeCloseTo(6 * 2 * wireOf(CITED.dmHead) + 1.5 * 6 * wireOf(CITED.matchChatMessage) + 2 * (5 / 20) * wireOf(CITED.friendsEntry20), 9);
    expect(h.rows.views).toBe(wireOf(CITED.leaderboardView) + wireOf(CITED.profileView));
    expect(h.rows.base).toBeCloseTo(2_100 + OVERHEAD.tlsHandshake + 2 * 1_500 + 360 + 1.5 * a.rankedShare * wireOf(RANKED_ESTIMATE), 9);
    expect(h.total).toBeCloseTo(Object.values(h.rows).reduce((x, y) => x + y, 0), 9);
    expect(wireOf({ bytes: 100, frames: 2 })).toBe(100 + 2 * OVERHEAD.perFrame);
  });

  it('a measured ranked result replaces the estimate', () => {
    const measured = distill({ ...probeRun, ranked: { okWithApply: { winnerWire: { in: 6_000 }, loserWire: { in: 4_000 } } } });
    expect(measured.ranked?.perPlayer).toBe(5_000);
    expect(perPlayerHour(measured, 10).rows.base - perPlayerHour(m, 10).rows.base)
      .toBeCloseTo(1.5 * ASSUMPTIONS.rankedShare * (5_000 - wireOf(RANKED_ESTIMATE)), 9);
  });

  it('the list grows with the players it shows, up to its cap', () => {
    expect(ASSUMPTIONS.listCap).toBe(LOBBY_LIST_LIMIT);
    expect(perPlayerHour(m, 40).rows.list).toBe(2 * perPlayerHour(m, 20).rows.list);
    expect(perPlayerHour(m, 100).rows.list).toBe(perPlayerHour(m, 50).rows.list);
    expect(perPlayerHour(m, 100, { ...ASSUMPTIONS, listCap: 200 }).rows.list).toBe(2 * perPlayerHour(m, 50).rows.list);
  });

  it('every search reads the list again, up to the matchmaker\'s own cap, whatever the lobby shows', () => {
    expect(ASSUMPTIONS.searchListCap).toBe(ONLINE_QUERY_LIMIT);
    expect(perPlayerHour(m, 100).rows.search).toBe(1.5 * 100 * 105);
    expect(perPlayerHour(m, 300).rows.search).toBe(perPlayerHour(m, ONLINE_QUERY_LIMIT).rows.search);
    expect(perPlayerHour(m, 100, { ...ASSUMPTIONS, matchesPerHour: 3 }).rows.search).toBe(3 * 100 * 105);
    // A run without the search's part: the lobby's own rows stand in.
    expect(perPlayerHour(distill({ ...probeRun, search: undefined }), 10).rows.search).toBe(1.5 * 10 * 110);
  });

  it('a month is the player-hour times the players times 720 hours', () => {
    const h = perPlayerHour(m, 30);
    const x = month(m, 30);
    expect(x.total).toBeCloseTo(h.total * 30 * HOURS, 3);
    expect(x.rows.matches).toBeCloseTo(h.rows.matches * 30 * HOURS, 3);
  });

  it('the players the download carries: the last N whose month fits', () => {
    const n = carriedByDownload(m);
    expect(n).toBeGreaterThan(1);
    expect(month(m, n).total).toBeLessThanOrEqual(SPARK.downloadPerMonth);
    expect(month(m, n + 1).total).toBeGreaterThan(SPARK.downloadPerMonth);
    expect(carriedByDownload(m, ASSUMPTIONS, 1)).toBe(0);
  });

  it('storage: 18 matches a day per player online, kept 14 days', () => {
    const s = storage(m, 20);
    expect(s.matchesPerDay).toBe(360);
    expect(storedPerMatch(m)).toBe(200 * 200 + 2 * 6 * 120);
    expect(s.kept).toBe(360 * 14 * storedPerMatch(m));
    expect(s.unprunedDaysToGb).toBeCloseTo(1e9 / (360 * storedPerMatch(m)), 9);
  });

  it('the answer is the least of download, connections and storage', () => {
    const x = answer(m);
    expect(x.connections).toBe(40); // 100 at a peak 2.5 times the average
    expect(x.players).toBe(Math.min(x.download, x.connections, x.storage));
    expect(x.downloadTrigger).toBeLessThanOrEqual(x.download);
    expect(x.storageTrigger).toBeLessThanOrEqual(x.storage);
    expect(answer(m, { ...ASSUMPTIONS, peakOverAverage: 1 }).connections).toBe(100);
  });

  it('hosting: the page compressed and a first match\'s card images per first visit', () => {
    expect(hosting(m)).toEqual({ firstVisit: 200_300 + 310_000, firstVisitsPerDay: Math.floor(360e6 / 510_300), allCards: 1_500_000 });
    expect(hosting(distill({}))).toBeNull();
  });

  it('the tables: three sizes, every row, the total in GB and percent', () => {
    const lines = tables(m);
    expect(lines[0]).toBe('| Monthly download | N = 20 | N = 50 | N = 100 |');
    expect(lines.filter((l) => l.startsWith('| Presence list (cap 50) |'))).toHaveLength(1);
    expect(lines.filter((l) => l.startsWith('| The list again at every search (cap 200) |'))).toHaveLength(1);
    const total = lines.find((l) => l.startsWith('| **Total'));
    expect(total).toMatch(/^\| \*\*Total \(of 10 GB\)\*\* \| \*\*\d+\.\d\d GB \(\d+ %\)\*\* \| .+ \| .+ \|$/);
    expect(lines).toContain('| Matches a day | 360 | 900 | 1800 |');
  });
});

describe('the committed measurements and the command', () => {
  const file = fileURLToPath(new URL('../../tools/budget/measured.json', import.meta.url));
  const measured = JSON.parse(readFileSync(file, 'utf8'));

  it('measured.json has every number the model reads', () => {
    for (const [part, keys] of Object.entries({
      match: ['perPlayer', 'stored', 'imagesFirstMatch'], 'match.wire': ['fixed', 'perAction'], 'match.storedFit': ['fixed', 'perAction'],
      list: ['perChange', 'perRow'], search: ['perRow'], chat: ['post', 'window'], entry: ['perConnection', 'rest'],
      page: ['firstVisitGzip'],
    })) {
      const node = part.split('.').reduce((o, k) => o[k], measured);
      for (const key of keys) expect(node[key], `${part}.${key}`).toBeGreaterThan(0);
    }
    expect(Number.isFinite(month(measured, 50).total)).toBe(true);
  });

  it('prints the tables, and refuses what it doesn\'t know', () => {
    const script = fileURLToPath(new URL('../../tools/budget/budget.mjs', import.meta.url));
    const ok = spawnSync(process.execPath, [script], { encoding: 'utf8' });
    expect(ok.status, ok.stderr).toBe(0);
    expect(ok.stdout).toContain('| Monthly download | N = 20 | N = 50 | N = 100 |');
    expect(ok.stdout).toMatch(/Players online on average, all month, that the free plan carries: \d+\./);
    const bad = spawnSync(process.execPath, [script, '--live'], { encoding: 'utf8' });
    expect(bad.status).toBe(2);
    expect(bad.stderr).toContain('usage:');
  });
});
