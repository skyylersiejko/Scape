#!/usr/bin/env node
// The free plan's budget from measured bytes (PLAN §8.4, redone with the byte probe's numbers).
// Pure functions plus a small command line:
//
//   node tools/budget/budget.mjs                       the tables from tools/budget/measured.json
//   node tools/budget/budget.mjs --distill <bytes.json> [<bytes.json> ...]
//                                                      measured.json's numbers from probe runs (prints them):
//                                                      the matches of all runs together, every other part
//                                                      from the last run that has it
//
// The model: N players online on average, all month (720 hours). The database bills what it sends
// to the players, uploads are free. Every number here is wire bytes: the WebSocket payload plus its
// frame header and the TLS record (frames.mjs). How players use the game is PLAN §8.4's assumption
// (ASSUMPTIONS); what each event costs is measured by test/tools/budget.probe.ts or taken from the
// report that measured it (CITED).
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const HOURS = 720;
/** The free plan, as the plan (D2 §1.1) checked it on 3 Dec 2026. One GB is 10^9 bytes here (the smaller reading). */
export const SPARK = Object.freeze({ downloadPerMonth: 10e9, stored: 1e9, connections: 100, hostingPerDay: 360e6 });
/** D2 §10's "think about the paid plan" marks that are bytes or connections. */
export const TRIGGERS = Object.freeze({ downloadPerMonth: 6e9, storedAfterPrune: 600e6, hostingPerDay: 250e6, peakConnections: 70 });

/**
 * What the probe can't see. `perFrame`: a frame the reports counted as payload only, framed (4) and in
 * a TLS 1.2 record (29), as frames.mjs counts it. `tlsHandshake`: the server's side of one new
 * connection's TLS handshake, certificates included, modeled, not measured (the emulator has no TLS).
 */
export const OVERHEAD = Object.freeze({ perFrame: 33, tlsHandshake: 5_000 });

/**
 * How players use the game, per online player-hour (PLAN §8.4, social draft §9.2 and §9.4: all
 * assumptions, none measured). Change them here and the tables follow.
 */
export const ASSUMPTIONS = Object.freeze({
  matchesPerHour: 1.5,
  /** Actions (seq) of a whole match: PLAN §8.4's 200 (natural e2e games ended at 165 to 191; the probe's at 147 to 338). */
  actionsPerMatch: 200,
  /** Share of the online players whose lobby list is on screen. */
  listWatchers: 0.5,
  /** Presence changes each player makes in an hour (lobby, queue, match, back). */
  presenceChangesPerHour: 8,
  /** Rows the lobby's list asks for at most (src/screens/LobbyScreen.ts LOBBY_LIST_LIMIT). */
  listCap: 50,
  /**
   * Rows the matchmaker's own read of that list holds at most (src/net/presence.ts ONLINE_QUERY_LIMIT).
   * Each match has one search, and each search reads the list again beside the lobby's. What the
   * lobby's list then gets twice while the search lasts is not counted: nobody knows how long people wait.
   */
  searchListCap: 200,
  /** Lobby entries an hour: the first, and the return after each match (both read the list and the chat again). */
  lobbyEntriesPerHour: 2,
  /** New connections an hour: the first visit, and the return after the page guard let the connection go. */
  connectionsPerHour: 1,
  /** Lobby chat: posts per player-hour (typical, 60 characters), the share of players with the chat on screen. */
  chatPostsPerHour: 2,
  chatWatchers: 0.5,
  /** Private messages a player receives in an hour (each: the head and the message), and friends a player has. */
  dmsPerHour: 6,
  friends: 5,
  /** In-match chat messages from the opponent per match. */
  matchChatPerMatch: 6,
  leaderboardViewsPerHour: 1,
  profileViewsPerHour: 1,
  /** Share of matches that are ranked (each adds the ranked result). */
  rankedShare: 1 / 3,
  /** Days a finished match is kept (the prune command's least). */
  keepDays: 14,
  /** The evening peak of connections over the month's average (an assumption; the weekly check measures it). */
  peakOverAverage: 2.5,
});

