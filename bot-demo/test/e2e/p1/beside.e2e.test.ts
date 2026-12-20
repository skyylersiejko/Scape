import { initializeTestEnvironment, type RulesTestEnvironment } from '@firebase/rules-unit-testing';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { getPlayerState } from '../../../src/game/engine';
import type { GameAction } from '../../../src/game/actions/types';
import { encodeAction } from '../../../src/game/actions/parse';
import { stateDigest, toActOf } from '../../../src/match/online/moves.ts';
import { LIMITS, moveUpdate, type MatchHead, type MoveWrite } from '../../../src/net/contract.ts';
import { adminPath } from '../../../src/net/social-contract.ts';
import { DB_HOST, NO_CONTEST_WARNING, noContestShown, openLobby, until } from '../mp/harness.ts';
import { rebuild } from '../mp/replay.ts';
import {
  ENABLED, PROJECT, TABLET_SIDE, World, account, misfits, note, pairRanked, pick, pressAs, quiet, read, scene, shot,
} from './lib.ts';

/**
 * Beside the story: the admins' Disputes tab on a tablet (1024x768, touch), from an open dispute to
 * the applied ruling. No console may show a warning or an error.
 */
const SERVER_TIMESTAMP = { '.sv': 'timestamp' };

describe.skipIf(!ENABLED)(`beside the story (${PROJECT})`, () => {
  const world = new World(inject('e2eBaseURL'));
  let rules: RulesTestEnvironment | undefined;
  const notes: Record<string, unknown> = {};

  beforeAll(async () => {
    await world.open();
    const [host, port] = DB_HOST.split(':');
    rules = await initializeTestEnvironment({ projectId: world.ns.name, database: { host, port: Number(port) } });
  });
  afterAll(async () => {
    note('beside', notes);
    await rules?.cleanup();
    await world.close();
  });

  it("the admins' Disputes tab on a tablet (1024x768, touch): an open dispute to the applied ruling", () => scene(world, 'disputes-tablet', async (cast) => {
    const one = await cast.desktop('rowan');
    const two = await cast.desktop('juno');
    for (const p of [one, two]) await openLobby(p, world.url);
    await account(one, 'Rowan');
    await account(two, 'Juno');
    const mid = await pairRanked(one, two);
    await pick(one, two, ['nest_of_swarm', 'nest_of_swarm']);
    // The player to act cheats: its page goes, and a move nobody may make is written as that player.
    const m = await until('the first turn', () => world.ns.match(mid), (now) => !!now.head?.toAct, 30_000);
    const { state } = await rebuild(mid, m, LIMITS);
    const cheaterUid = toActOf(state);
    const [cheater, honest] = cheaterUid === one.uid ? [one, two] : [two, one];
    await cheater.page.close();
    const card = getPlayerState(state, honest.uid).hand[0].id;
    const action: GameAction = { t: 'playCard', cardId: card };
    const forged: MoveWrite = {
      mid, seq: (m.head as MatchHead).seq + 1, by: cheater.uid, a: encodeAction(action), h: stateDigest(state), toAct: cheater.uid,
    };
    await rules!.authenticatedContext(cheater.uid).database().ref().update(moveUpdate(forged, SERVER_TIMESTAMP, { meta: m.meta, head: m.head! }));
    await until("the honest player's dispute", () => world.ns.rest(`matches/${mid}/result/dispute/${honest.uid}`), (d) => d !== null, 20_000);
    await until('No contest on the honest screen', () => noContestShown(honest.page), Boolean, 15_000);

    // The admin, on a tablet.
    const admin = await cast.device(TABLET_SIDE, 'admin');
    await openLobby(admin, world.url);
    await world.ns.rest(adminPath(admin.uid), 'PUT', 'true');
    const page = admin.page;
    await page.evaluate(() => { location.hash = '#/admin'; });
    await until('the Disputes tab', () => page.locator('button[data-tab="disputes"]').count(), (n) => n === 1, 30_000);
    await pressAs(admin, 'button[data-tab="disputes"]');
    await page.waitForSelector('#disputes');
    const row = `#dz-open-list > li[data-key="${mid}_${honest.uid}"]`;
    await page.waitForSelector(row, { timeout: 30_000 });
    const found: Record<string, string[]> = { list: await misfits(page, '#disputes') };
    const shots: Record<string, string> = { list: await shot(page, 'beside-01-disputes-tablet-list') };
    expect(await read(page, `${row} .mod-why`)).toBe(`move ${forged.seq}: a move the rules do not allow`);

    // The replay, then the ruling for the honest player, by touch.
    await pressAs(admin, `${row} button[data-act="open"]`);
    await until('the verdict', () => page.evaluate(() => document.getElementById('dz-verdict')?.dataset.verdict ?? ''), (v) => v !== '', 30_000);
    expect(await page.getAttribute('#dz-verdict', 'data-verdict')).toBe('fault');
    expect(await read(page, '#dz-verdict-text')).toBe(`The replay fails at move ${forged.seq}: a move the rules do not allow. ${cheater.guest} wrote it.`);
    found.replay = await misfits(page, '#disputes');
    shots.replay = await shot(page, 'beside-02-disputes-tablet-replay');
    await pressAs(admin, '#btn-dz-prev');
    await pressAs(admin, '#btn-dz-last');
    await pressAs(admin, `label.mod-choice:has(input[name="dz-winner"][value="${honest.uid}"])`);
    await page.fill('#dz-note', 'played a card from the opponent\'s hand');
    await pressAs(admin, '#btn-dz-rule');
    await page.waitForSelector('#dz-confirm');
    shots.confirm = await shot(page, 'beside-03-disputes-tablet-confirm');
    await pressAs(admin, '#btn-dz-confirm-confirm');
    const answer = await until('the answer', () => read(page, '#dz-decide-result'), (now) => now.startsWith('The ruling is saved'), 30_000);
    expect(answer).toBe(`The ruling is saved: ${honest.guest} wins, and the ratings have changed.`);
    const ruled = await world.ns.match(mid);
    expect(ruled.result?.ruling).toMatchObject({ w: honest.uid, by: admin.uid });
    expect(ruled.result?.applied).toMatchObject({ w: honest.uid, by: admin.uid });
    await until('the honest screen', () => read(honest.page, '#match-result strong'), (now) => now === 'You win: decided by review', 30_000);
    found.ruled = await misfits(page, '#disputes');
    shots.ruled = await shot(page, 'beside-04-disputes-tablet-ruled');
    notes.disputesTablet = { found, answer, shots };
    expect(Object.values(found).flat(), 'what does not fit on the tablet').toEqual([]);
    // The honest page logs its finding as the contract says (CONTRACT.md §9).
    quiet([...honest.captures, ...cheater.captures, ...admin.captures], [NO_CONTEST_WARNING]);
  }));
});
