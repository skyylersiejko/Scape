import { initializeTestEnvironment, type RulesTestEnvironment } from '@firebase/rules-unit-testing';
import type { Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { clockView } from '../../../src/game/clock.ts';
import { LIMITS, activePath, rankedQueueEntryPath, type MatchNode, type RatingRow } from '../../../src/net/contract.ts';
import { adminPath } from '../../../src/net/social-contract.ts';
import { decideOnline } from '../mp/duel.ts';
import { DB_HOST, lobbyPhase, matchRoute, matchView, openLobby, openOwnAccount, sleep, until, type Player } from '../mp/harness.ts';
import { rebuild } from '../mp/replay.ts';
import {
  DESKTOP, ENABLED, PASSWORD, PHONE_SIDE, PROJECT, World, acceptFriend, account, accountView, askFriend, comeBack, concede, coverOf, covered, hashOf, inLobby,
  lobbyNames, lobbyTab, misfits, newTab, note, pairCasual, pairRanked, person, pick, playBoth, pressAs, quiet, rankedButton, read, refusedWrites, replayed,
  scene, shot, showsFriend, testConfig, uidOf, visible, winTitle, type Cast, type PlayerOptions,
} from './lib.ts';
import type { Action, TurnMemory } from '../sp/willow/policy.ts';
import type { GameView } from '../sp/willow/probe.ts';
import { planWin, writeSteps } from './steer.ts';
import { changePlayer, lockFree, type PlayerChange } from './tabs.ts';

/**
 * What falls between the features (brief item 2), in real browsers on the production rules and
 * limits, auto-pass on, every player an account (verified, with a username) unless said otherwise:
 *
 * B1 a search while a ranked result is still open; B2 a reload at every step of a ranked game;
 * B3 a block in the middle of a ranked match; B4 two tabs; B5 signing out in another tab; B6 the
 * lobby chat switched off while people write; B7 a username longer than the space for it (and the
 * name "You", which can't be claimed); B8 the clock of one computer an hour ahead.
 *
 * No console may show a warning or an error. A write the rules refuse is allowed only where the
 * test makes it on purpose, and counted.
 */

/** The day's caps out of the way (each case makes its own players), and one placement game. */
const CONFIG = testConfig({ rankedPerDay: 50, pairPerDay: 50, pairingsPerDay: 50 });
CONFIG.elo.place = 1;

const LONG = 'WWWWWWWWWWWWWWWW';

describe.skipIf(!ENABLED)(`between the features (${PROJECT})`, () => {
  const world = new World(inject('e2eBaseURL'));
  let rules: RulesTestEnvironment | undefined;
  const notes: Record<string, unknown> = {};

  beforeAll(async () => {
    await world.open(CONFIG);
    const [host, port] = DB_HOST.split(':');
    rules = await initializeTestEnvironment({ projectId: world.ns.name, database: { host, port: Number(port) } });
  });
  afterAll(async () => {
    note('between', notes);
    await rules?.cleanup();
    await world.close();
  });

  /** Players in the lobby, one after the other, then each made an account. Returns them and their addresses. */
  async function accounts(cast: Cast, names: string[], opts: Array<PlayerOptions | undefined> = []): Promise<{ players: Player[]; mails: string[] }> {
    const players: Player[] = [];
    for (const [i, name] of names.entries()) {
      const p = await cast.desktop(name === LONG ? 'long' : name.toLowerCase(), opts[i]);
      await openLobby(p, world.url);
      players.push(p);
    }
    const mails: string[] = [];
    for (const [i, p] of players.entries()) mails.push(await account(p, names[i]));
    return { players, mails };
  }

  /** The ranked match applied (once: the rules take one apply), and both locks cleared. */
  async function applied(mid: string, a: Player, b: Player): Promise<MatchNode> {
    const m = await until('the apply', () => world.ns.match(mid), (now) => !!now.result?.applied, 90_000);
    for (const uid of [a.uid, b.uid]) await until('the lock cleared', () => world.ns.rest(activePath(uid)), (lock) => lock === null, 30_000);
    return m;
  }

  const ended = (a: Player, b: Player) => until('both at the end', async () => [await winTitle(a.page), await winTitle(b.page)],
    ([x, y]) => x !== '' && y !== '', 60_000);

  // ── B1 ───────────────────────────────────────────────────────────────────

  it('B1: a search while a ranked result is still open', () => scene(world, 'b1', async (cast) => {
    const { players: [ada, bram] } = await accounts(cast, ['Ada', 'Bram']);
    const mid = await pairRanked(ada, bram);
    await pick(ada, bram, ['smoldering_volcano', 'smoldering_volcano']);
    // Both leave; Ada's win is written for them (steer.ts), up to the move that ends the game and claims it.
    for (const p of [ada, bram]) await p.page.close();
    await sleep(1_500);
    const m0 = await world.ns.match(mid);
    const at0 = await rebuild(mid, m0, LIMITS);
    const plan = planWin(at0.state, ada.uid, { now: Date.now() });
    expect(plan, 'a rollout that Ada wins').not.toBeNull();
    await writeSteps(rules!, world.ns, mid, m0.meta, at0.state, plan!.steps);
    const m1 = await world.ns.match(mid);
    expect(m1.result?.claim).toMatchObject({ w: ada.uid, why: 'game', by: ada.uid });
    expect(m1.result?.applied).toBeUndefined();

    // Ada comes back to her win. Bram has not said yes, so it waits for him or the dispute window.
    await comeBack(world.url, ada);
    await until("Ada's victory", () => winTitle(ada.page), (t) => t === 'VICTORY!', 30_000);
    const waiting = await until('the result line', () => read(ada.page, '#match-result'), (now) => now !== '', 15_000);
    await pressAs(ada, '#btn-back-lobby');
    await inLobby(ada.page, 'Ada');
    await until('the ranked gate', () => rankedButton(ada.page), (now) => now === 'Your last ranked match is still being settled', 30_000);
    const gateDisabled = await ada.page.$eval('#btn-lobby-ranked', (b) => (b as HTMLButtonElement).disabled);
    const gateShot = await shot(ada.page, 'between-b1-ranked-gate');

    // Meanwhile a casual search, with a guest: it plays, and the open result stays as it was.
    const cass = await cast.desktop('cass');
    await openLobby(cass, world.url);
    const casualMid = await pairCasual(ada, cass);
    await pick(ada, cass, ['nest_of_swarm', 'nest_of_swarm']);
    await concede(cass);
    expect(await ended(ada, cass)).toEqual(['VICTORY!', 'DEFEAT!']);
    expect((await world.ns.match(mid)).result?.applied, 'the ranked result is still open').toBeUndefined();
    await pressAs(ada, '#btn-back-lobby');
    await inLobby(ada.page, 'Ada');
    await until('the ranked gate again', () => rankedButton(ada.page), (now) => now === 'Your last ranked match is still being settled', 30_000);

    // Bram comes back: his defeat, his yes, and the apply. Ada's gate opens.
    await comeBack(world.url, bram);
    await until("Bram's defeat", () => winTitle(bram.page), (t) => t === 'DEFEAT!', 30_000);
    const m2 = await applied(mid, ada, bram);
    expect(m2.result!.applied).toMatchObject({ w: ada.uid, da: 0, db: 0 });
    await until("Ada's gate opens", () => rankedButton(ada.page), (now) => now === 'Play Ranked', 30_000);
    for (const [p, won] of [[ada, true], [bram, false]] as const) {
      expect(await world.ns.rest<RatingRow>(`ratings/${p.uid}`), `${p.name}'s rating`).toMatchObject({ r: 1200, g: 1, w: won ? 1 : 0, l: won ? 0 : 1 });
      expect(Object.keys((await world.ns.rest<Record<string, unknown>>(`history/${p.uid}`)) ?? {})).toEqual([mid]);
    }
    notes.b1 = { steps: plan!.steps.length, waiting, gateDisabled, casualMid, shots: { gate: gateShot } };
    quiet([...ada.captures, ...bram.captures, ...cass.captures]);
  }));

  // ── B2 ───────────────────────────────────────────────────────────────────

  it('B2: a reload at every step of a ranked game', () => scene(world, 'b2', async (cast) => {
    const { players: [dee, eli] } = await accounts(cast, ['Dee', 'Eli']);
    const steps: Array<{ step: string; caught: boolean; then: string }> = [];
    const phase = () => lobbyPhase(dee.page).catch(() => null);
    const view = () => matchView(dee.page).catch(() => ({} as Awaited<ReturnType<typeof matchView>>));
    /** Reloads Dee's page the moment `on()` says the step has come; `back()` says what the page shows afterwards. */
    async function reloadAt(step: string, on: () => Promise<boolean>, back: () => Promise<string>, ms = 30_000): Promise<string> {
      const stopAt = Date.now() + ms;
      let caught = false;
      while (!caught && Date.now() < stopAt) {
        caught = await on();
        if (!caught) await sleep(15);
      }
      if (caught) await dee.page.reload();
      const then = await back();
      steps.push({ step, caught, then });
      return then;
    }
    const lobbyBack = async () => {
      await inLobby(dee.page, 'Dee');
      return `lobby ${await until('the play panel', phase, (p) => p !== null && p !== 'joining', 15_000)}`;
    };
    const matchBack = (wanted: (v: Awaited<ReturnType<typeof matchView>>) => boolean) => async () => {
      const v = await until("Dee's match again", view, wanted, 30_000);
      return `match ${v.session} ${v.phase ?? ''}`.trim();
    };

    // Searching.
    await lobbyTab(dee, 'play');
    await pressAs(dee, '#btn-lobby-ranked');
    const afterSearch = await reloadAt('searching', async () => (await phase()) === 'searching', lobbyBack);
    const entry = await world.ns.rest(rankedQueueEntryPath(dee.uid));
    if (!afterSearch.endsWith('searching')) {
      await pressAs(dee, '#btn-lobby-ranked');
      await until('Dee searching again', phase, (p) => p === 'searching');
    }
    // Found: the banner, then the way into the match.
    await pressAs(eli, '#btn-lobby-ranked');
    await reloadAt('found', async () => (await phase()) === 'paired' || (await visible(dee.page, '#match-found-banner')),
      async () => `route ${await until('a route', () => matchRoute(dee.page).catch(() => null), (m) => m !== null, 30_000)}`);
    const mid = (await until('Eli in the match', () => matchRoute(eli.page), (m) => m !== null, 30_000))!;
    await reloadAt('handshake', async () => ['joining', 'handshake'].includes((await view()).session ?? ''), matchBack((v) => v.session === 'picking'), 10_000);
    await reloadAt('picking', async () => (await view()).session === 'picking', matchBack((v) => v.session === 'picking'));
    // Dee's pick is in, Eli's is not.
    await dee.page.waitForSelector('.ancient-select-card[data-id="nest_of_swarm"]');
    await pressAs(dee, '.ancient-select-card[data-id="nest_of_swarm"]');
    await until("Dee's pick written", () => world.ns.rest(`matches/${mid}/setup/anc/${dee.uid}`), (p) => p !== null, 15_000);
    await reloadAt('picked', async () => true, matchBack((v) => v.session === 'picking' || v.session === 'playing'));
    const picker = await read(dee.page, '#online-match');
    await eli.page.waitForSelector('.ancient-select-card[data-id="nest_of_swarm"]');
    await pressAs(eli, '.ancient-select-card[data-id="nest_of_swarm"]');
    await until('both playing', async () => [await view(), await matchView(eli.page)], ([x, y]) => x.session === 'playing' && y.session === 'playing', 30_000);

    // Each player's turn, played by the scripted players until the turn is there.
    const turnOf = async (uid: string) => {
      const v = await view();
      return v.session === 'playing' && v.turn === uid && v.phase === 'play1';
    };
    for (const [step, uid] of [['own turn', dee.uid], ["opponent's turn", eli.uid]] as const) {
      if (!(await turnOf(uid))) await playBoth([person(dee), person(eli)], { enough: () => turnOf(uid), limitMs: 180_000 });
      await reloadAt(step, () => turnOf(uid), matchBack((v) => v.session === 'playing' && v.turn === uid));
    }
    // The end, before and after the apply.
    await concede(eli);
    await reloadAt('result', async () => (await winTitle(dee.page)) !== '', async () => `the end: ${await until('the end again', () => winTitle(dee.page), (t) => t !== '', 30_000)}`);
    await applied(mid, dee, eli);
    await reloadAt('applied', async () => true, async () => {
      await until('a screen', async () => (await winTitle(dee.page)) !== '' || (await lobbyPhase(dee.page).catch(() => null)) !== null, Boolean, 30_000);
      return (await winTitle(dee.page)) || `lobby ${await phase()}`;
    });
    const m = await world.ns.match(mid);
    expect(m.result!.applied).toMatchObject({ w: dee.uid, da: 0, db: 0 });
    expect(m.result!.claim).toMatchObject({ w: dee.uid, why: 'concede' });
    for (const p of [dee, eli]) {
      expect(Object.keys((await world.ns.rest<Record<string, unknown>>(`history/${p.uid}`)) ?? {})).toEqual([mid]);
      expect(await world.ns.rest<RatingRow>(`ratings/${p.uid}`)).toMatchObject({ g: 1 });
    }
    expect(steps.filter((s) => s.caught).map((s) => s.step)).toEqual(expect.arrayContaining(['searching', 'picking', 'picked', 'own turn', "opponent's turn", 'result', 'applied']));
    notes.b2 = { steps, queueEntryAfterReload: entry !== null, picker };
    quiet([...dee.captures, ...eli.captures]);
  }));

  // ── B3 ───────────────────────────────────────────────────────────────────

  it('B3: a block in the middle of a ranked match', () => scene(world, 'b3', async (cast) => {
    const { players: [fay, gus] } = await accounts(cast, ['Fay', 'Gus']);
    await world.premium(gus); // he writes to her in the match
    await befriend(fay, gus, 'gus');
    const mid = await pairRanked(fay, gus);
    await pick(fay, gus, ['nest_of_swarm', 'nest_of_swarm']);
    await sayInMatch(gus, 'gg already');
    await until("Fay's bubble", () => read(fay.page, '#match-chat-bubble'), (now) => now === 'Gus: gg already');

    // Fay blocks Gus from his line in the match chat's history.
    await pressAs(fay, '#btn-match-chat');
    await pressAs(fay, '#btn-match-chat-turn');
    const line = '#match-chat-log .chatlog-row:has-text("gg already")';
    await pressAs(fay, `${line} .chatlog-more`);
    await pressAs(fay, `${line} [data-action="friends-block"]`);
    await fay.page.waitForSelector('#friends-block-dialog');
    const question = await read(fay.page, '#friends-block-dialog-text');
    await pressAs(fay, '#btn-friends-block-dialog-confirm');
    const notice = await until('the notice', () => read(fay.page, '#friends-notice'), (now) => now !== '', 15_000);
    await pressAs(fay, '#btn-match-chat');
    await until('the block written', () => world.ns.rest(`blocks/${fay.uid}/${gus.uid}`), (b) => b !== null, 15_000);

    // Gus doesn't know. His typed line goes nowhere. (When each of his acts began, to tell his refused writes apart.)
    const at: Record<string, string> = {};
    await pressAs(gus, '#btn-match-chat');
    await gus.page.click('#match-chat-input');
    await gus.page.keyboard.type('are you still there?');
    at.chat = new Date().toISOString();
    await gus.page.keyboard.press('Enter');
    await sleep(3_000);
    const gusSays = {
      box: await gus.page.inputValue('#match-chat-input').catch(() => ''),
      hint: await read(gus.page, '#match-chat-hint'),
      status: await read(gus.page, '#match-chat-status'),
    };
    const gusShot = await shot(gus.page, 'between-b3-blocked-player-chat');
    await pressAs(gus, '#btn-match-chat');
    expect(await read(fay.page, '#match-chat-bubble')).not.toContain('still there');

    // The match goes on; Gus concedes it after a few moves.
    const seq0 = (await world.ns.match(mid)).head!.seq;
    await playBoth([person(fay), person(gus)], { enough: async () => ((await world.ns.match(mid)).head?.seq ?? 0) >= seq0 + 12, limitMs: 180_000 });
    await concede(gus);
    expect(await ended(fay, gus)).toEqual(['VICTORY!', 'DEFEAT!']);
    await applied(mid, fay, gus);
    const fayLog = (await world.ns.rest<Record<string, { by: string; t?: string }>>(`mchat/${mid}/m`)) ?? {};

    // After the match: no friendship; a new request from Gus goes nowhere.
    for (const p of [fay, gus]) {
      await pressAs(p, '#btn-back-lobby');
      await inLobby(p.page);
    }
    expect(await world.ns.rest(`friends/${fay.uid}/${gus.uid}`)).toBeNull();
    expect(await world.ns.rest(`friends/${gus.uid}/${fay.uid}`)).toBeNull();
    at.request = new Date().toISOString();
    const request = await askFriend(gus, 'fay');
    expect(await world.ns.rest(`freq/${fay.uid}/${gus.uid}`)).toBeNull();

    // Ranked: both search, and they are never paired.
    at.search = new Date().toISOString();
    for (const p of [fay, gus]) {
      await lobbyTab(p, 'play');
      await pressAs(p, '#btn-lobby-ranked');
    }
    await sleep(20_000);
    const phases = [await lobbyPhase(fay.page), await lobbyPhase(gus.page)];
    expect(phases).toEqual(['searching', 'searching']);
    for (const p of [fay, gus]) await pressAs(p, '#btn-lobby-cancel');

    // Every refused write is Gus's: the match chat after the block, the request, the pairings.
    const refused = refusedWrites(gus.captures);
    expect(refusedWrites(fay.captures)).toEqual([]);
    at.searchEnd = new Date().toISOString();
    notes.b3 = { question, notice, gusSays, request, refused, at, chat: Object.values(fayLog).map((c) => c.by === gus.uid ? 'gus' : 'fay'), shots: { gus: gusShot } };
    quiet([...fay.captures, ...gus.captures], [], refused.length);
  }));

  // ── B4 ───────────────────────────────────────────────────────────────────

  it('B4: two tabs: the search stops, and the match moves with the player', () => scene(world, 'b4', async (cast) => {
    const { players: [hal, ivy] } = await accounts(cast, ['Hal', 'Ivy']);
    const tab1 = hal.page;
    await lobbyTab(hal, 'play');
    await pressAs(hal, '#btn-lobby-ranked');
    await until('Hal searching', () => lobbyPhase(tab1), (p) => p === 'searching');

    // A second tab asks first; "Use here" stops the search in the first.
    const two = (await newTab(hal)).page;
    await two.goto(`${world.url}#/lobby`);
    await covered(two, 'elsewhere');
    const asked = [await read(two, '#online-cover-title'), await read(two, '#btn-online-cover')];
    await two.click('#btn-online-cover');
    await covered(tab1, 'left');
    await covered(two, null);
    hal.page = two;
    await inLobby(two, 'Hal');
    await until('the search gone', () => world.ns.rest(rankedQueueEntryPath(hal.uid)), (e) => e === null, 15_000);
    expect(await lobbyPhase(two)).toBe('idle');

    // A ranked match in tab 2; Ivy watches for Hal going away through every handover.
    const mid = await pairRanked(hal, ivy);
    await pick(hal, ivy, ['nest_of_swarm', 'nest_of_swarm']);
    const away = watchAway(ivy.page);
    // Tab 1 takes the match back: it loads afresh and resumes.
    await tab1.click('#btn-online-cover');
    await covered(two, 'left');
    await until('tab 1 in the match', () => viewOf(tab1), (v) => v.session === 'playing', 30_000);
    hal.page = tab1;
    // And tab 2 once more.
    await two.click('#btn-online-cover');
    await covered(tab1, 'left');
    await until('tab 2 in the match', () => viewOf(two), (v) => v.session === 'playing', 30_000);
    hal.page = two;
    const seq0 = (await world.ns.match(mid)).head!.seq;
    await playBoth([person(hal), person(ivy)], { enough: async () => ((await world.ns.match(mid)).head?.seq ?? 0) >= seq0 + 6, limitMs: 180_000 });
    await concede(ivy);
    expect(await ended(hal, ivy)).toEqual(['VICTORY!', 'DEFEAT!']);
    await applied(mid, hal, ivy);
    away.stop();
    expect(away.seen, 'Ivy saw Hal go away').toEqual([]);
    notes.b4 = { asked, away: away.seen };
    quiet([...hal.captures, ...ivy.captures]);
  }));

  // ── B5 ───────────────────────────────────────────────────────────────────

  it('B5: signing out and in with two tabs, during a ranked match and after it, the other tab stepped back or asking: the tab the player is in stays online (E2E-4)', () => scene(world, 'b5', async (cast) => {
    // A username has 3 to 16 letters.
    const { players: [jo, kai], mails: [joMail] } = await accounts(cast, ['Joy', 'Kai']);
    const mid = await pairRanked(jo, kai);
    await pick(jo, kai, ['nest_of_swarm', 'nest_of_swarm']);
    const tab1 = jo.page;
    const away = watchAway(kai.page);

    // Tab 2 opens the account page and takes over: the match moves there (the guard opens it).
    const two = (await newTab(jo)).page;
    await two.goto(`${world.url}#/account`);
    await covered(two, 'elsewhere');
    await two.click('#btn-online-cover');
    await covered(tab1, 'left');
    await until('the match in tab 2', () => viewOf(two), (v) => v.session === 'playing', 30_000);
    const movedTo = await hashOf(two);
    // From the match to the account page there, and a try at signing out: not during a match.
    await two.evaluate(() => { location.hash = '#/account'; });
    await until('the account page', () => accountView(two), (v) => v === 'ready', 30_000);
    await two.click('#btn-account-sign-out');
    const refusal = await until('the refusal', () => read(two, '#account-message'), (now) => now !== '', 15_000);
    expect(refusal).toBe('You are in a match. Finish or concede it first.');
    expect(await uidOf(two)).toBe(jo.uid);
    const refusalShot = await shot(two, 'between-b5-sign-out-refused');

    // Back to the match in tab 1; Kai concedes.
    await tab1.click('#btn-online-cover');
    await covered(two, 'left');
    await until('tab 1 in the match', () => viewOf(tab1), (v) => v.session === 'playing', 30_000);
    jo.page = tab1;
    await concede(kai);
    expect(await ended(jo, kai)).toEqual(['VICTORY!', 'DEFEAT!']);
    await applied(mid, jo, kai);
    away.stop();

    // Now Jo may sign out, and in again: three times over, tab 2 takes over and signs out, then tab 1
    // takes over and signs in. The sign-in is the whole browser's, so each time the tab that stepped
    // back ("left") loads again for the new player at the same moment (auth.ts followSignIn), at once
    // because a test's pages are all visible. The tab the player is in must stay the online one (bug
    // E2E-4: in one run of five the tab Jo signed in with came up under "Scape is open in another
    // tab"); the other one stays stepped back. changePlayer() (tabs.ts) watches both, every 50 ms.
    const rounds: Array<{ guest: string; out: PlayerChange; in: PlayerChange; timeline: string[] }> = [];
    while (rounds.length < 3) {
      await two.click('#btn-online-cover');
      await covered(tab1, 'left');
      await until('the account page again', () => accountView(two), (v) => v === 'ready', 30_000);
      const out = await changePlayer(two, tab1, () => two.click('#btn-account-sign-out'),
        async () => (await accountView(two)) === 'create' && ![null, jo.uid].includes(await uidOf(two)));
      const guest = (await uidOf(two))!;

      // Tab 1 had Jo; going on there, it is the guest of now.
      await tab1.click('#btn-online-cover');
      await covered(two, 'left');
      await until('tab 1 as the guest', () => uidOf(tab1), (uid) => uid === guest, 30_000);
      jo.page = tab1;
      await tab1.evaluate(() => { location.hash = '#/lobby'; });
      await inLobby(tab1);
      expect(await read(tab1, '#lobby-you')).toMatch(/^You are Guest/);
      await lobbyTab(jo, 'play');
      await pressAs(jo, '#btn-lobby-account');
      await until('the account page', () => accountView(tab1), (v) => v === 'create', 30_000);
      await pressAs(jo, '#btn-account-sign-in');
      await tab1.fill('#account-email', joMail);
      await tab1.fill('#account-password', PASSWORD);
      const tabs = timeline([['tab 1', tab1], ['tab 2', two]]);
      const into = await changePlayer(tab1, two, () => pressAs(jo, '#btn-account-sign-in-go'),
        async () => (await accountView(tab1)) === 'ready' && (await uidOf(tab1)) === jo.uid);
      tabs.stop();
      rounds.push({ guest, out, in: into, timeline: tabs.seen });
    }
    await pressAs(jo, '#btn-account-back');
    await inLobby(tab1, 'Joy');
    expect([await coverOf(tab1), await coverOf(two)]).toEqual([null, 'left']);
    expect(await uidOf(tab1)).toBe((await world.ns.rest<Record<string, string>>('usernames'))['joy']);

    // Then three rounds in which the other tab asks ("Scape is open in another tab") as the player
    // changes. Jo signs out with tab 1 while tab 2, whose page has never signed in, only tries the
    // place every 2 s: that may come just as tab 1 loads again. Then tab 2 is online once more and
    // goes to Willow, which gives the place back after a moment; tab 1 takes it, and tab 2, back in
    // the lobby, asks. Jo signs in with tab 1, and tab 2, signed in now, loads again at the same
    // moment: either new page may ask first. Whichever gets the place in between, tab 1's new page
    // takes it back (src/net/tabLock.ts KEEP_KEY), and tab 2 steps back; else tab 2 goes on asking.
    const asking: Array<{ out: PlayerChange; in: PlayerChange }> = [];
    while (asking.length < 3) {
      // Tab 2 loads again with the sign-out only if its page has signed in: if it had the place for a moment.
      const twoLoads = asking.at(-1)?.in.other.after === 'left' ? 1 : 0;
      await openOwnAccount(tab1, (selector) => pressAs(jo, selector));
      await until('the account page', () => accountView(tab1), (v) => v === 'ready', 30_000);
      const out = await changePlayer(tab1, two, () => tab1.click('#btn-account-sign-out'),
        async () => (await accountView(tab1)) === 'create' && ![null, jo.uid].includes(await uidOf(tab1)), twoLoads);

      await two.click('#btn-online-cover');
      await covered(tab1, 'left');
      await two.evaluate(() => { location.hash = '#/lobby'; });
      await inLobby(two);
      await two.evaluate(() => { location.hash = '#/willow'; });
      await until('the place given back', () => lockFree(two), (free) => free, 30_000);
      await tab1.click('#btn-online-cover');
      await until('tab 1 online again', () => accountView(tab1), (v) => v === 'create', 30_000);
      await two.evaluate(() => { location.hash = '#/lobby'; });
      await covered(two, 'elsewhere');

      await pressAs(jo, '#btn-account-sign-in');
      await tab1.fill('#account-email', joMail);
      await tab1.fill('#account-password', PASSWORD);
      const into = await changePlayer(tab1, two, () => pressAs(jo, '#btn-account-sign-in-go'),
        async () => (await accountView(tab1)) === 'ready' && (await uidOf(tab1)) === jo.uid);
      asking.push({ out, in: into });
      await pressAs(jo, '#btn-account-back');
      await inLobby(tab1, 'Joy');
    }
    expect([await coverOf(tab1), ['elsewhere', 'left'].includes((await coverOf(two)) ?? '')]).toEqual([null, true]);
    // What Kai saw of Jo while Jo's match tab was on the account page: recorded, not judged.
    notes.b5 = {
      movedTo: movedTo.replace(mid, '<mid>'), refusal, away: away.seen, rounds, asking,
      shots: { refusal: refusalShot },
    };
    quiet([...jo.captures, ...kai.captures]);
  }));

  // ── B6 ───────────────────────────────────────────────────────────────────

  it('B6: the lobby chat switched off while people write', () => scene(world, 'b6', async (cast) => {
    const { players: [lu, max, ned] } = await accounts(cast, ['Liv', 'Max', 'Ned']);
    await world.ns.rest(adminPath(ned.uid), 'PUT', 'true');
    await ned.page.evaluate(() => { location.hash = '#/admin'; });
    await until('the Switches tab', () => ned.page.locator('button[data-tab="mod-switches"]').count(), (n) => n === 1, 30_000);
    await pressAs(ned, 'button[data-tab="mod-switches"]');
    await ned.page.waitForSelector('#btn-mod-switch-chat-false');

    // Max writes, Liv is in the middle of her answer.
    await post(max, 'anyone up for a game?');
    await chatSays(lu.page, ['anyone up for a game?']);
    await lu.page.click('#lobby-chat-input');
    await lu.page.keyboard.type('yes, me');

    // The admin switches posting off.
    await pressAs(ned, '#btn-mod-switch-chat-false');
    await pressAs(ned, '#btn-mod-switch-question-confirm');
    await until('the switch', () => world.ns.rest('config/flags/chat'), (v) => v === false, 15_000);
    const status = await until('the admin told', () => read(ned.page, '#mod-switches-status'), (now) => now !== '', 15_000);
    for (const p of [lu, max]) {
      await until(`${p.name}: closed`, () => read(p.page, '#lobby-chat-gate'), (now) => now === 'The chat is closed right now', 15_000);
      expect(await visible(p.page, '#lobby-chat-input'), `${p.name} has no box`).toBe(false);
      await chatSays(p.page, ['anyone up for a game?']);
    }
    const closedShot = await shot(lu.page, 'between-b6-chat-closed');

    // The match chat is not the lobby's: in a match they still talk.
    await world.premium(max);
    const mid = await pairCasual(lu, max);
    await pick(lu, max, ['nest_of_swarm', 'nest_of_swarm']);
    await sayInMatch(max, 'still here');
    await until("Liv's bubble", () => read(lu.page, '#match-chat-bubble'), (now) => now === 'Max: still here');
    await concede(max);
    await ended(lu, max);
    for (const p of [lu, max]) {
      await pressAs(p, '#btn-back-lobby');
      await inLobby(p.page);
    }

    // On again: Liv's line waited in her box.
    await pressAs(ned, '#btn-mod-switch-chat-true');
    await pressAs(ned, '#btn-mod-switch-question-confirm');
    await until("Liv's box again", () => visible(lu.page, '#lobby-chat-input'), Boolean, 15_000);
    const kept = await lu.page.inputValue('#lobby-chat-input');
    if (kept === '') await lu.page.fill('#lobby-chat-input', 'yes, me');
    await lu.page.click('#lobby-chat-input');
    await lu.page.keyboard.press('Enter');
    await chatSays(max.page, ['anyone up for a game?', 'yes, me']);
    const log = await world.ns.rest<Record<string, { t: string; mod?: string }>>('mod/log');
    notes.b6 = { status, kept, casualMid: mid, log: Object.values(log ?? {}).map((e) => (e as Record<string, unknown>).act), shots: { closed: closedShot } };
    quiet([...lu.captures, ...max.captures, ...ned.captures]);
  }));

  // ── B7 ───────────────────────────────────────────────────────────────────

  it('B7: a username longer than the space for it, and "You", which nobody may take (bugs E2E-1, E2E-2, E2E-3)', () => scene(world, 'b7', async (cast) => {
    const { players: [wil] } = await accounts(cast, [LONG]);
    // Bug E2E-2: "You" is the game's own word for the player, and as a username it made both players
    // "You" in a match. It is reserved now: the account page says so under the name, and again on
    // Create account, and makes no account. The player takes another name.
    const yann = await cast.desktop('yann');
    await openLobby(yann, world.url);
    const guest = await uidOf(yann.page);
    await pressAs(yann, '#btn-lobby-account');
    await until('the account page', () => accountView(yann.page), (view) => view === 'create', 30_000);
    await yann.page.fill('#account-username', 'You');
    const hint = await until('what the page says of "You"', () => read(yann.page, '#account-username-hint'), (now) => /(Try another|is free)\.$/.test(now));
    await yann.page.fill('#account-email', 'e2e-you@test.invalid'); // can't exist (RFC 2606)
    await yann.page.fill('#account-password', PASSWORD);
    await pressAs(yann, '#btn-account-create-go');
    const refusal = await until('the answer', () => read(yann.page, '#account-message'), (now) => now !== '');
    expect({ hint, refusal }).toEqual({ hint: 'That name is reserved. Try another.', refusal: 'That name is reserved. Try another.' });
    expect([await accountView(yann.page), await uidOf(yann.page)], 'no account: the form, and the guest').toEqual(['create', guest]);
    await pressAs(yann, '#btn-account-back');
    await inLobby(yann.page);
    await account(yann, 'Yann');
    const found: Record<string, string[]> = {};
    const shots: Record<string, string> = {};
    const look = async (name: string, page: Page, root = 'body') => {
      found[name] = await misfits(page, root, [LONG]);
      shots[name] = await shot(page, `between-b7-${name}`);
    };
    /** The leaderboard, the profile and the lobby (who is online and the chat, one after the other where they share a place) of `p`, who played Wil. */
    const looksAround = async (p: Player, tag: string) => {
      await p.page.evaluate(() => { location.hash = '#/leaderboard'; });
      // The board has the other cases' players too: wait for these two.
      await until('the board', () => p.page.locator(`#lb-rows tr[data-uid="${wil.uid}"], #lb-rows tr[data-uid="${p.uid}"]`).count(), (n) => n === 2, 30_000);
      await look(`leaderboard-${tag}`, p.page, '#leaderboard-screen');
      await p.page.evaluate(() => { location.hash = '#/profile'; });
      await until('the game row', () => p.page.locator('#pf-games tbody tr').count(), (n) => n === 1, 30_000);
      await look(`profile-${tag}`, p.page);
      await p.page.evaluate(() => { location.hash = '#/lobby'; });
      await inLobby(p.page);
      await pressAs(p, '#btn-lobby-me');
      await until('the game row in the tab', () => p.page.locator('#lobby-section-profile #pf-games tbody tr').count(), (n) => n === 1, 30_000);
      await look(`lobby-profile-${tag}`, p.page, '#lobby-screen');
      await lobbyTab(p, 'play');
      if (await visible(p.page, '#lobby-section-players') && await visible(p.page, '#lobby-section-chat')) return look(`lobby-${tag}`, p.page, '#lobby-screen');
      for (const tab of ['players', 'chat'] as const) {
        await lobbyTab(p, tab);
        await look(`lobby-${tab}-${tag}`, p.page, '#lobby-screen');
      }
      await lobbyTab(p, 'play');
    };
    await until("Yann's list", () => lobbyNames(yann.page), (names) => names.includes(LONG));
    await post(wil, 'hello from the longest name');
    await chatSays(yann.page, ['hello from the longest name']);
    await befriend(yann, wil, LONG.toLowerCase());
    await look('lobby-1280', yann.page, '#lobby-screen');

    // A ranked match: the long name across the board, and each player called by his own name.
    for (const p of [wil, yann]) await world.premium(p);
    const mid = await pairRanked(wil, yann);
    const { first } = await pick(wil, yann, ['smoldering_volcano', 'nest_of_swarm']);
    await sayInMatch(wil, 'hello');
    await until("Yann's bubble", () => read(yann.page, '#match-chat-bubble'), (now) => now === `${LONG}: hello`);
    // The match chat calls the reader's own lines "You", and the opponent's by his name.
    await sayInMatch(yann, 'it was me');
    const bubble = await until("Wil's bubble", () => read(wil.page, '#match-chat-bubble'), (now) => now.endsWith('it was me'));
    expect(bubble).toBe('Yann: it was me');
    await pressAs(wil, '#btn-match-chat');
    await pressAs(wil, '#btn-match-chat-turn');
    const chatRows = await wil.page.$$eval('#match-chat-log .chatlog-row', (rows) => rows.map((r) => ({
      name: r.querySelector('.chatlog-name')?.textContent ?? '',
      mine: r.classList.contains('is-mine'),
      text: r.querySelector('.chatlog-text')?.textContent ?? '',
    })));
    expect(chatRows).toEqual([{ name: 'You', mine: true, text: 'hello' }, { name: 'Yann', mine: false, text: 'it was me' }]);
    shots.chat = await shot(wil.page, 'between-b7-match-chat');
    await pressAs(wil, '#btn-match-chat');
    await look('board-1280', yann.page);
    // The opponent's WP, his turn, his priority and the clock on it carry his name; "you" is Wil's own word.
    const labels = await boardLabels(wil.page);
    expect(labels.wp).toBe('Yann');
    expect(labels.label).toBe(labels.turn === 'you' ? 'Your turn' : "Yann's turn");
    expect(labels.clock).toMatch(labels.priority === 'you' ? /^\d+s · you$/ : /^\d+s · Yann$/);
    if (labels.priority === 'them') expect(labels.now, 'what goes on').toMatch(/^Yann\b/);
    shots.opponent = await shot(wil.page, 'between-b7-opponent-named');
    // Wil's Volcano asks whom to hit: the opponent's button says his name.
    if (first !== wil) await playBoth([person(wil), person(yann)], { enough: async () => (await matchView(wil.page)).turn === wil.uid && (await matchView(wil.page)).phase === 'play1', limitMs: 120_000 });
    await until('Wil may act', async () => (await matchView(wil.page)).phase === 'play1' && !(await visible(wil.page, '#turn-popup-overlay')), Boolean, 30_000);
    const ancient = await wil.page.$eval('.player-area .ancient-col .card', (c) => (c as HTMLElement).dataset.id ?? '');
    await wil.page.click(`.player-area .ancient-col .card[data-id="${ancient}"]`);
    await wil.page.click('#card-sheet .card-sheet-item[data-item="use-ancient"]');
    const picker = await until('the Volcano picker', () => wil.page.$$eval('.overlay .btn-target', (b) => b.map((x) => `${x.querySelector('img.ico[src$="/target.svg"]') ? '[target] ' : ''}${x.textContent?.trim() ?? ''}`)), (t) => t.length > 0, 10_000);
    // The player to hit (the opponent's beings, Insects of his Nest, may be there too).
    expect(picker.filter((target) => target.startsWith('[target]')), `the targets: ${picker.join(' | ')}`).toEqual(['[target] Yann']);
    shots.picker = await shot(wil.page, 'between-b7-volcano-picker');
    await wil.page.click('#btn-cancel-anc');
    // A desktop window as narrow as a phone, or as low. Bug E2E-3: at 390 px the long name pushed the
    // priority line past the edge and the clock off the screen; the info bar wraps there now, finger or
    // mouse, and nothing in it may leave the screen. Elsewhere only what carries the name is judged (the
    // board's other rules for an upright phone are for touch screens); everything is recorded.
    const narrow: Record<string, string[]> = {};
    const bars: Record<string, string[]> = {};
    for (const size of [{ width: 390, height: 844 }, { width: 844, height: 390 }]) {
      await yann.page.setViewportSize(size);
      await sleep(500);
      const at = `board-desktop-${size.width}x${size.height}`;
      bars[at] = await misfits(yann.page, '.game-info-bar', [LONG]);
      await look(at, yann.page);
      narrow[at] = found[at];
      found[at] = found[at].filter((m) => m.includes(LONG));
    }
    expect(bars, 'the info bar').toEqual({ 'board-desktop-390x844': [], 'board-desktop-844x390': [] });
    await yann.page.setViewportSize(DESKTOP);
    await concede(yann);
    expect(await ended(yann, wil)).toEqual(['DEFEAT!', 'VICTORY!']);
    const results: Record<string, string> = { loser: await read(yann.page, '#win-overlay p'), winner: await read(wil.page, '#win-overlay p') };
    expect(results).toEqual({ loser: `${LONG} won this time!`, winner: 'You defeated Yann!' });
    await look('result-1280', yann.page);
    await applied(mid, wil, yann);
    await looksAround(yann, '1280x800');
    await pressAs(wil, '#btn-back-lobby');
    await inLobby(wil.page);

    // A phone, Pia's, plays Wil: its account made on its side (as Bob's in the story), its board looked
    // at upright (the hint's OK) and on its side while Wil has the priority, so that his name is in its bar.
    const pia = await cast.device(PHONE_SIDE, 'pia');
    await openLobby(pia, world.url);
    await account(pia, 'Pia');
    const mid2 = await pairRanked(wil, pia);
    await pick(wil, pia, ['nest_of_swarm', 'nest_of_swarm']);
    // Bug E2E-1: on a touch screen the stakes line shows whole for the first seconds of play only, then
    // folds into a chip in the strip at the left.
    await until('the stakes chip', () => visible(pia.page, '#btn-match-stakes'), Boolean, 20_000);
    const chip = await pia.page.$$eval('#btn-match-stakes > span', (lines) => lines.map((line) => line.textContent ?? ''));
    expect(chip.length, 'what the chip says').toBeGreaterThan(0);
    // Wil's own main phase, his clock running in Pia's bar (a phone on its side shows no priority label).
    const wilsPriority = async () => {
      const v = await viewOf(pia.page);
      return v.session === 'playing' && v.turn === wil.uid && v.phase === 'play1' && (await read(pia.page, '#priority-timer')).includes(LONG);
    };
    // Pia ends her turns at once; Wil only answers in hers and does nothing in his own, so nothing moves under the looks.
    if (!(await wilsPriority())) {
      await playBoth([person(wil, { decide: waitsInHisTurn }), person(pia, { touch: true, decide: endsHerTurn })], { enough: wilsPriority, limitMs: 120_000 });
    }
    const bar: Record<string, string> = {};
    const under: Record<string, Record<string, Record<string, number>>> = {};
    for (const size of [{ width: 390, height: 844 }, { width: PHONE_SIDE.width, height: PHONE_SIDE.height }]) {
      await pia.page.setViewportSize(size);
      await sleep(500);
      if (await visible(pia.page, '#btn-rotate-anyway')) await pressAs(pia, '#btn-rotate-anyway');
      expect(await wilsPriority(), "still Wil's priority").toBe(true);
      const at = `${size.width}x${size.height}`;
      bar[at] = `${await read(pia.page, 'span.priority-theirs')} | ${await read(pia.page, '#priority-timer')}`;
      // What the match's own lines lie over on a phone (per cent of each): the stakes, folded, on nothing.
      under[at] = await overlaps(pia.page, ['#match-stakes', '#btn-match-stakes', '#auto-pass-hint', '#btn-match-chat', '#match-slate'],
        ['#priority-timer', '.opp-wp-circle', '.opp-hand-row', '.opp-hand-cards', '#auto-pass-hint', '#btn-auto-pass']);
      expect(await visible(pia.page, '#btn-match-stakes'), `the stakes chip at ${at}`).toBe(true);
      expect([under[at]['#match-stakes'], under[at]['#btn-match-stakes']], `what the stakes lie on at ${at}`).toEqual([undefined, undefined]);
      await look(`phone-board-${at}`, pia.page);
    }
    await concede(wil);
    expect(await ended(pia, wil)).toEqual(['VICTORY!', 'DEFEAT!']);
    results.phone = await read(pia.page, '#win-overlay p');
    await look('phone-result-844x390', pia.page);
    // Upright at the end (reports/e2e.md, smaller things, 7): the result starts beside the chat button, not
    // under it, and "Report <name>" stands at the foot of the screen, off the info bar and the game's own box.
    await pia.page.setViewportSize({ width: 390, height: 844 });
    await sleep(500);
    if (await visible(pia.page, '#btn-rotate-anyway')) await pressAs(pia, '#btn-rotate-anyway');
    await until('the result and Report', async () => await visible(pia.page, '#match-result') && await visible(pia.page, '#btn-report-opponent'), Boolean, 30_000);
    const upright = await overlaps(pia.page, ['#match-result', '#btn-report-opponent'], ['#btn-match-chat', '.game-info-bar', '#win-overlay .dialog', '#btn-back-lobby']);
    expect(upright['#match-result']?.['#btn-match-chat'], 'the result under the chat button').toBeUndefined();
    expect(upright['#match-result']?.['#btn-back-lobby'], 'the result on Return to Lobby').toBeUndefined();
    expect(upright['#btn-report-opponent'], "Report on the chat button, the info bar or the game's box").toBeUndefined();
    await look('phone-result-390x844', pia.page);
    await applied(mid2, wil, pia);
    for (const size of [{ width: 390, height: 844 }, { width: 844, height: 390 }]) {
      await pia.page.setViewportSize(size);
      await looksAround(pia, `phone-${size.width}x${size.height}`);
    }

    notes.b7 = { refused: { hint, refusal }, found, narrow, bars, labels, picker, bubble, chatRows, chip, bar, under, upright, results, shots };
    const bad = Object.entries(found).filter(([, list]) => list.length > 0);
    expect(bad, 'what does not fit').toEqual([]);
    quiet([...wil.captures, ...yann.captures, ...pia.captures]);
  }));

  // ── B8 ───────────────────────────────────────────────────────────────────

  it("B8: one computer's clock an hour ahead", () => scene(world, 'b8', async (cast) => {
    const refreshes: number[] = [];
    const { players: [ora, pim] } = await accounts(cast, ['Ora', 'Pim'], [{ clockOffsetMs: 3_600_000 }]);
    ora.ctx.context.on('request', (req) => { if (req.url().includes('securetoken')) refreshes.push(Date.now()); });
    const began = Date.now();
    expect(await ora.page.evaluate(() => Date.now()) - Date.now()).toBeGreaterThan(3_500_000);

    await post(ora, 'my clock is an hour fast');
    await chatSays(pim.page, ['my clock is an hour fast']);
    const times = { ora: await chatTimes(ora.page), pim: await chatTimes(pim.page) };

    const mid = await pairRanked(ora, pim);
    await pick(ora, pim, ['nest_of_swarm', 'nest_of_swarm']);
    const clocks: string[] = [];
    await playBoth([person(ora), person(pim)], {
      enough: async () => {
        const t = await read(ora.page, '#priority-timer');
        if (t && clocks.at(-1) !== t) clocks.push(t);
        return false;
      },
    });
    const m = await applied(mid, ora, pim);
    const end = await replayed(world, mid);
    const claims = end.moves.filter((mv) => mv.action.t === 'claimTimeout').map((mv) => mv.by === ora.uid ? 'ora' : 'pim');
    const seconds = clocks.map((t) => Number(/(\d+)s/.exec(t)?.[1] ?? NaN)).filter(Number.isFinite);
    // What was left of a turn clock as each wait began, by the server's times: moves and steps add to it.
    const left = end.states.flatMap((s) => (s.deadline?.since === undefined ? [] : [clockView(s, s.deadline.actors[0], s.deadline.since)!.turn]));
    expect(Math.max(...seconds), 'the countdown never shows more than the longest turn clock').toBeLessThanOrEqual(Math.ceil(Math.max(...left) / 1_000));
    expect(Math.max(...seconds), 'nor much less').toBeGreaterThan(LIMITS.turnClockMs / 1_000 - 10);
    expect(Math.min(...seconds)).toBeGreaterThanOrEqual(0);
    for (const p of [ora, pim]) {
      await pressAs(p, '#btn-back-lobby');
      await inLobby(p.page);
      await p.page.evaluate(() => { location.hash = '#/profile'; });
      await until(`${p.name}'s game row`, () => p.page.locator('#pf-games tbody tr').count(), (n) => n === 1, 30_000);
    }
    const when = { ora: await read(ora.page, '#pf-games tbody tr time'), pim: await read(pim.page, '#pf-games tbody tr time') };
    const minutes = (Date.now() - began) / 60_000;
    notes.b8 = { endReason: end.state.endReason, why: m.result?.claim?.why, claims, clocks: clocks.slice(0, 40), times, when, refreshes: refreshes.length, minutes };
    expect(when).toEqual({ ora: 'just now', pim: 'just now' });
    quiet([...ora.captures, ...pim.captures]);
  }));
});

// ── Helpers ──────────────────────────────────────────────────────────────────

/** `one` asks `two` to be friends (by `key`, the name as typed), and `two` accepts. */
async function befriend(one: Player, two: Player, key: string): Promise<void> {
  expect(await askFriend(one, key)).toMatch(/^Friend request sent to /);
  await acceptFriend(two, one);
  await until('friends', () => showsFriend(one, two), Boolean, 15_000);
  if (await visible(one.page, '#chat-dock-list')) await pressAs(one, '#btn-chat-dock');
  for (const p of [one, two]) await lobbyTab(p, 'play');
}

/** Writes `line` in the lobby chat. */
async function post(player: Player, line: string): Promise<void> {
  await lobbyTab(player, 'chat');
  await player.page.click('#lobby-chat-input');
  await player.page.keyboard.type(line);
  await player.page.keyboard.press('Enter');
  await until('an empty box', () => player.page.inputValue('#lobby-chat-input'), (now) => now === '', 15_000);
}

const chatLines = (page: Page) => page.$$eval('#lobby-chat-log .chatlog-text', (nodes) => nodes.map((n) => n.textContent ?? '')).catch(() => [] as string[]);
/** The lobby chat ends with `lines` (it keeps what the cases before said). */
const chatSays = (page: Page, lines: string[]) =>
  until(`the lobby chat: ${lines.join(' | ')}`, () => chatLines(page), (now) => JSON.stringify(now.slice(-lines.length)) === JSON.stringify(lines), 15_000);
/** What the lobby chat shows as each line's time (its text and its title). */
const chatTimes = (page: Page) => page.$$eval('#lobby-chat-log .chatlog-row', (rows) => rows.map((r) => {
  const t = r.querySelector('time, .chatlog-time');
  return t ? `${t.textContent ?? ''} | ${t.getAttribute('title') ?? t.getAttribute('datetime') ?? ''}` : '';
})).catch(() => [] as string[]);

/** Opens the match chat, says `line`, closes it. */
async function sayInMatch(player: Player, line: string): Promise<void> {
  await pressAs(player, '#btn-match-chat');
  await player.page.click('#match-chat-input');
  await player.page.keyboard.type(line);
  await player.page.keyboard.press('Enter');
  await until('an empty box', () => player.page.inputValue('#match-chat-input'), (now) => now === '');
  await pressAs(player, '#btn-match-chat');
}

/** Every change of what `pages` show (cover, hash, account view), with the seconds since it started, until stopped. */
function timeline(pages: Array<[string, Page]>): { seen: string[]; stop(): void } {
  const seen: string[] = [];
  const started = Date.now();
  let last = '';
  let on = true;
  void (async () => {
    while (on) {
      const parts: string[] = [];
      for (const [name, page] of pages) {
        const now = await page.evaluate(() => [
          document.getElementById('online-cover')?.dataset.cover || '-',
          location.hash || '#',
          document.getElementById('account-screen')?.dataset.view ?? '',
        ].join(' ')).catch(() => 'loading');
        parts.push(`${name}: ${now.trim()}`);
      }
      const line = parts.join(' | ');
      if (line !== last) seen.push(`${((Date.now() - started) / 1000).toFixed(1)} s ${line}`);
      last = line;
      await sleep(100);
    }
  })();
  return { seen, stop: () => { on = false; } };
}

/**
 * How much of each `under` element (per cent of its area) each `over` element lies on, for the
 * pairs that touch; elements not on screen are left out. The match's chrome is above the board.
 */
const overlaps = (page: Page, over: string[], under: string[]) => page.evaluate(({ over, under }) => {
  const box = (selector: string) => {
    const found = document.querySelector<HTMLElement>(selector);
    if (!found || found.closest('[hidden]') || found.getClientRects().length === 0) return null;
    return found.getBoundingClientRect();
  };
  const out: Record<string, Record<string, number>> = {};
  for (const o of over) {
    const a = box(o);
    if (!a) continue;
    for (const u of under) {
      const b = box(u);
      if (!b || u === o || b.width * b.height === 0) continue;
      const w = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
      const h = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
      const share = Math.round((w * h) / (b.width * b.height) * 100);
      if (share > 0) (out[o] ??= {})[u] = share;
    }
  }
  return out;
}, { over, under });

/** What a calm player leaves out (as in rare.e2e.test.ts): landscapes, spells, beings, attacks, sacrifices. */
const NOT_CALM = /^(play Landscape|cast |summon |attack with|sacrifice )/;
const calm = (g: GameView, mem: TurnMemory): Action[] => decideOnline(g, mem).filter((a) => !NOT_CALM.test(a.label));
/** Calm in the opponent's turn; in its own it does nothing at all (past the turn's popup and a window with OK), so its clock runs. */
const waitsInHisTurn = (g: GameView, mem: TurnMemory): Action[] =>
  g.turn !== 'you' || g.overlays.turnPopup || g.overlays.told ? calm(g, mem) : [];
/** Ends its own turn as soon as it can; calm otherwise. */
function endsHerTurn(g: GameView, mem: TurnMemory): Action[] {
  const end = g.buttons['btn-end-turn'];
  if (g.turn === 'you' && !g.overlays.turnPopup && !g.overlays.told && end && !end.disabled) return [{ key: 'click #btn-end-turn', label: 'end turn', selector: '#btn-end-turn', how: 'click' }];
  return calm(g, mem);
}

/** The match screen's progress; {} while the page loads. */
const viewOf = (page: Page) => matchView(page).catch(() => ({} as Awaited<ReturnType<typeof matchView>>));

/** Samples the opponent's "away" line on `page` until stopped: when it showed, and what it said. */
function watchAway(page: Page): { seen: string[]; stop(): void } {
  const seen: string[] = [];
  let on = true;
  void (async () => {
    while (on) {
      const shown = await page.evaluate(() => {
        const el = document.getElementById('match-opponent-away');
        return el && !el.hidden ? el.textContent ?? '' : null;
      }).catch(() => null);
      if (shown !== null && seen.at(-1) !== shown) seen.push(shown);
      await sleep(100);
    }
  })();
  return { seen, stop: () => { on = false; } };
}

/** Where a desktop's board shows a player's name: beside the WP, the turn, what goes on, the clock; and whose turn and priority it is. */
const boardLabels = (page: Page) => page.evaluate(() => {
  const text = (sel: string) => (document.querySelector(sel)?.textContent ?? '').trim();
  const { turn, priority } = document.querySelector<HTMLElement>('.game-screen')!.dataset;
  return { wp: text('.wp-label-opp'), label: text('.center-turn-label'), now: text('.center-phase-desc'), clock: text('#priority-timer'), turn, priority };
});