/**
 * Payload bytes that the features' own browser suites count the same way (Chrome, the emulator's WebSocket
 * frames), and their frames: only what comes in, uploads are free. Counted again on 19 Dec 2026.
 */
export const CITED = Object.freeze({
  /** The leaderboard suite (test-results/leaderboard/bytes.json): the board with 100 rows; with 16-letter names about 4.4 KB. */
  leaderboardView: Object.freeze({ bytes: 3_519, frames: 1 }),
  /** The profile suite (test-results/profile/bytes.json): another player's profile, with 20 games as in the own one (which is 2,119). */
  profileView: Object.freeze({ bytes: 2_644, frames: 5 }),
  /** The friends suite (friends-bytes.json, "entry"): the friends panel's share of a lobby entry with 20 friends online. */
  friendsEntry20: Object.freeze({ bytes: 4_049, frames: 50 }),
  /** The same suite: a friend's message while the thread is closed (the head). */
  dmHead: Object.freeze({ bytes: 165, frames: 1 }),
  /** The chat suite: a match message for the opponent. */
  matchChatMessage: Object.freeze({ bytes: 252, frames: 1 }),
});

/** For a run of the probe without its ranked part: a ranked result for one player (the SP, the rating and the result's rows). */
export const RANKED_ESTIMATE = Object.freeze({ bytes: 124 + 2 * 300, frames: 3, status: 'to measure' });
/** Stored bytes of one in-match chat message (prune's estimate), for the storage table. */
export const STORED_MATCH_CHAT_MESSAGE = 120;

/** @param {{ bytes: number, frames: number }} c */
export const wireOf = (c) => c.bytes + c.frames * OVERHEAD.perFrame;

/** @param {number[]} xs */
const avg = (xs) => (xs.length ? xs.reduce((x, y) => x + y, 0) / xs.length : 0);

/**
 * The straight line through (actions, bytes) by least squares: what a match costs besides its
 * actions, and what each action adds. One point, or all at one length, gives no slope: then
 * everything is per action.
 * @param {Array<[number, number]>} points
 */
export function fit(points) {
  const mx = avg(points.map(([x]) => x));
  const my = avg(points.map(([, y]) => y));
  const sxx = points.reduce((t, [x]) => t + (x - mx) ** 2, 0);
  if (!points.length || sxx === 0) return { fixed: 0, perAction: mx ? my / mx : 0 };
  const perAction = points.reduce((t, [x, y]) => t + (x - mx) * (y - my), 0) / sxx;
  return { fixed: Math.round(my - perAction * mx), perAction: Math.round(perAction * 10) / 10 };
}

/**
 * The numbers the budget needs, from a probe run's bytes.json: wire bytes for the model, payload beside them.
 * @param {any} b
 */
