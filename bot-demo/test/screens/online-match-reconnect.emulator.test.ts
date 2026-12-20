// @vitest-environment happy-dom
// The match screen as the player sees it when the connection goes and comes back, with the real
// screen, game screen, items, session, rules and server, and an opponent on a client of its own:
// the cover and its words while this device is offline, the moves that were missed when it is
// back, the opponent's absence and return, the result with its rating and SP lines from rows that
// the owner's connection writes (as the apply of a ranked game would), and the start screen's
// waiting match. Each line on its own: test/ui/match-status-*.test.ts.
//
// Skipped unless FIREBASE_DATABASE_EMULATOR_HOST is set. Run by path, from bot-demo/:
//   FIREBASE_DATABASE_EMULATOR_HOST=127.0.0.1:9100 FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9199 \
//     nice -n 19 npx vitest run --maxWorkers=1 test/screens/online-match-reconnect.emulator.test.ts
// Uses the demo project demo-scape-reconnect-match, or the one RECONNECT_MATCH_PROJECT_ID names,
// and empties it. The rules are the built ones (database.rules.json), with the production limits.
import { readFileSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { OnlineContext } from '../../src/main';
import { toActOf } from '../../src/match/online/moves';
import type { OnlineMatchSession } from '../../src/match/online/session';
import { browserStore } from '../../src/match/online/storage';
import { LIMITS, SECRET_STORAGE_PREFIX, historyRowPath, utcDay, walletPath } from '../../src/net/contract';
import { OnlineMatchScreen } from '../../src/screens/OnlineMatchScreen';
import { waitingMatch } from '../../src/screens/StartScreen';
import * as chromeItems from '../../src/screens/match/chrome-items';
import {
  DB_HOST, NS, PROJECT_ID, createPlayer, emulatorConfig, pair, rest, sessionFor, until, type Player,
} from '../match/resilience/emulator';

// The helper takes its project from MATCH_RES_PROJECT_ID when it is loaded: this file's own,
// given back afterwards for the files that follow in this worker.
const usual = vi.hoisted(() => {
  const value = process.env.MATCH_RES_PROJECT_ID;
  process.env.MATCH_RES_PROJECT_ID = process.env.RECONNECT_MATCH_PROJECT_ID || 'demo-scape-reconnect-match';
  return value;
});
afterAll(() => {
  if (usual === undefined) delete process.env.MATCH_RES_PROJECT_ID;
  else process.env.MATCH_RES_PROJECT_ID = usual;
});

const $ = (selector: string) => document.querySelector<HTMLElement>(selector);
const shown = (selector: string) => {
  const node = $(selector);
  return node !== null && !node.hidden && !node.closest('[hidden]');
};
const text = (selector: string) => $(selector)?.textContent ?? null;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const user = { uid: 'guest', username: 'Player', rank: 100, wins: 0, losses: 0, online: true, lastSeen: 0, friends: [], avatarColor: '#00ff88' };

describe.skipIf(!DB_HOST)(`the match screen when the connection goes, on the emulators (${PROJECT_ID})`, { timeout: 60_000 }, () => {
  let me: Player;
  let opponent: Player;
  let screen: OnlineMatchScreen | null = null;
  let theirs: OnlineMatchSession | null = null;

  beforeAll(async () => {
    // The built rules: the generator can't run in a DOM environment.
    const rules = await fetch(`http://${DB_HOST}/.settings/rules.json?ns=${NS}`, {
      method: 'PUT', headers: { Authorization: 'Bearer owner' }, body: readFileSync('../database.rules.json', 'utf8'),
    });
    expect(rules.status).toBe(200);
    await rest('', 'PUT', null);
    vi.stubEnv('VITE_FB_MODE', 'emulator');
    vi.stubEnv('VITE_FB_PROJECT_ID', PROJECT_ID);
    localStorage.setItem('scape.autopass.v1', '{"on":false,"explained":true}'); // nothing passes by itself here
    me = await createPlayer(emulatorConfig(), 'reconnect-me');
    opponent = await createPlayer(emulatorConfig(), 'reconnect-opponent');
  }, 60_000);

  afterEach(async () => {
    screen?.destroy();
    screen = null;
    await theirs?.dispose();
    theirs = null;
    me.goOnline();
    opponent.goOnline();
    document.body.replaceChildren();
    for (const key of Object.keys(localStorage)) if (key.startsWith(SECRET_STORAGE_PREFIX)) localStorage.removeItem(key);
  });

  afterAll(async () => {
    await me?.close();
    await opponent?.close();
    vi.unstubAllEnvs();
    await rest('', 'PUT', null);
  });

  /**
 * Whether Space gets to where the board listens for it (document). Sent as a held-down key, which
 * the board itself ignores, so that nothing is passed.
 */
function spaceReachesBoard(): boolean {
  let heard = false;
  const listen = () => { heard = true; };
  document.addEventListener('keydown', listen);
  document.body.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space', repeat: true, bubbles: true, cancelable: true }));
  document.removeEventListener('keydown', listen);
  return heard;
}

/** This page on the match route, as main.ts opens it. */
  function openScreen(mid: string): void {
    const ctx: OnlineContext = {
      client: me.client, uid: me.uid, name: 'Guest-1111', presence: me.presence, serverNow: () => me.now(), navigate: () => {},
    };
    screen = new OnlineMatchScreen(ctx, mid, user, Object.values(chromeItems));
    const app = document.createElement('div');
    app.id = 'app';
    app.append(screen.getElement());
    document.body.replaceChildren(app);
  }

  /** Both are in the match and have chosen their Ancients. */
  async function play(mid: string): Promise<OnlineMatchSession> {
    openScreen(mid);
    theirs = sessionFor(opponent, mid, LIMITS);
    await theirs.start();
    await until('the choice of the Ancients', () => $('.ancient-select-card[data-id="misty_isle"]'));
    $('.ancient-select-card[data-id="misty_isle"]')!.click();
    await until('the opponent to choose', () => theirs!.phase === 'picking');
    expect(await theirs.pick('nest_of_swarm')).toEqual({ ok: true });
    await until('both playing', () => $('#online-match')?.dataset.session === 'playing' && theirs!.phase === 'playing');
    return theirs;
  }

  it('offline: the board is covered and says what that means; back, the missed moves are there and it is free again', async () => {
    const mid = await pair(me, opponent);
    const session = await play(mid);
    expect(waitingMatch(browserStore(), me.now())).toBe(mid);

    me.goOffline();
    await until('the cover', () => shown('#match-offline'));
    expect($('#match-offline')!.classList.contains('is-covering')).toBe(true);
    expect(text('#match-offline strong')).toMatch(/^Reconnecting… 0:0[12]$/);
    expect(text('#match-offline p')).toBe("Your moves wait until you're back. After about 1:30 offline your opponent can claim the win.");
    expect(spaceReachesBoard()).toBe(false);

    // The opponent moves meanwhile if it is their turn. If it is this player's, their own device
    // moves on through the first steps of the turn by itself, but only once it is back.
    const seq = () => $('#online-match')!.dataset.seq;
    const before = seq();
    const theyMove = toActOf(session.state()!) === opponent.uid;
    if (theyMove) expect(await session.submit({ t: 'advancePhase' })).toMatchObject({ ok: true });
    await sleep(1_500);
    expect(seq()).toBe(before);
    expect(text('#match-offline strong')).toMatch(/^Reconnecting… 0:0[234]$/);

    me.goOnline();
    await until('back online', () => shown('#match-online-again'));
    expect(shown('#match-offline')).toBe(false);
    if (theyMove) expect(seq()).toBe(String(Number(before) + 1));
    const stopAt = Date.now() + 3_000;
    while (seq() !== String(await rest(`matches/${mid}/head/seq`))) {
      if (Date.now() > stopAt) throw new Error('the board is not at the head of the match');
      await sleep(50);
    }
    expect(spaceReachesBoard()).toBe(true);
    await until('the line to go', () => !shown('#match-online-again'), undefined, 4_000);

    // The opponent is away, and comes back.
    opponent.goOffline();
    await until('the opponent to be away', () => shown('#match-opponent-away'));
    expect(text('#match-opponent-away')).toMatch(/^Guest-\d{4} left the match\. You win in (90|91|89)s unless they come back\. Your turn clock still runs\.$/);
    opponent.goOnline();
    await until('the opponent to be back', () => shown('#match-opponent-back'));
    expect(text('#match-opponent-back')).toMatch(/^Guest-\d{4} is back\.$/);
    expect(shown('#match-opponent-away')).toBe(false);

    // The opponent concedes while this device is offline: the result is there once it is back.
    me.goOffline();
    await until('the cover', () => shown('#match-offline'));
    await until('the opponent online again', () => opponent.presence.isConnected());
    expect(await session.submit({ t: 'concede' })).toMatchObject({ ok: true });
    await sleep(500);
    expect(shown('#match-result')).toBe(false);
    me.goOnline();
    await until('the result', () => shown('#match-result'));
    expect(text('#match-result strong')).toBe('You win: confirmed');
    expect(text('#match-result-why')).toBe('Your opponent conceded.');
    expect(shown('#match-result-rating')).toBe(false); // a casual match
    await until('the line to go with the catch-up', () => !shown('#match-offline'), undefined, 3_000);
    await until('the match to stop waiting on the start screen', () => waitingMatch(browserStore(), me.now()) === null);
  });

  it('a ranked win: the rating and SP lines come with the rows of the apply', async () => {
    const day = utcDay(me.now());
    await rest(walletPath(me.uid), 'PUT', { sp: 100, fw: day - 1, m: '-NolderMatch00000001' });
    const mid = await pair(me, opponent);
    await rest(`matches/${mid}/meta`, 'PATCH', { mode: 'ranked', ra: 1200, rb: 1200, ga: 20, gb: 20, sa: 13, sb: 13, qa: 'r19', qb: 'r19', pl: false });
    const session = await play(mid);
    expect(await session.submit({ t: 'concede' })).toMatchObject({ ok: true });
    await until('the result', () => text('#match-result strong') === 'You win: confirmed');
    expect(text('#match-result-rating')).toBe('Your rating changes in a moment.');
    expect(shown('#match-result-sp')).toBe(false);

    const at = { '.sv': 'timestamp' };
    await rest(historyRowPath(me.uid, mid), 'PUT', { o: opponent.uid, n: 'Guest-2222', w: true, d: 13, r: 1213, why: 'concede', at });
    await rest(walletPath(me.uid), 'PUT', { sp: 130, fw: day, m: mid });
    await rest(`matches/${mid}/result/applied`, 'PUT', { w: me.uid, da: 13, db: -13, by: opponent.uid, at });
    await until('the rating', () => text('#match-result-rating') === 'Rating 1213 (+13)');
    await until('the SP', () => text('#match-result-sp') === 'SP 130 (+30, first win of the day)');
  });

  it('a match that is gone: the page says so and stops waiting for it', async () => {
    const db = me.client.sdk.database;
    const gone = db.push(db.ref(me.client.db, 'matches')).key!; // an id of today, of a match that was never made
    localStorage.setItem(SECRET_STORAGE_PREFIX + gone, 'ab'.repeat(32));
    expect(waitingMatch(browserStore(), me.now())).toBe(gone);
    openScreen(gone);
    await until('the reason', () => text('#match-message')?.startsWith("Couldn't join this match"));
    expect(waitingMatch(browserStore(), me.now())).toBeNull();
  });
});
