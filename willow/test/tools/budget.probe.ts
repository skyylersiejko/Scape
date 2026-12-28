// The byte probe (PLAN §6.2 and §8.4, ops): what really goes over the wire, counted in real
// Chrome on the app in emulator mode, with the production rules, limits and /config. Every frame
// of each page's database socket is recorded (tools/budget/frames.mjs reads them):
//
//   1. The lobby: entering it as a guest and as an account (21 players online, 20 chat messages),
//      one presence change as each viewer of the list receives it, an idle connection, a search
//      with one other player in the queue, entering the chat with short and with long messages, and
//      one lobby message of 60 and of 280 characters, for its readers and its author.
//   2. A whole casual match between two guests, both sides played through the UI by the Willow
//      suite's scripted player to a natural end: each player's bytes by phase, and what the match
//      leaves in the database.
//   3. A ranked result between two verified accounts: the winner's ok with the whole apply after
//      a concede, the same while the Saturday Cup is on, and a claimer's apply after the dispute
//      window when no ok came (the winner's page muted, as reports/ranked-result.md's E5 does it);
//      the start of a ranked match too.
//   4. The page itself: a first visit to the lobby on a production build (vite build), per type,
//      as served and compressed.
// The settings have what the owner adds to them: the cup's calendar and three pieces of news.
// Not here, measured by their own browser suites: the leaderboard, the profiles with the SP and the
// cup's table (profile), friends and private messages.
//
// It writes test-results/budget/bytes.json; tools/budget/budget.mjs makes the month's table.
// Runs only with tools/budget/vitest.probe.config.ts (its own header says how), on the project
// demo-scape-budget unless E2E_BUDGET_PROJECT names another. It clears that namespace, puts open
// rules back afterwards and deletes the Auth users it made, by uid.
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';
import type { Browser, Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { LIMITS, cupRowPath, utcDay } from '../../src/net/contract';
import { messagesOf, tally, type Frame } from '../../tools/budget/frames.mjs';
import { cupCalendar } from '../../tools/config/lib/cups.mjs';
import { deleteUsers, verifyByMail } from '../net/account-emulator';
import { resultsDir, saveFailureArtifacts } from '../e2e/lib/artifacts';
import { launchChrome, newE2EContext, type E2EContext } from '../e2e/lib/browser';
import { cupFrom, DAY, HOUR } from '../e2e/lib/cups';
import { E2E_DIST_DIR } from '../e2e/lib/paths';
import { startServer } from '../e2e/lib/server';
import { newSeat, playToTheEnd, PROBE_SCRIPT, snapshot, type Seat } from '../e2e/mp/duel';
import {
  DB_HOST, Namespace, backToLobby, lobbyPhase, matchRoute, matchView, openLobby, pickAncients, press, projectFromEnv, sleep,
  suiteEnabled, text, until, views, type Player,
} from '../e2e/mp/harness';

declare module 'vitest' {
  export interface ProvidedContext {
    e2eBaseURL: string;
  }
}

const PROJECT = projectFromEnv('E2E_BUDGET_PROJECT', 'demo-scape-budget');
const PORT = Number(process.env.E2E_PORT || 5740);
const tool = (file: string) => JSON.parse(readFileSync(new URL(`../../tools/config/${file}`, import.meta.url), 'utf8'));
const news = (t: string, b: string, go: string) => ({ t, b, go, from: Date.now() - DAY, end: Date.now() + 14 * DAY, log: '-Example000000000001' });
const CONFIG = {
  ...tool('config.prod.json'),
  // Without a cup near the hour of the run: what one costs is measured for itself.
  cups: Object.fromEntries(Object.entries(cupCalendar(Date.now())).filter(([, cup]) => Math.abs(cup.from - Date.now()) > DAY)),
  news: {
    n0: news('The lobby is new', 'Your profile opens from your name at the top right.', 'profile'),
    n1: news('Saturday Cup', 'Every ranked game counts, noon to 3 PM Pacific. The winner wears the crown.', 'cup'),
    n2: news('Who leads the ladder?', 'After your placement games your name is on the board.', 'leaderboard'),
  },
};
const run = `${Date.now() % 100_000_000}`;
const PASSWORD = 'not-a-real-password';
const OTHERS = 20;
/** Matches to play in a row: their costs differ with their length. */
const MATCHES = Number(process.env.BUDGET_MATCHES || 3);
/** What a match itself costs a player: the queue, the match, its chat and the locks (not the lobby it returns to). */
const MATCH_AREAS = ['match', 'queue', 'match chat', 'locks'];
/** A player's presence alone: a search asks it of everybody in the queue, so it belongs to the match, too. */
const isThere = (m: { path?: string }) => /^presence\/[^/]+\/on$/.test(m.path ?? '');

/** A uid like the Auth service's: 28 letters and digits. */
const uid28 = (label: string) => `${label}${'0'.repeat(28)}`.slice(0, 28).replace(/[^A-Za-z0-9]/g, 'x');
/** Text of exactly n characters, as players write. */
const words = 'Anyone up for a game? Nest of Swarm is so strong right now, I keep losing to it. gg everyone, see you in ranked tonight. ';
const say = (n: number) => words.repeat(Math.ceil(n / words.length)).slice(0, n).replace(/ $/, '.');

/** Everything one page sent and received on its database socket, and the files it loaded. */
interface Recorder {
  readonly frames: Frame[];
  readonly http: Array<{ url: string; type: string; status: number; bytes: number; t: number }>;
}

/**
 * The pictures that a page has loaded for the first time between two moments. A player's browser keeps them
 * (firebase.json); Vite's development server, on which the matches are played, makes it ask for them every time.
 */
function newPictures(rec: Recorder, from: number, to: number): { n: number; bytes: number } {
  const pictures = rec.http.filter((h) => h.type === 'image' && h.t < to);
  const known = new Set(pictures.filter((h) => h.t < from).map((h) => h.url));
  const fresh = new Map(pictures.filter((h) => !known.has(h.url)).map((h) => [h.url, h.bytes]));
  return { n: fresh.size, bytes: [...fresh.values()].reduce((sum, bytes) => sum + bytes, 0) };
}

function record(page: Page, rec: Recorder): void {
  let sockets = 0;
  page.on('websocket', (socket) => {
    if (!socket.url().includes('/.ws')) return; // the database's, not Vite's
    const ws = sockets++;
    socket.on('framesent', ({ payload }) => void rec.frames.push({ ws, dir: 'out', t: Date.now(), text: String(payload) }));
    socket.on('framereceived', ({ payload }) => void rec.frames.push({ ws, dir: 'in', t: Date.now(), text: String(payload) }));
  });
}

/** Waits until the page's socket has been quiet for `ms`. */
async function quiet(rec: Recorder, ms = 1_500, maxMs = 20_000): Promise<void> {
  const stopAt = Date.now() + maxMs;
  for (;;) {
    const last = rec.frames.at(-1)?.t ?? 0;
    if (Date.now() - last >= ms || Date.now() > stopAt) return;
    await sleep(100);
  }
}

const sums = (rec: Recorder, from = -Infinity, to = Infinity) => tally(messagesOf(rec.frames), { from, to });
const wire = (rec: Recorder, from = -Infinity, to = Infinity) => tally(messagesOf(rec.frames), { from, to, wire: true });
const inOf = (rec: Recorder, area: string, from: number, to = Infinity) => sums(rec, from, to)[area]?.in ?? 0;

describe.skipIf(!suiteEnabled(PROJECT, 'production'))(`the byte probe (${PROJECT}, production rules and limits)`, () => {
  const url = inject('e2eBaseURL');
  const ns = new Namespace(PROJECT);
  const uids = new Set<string>();
  const out: Record<string, unknown> = { when: new Date().toISOString(), project: 'emulator', limits: 'production' };
  let browser: Browser;
  let made = 0;

  beforeAll(async () => {
    await ns.prepare('production');
    await ns.rest('', 'PATCH', JSON.stringify({ ...tool('seed.json'), config: CONFIG }));
    browser = await launchChrome();
  });
  afterAll(async () => {
    await browser?.close();
    await ns.restore();
    await deleteUsers(uids);
    writeFileSync(join(resultsDir('budget'), 'bytes.json'), `${JSON.stringify(out, null, 2)}\n`);
  });

  /** A player in a context of its own, its socket recorded; the users it signs up are remembered. */
  async function newPlayer(name: string, script = false, routed = false): Promise<{ player: Player; rec: Recorder }> {
    const ctx: E2EContext = await newE2EContext(browser, { determinism: { seed: `budget-${name}` }, clock: false, viewport: { width: 1280, height: 800 } });
    ctx.context.on('response', (res) => {
      if (res.url().includes('accounts:signUp')) void res.json().then(({ localId }: { localId: string }) => uids.add(localId), () => {});
    });
    if (script) await ctx.context.addInitScript(PROBE_SCRIPT);
    const opened = await ctx.newPage(name);
    const rec: Recorder = { frames: [], http: [] };
    if (routed) await routeAndRecord(opened.page, name, rec);
    else record(opened.page, rec);
    opened.page.on('response', (res) => {
      void res.body().then((body) => rec.http.push({ url: res.url(), type: res.request().resourceType(), status: res.status(), bytes: body.length, t: Date.now() }), () => {});
    });
    return { player: { name, ctx, page: opened.page, console: opened.console, captures: [opened.console], uid: '', guest: '' }, rec };
  }

  /** The guest in the lobby becomes an account the way a player does it (chat/players.ts), with an address of this probe's own. */
  async function becomeAccount(player: Player, username: string): Promise<void> {
    const { page } = player;
    made += 1;
    const email = `ops-${run}${made}@test.invalid`; // can't exist (RFC 2606)
    const view = (wanted: string) => until(`${player.name}'s account page: ${wanted}`,
      () => page.evaluate(() => document.getElementById('account-screen')?.dataset.view ?? ''), (now) => now === wanted, 30_000);
    await press(page, '#btn-lobby-account');
    await view('create');
    for (const [id, value] of Object.entries({ username, email, password: PASSWORD })) await page.fill(`#account-${id}`, value);
    await press(page, '#btn-account-create-go');
    await view('verify');
    await verifyByMail(email);
    await press(page, '#btn-account-verified');
    await view('ready');
    await press(page, '#btn-account-back');
    await until(`${player.name} in the lobby as ${username}`, () => text(page, '#lobby-you'), (now) => now === `You are ${username}`, 30_000);
    player.guest = username;
  }

  const rows = (page: Page) => page.$$eval('.lobby-player-row', (r) => r.length);
  const chatLines = (page: Page) => page.$$eval('#lobby-chat-log .chatlog-text', (r) => r.map((x) => x.textContent ?? ''));

  it('the lobby: entering it, the list of who is online, the chat, an idle connection', async () => {
    const now = Date.now();
    const day = utcDay(now);
    const others = Array.from({ length: OTHERS }, (_, i) => ({ uid: uid28(`Probe${i}u`), n: i % 2 ? `Guest-${100_000 + i * 7_919}` : `Player_${i}x${i * 37}` }));
    const ring = (from: number, n: number, len: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => {
      const s = from + i;
      const who = others[s % OTHERS];
      return [`chat/g/m/k${s % 500}`, { s, by: who.uid, n: who.n.startsWith('Guest-') ? `Talker_${s % 7}` : who.n, t: say(len), at: now - 60_000 + s }];
    }));
    await ns.rest('', 'PATCH', JSON.stringify({
      ...Object.fromEntries(others.map((o) => [`presence/${o.uid}`, { on: true, at: now - 120_000, n: o.n, st: 'lobby' }])),
      ...ring(1, 20, 60),
      'chat/g/h': { s: 20, at: now - 60_000, d: day, dn: 20 },
    }));

    const { player: g, rec: gr } = await newPlayer('reader');
    const { player: a, rec: ar } = await newPlayer('poster');
    try {
      // A guest enters: everything until the page is quiet.
      await openLobby(g, url);
      await until('the list', () => rows(g.page), (n) => n === OTHERS + 1, 30_000);
      await until('the chat', () => chatLines(g.page), (l) => l.length === 20, 30_000);
      await quiet(gr);
      const guestEntry = sums(gr);
      out.lobbyGuestEntry = guestEntry;
      out.lobbyGuestEntryWire = wire(gr);
      out.lobby = { rows: OTHERS + 1, chatWindow: 20 };

      // One presence change, as a viewer of the list receives it: a status, a player coming, one going.
      const change = async (what: string, body: () => [string, string, unknown]) => {
        const from = Date.now();
        const [path, method, value] = body();
        await ns.rest(path, method, JSON.stringify(value));
        await sleep(300);
        await quiet(gr, 800);
        return { what, in: inOf(gr, 'lobby list', from), wireIn: wire(gr, from)['lobby list']?.in ?? 0, all: sums(gr, from).total.in };
      };
      const changes = [];
      out.readerMarks = { entered: Date.now() };
      for (let i = 0; i < 4; i += 1) changes.push(await change('status', () => [`presence/${others[i].uid}`, 'PATCH', { st: i % 2 ? 'match' : 'queue', at: Date.now() }]));
      (out.readerMarks as Record<string, number>).statusDone = Date.now();
      for (let i = 0; i < 3; i += 1) {
        const o = { uid: uid28(`Late${i}u`), n: `Newcomer_${i}` };
        changes.push(await change('online', () => [`presence/${o.uid}`, 'PUT', { on: true, at: Date.now(), n: o.n, st: 'lobby' }]));
      }
      for (let i = 4; i < 7; i += 1) changes.push(await change('offline', () => [`presence/${others[i].uid}`, 'PATCH', { on: false, at: Date.now() }]));
      out.presenceChanges = changes;

      // Idle: the page connected, nothing happening.
      const idleFrom = Date.now();
      await sleep(100_000);
      out.idle = { seconds: (Date.now() - idleFrom) / 1000, ...sums(gr, idleFrom).total };

      // A search with one other player in the queue, whom nobody can be paired with (an entry of an older game).
      const waiting = `mm/q/${others[0].uid}`;
      await ns.rest(waiting, 'PUT', JSON.stringify({ at: Date.now(), v: 1 }));
      const searchFrom = Date.now();
      await press(g.page, '#btn-lobby-play');
      await until('the reader searching', () => lobbyPhase(g.page), (p) => p === 'searching');
      await quiet(gr);
      const searchTo = Date.now();
      const asked = messagesOf(gr.frames).filter((m) => m.kind === 'data' && m.action === 'q' && m.t >= searchFrom && m.t < searchTo);
      expect(asked.filter(isThere).map((m) => m.path), 'the search asks whether the queued player is there').toEqual([`presence/${others[0].uid}/on`]);
      expect(asked.filter((m) => m.area === 'lobby list'), 'and nothing about the others').toEqual([]);
      // Not what the lobby's list gets: the reader's own new status.
      const ofTheSearch = (m: { area: string }) => m.area !== 'lobby list';
      out.search = {
        payload: tally(messagesOf(gr.frames), { from: searchFrom, to: searchTo, filter: ofTheSearch }).total,
        wire: tally(messagesOf(gr.frames), { from: searchFrom, to: searchTo, filter: ofTheSearch, wire: true }).total,
        thereWire: tally(messagesOf(gr.frames), { from: searchFrom, to: searchTo, filter: isThere, wire: true }).total,
      };
      await press(g.page, '#btn-lobby-cancel');
      await until('the reader idle again', () => lobbyPhase(g.page), (p) => p === 'idle');
      await ns.rest(waiting, 'DELETE');
      await quiet(gr);

      // An account enters (after signing up as a player does).
      await openLobby(a, url);
      await becomeAccount(a, `OpsPoster${run.slice(-4)}`);
      await quiet(ar); // the answers to the lobby it came back to don't belong to the entry
      const accountFrom = Date.now();
      await a.page.reload();
      await until('the account\'s lobby', () => text(a.page, '#lobby-connection'), (t) => t === 'Connected', 30_000);
      await until('the account\'s chat', () => chatLines(a.page), (l) => l.length === 20, 30_000);
      await quiet(ar);
      out.lobbyAccountEntry = sums(ar, accountFrom);
      out.lobbyAccountEntryWire = wire(ar, accountFrom);

      // One lobby message of 60 and of 280 characters: what each reader gets, and its author.
      const post = async (n: number) => {
        const line = say(n);
        expect(line).toHaveLength(n);
        const from = Date.now();
        await a.page.click('#lobby-chat-input');
        await a.page.keyboard.type(line);
        await a.page.keyboard.press('Enter');
        await until(`the reader sees ${n} characters`, () => chatLines(g.page), (l) => l.at(-1) === line, 20_000);
        await sleep(300);
        await quiet(gr, 800);
        await quiet(ar, 800);
        return {
          chars: n,
          reader: { in: inOf(gr, 'lobby chat', from), all: sums(gr, from).total, wire: wire(gr, from).total },
          author: sums(ar, from),
          authorWire: wire(ar, from).total,
        };
      };
      out.post60 = await post(60);
      await sleep(2_500); // limits/chatMs
      out.post280 = await post(280);

      // Entering the chat when its newest 20 messages are long ones.
      const s0 = 22;
      await ns.rest('', 'PATCH', JSON.stringify({ ...ring(s0 + 1, 20, 280), 'chat/g/h': { s: s0 + 20, at: Date.now(), d: day, dn: s0 + 20 } }));
      await sleep(300);
      await quiet(gr, 800); // the open chat hears the new messages first: not part of the entry
      const longFrom = Date.now();
      await g.page.reload();
      await until('the long chat', () => chatLines(g.page), (l) => l.length === 20 && l.every((x) => x.length === 280), 30_000);
      await quiet(gr);
      out.lobbyGuestEntryLongChat = sums(gr, longFrom);
      out.lobbyGuestEntryLongChatWire = wire(gr, longFrom);
      out.chatWindow = {
        short: guestEntry['lobby chat'],
        long: (out.lobbyGuestEntryLongChat as Record<string, unknown>)['lobby chat'],
        shortWire: (out.lobbyGuestEntryWire as Record<string, unknown>)['lobby chat'],
        longWire: (out.lobbyGuestEntryLongChatWire as Record<string, unknown>)['lobby chat'],
      };
      writeFileSync(join(resultsDir('budget'), 'frames-reader.json'), `${JSON.stringify(gr.frames)}\n`);
      writeFileSync(join(resultsDir('budget'), 'frames-account.json'), `${JSON.stringify(ar.frames.filter((f) => f.t >= accountFrom))}\n`);
    } catch (error) {
      for (const p of [g, a]) await saveFailureArtifacts(p.page, `budget-${p.name}`, { console: p.captures, error });
      throw error;
    } finally {
      await g.ctx.close();
      await a.ctx.close();
      await ns.rest('presence', 'DELETE');
    }
  });

  it('whole casual matches: two guests, both sides played through the UI to a natural end', async () => {
    const { player: one, rec: r1 } = await newPlayer('one', true);
    const { player: two, rec: r2 } = await newPlayer('two', true);
    const recs = [r1, r2];
    const matches: unknown[] = [];
    try {
      await openLobby(one, url);
      await openLobby(two, url);
      for (let k = 0; k < MATCHES; k += 1) matches.push(await playOne(one, two, recs, k));
      out.matches = matches;
      writeFileSync(join(resultsDir('budget'), 'frames-match.json'), `${JSON.stringify(r1.frames)}\n`);
    } catch (error) {
      for (const p of [one, two]) await saveFailureArtifacts(p.page, `budget-${p.name}`, { console: p.captures, error });
      throw error;
    } finally {
      await one.ctx.close();
      await two.ctx.close();
    }
  });

  /** One match from Play Online to both players back in the lobby; each player's bytes by phase. */
  async function playOne(one: Player, two: Player, recs: Recorder[], k: number): Promise<unknown> {
    await Promise.all(recs.map((r) => quiet(r)));
    const tQueue = Date.now();
    await press(one.page, '#btn-lobby-play');
    await until('one searching', () => lobbyPhase(one.page), (p) => p === 'searching');
    await press(two.page, '#btn-lobby-play');
    const mid = (await until('one on the match', () => matchRoute(one.page), (m) => m !== null, 30_000))!;
    await until('two on the match', () => matchRoute(two.page), (m) => m === mid, 30_000);
    const tMatch = Date.now();
    await pickAncients(one, two, ['nest_of_swarm', 'nest_of_swarm']);
    await until('both playing', views(one.page, two.page), ([x, y]) => x.session === 'playing' && y.session === 'playing', 30_000);
    for (const p of [one, two]) await until('the board', async () => (await snapshot(p.page)).screen, (s) => s === 'game', 30_000);
    const tPlay = Date.now();
    const seats: [Seat, Seat] = [newSeat('one', () => one.page), newSeat('two', () => two.page)];
    await playToTheEnd(seats);
    expect(seats.map((x) => x.result).sort()).toEqual(['defeat', 'victory']);
    const tEnd = Date.now();
    await until('the result final', () => ns.outcome(mid, LIMITS), (o) => o.kind === 'final', 30_000);
    await Promise.all(recs.map((r) => quiet(r)));
    for (const p of [one, two]) await backToLobby(p);
    await Promise.all(recs.map((r) => quiet(r)));
    const tLobby = Date.now();

    const node = await ns.match(mid) as unknown as Record<string, unknown>;
    const size = (x: unknown) => (x === undefined ? 0 : Buffer.byteLength(JSON.stringify(x)));
    const actions = (node.actions ?? {}) as Record<string, unknown>;
    const head = node.head as { seq: number };
    const chat = await ns.rest(`mchat/${mid}`);
    const matchOnly = (m: { area: string; path?: string }) => isThere(m) || MATCH_AREAS.some((a) => m.area.split('+').includes(a));
    return {
      k,
      seq: head.seq,
      turns: seats[0].turns,
      playSeconds: (tEnd - tPlay) / 1000,
      stored: {
        total: size(node) + size(chat ?? undefined),
        meta: size(node.meta), setup: size(node.setup), head: size(node.head), presence: size(node.presence),
        result: size(node.result), actions: size(node.actions), perAction: Math.round(size(node.actions) / Math.max(1, Object.keys(actions).length)),
        chat: size(chat ?? undefined),
      },
      players: recs.map((r) => ({
        queue: sums(r, tQueue, tMatch),
        setup: sums(r, tMatch, tPlay),
        play: sums(r, tPlay, tEnd),
        end: sums(r, tEnd, tLobby),
        whole: sums(r, tQueue, tLobby),
        wholeWire: wire(r, tQueue, tLobby).total,
        matchOnly: tally(messagesOf(r.frames), { from: tQueue, to: tLobby, filter: matchOnly }).total,
        matchOnlyWire: tally(messagesOf(r.frames), { from: tQueue, to: tLobby, filter: matchOnly, wire: true }).total,
        images: newPictures(r, tMatch, tLobby),
        marks: { tQueue, tMatch, tPlay, tEnd, tLobby },
      })),
      result: seats.map((x) => x.result),
    };
  }

  /**
   * The database socket of a ranked player goes through the probe (as in the ranked-result suite):
   * every frame is recorded here, and while the player is muted its writes (set, update, the
   * onDisconnect ones) are dropped on the way, so it stays connected and reads but sends nothing.
   */
  const muted = new Set<string>();
  const WRITES = new Set(['p', 'm', 'o', 'om', 'oc', 'on']);
  const isWrite = (message: string) => {
    try {
      const frame = JSON.parse(message) as { t?: string; d?: { a?: string } } | number;
      return typeof frame === 'object' && frame !== null && frame.t === 'd' && WRITES.has(frame.d?.a ?? '');
    } catch {
      return false;
    }
  };
  async function routeAndRecord(page: Page, name: string, rec: Recorder): Promise<void> {
    let sockets = 0;
    await page.routeWebSocket((address) => address.host === DB_HOST, (ws) => {
      const n = sockets++;
      const server = ws.connectToServer();
      ws.onMessage((message) => {
        const body = String(message);
        if (muted.has(name) && isWrite(body)) return;
        rec.frames.push({ ws: n, dir: 'out', t: Date.now(), text: body });
        server.send(message);
      });
      server.onMessage((message) => {
        rec.frames.push({ ws: n, dir: 'in', t: Date.now(), text: String(message) });
        ws.send(message);
      });
    });
  }

  /** Runs `body` in the page as an async function, with the app's own modules (the URLs the app imports them by). */
  function inPage<T>(page: Page, body: string): Promise<T> {
    const base = new URL(url).pathname;
    const mod = (path: string) => JSON.stringify(`${base}${path}`);
    return page.evaluate(`(async () => {
      const resolver = await import(${mod('src/match/online/resolver.ts')});
      const limits = await import(${mod('src/net/limits.ts')});
      const time = await import(${mod('src/net/serverTime.ts')});
      const client = await (await import(${mod('src/net/firebase.ts')})).getFirebase();
      ${body}
    })()`) as Promise<T>;
  }

  /** Settings, Concede, and yes to the game's own question (the turn popup closed first: it covers the board). */
  async function concede(page: Page): Promise<void> {
    if (await page.$('#btn-turn-popup-okay')) await press(page, '#btn-turn-popup-okay').catch(() => {});
    await page.waitForSelector('#turn-popup-overlay', { state: 'detached', timeout: 10_000 });
    await press(page, '#btn-settings');
    await press(page, '#btn-settings-concede');
    await press(page, '#btn-question-confirm');
  }

  it('a ranked result: the ok with the apply, also in a cup, and an apply after the dispute window', async () => {
    const { player: x, rec: rx } = await newPlayer('rankx', false, true);
    const { player: y, rec: ry } = await newPlayer('ranky', false, true);
    const ranked: Record<string, unknown> = {};
    out.ranked = ranked;
    const settle = async () => {
      await sleep(1_000);
      await quiet(rx);
      await quiet(ry);
    };
    const playRanked = async () => {
      for (const p of [x, y]) {
        await until(`${p.name}'s Play Ranked`, () => text(p.page, '#btn-lobby-ranked').catch(() => ''), (t) => t === 'Play Ranked', 30_000);
      }
      await settle();
      const from = Date.now();
      await press(x.page, '#btn-lobby-ranked');
      await until(`${x.name} searching`, () => lobbyPhase(x.page), (phase) => phase === 'searching');
      await press(y.page, '#btn-lobby-ranked');
      const mid = (await until(`${x.name} in the match`, () => matchRoute(x.page), (m) => m !== null, 30_000))!;
      await until(`${y.name} in the match`, () => matchRoute(y.page), (m) => m === mid, 30_000);
      for (const p of [x, y]) await until(`${p.name} at the Ancient picker`, () => matchView(p.page), (v) => v.session === 'picking', 30_000);
      await pickAncients(x, y, ['nest_of_swarm', 'misty_isle']);
      await until('both playing', views(x.page, y.page), ([p, q]) => p.session === 'playing' && q.session === 'playing' && !!p.turn, 30_000);
      await settle();
      return { mid, from };
    };
    try {
      for (const [p, name] of [[x, 'OpsRankX'], [y, 'OpsRankY']] as const) {
        await openLobby(p, url);
        await becomeAccount(p, `${name}${run.slice(-4)}`);
        // The pending-lock resolver, started the way main.ts is to start it (reports/ranked-result.md).
        await inPage(p.page, `const me = client.auth.currentUser;
          window.__pending = resolver.resolvePending(client, { uid: me.uid, serverNow: time.serverNow, limits: limits.onlineLimits() });
          return window.__pending.state.kind;`);
      }
      // CONTRACT §6.12's worked example: both past placement, 70 points apart.
      await ns.rest('', 'PATCH', JSON.stringify({
        [`ratings/${x.uid}`]: { r: 1250, g: 14, w: 9, l: 5, st: 2, bs: 4, best: 1262, dd: 0, dn: 0, at: 1 },
        [`ratings/${y.uid}`]: { r: 1180, g: 30, w: 14, l: 16, st: -1, bs: 3, best: 1240, dd: 0, dn: 0, at: 1 },
      }));

      // 1. A concede: the winner's page sends its ok with the whole apply.
      const a = await playRanked();
      ranked.start = { x: sums(rx, a.from).total, xWire: wire(rx, a.from).total, y: sums(ry, a.from).total, yWire: wire(ry, a.from).total };
      const fromA = Date.now();
      await concede(y.page);
      await until('the apply', () => ns.rest(`matches/${a.mid}/result/applied`), (v) => v !== null, 30_000);
      for (const p of [x, y]) await until(`${p.name}'s pending lock gone`, () => ns.rest(`rk/pend/${p.uid}`), (v) => v === null, 30_000);
      await settle();
      const mA = await ns.match(a.mid);
      expect(mA.result?.applied).toMatchObject({ w: x.uid, by: x.uid });
      expect(Object.keys(mA.result?.ok ?? {})).toEqual([x.uid]);
      ranked.okWithApply = { winner: sums(rx, fromA), winnerWire: wire(rx, fromA).total, loser: sums(ry, fromA), loserWire: wire(ry, fromA).total };
      const size = async (path: string) => Buffer.byteLength(JSON.stringify(await ns.rest(path)));
      ranked.stored = {
        history: await size(`history/${x.uid}/${a.mid}`), ratings: await size(`ratings/${x.uid}`), wallet: await size(`wallet/${x.uid}`),
        lb: await size(`lb/S1/${x.uid}`), pair: await size(`rk/pair/${x.uid}/${y.uid}`),
      };

      // 2. The same while a cup is on: the winner's page hands the game in to it as well.
      for (const p of [x, y]) await press(p.page, '#btn-back-lobby');
      const cup = cupFrom(Date.now() - HOUR);
      await ns.rest(`config/cups/${cup.k}`, 'PUT', JSON.stringify(cup.times));
      await playRanked();
      const fromCup = Date.now();
      await concede(y.page);
      await until('the winner\'s row in the cup', () => ns.rest(cupRowPath(cup.k, x.uid)), (v) => v !== null, 30_000);
      await settle();
      ranked.inACup = { winner: sums(rx, fromCup), winnerWire: wire(rx, fromCup).total, loser: sums(ry, fromCup), loserWire: wire(ry, fromCup).total };
      await ns.rest(`config/cups/${cup.k}`, 'DELETE');

      // 3. The winner's page is muted before the loser concedes: no ok comes, and the claimer
      //    applies once claim.at + disputeWindowMs has passed.
      for (const p of [x, y]) await press(p.page, '#btn-back-lobby');
      const b = await playRanked();
      muted.add(x.name);
      const fromB = Date.now();
      await concede(y.page);
      const claim = (await until('the claim', () => ns.rest<{ at: number } | null>(`matches/${b.mid}/result/claim`), (v) => !!v, 30_000))!;
      await sleep(Math.max(0, claim.at + LIMITS.disputeWindowMs - Date.now() - 5_000));
      const applied = (await until('the apply after the window', () => ns.rest<{ at: number; by: string } | null>(`matches/${b.mid}/result/applied`),
        (v) => !!v, 60_000))!;
      expect(applied.by).toBe(y.uid);
      expect(applied.at - claim.at).toBeGreaterThanOrEqual(LIMITS.disputeWindowMs);
      expect((await ns.match(b.mid)).result?.ok).toBeUndefined();
      await until(`${y.name}'s pending lock gone`, () => ns.rest(`rk/pend/${y.uid}`), (v) => v === null, 30_000);
      await sleep(1_000);
      await quiet(ry);
      ranked.afterWindow = {
        claimer: sums(ry, fromB), claimerWire: wire(ry, fromB).total, waitedSeconds: (applied.at - claim.at) / 1000,
        duringWait: sums(ry, claim.at + 5_000, applied.at - 1_000).total,
      };
    } catch (error) {
      for (const p of [x, y]) await saveFailureArtifacts(p.page, `budget-${p.name}`, { console: p.captures, error });
      throw error;
    } finally {
      muted.clear();
      await x.ctx.close();
      await y.ctx.close();
    }
  });

  it('the page itself: a first visit to the lobby, built for production', async () => {
    const server = await startServer({ mode: 'dist', port: PORT + 1, distName: 'ops-budget', viteMode: 'emulator' });
    const { player: v, rec } = await newPlayer('visitor');
    try {
      const page = v.page;
      await page.goto(server.url);
      await page.waitForLoadState('load');
      await sleep(2_000);
      const tLobby = Date.now();
      await openLobby(v, server.url);
      await sleep(2_000);
      await quiet(rec);
      const fromServer = rec.http.filter((h) => h.url.startsWith(server.origin) && h.status === 200);
      const dist = join(E2E_DIST_DIR, 'ops-budget');
      const fileOf = (u: string) => join(dist, decodeURIComponent(new URL(u).pathname).replace(/^\/willow\//, '') || 'index.html');
      const squeeze = (u: string) => {
        let path = fileOf(u);
        try {
          if (statSync(path).isDirectory()) path = join(path, 'index.html');
          const body = readFileSync(path);
          return { gzip: gzipSync(body, { level: 9 }).length, brotli: brotliCompressSync(body, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }).length };
        } catch {
          return { gzip: 0, brotli: 0 };
        }
      };
      const byType = (list: typeof fromServer) => {
        const t: Record<string, { n: number; bytes: number; gzip: number; brotli: number }> = {};
        for (const h of list) {
          const z = ['script', 'stylesheet', 'document', 'fetch', 'xhr'].includes(h.type) ? squeeze(h.url) : { gzip: h.bytes, brotli: h.bytes };
          t[h.type] ??= { n: 0, bytes: 0, gzip: 0, brotli: 0 };
          t[h.type].n += 1;
          t[h.type].bytes += h.bytes;
          t[h.type].gzip += z.gzip;
          t[h.type].brotli += z.brotli;
        }
        return t;
      };
      const files = (dir: string): Array<{ path: string; bytes: number }> => readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? files(join(dir, e.name)) : [{ path: join(dir, e.name).slice(dist.length + 1), bytes: statSync(join(dir, e.name)).size }]);
      const built = files(dist);
      const kind = (p: string) => (p.endsWith('.js') ? 'js' : p.endsWith('.css') ? 'css' : p.startsWith('cards/') ? 'cards' : p.startsWith('arena/') ? 'arena' : 'other');
      const build: Record<string, { n: number; bytes: number; gzip: number }> = {};
      for (const f of built) {
        const k = kind(f.path);
        build[k] ??= { n: 0, bytes: 0, gzip: 0 };
        build[k].n += 1;
        build[k].bytes += f.bytes;
        build[k].gzip += k === 'js' || k === 'css' ? gzipSync(readFileSync(join(dist, f.path)), { level: 9 }).length : f.bytes;
      }
      out.page = {
        start: byType(fromServer.filter((h) => h.t < tLobby)),
        lobby: byType(fromServer),
        build,
        scripts: built.filter((f) => f.path.endsWith('.js')).map((f) => ({ path: f.path.replace(/-[A-Za-z0-9_-]{8}\.js$/, '.js'), bytes: f.bytes })),
        socket: sums(rec).total,
      };
    } finally {
      await v.ctx.close();
      await server.close();
    }
  });
});