export function distill(b) {
  /** @type {(t: any, name: string) => number} */
  const areaIn = (t, name) => t?.[name]?.in ?? 0;
  const guest = b.lobbyGuestEntry;
  const guestWire = b.lobbyGuestEntryWire;
  const accountWire = b.lobbyAccountEntryWire;
  const rows = Math.max(1, b.lobby?.rows ?? 21);
  /** @type {any[]} */
  const changes = b.presenceChanges ?? [];
  /** @type {any[]} */
  const matches = b.matches ?? [];
  const players = matches.flatMap((x) => x.players.map((/** @type {any} */ p) => ({ p, seq: x.seq })));
  /** @type {(read: (p: any) => number) => Array<[number, number]>} */
  const perMatch = (read) => matches.map((x) => [x.seq, avg(x.players.map(read))]);
  const first = matches.filter((x) => !x.k).flatMap((x) => x.players);
  const later = matches.filter((x) => x.k > 0).flatMap((x) => x.players);
  /** @type {(t: any) => number} */
  const listedOnEntry = (t) => areaIn(t, 'lobby list') + areaIn(t, 'lobby chat') + areaIn(t, 'config') + areaIn(t, 'connection');
  const r = Math.round;
  return {
    source: { when: b.when ?? null, where: 'the emulators, production rules and limits, headless Chrome', matches: matches.length },
    match: {
      /** Each player's download, a match of the probe on average, and as fixed + perAction × actions. */
      perPlayer: r(avg(players.map(({ p }) => p.matchOnlyWire.in))),
      perPlayerPayload: r(avg(players.map(({ p }) => p.matchOnly.in))),
      wire: fit(perMatch((p) => p.matchOnlyWire.in)),
      payload: fit(perMatch((p) => p.matchOnly.in)),
      actions: r(avg(matches.map((x) => x.seq))),
      actionsEach: matches.map((x) => x.seq),
      turns: r(avg(matches.map((x) => x.turns))),
      perActionPerPlayer: r(avg(players.map(({ p, seq }) => p.matchOnlyWire.in / seq))),
      /** As stored, a match of the probe on average, and as fixed + perAction × actions. */
      stored: r(avg(matches.map((x) => x.stored.total))),
      storedFit: fit(matches.map((x) => [x.seq, x.stored.total])),
      storedPerAction: r(avg(matches.map((x) => x.stored.perAction))),
      setup: r(avg(matches.map((x) => x.stored.setup))),
      /** Card images (from Hosting) of a run's first match, with the browser's cache empty, and of the later ones. */
      imagesFirstMatch: r(avg(first.map((p) => p.images?.bytes ?? 0))),
      imagesLater: r(avg(later.map((p) => p.images?.bytes ?? 0))),
    },
    list: {
      perChange: r(avg(changes.map((c) => c.wireIn))),
      perChangePayload: r(avg(changes.map((c) => c.in))),
      perRow: r(areaIn(guestWire, 'lobby list') / rows),
      perRowPayload: r(areaIn(guest, 'lobby list') / rows),
    },
    search: b.search ? searchSummary(b.search) : null,
    chat: {
      post: b.post60?.reader?.wire?.in ?? 0,
      postPayload: b.post60?.reader?.in ?? 0,
      post280: b.post280?.reader?.wire?.in ?? 0,
      post280Payload: b.post280?.reader?.in ?? 0,
      window: b.chatWindow?.shortWire?.in ?? 0,
      windowPayload: b.chatWindow?.short?.in ?? 0,
      window280: b.chatWindow?.longWire?.in ?? 0,
      window280Payload: b.chatWindow?.long?.in ?? 0,
    },
    entry: {
      guest: guestWire?.total?.in ?? 0,
      guestPayload: guest?.total?.in ?? 0,
      account: accountWire?.total?.in ?? 0,
      accountPayload: b.lobbyAccountEntry?.total?.in ?? 0,
      /** Once per connection: the hello, the sign-in's answer and /config. */
      perConnection: areaIn(guestWire, 'config') + areaIn(guestWire, 'connection'),
      /** Every lobby entry, besides the list and the chat: the own rows, locks, ranked, friends' lists, staff. */
      rest: Math.max(0, (accountWire?.total?.in ?? 0) - listedOnEntry(accountWire)),
    },
    idlePerHour: r(((b.idle?.in ?? 0) / Math.max(1, b.idle?.seconds ?? 1)) * 3600),
    page: b.page ? pageSummary(b.page) : null,
    ranked: b.ranked ? rankedSummary(b.ranked) : null,
  };
}

/**
 * A search from the probe: the matchmaker's own read of the list of who is online, beside the
 * lobby's, and one presence change while both are attached.
 * @param {any} s
 */
function searchSummary(s) {
  const rows = Math.max(1, s.rows ?? 1);
  return {
    rows: s.rows ?? 0,
    list: s.listWire?.in ?? 0,
    listPayload: s.list?.in ?? 0,
    perRow: Math.round((s.listWire?.in ?? 0) / rows),
    perRowPayload: Math.round((s.list?.in ?? 0) / rows),
    changeWhileSearching: s.change?.wireIn ?? 0,
  };
}

