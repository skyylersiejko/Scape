import type { Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import type { MatchNode, RankedMeta, RatingRow } from '../../../src/net/contract.ts';
import { modPath, mutePath } from '../../../src/net/social-contract.ts';
import { playOnline } from '../../../tools/play-online.mjs';
import { dockWindow, friendRows as rowsOf, openDock, openLobby, until, type Player } from '../mp/harness.ts';
import {
  ENABLED, PHONE_SIDE, PROJECT, World, account, testConfig, blocksIn, inLobby, lieOn, lobbyNames, lobbyTab, misfits, note, pairRanked, person, pick,
  playBoth, pressAs, quiet, rankedButton, rankedCard, read, replayed, scene, shot, signIn, signOut, staffPanelShown, stakesChip, uidOf, visible,
  winTitle, type Person,
} from './lib.ts';

/**
 * The long story (PLAN §7.4; brief item 1, with items 5 and 6): Scape played the way people will,
 * in real browsers, from the first visit to the leaderboard, on the production rules and limits.
 *
 * Ann and Bob arrive as guests on two desktops (1280x800). Ann makes an account (verified, with a
 * username) and writes in the lobby chat, which Bob reads as a guest; then Bob makes his and
 * answers. Ann asks Bob to be friends, he accepts, and they write each other. They play ranked to
 * a natural end, with auto-pass on as it is for everybody. In the match the desktop chat button
 * stays above the opponent's Ancient with the stakes line beside it, and the opponent's words
 * float beside it. Bob insults Ann in the match chat; she reports it, and after the match Bob's
 * name from his profile. Both lobbies show the rating, the game in the history, the SP and the
 * leaderboard (still in placement). Bob signs out and leaves that browser; a moderator finds both
 * reports in the Reports tab, through the lobby's Staff panel, and mutes Bob. Bob signs in on his
 * phone on its side (844x390, touch): the mute came with him. They play ranked once more, the
 * phone by touch: what the match chat's bubble and auto-pass's explanation cover there is written
 * down; the stakes, once folded into their chip after the first seconds of play, cover nothing there
 * (bug E2E-1). Now both are placed: the leaderboard, the profiles and the SP on both sides.
 *
 * Nobody but the moderator ever sees the Staff panel. No browser's console may show a warning or an
 * error (also "Using an unspecified index"), and the rules refuse no write.
 */

const INSULT = 'you play like a bot';
const MUTE_WHY = 'insults in a match';

/** One placement game: the first ranked game counts for nobody's rating, the second does. */
const CONFIG = testConfig();
CONFIG.elo.place = 1;

describe.skipIf(!ENABLED)(`the long story (${PROJECT})`, () => {
  const world = new World(inject('e2eBaseURL'));
  beforeAll(() => world.open(CONFIG));
  afterAll(() => world.close());

  /** What both pages and the database say once a ranked game is over and applied. */
  async function settled(mid: string, a: Player, b: Player): Promise<{ m: MatchNode; meta: RankedMeta; winner: Player; loser: Player }> {
    const m = (await until('the apply', () => world.ns.match(mid), (now) => !!now.result?.applied, 60_000));
    const meta = m.meta as RankedMeta;
    const winner = m.result!.applied!.w === a.uid ? a : b;
    const loser = winner === a ? b : a;
    expect(m.result!.claim).toMatchObject({ w: winner.uid, why: 'game' });
    expect(Object.keys(m.result!.ok ?? {}).length, 'oks').toBeGreaterThanOrEqual(1);
    expect(m.result!.dispute).toBeUndefined();
    for (const p of [a, b]) await until(`${p.name}'s lock cleared`, () => world.ns.rest(`active/${p.uid}`), (lock) => lock === null, 30_000);
    return { m, meta, winner, loser };
  }

  it('guests become accounts, chat, make friends, play ranked twice (once on a phone), report, mute and move to a phone (bug E2E-1)', () =>
    scene(world, 'story', async (cast) => {
      const shots: Record<string, string> = {};
      const ann = await cast.desktop('ann');
      const bob = await cast.desktop('bob');

      // ── The first visit: the start screen, then the lobby, as guests. ──
      await ann.page.goto(world.url);
      await ann.page.waitForSelector('#btn-play-online');
      shots.start = await shot(ann.page, 'story-01-start');
      await playOnline(ann.page, (selector) => pressAs(ann, selector)); // and Continue as guest in its window (N20.11)
      await until('the lobby route', () => ann.page.evaluate(() => location.hash), (h) => h === '#/lobby');
      await openLobby(ann, world.url);
      await openLobby(bob, world.url);
      await until("Bob's list", () => lobbyNames(bob.page), (names) => names.includes(ann.guest));
      for (const p of [ann, bob]) {
        expect(await rankedButton(p.page)).toBe('Create an account to play ranked');
        expect(await read(p.page, '#btn-lobby-chat-gate')).toBe('Create an account to chat');
        expect(await visible(p.page, '#lobby-sp-pill')).toBe(false);
        expect(await staffPanelShown(p.page), `${p.name} is not staff`).toBe(false);
      }
      shots.lobbyGuest = await shot(ann.page, 'story-02-lobby-guest');

      // ── Ann's account, and the lobby chat that Bob reads as a guest. ──
      const annMail = await account(ann, 'Ann');
      await until("Bob's list: the same player, renamed", () => lobbyNames(bob.page), (names) => names.length === 1 && names[0] === 'Ann');
      await panel(ann.page, 'Play Ranked');
      await ann.page.click('#lobby-chat-input');
      await ann.page.keyboard.type('hello, anyone up for ranked? <b>not bold</b>');
      await ann.page.keyboard.press('Enter');
      await says(bob.page, ['hello, anyone up for ranked? <b>not bold</b>']);
      expect(await bob.page.$$eval('#lobby-chat-log b', (nodes) => nodes.length)).toBe(0);
      expect(await read(bob.page, '#lobby-chat-log .chatlog-name')).toBe('Ann');

      const bobMail = await account(bob, 'Bob');
      await until("Ann's list", () => lobbyNames(ann.page), (names) => names.length === 1 && names[0] === 'Bob');
      await bob.page.click('#lobby-chat-input');
      await bob.page.keyboard.type('me! give me a minute');
      await bob.page.keyboard.press('Enter');
      await says(ann.page, ['hello, anyone up for ranked? <b>not bold</b>', 'me! give me a minute']);
      shots.lobbyChat = await shot(ann.page, 'story-03-lobby-chat');

      // ── Friends and a private message, in the chat dock. ──
      // On a desktop a request by username goes from #/friends, which the dock's "All friends" opens.
      const toBob = dockWindow(bob.uid);
      const toAnn = dockWindow(ann.uid);
      await openDock(ann.page, (selector) => pressAs(ann, selector));
      await pressAs(ann, '#btn-chat-dock-all');
      await ann.page.fill('#friends-add-input', 'bob');
      await ann.page.press('#friends-add-input', 'Enter');
      await until('the request', () => read(ann.page, '#friends-add-note'), (now) => now === 'Friend request sent to Bob');
      await pressAs(ann, '#btn-friends-back');
      await inLobby(ann.page, 'Ann');
      await openDock(bob.page, (selector) => pressAs(bob, selector));
      await until("Bob's requests", () => read(bob.page, '#chat-dock-requests .friends-name'), (now) => now === 'Ann');
      await pressAs(bob, '#chat-dock-requests [data-action="accept"]');
      await until('friends', () => friendRows(ann.page), (rows) => JSON.stringify(rows) === '["Bob Online"]');
      await until('friends', () => friendRows(bob.page), (rows) => JSON.stringify(rows) === '["Ann Online"]');
      await pressAs(ann, `#chat-dock-friends [data-uid="${bob.uid}"] .friends-open`);
      await until('the window', () => visible(ann.page, toBob.input), Boolean);
      await ann.page.fill(toBob.input, 'good luck in ranked');
      await ann.page.press(toBob.input, 'Enter');
      await until('the unread mark', () => friendRows(bob.page), (rows) => JSON.stringify(rows) === '["Ann Online 1"]');
      await pressAs(bob, `#chat-dock-friends [data-uid="${ann.uid}"] .friends-open`);
      await dm(bob.page, toAnn.lines, ['good luck in ranked']);
      await bob.page.fill(toAnn.input, 'you too');
      await bob.page.press(toAnn.input, 'Enter');
      await dm(ann.page, toBob.lines, ['good luck in ranked', 'you too']);
      shots.dm = await shot(bob.page, 'story-04-friends-thread');
      await pressAs(ann, toBob.close);
      await pressAs(bob, toAnn.close);
      for (const p of [ann, bob]) await pressAs(p, '#btn-chat-dock');

      // ── Ranked, on two desktops. ──
      // Both have premium, which writing to the opponent needs. The first is both players' placement game: it moves no rating.
      for (const p of [ann, bob]) await world.premium(p);
      const mid1 = await pairRanked(ann, bob);
      const meta1 = await world.ns.rest<RankedMeta>(`matches/${mid1}/meta`);
      expect(meta1).toMatchObject({ a: ann.uid, b: bob.uid, mode: 'ranked', ra: 1200, rb: 1200, pl: true });
      await pick(ann, bob, ['nest_of_swarm', 'misty_isle']);
      for (const p of [ann, bob]) {
        expect(await until(`${p.name}'s stakes`, () => read(p.page, '#match-stakes'), (now) => now !== '')).toBe('Ranked · Placement game: no rating change');
      }

      // The desktop board's own places for the match's items: the chat button right of the opponent's beings, clear of
      // his yard (in the bar at the top, by his WP), the stakes under his name in the bar at the top
      // (board.e2e.test.ts looks at them in every size).
      const corner = await chatCorner(ann.page);
      const apart = (a: Box, b: Box) => a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top;
      expect(corner.button.left, "the chat button stands right of the opponent's beings").toBeGreaterThanOrEqual(corner.beings.right);
      expect(apart(corner.button, corner.yard), 'and clear of his yard').toBe(true);
      expect(corner.stakes.bottom, 'the stakes line is in the bar at the top').toBeLessThanOrEqual(corner.bar.bottom);
      expect(corner.stakes.right, "left of the opponent's WP").toBeLessThanOrEqual(corner.wp.left);
      // Bob's words show where his name is, and push nothing.
      await sayInMatch(bob, 'good luck, Ann');
      await until("Ann's bubble", () => read(ann.page, '#match-chat-bubble'), (now) => now === 'Bob: good luck, Ann');
      const floating = await chatCorner(ann.page);
      // The button grows by its unread count ("Chat1") to its left, its right edge kept, and lies on no being even then.
      const where = ({ right, top, bottom }: Box) => ({ right, top, bottom });
      expect(where(floating.button), 'the button stays where it was').toEqual(where(corner.button));
      expect(floating.button.left, "still right of the opponent's beings").toBeGreaterThanOrEqual(floating.beings.right);
      expect(floating.bubble!.bottom, 'the words are in the bar at the top').toBeLessThanOrEqual(floating.bar.bottom);
      expect(floating.bubble!.right, "left of the opponent's WP").toBeLessThanOrEqual(floating.wp.left);
      shots.chatCorner = await shot(ann.page, 'story-05-ranked-chat-corner-1280x800');
      expect(await misfits(ann.page, '.match-chrome-top')).toEqual([]);

      // Bob insults Ann; she reports the line from the match chat.
      await sayInMatch(bob, INSULT);
      await until("Ann's bubble", () => read(ann.page, '#match-chat-bubble'), (now) => now === `Bob: ${INSULT}`);
      await pressAs(ann, '#btn-match-chat');
      const line = `#match-chat-log .chatlog-row:has-text("${INSULT}")`;
      await pressAs(ann, `${line} .chatlog-more`);
      await pressAs(ann, `${line} [data-action="mod-report"]`);
      await ann.page.waitForSelector('#mod-report-dialog form');
      await pressAs(ann, 'label.mod-choice:has(input[name="mod-report-why"][value="abuse"])');
      await pressAs(ann, '#btn-mod-report-dialog-send');
      await until('the thanks', () => read(ann.page, '#friends-notice'), (now) => now === 'Thank you. Your report has been sent to the moderators.');
      await pressAs(ann, '#btn-match-chat');

      // To a natural end, auto-pass on.
      const game1: [Person, Person] = [person(ann), person(bob)];
      await playBoth(game1);
      const one = await settled(mid1, ann, bob);
      const oneWinnerUid = one.winner.uid; // signOut() below gives Bob's Player the guest's uid
      const replay1 = await replayed(world, mid1);
      const end1 = replay1.state.endReason;
      expect(['life', 'landscapes', 'imagination', 'finalBlow']).toContain(end1);
      expect(await winTitle(one.winner.page)).toContain('VICTORY');
      expect(await winTitle(one.loser.page)).toContain('DEFEAT');
      expect(one.m.result!.applied).toMatchObject({ w: one.winner.uid, da: 0, db: 0 });
      for (const p of [one.winner, one.loser]) {
        const won = p === one.winner;
        expect(await world.ns.rest<RatingRow>(`ratings/${p.uid}`), `${p.name}'s rating`).toMatchObject({ r: 1200, g: 1, w: won ? 1 : 0, l: won ? 0 : 1 });
        await until(`${p.name}'s result on the match screen`, () => read(p.page, '#match-result-rating'), (now) => now === 'Placement game: your rating stays at 1200.');
      }
      shots.result1 = await shot(one.winner.page, 'story-06-ranked-result');

      // Back in the lobby: the rating, the SP, the history; both are placed now.
      const sp1 = new Map<Player, number>([[one.winner, 40], [one.loser, 10]]);
      for (const p of [ann, bob]) {
        await pressAs(p, '#btn-back-lobby');
        await inLobby(p.page);
        const row = await world.ns.rest<RatingRow>(`ratings/${p.uid}`);
        await until(`${p.name}'s card`, () => rankedCard(p.page), (lines) => lines[0] === String(row.r));
        await until(`${p.name}'s SP`, () => read(p.page, '#lobby-sp-pill'), (now) => now === `${sp1.get(p)} SP`);
        expect(await staffPanelShown(p.page), `${p.name} is not staff`).toBe(false);
      }
      for (const p of [ann, bob]) {
        await pressAs(p, '#btn-lobby-me');
        const won = p === one.winner;
        const other = p === ann ? 'Bob' : 'Ann';
        const rows = await until(`${p.name}'s history`, () => games(p.page), (now) => now.length === 1);
        expect(rows[0]).toBe(`${won ? 'Won' : 'Lost'} | ${other} | Played to the end | 0 | 1200 | just now`); // a placement game
      }
      shots.profile1 = await shot(ann.page, 'story-07-own-profile');
      await ann.page.evaluate(() => { location.hash = '#/leaderboard'; });
      await until('both on the board', () => boardRows(ann.page), (rows) => rows.length === 2, 30_000);
      expect((await boardRows(ann.page)).map((row) => row.slice(1)).sort()).toEqual([['Ann', '1200'], ['Bob', '1200']]);
      const foot1 = await read(ann.page, '#lb-foot');
      shots.board1 = await shot(ann.page, 'story-07b-leaderboard-after-placement');

      // Ann reports Bob's name from his profile (her game row leads there).
      await ann.page.evaluate(() => { location.hash = '#/profile'; });
      await until('the game row', () => games(ann.page), (now) => now.length === 1);
      await pressAs(ann, '#pf-games tbody tr .pf-opponent');
      await until("Bob's profile", () => read(ann.page, '#pf-name'), (now) => now === 'Bob');
      await pressAs(ann, '#btn-pf-report-name');
      await ann.page.waitForSelector('#mod-report-dialog form');
      await pressAs(ann, 'label.mod-choice:has(input[name="mod-report-why"][value="name"])');
      await pressAs(ann, '#btn-mod-report-dialog-send');
      await until('the thanks', () => read(ann.page, '#friends-notice'), (now) => now === 'Thank you. Your report has been sent to the moderators.');
      shots.profileOther = await shot(ann.page, 'story-08-other-profile');

      // ── Bob signs out on his desktop, and that browser goes. ──
      await bob.page.evaluate(() => { location.hash = '#/lobby'; });
      await inLobby(bob.page, 'Bob');
      const bobUid = bob.uid;
      expect((await world.ns.rest<Record<string, string>>('usernames'))['bob']).toBe(bobUid);
      const guest = await signOut(bob);
      expect(guest).not.toBe(bobUid);
      expect(await rankedButton(bob.page)).toBe('Create an account to play ranked');
      expect(await visible(bob.page, '#lobby-sp-pill')).toBe(false);
      await bob.page.close();
      await ann.page.evaluate(() => { location.hash = '#/lobby'; });
      await inLobby(ann.page, 'Ann');
      await until('Bob offline for his friend', () => friendRows(ann.page), (rows) => rows.length === 1 && rows[0].startsWith('Bob') && !rows[0].includes('Online'), 30_000);

      // ── A moderator: the Staff panel, the staff page, both reports, the mute. ──
      const mo = await cast.desktop('mo');
      await openLobby(mo, world.url);
      expect(await staffPanelShown(mo.page)).toBe(false);
      await world.ns.rest(modPath(mo.uid), 'PUT', 'true');
      await until('the Staff panel', () => staffPanelShown(mo.page), Boolean, 30_000);
      expect(await read(mo.page, '#lobby-staff-text')).toBe("You're a moderator: reports and mutes wait on the staff page.");
      shots.staffPanel = await shot(mo.page, 'story-09-staff-panel');
      await pressAs(mo, '#btn-lobby-staff');
      await until('#/admin', () => mo.page.evaluate(() => location.hash), (h) => h === '#/admin');
      await until('the Reports tab', () => mo.page.locator('button[data-tab="mod-reports"]').count(), (n) => n === 1, 30_000);
      await pressAs(mo, 'button[data-tab="mod-reports"]');
      await until('two reports', () => mo.page.locator('#mod-reports-list > li').count(), (n) => n === 2, 30_000);
      const mchat = '#mod-reports-list > li[data-kind="mchat"]';
      const named = '#mod-reports-list > li[data-kind="name"]';
      expect(await read(mo.page, `${mchat} .mod-quote`)).toBe(INSULT);
      await until('who', () => read(mo.page, `${mchat} .mod-who`), (now) => now.startsWith('Reported: Bob '));
      await until('the name report', () => read(mo.page, `${named} .mod-who`), (now) => now.startsWith('Reported: Bob '));
      shots.reports = await shot(mo.page, 'story-10-reports-tab');
      await pressAs(mo, `${mchat} button[data-act="mute"]`);
      await mo.page.waitForSelector('#mod-mute-dialog form');
      await pressAs(mo, 'label.mod-choice:has(input[name="mod-mute-length"][value="h24"])');
      await mo.page.fill('#mod-mute-why', MUTE_WHY);
      await pressAs(mo, '#btn-mod-mute-dialog-go');
      await until('the notice', () => read(mo.page, '#friends-notice'), (now) => /^Bob is muted until .+\.$/.test(now));
      await pressAs(mo, `${mchat} button[data-act="acted"]`);
      expect(await world.ns.rest(mutePath(bobUid))).toMatchObject({ why: MUTE_WHY });
      await mo.page.close();

      // ── Bob on his phone, on its side: signs in; the mute, the rating and the friend came along. ──
      const phone = await cast.device(PHONE_SIDE, 'bob-phone');
      await openLobby(phone, world.url);
      await signIn(phone, bobMail, 'Bob');
      expect(phone.uid).toBe(bobUid);
      await lobbyTab(phone, 'chat');
      await until('the mute on the phone', () => read(phone.page, '#lobby-chat-gate'), (now) => /^You're muted until .+ \(insults in a match\)$/.test(now), 30_000);
      shots.phoneMuted = await shot(phone.page, 'story-11-phone-lobby-muted-844x390');
      await lobbyTab(phone, 'play');
      const bobRow = await world.ns.rest<RatingRow>(`ratings/${bobUid}`);
      await until("Bob's card on the phone", () => rankedCard(phone.page), (lines) => lines[0] === String(bobRow.r));
      await until('Bob online for his friend', () => friendRows(ann.page), (rows) => JSON.stringify(rows) === '["Bob Online"]', 30_000);
      const bobOnPhone: Player = phone;

      // ── Ranked once more: Ann on her desktop, Bob on the phone. ──
      const mid2 = await pairRanked(ann, bobOnPhone);
      const meta2 = await world.ns.rest<RankedMeta>(`matches/${mid2}/meta`);
      await pick(ann, bobOnPhone, ['misty_isle', 'nest_of_swarm']);
      // Bob is muted: his match chat says so, and has no box; emotes he may send.
      await pressAs(bobOnPhone, '#btn-match-chat');
      await until("the phone's chat hint", () => read(bobOnPhone.page, '#match-chat-hint'), (now) => now !== '');
      const mutedHint = await read(bobOnPhone.page, '#match-chat-hint');
      expect(await visible(bobOnPhone.page, '#match-chat-input')).toBe(false);
      shots.phoneChat = await shot(bobOnPhone.page, 'story-12-phone-match-chat-muted-844x390');
      await pressAs(bobOnPhone, '#btn-match-chat');
      // Ann writes; the phone shows her words in its bubble while Bob plays.
      await sayInMatch(ann, 'rematch! good luck');
      await until("the phone's bubble", () => read(bobOnPhone.page, '#match-chat-bubble'), (now) => now === 'Ann: rematch! good luck');
      shots.phoneBubble = await shot(bobOnPhone.page, 'story-13-phone-board-bubble-844x390');
      // What the match's top lines lie over on the phone: how much of the opponent's WP, Ancient and hand, the
      // clock and auto-pass's explanation (per cent). Bug E2E-1 (reports/e2e.md): the stakes line lay over the
      // opponent's WP circle and hand the whole match long. Now it shows whole for the first seconds of play
      // only, then folds into a chip at the left, which lies over none of them.
      const top = { stakes: '#match-stakes', chip: '#btn-match-stakes', chat: '#btn-match-chat', bubble: '#match-chat-bubble' };
      const under = {
        wp: '.opp-wp-circle', ancient: '.opponent-area .ancient-col .card', hand: '.opponent-area .opp-hand-row, .opponent-area [class*="hand"]',
        clock: '#priority-timer', autoPass: '#auto-pass-hint',
      };
      const phoneEarly = await lieOn(bobOnPhone.page, top, under);
      const chip = await stakesChip(bobOnPhone.page);
      const phoneTop = await lieOn(bobOnPhone.page, top, under);
      note('story-phone-top', { early: phoneEarly, chip, folded: phoneTop }); // at once: the story's own note comes only at its end
      // Bob is the second player (meta.b): he wins meta.sb, and loses what Ann would win.
      expect(chip, "Bob's stakes on the chip").toEqual(meta2.sb === meta2.sa ? [`±${meta2.sb}`] : [`+${meta2.sb}`, `−${meta2.sa}`]);
      const onNothing = { wp: 0, ancient: 0, hand: 0, clock: 0, autoPass: 0 };
      expect(phoneTop.stakes, 'the stakes line, folded').toEqual(onNothing);
      expect(phoneTop.chip, 'the stakes chip').toEqual(onNothing);

      const game2: [Person, Person] = [person(ann), person(bobOnPhone, { touch: true })];
      await playBoth(game2, { patienceMs: 2_000 });
      const two = await settled(mid2, ann, bobOnPhone);
      const replay2 = await replayed(world, mid2);
      shots.phoneResult = await shot(bobOnPhone.page, 'story-14-phone-result-844x390');

      // The second game moved the ratings: the leaderboard on both sides, the profiles, the SP.
      expect(meta2).toMatchObject({ mode: 'ranked', ra: 1200, rb: 1200, pl: false });
      const stake2 = two.winner.uid === meta2.a ? meta2.sa : meta2.sb;
      const loss2 = two.winner.uid === meta2.a ? meta2.sb : meta2.sa;
      expect(two.m.result!.applied).toMatchObject({ w: two.winner.uid, [two.winner.uid === meta2.a ? 'da' : 'db']: stake2 });
      const rating2 = (uid: string) => (uid === two.winner.uid ? 1200 + stake2 : 1200 - loss2);
      const winsToday = new Map<string, number>();
      for (const uid of [oneWinnerUid, two.winner.uid]) winsToday.set(uid, (winsToday.get(uid) ?? 0) + 1);
      const expectedSp = (uid: string) => 20 + ((winsToday.get(uid) ?? 0) > 0 ? 30 : 0);
      for (const p of [ann, bobOnPhone]) {
        await pressAs(p, '#btn-back-lobby');
        await inLobby(p.page);
        await lobbyTab(p, 'play');
        await until(`${p.name}'s SP`, () => read(p.page, '#lobby-sp-pill'), (now) => now === `${expectedSp(p.uid)} SP`, 30_000);
        expect(await staffPanelShown(p.page), `${p.name} is not staff`).toBe(false);
        await p.page.evaluate(() => { location.hash = '#/leaderboard'; });
        const rows = await until(`${p.name}'s board`, () => boardRows(p.page), (now) => now.length === 2
          && now.every(([, name, r]) => r === String(rating2(name === 'Ann' ? ann.uid : bobUid))), 30_000);
        expect(rows.map(([, name]) => name)).toEqual([two.winner === ann ? 'Ann' : 'Bob', two.winner === ann ? 'Bob' : 'Ann']);
        expect(await misfits(p.page, '#leaderboard-screen')).toEqual([]);
        await p.page.evaluate(() => { location.hash = '#/profile'; });
        await until(`${p.name}'s two games`, () => games(p.page), (rows) => rows.length === 2, 30_000);
      }
      shots.board = await shot(ann.page, 'story-15-leaderboard-1280x800');
      await bobOnPhone.page.evaluate(() => { location.hash = '#/leaderboard'; });
      await until('the board on the phone', () => bobOnPhone.page.locator('#lb-rows tr').count(), (n) => n === 2, 30_000);
      shots.boardPhone = await shot(bobOnPhone.page, 'story-16-leaderboard-844x390');
      for (const uid of [ann.uid, bobUid]) {
        expect(await world.ns.rest<RatingRow>(`ratings/${uid}`)).toMatchObject({ g: 2, r: rating2(uid) });
        expect(Object.keys((await world.ns.rest<Record<string, unknown>>(`history/${uid}`)) ?? {}).sort()).toEqual([mid1, mid2].sort());
        expect(await world.ns.rest(`wallet/${uid}`)).toMatchObject({ sp: expectedSp(uid) });
      }

      // What the phone's player met: written for the report.
      const phonePerson = game2[1];
      note('story', {
        story: {
          shots, endReasons: [end1, replay2.state.endReason], blocks: [blocksIn(replay1.moves).length, blocksIn(replay2.moves).length],
          moves: [replay1.moves.length, replay2.moves.length], stakes: [meta2.sa, meta2.sb], mutedHint, foot1, phoneTop,
          phone: { inputs: phonePerson.inputs, hint: phonePerson.hint, bubble: phonePerson.bubble, covers: phonePerson.covers },
          desktop: { inputs: game2[0].inputs, hint: game2[0].hint, covers: game2[0].covers, game1: game1.map((g) => ({ hint: g.hint, covers: g.covers })) },
          winners: [one.winner.name, two.winner.name], uids: { ann: ann.uid, bob: bobUid, guest },
        },
      });
      expect(await uidOf(bobOnPhone.page)).toBe(bobUid);
      quiet([...ann.captures, ...bob.captures, ...mo.captures, ...bobOnPhone.captures]);
      expect(annMail).toMatch(/@test\.invalid$/);
    }));

  // ── Helpers ─────────────────────────────────────────────────────────────

  const panel = (page: Page, button: string) => until(`the Ranked button "${button}"`, () => rankedButton(page), (now) => now === button, 30_000);
  const said = (page: Page) => page.$$eval('#lobby-chat-log .chatlog-text', (nodes) => nodes.map((n) => n.textContent ?? '')).catch(() => []);
  const says = (page: Page, lines: string[]) =>
    until(`the lobby chat: ${lines.join(' | ')}`, () => said(page), (now) => JSON.stringify(now) === JSON.stringify(lines), 15_000);
  /** The lines of a dock window's thread (dockWindow(uid).lines). */
  const dm = (page: Page, of: string, lines: string[]) => until(`the thread: ${lines.join(' | ')}`,
    () => page.$$eval(of, (nodes) => nodes.map((n) => n.textContent ?? '')).catch(() => []),
    (now) => JSON.stringify(now) === JSON.stringify(lines), 15_000);
  /** The friends in the chat dock's list, "name activity unread", as read; it opens the list where it is closed. */
  const friendRows = async (page: Page) => {
    if (await page.locator('#btn-chat-dock').isVisible() && !(await page.locator('#chat-dock-list').isVisible())) {
      await page.click('#btn-chat-dock', { timeout: 2_000 }).catch(() => {});
    }
    return rowsOf(page, '#chat-dock-friends');
  };
  /** The leaderboard's rows: place, name, rating. */
  const boardRows = (page: Page) => page.$$eval('#lb-rows tr', (rows) => rows.map((row) =>
    [row.querySelector('.lb-place')?.textContent ?? '', row.querySelector('.lb-name')?.textContent ?? '', row.querySelector('.lb-rating')?.textContent ?? ''])).catch(() => [] as string[][]);
  /** Each game of the open profile as "result | opponent | how | change | rating | when". */
  const games = (page: Page) => page.$$eval('#pf-games tbody tr', (rows) => rows.map((row) =>
    ['.pf-result', '.pf-opponent', '.pf-why', '.pf-change', '.pf-after', 'time'].map((s) => row.querySelector(s)?.textContent ?? '').join(' | '))).catch(() => [] as string[]);

  /** Opens the match chat, says `line`, closes it. */
  async function sayInMatch(player: Player, line: string): Promise<void> {
    await pressAs(player, '#btn-match-chat');
    await player.page.click('#match-chat-input');
    await player.page.keyboard.type(line);
    await player.page.keyboard.press('Enter');
    await until('an empty box', () => player.page.inputValue('#match-chat-input'), (now) => now === '');
    await pressAs(player, '#btn-match-chat');
  }

  type Box = { left: number; right: number; top: number; bottom: number };
  /** The top left corner of a match: the chat button, the opponent's Ancient, the stakes line, the opponent's words. */
  const chatCorner = (page: Page) => page.evaluate(() => {
    const box = (selector: string) => {
      const el = document.querySelector(selector);
      if (!el || el.getClientRects().length === 0) return null;
      const r = el.getBoundingClientRect();
      return { left: Math.round(r.left), right: Math.round(r.right), top: Math.round(r.top), bottom: Math.round(r.bottom) };
    };
    const bubble = document.getElementById('match-chat-bubble');
    return {
      button: box('#btn-match-chat')!,
      beings: box('#opp-being-zone')!,
      yard: box('#btn-opp-yard')!,
      bar: box('.game-info-bar')!,
      wp: box('.opp-wp-circle')!,
      stakes: box('#match-stakes')!,
      bubble: bubble && bubble.textContent ? box('#match-chat-bubble .matchchat-says') ?? box('#match-chat-bubble') : null,
    };
  }) as Promise<Record<'button' | 'beings' | 'yard' | 'bar' | 'wp' | 'stakes', Box> & { bubble: Box | null }>;
});