/**
 * A ranked result from the probe: what each player downloads from the concede until the apply
 * has settled (the winner's ok carries the apply), also while a Saturday Cup is on, and the
 * claimer's download when no ok came and it applied after the dispute window.
 * @param {any} k
 */
function rankedSummary(k) {
  const ok = k.okWithApply ?? {};
  const cup = k.inACup ?? {};
  return {
    perPlayer: Math.round(avg([ok.winnerWire?.in ?? 0, ok.loserWire?.in ?? 0])),
    okWithApply: { winner: ok.winnerWire?.in ?? 0, loser: ok.loserWire?.in ?? 0, winnerPayload: ok.winner?.total?.in ?? 0, loserPayload: ok.loser?.total?.in ?? 0 },
    inACup: { winner: cup.winnerWire?.in ?? 0, loser: cup.loserWire?.in ?? 0 },
    afterWindow: {
      claimer: k.afterWindow?.claimerWire?.in ?? 0,
      claimerPayload: k.afterWindow?.claimer?.total?.in ?? 0,
      waitedSeconds: k.afterWindow?.waitedSeconds ?? 0,
      duringWait: k.afterWindow?.duringWait?.in ?? 0,
    },
    /** From Play Ranked to both playing, per player (queue, pairing, setup, picks). */
    start: Math.round(avg([k.start?.xWire?.in ?? 0, k.start?.yWire?.in ?? 0])),
    stored: k.stored ?? null,
  };
}

/** @param {any} page */
function pageSummary(page) {
  /** @type {(t: Record<string, any>, key: string) => number} */
  const sum = (t, key) => Object.values(t).reduce((x, y) => x + y[key], 0);
  return {
    firstVisit: sum(page.lobby, 'bytes'),
    firstVisitGzip: sum(page.lobby, 'gzip'),
    firstVisitBrotli: sum(page.lobby, 'brotli'),
    scripts: page.lobby.script?.bytes ?? 0,
    scriptsGzip: page.lobby.script?.gzip ?? 0,
    buildJs: page.build?.js?.bytes ?? 0,
    buildJsGzip: page.build?.js?.gzip ?? 0,
    cardImages: page.build?.cards?.bytes ?? 0,
  };
}

/** @typedef {ReturnType<typeof distill>} Measured */
/** @typedef {{ [K in keyof typeof ASSUMPTIONS]: number }} Assumptions */

/**
 * One player's download for a whole match of `actionsPerMatch` actions.
 * @param {Measured} m
 * @param {Assumptions} [a]
 */
export const matchPerPlayer = (m, a = ASSUMPTIONS) => m.match.wire.fixed + m.match.wire.perAction * a.actionsPerMatch;

/**
 * Bytes one online player downloads in an hour, by row of §8.4, with N players online.
 * @param {Measured} m
 * @param {number} n
 * @param {Assumptions} [a]
 */
export function perPlayerHour(m, n, a = ASSUMPTIONS) {
  const shown = Math.min(n, a.listCap);
  const entries = a.lobbyEntriesPerHour;
  const ranked = m.ranked?.perPlayer ?? wireOf(RANKED_ESTIMATE);
  const searchRow = m.search?.perRow ?? m.list.perRow;
  const rows = {
    matches: a.matchesPerHour * matchPerPlayer(m, a),
    list: a.listWatchers * a.presenceChangesPerHour * shown * m.list.perChange + entries * shown * m.list.perRow,
    search: a.matchesPerHour * Math.min(n, a.searchListCap) * searchRow,
    chat: a.chatWatchers * chatPostsPerHour(n, a) * m.chat.post + entries * m.chat.window,
    social: a.dmsPerHour * 2 * wireOf(CITED.dmHead)
      + a.matchesPerHour * a.matchChatPerMatch * wireOf(CITED.matchChatMessage)
      + entries * (a.friends / 20) * wireOf(CITED.friendsEntry20),
    views: a.leaderboardViewsPerHour * wireOf(CITED.leaderboardView) + a.profileViewsPerHour * wireOf(CITED.profileView),
    base: a.connectionsPerHour * (m.entry.perConnection + OVERHEAD.tlsHandshake) + entries * m.entry.rest + m.idlePerHour
      + a.matchesPerHour * a.rankedShare * ranked,
  };
  return { rows, total: Object.values(rows).reduce((x, y) => x + y, 0) };
}

/**
 * Lobby posts an hour by everybody, averaged over a day: `chatPostsPerHour` each until the day's
 * `softDay` posts (limits/lobbySoftDay, 1,000), then slow mode's one post a minute for everybody together.
 * @param {number} n
 * @param {Assumptions} [a]
 * @param {number} [softDay]
 */
export function chatPostsPerHour(n, a = ASSUMPTIONS, softDay = 1_000) {
  const wanted = a.chatPostsPerHour * n;
  if (wanted * 24 <= softDay) return wanted;
  const hoursToSoft = softDay / wanted;
  return (softDay + Math.min(wanted, 60) * (24 - hoursToSoft)) / 24;
}

/**
 * The month's download by row, in bytes, with N online all month.
 * @param {Measured} m
 * @param {number} n
 * @param {Assumptions} [a]
 */
export function month(m, n, a = ASSUMPTIONS) {
  const h = perPlayerHour(m, n, a);
  const rows = Object.fromEntries(Object.entries(h.rows).map(([k, v]) => [k, v * n * HOURS]));
  return { rows, total: h.total * n * HOURS };
}

/**
 * The most players online on average that a month's download of `quota` carries.
 * @param {Measured} m
 * @param {Assumptions} [a]
 * @param {number} [quota]
 */
export function carriedByDownload(m, a = ASSUMPTIONS, quota = SPARK.downloadPerMonth) {
  if (month(m, 1, a).total > quota) return 0;
  let lo = 1;
  let hi = 10_000;
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (month(m, mid, a).total <= quota) lo = mid;
    else hi = mid;
  }
  return lo;
}

/**
 * One match of `actionsPerMatch` actions as stored, with its chat (both players' messages).
 * @param {Measured} m
 * @param {Assumptions} [a]
 */
export const storedPerMatch = (m, a = ASSUMPTIONS) =>
  m.match.storedFit.fixed + m.match.storedFit.perAction * a.actionsPerMatch + 2 * a.matchChatPerMatch * STORED_MATCH_CHAT_MESSAGE;

/**
 * Storage with the prune keeping `keepDays`: matches a day (two players each) times their size.
 * @param {Measured} m
 * @param {number} n
 * @param {Assumptions} [a]
 */
export function storage(m, n, a = ASSUMPTIONS) {
  const matchesPerDay = (a.matchesPerHour * 24 * n) / 2;
  const perDay = matchesPerDay * storedPerMatch(m, a);
  return { matchesPerDay, kept: perDay * a.keepDays, unprunedDaysToGb: SPARK.stored / perDay };
}

/**
 * Hosting: what a first web visit costs (the page compressed, and the card images of a first match) and how many fit a day.
 * @param {Measured} m
 */
export function hosting(m) {
  if (!m.page) return null;
  const firstVisit = m.page.firstVisitGzip + m.match.imagesFirstMatch;
  return { firstVisit, firstVisitsPerDay: Math.floor(SPARK.hostingPerDay / firstVisit), allCards: m.page.cardImages };
}

/**
 * The whole answer: what each limit allows, in players online on average all month, and the least of them.
 * @param {Measured} m
 * @param {Assumptions} [a]
 */
export function answer(m, a = ASSUMPTIONS) {
  const download = carriedByDownload(m, a);
  const perPlayerKept = storage(m, 1, a).kept;
  const connections = Math.floor(SPARK.connections / a.peakOverAverage);
  const stored = Math.floor(SPARK.stored / perPlayerKept);
  const players = Math.min(download, connections, stored);
  return {
    players,
    download,
    downloadTrigger: carriedByDownload(m, a, TRIGGERS.downloadPerMonth),
    connections,
    storage: stored,
    storageTrigger: Math.floor(TRIGGERS.storedAfterPrune / perPlayerKept),
    perPlayerHour: perPlayerHour(m, players, a).total,
  };
}

/** @param {number} x */
const gb = (x) => `${(x / 1e9).toFixed(2)} GB`;
/** @param {number} x */
const kb = (x) => `${(x / 1e3).toFixed(1)} KB`;

/**
 * §8.4's table again, with measured numbers, as Markdown lines.
 * @param {Measured} m
 * @param {Assumptions} [a]
 */
export function tables(m, a = ASSUMPTIONS, ns = [20, 50, 100]) {
  /** @type {Record<string, string>} */
  const labels = {
    matches: 'Matches',
    list: `Presence list (cap ${a.listCap})`,
    search: `The list again at every search (cap ${a.searchListCap})`,
    chat: 'Lobby chat (slow mode bounds it)',
    social: 'DMs, in-match chat, friends',
    views: 'Leaderboard and profile views',
    base: 'Connections, /config, lobby entries, ranked results',
  };
  const months = ns.map((n) => month(m, n, a));
  /** @param {string} title */
  const head = (title) => [`| ${title} | ${ns.map((n) => `N = ${n}`).join(' | ')} |`, `|---|${ns.map(() => '---').join('|')}|`];
  const lines = head('Monthly download');
  for (const k of Object.keys(labels)) lines.push(`| ${labels[k]} | ${months.map((x) => gb(/** @type {any} */ (x.rows)[k])).join(' | ')} |`);
  lines.push(`| **Total (of 10 GB)** | ${months.map((x) => `**${gb(x.total)} (${Math.round((x.total / SPARK.downloadPerMonth) * 100)} %)**`).join(' | ')} |`);
  lines.push(`| Per online player-hour | ${ns.map((n) => kb(perPlayerHour(m, n, a).total)).join(' | ')} |`);
  lines.push('');
  lines.push(...head(`Storage, ${a.keepDays} days kept`));
  lines.push(`| Matches a day | ${ns.map((n) => Math.round(storage(m, n, a).matchesPerDay)).join(' | ')} |`);
  lines.push(`| Matches kept by the prune | ${ns.map((n) => `${(storage(m, n, a).kept / 1e6).toFixed(0)} MB`).join(' | ')} |`);
  lines.push(`| Without pruning, 1 GB after | ${ns.map((n) => `${Math.round(storage(m, n, a).unprunedDaysToGb)} days`).join(' | ')} |`);
  return lines;
}

/** @param {string[]} args */
function main(args) {
  if (args[0] === '--distill' && args.length >= 2) {
    const runs = args.slice(1).map((file) => JSON.parse(readFileSync(file, 'utf8')));
    const matches = runs.flatMap((b) => b.matches ?? []);
    process.stdout.write(`${JSON.stringify(distill({ ...Object.assign({}, ...runs), matches }), null, 2)}\n`);
    return 0;
  }
  if (args.length) {
    console.error('usage: node tools/budget/budget.mjs [--distill <bytes.json> [<bytes.json> ...]]');
    return 2;
  }
  const m = JSON.parse(readFileSync(new URL('./measured.json', import.meta.url), 'utf8'));
  const x = answer(m);
  console.log(tables(m).join('\n'));
  console.log('');
  console.log(`Players online on average, all month, that the free plan carries: ${x.players}.`);
  console.log(`  download: ${x.download} (the 6 GB mark at ${x.downloadTrigger}); connections: ${x.connections} `
    + `(100 at a peak ${ASSUMPTIONS.peakOverAverage}x the average); storage: ${x.storage} (600 MB with ${ASSUMPTIONS.keepDays} days kept at ${x.storageTrigger}).`);
  console.log(`  one online player-hour at that size: ${kb(x.perPlayerHour)}.`);
  const h = hosting(m);
  if (h) console.log(`Hosting: a first web visit with its first match ${kb(h.firstVisit)}; ${h.firstVisitsPerDay} a day fit in 360 MB.`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main(process.argv.slice(2));
