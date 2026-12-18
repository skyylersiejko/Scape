import { initializeTestEnvironment, type RulesTestEnvironment } from '@firebase/rules-unit-testing';
import type { Page } from 'playwright-core';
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
  ENABLED, PROJECT, TABLET_SIDE, World, account, misfits, note, pairRanked, pick, pressAs, quiet, read, scene, shot, visible,
} from './lib.ts';

/**
 * Beside the story (brief items 5 and 6): Willow's model buttons, on the start screen and in a
 * Willow game's settings, through the game's own dialog (a reset asks, Cancel keeps the model and
 * Reset clears it; a file that is not a model gets one OK and changes nothing); and the admins'
 * Disputes tab on a tablet (1024x768, touch), from an open dispute to the applied ruling.
 *
 * No console may show a warning or an error.
 */

/** A model as Willow writes it (game/ai.ts, MODEL_VERSION 1): three games, nothing learned yet. */
const MODEL = { v: 1, gp: 3, w: 1, l: 2, qt: {}, lp: [], pg: {}, ts: 1_766_000_000_000, tn: 0 };
const NOT_A_MODEL = '{"hello":"this is not a model"}';
const MODEL_KEY = 'willow_ai_model_v1';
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

  it("Willow's model buttons on the start screen: a file that is not a model, a model, Save, and the reset that asks", () =>
    scene(world, 'willow-start', async (cast) => {
      const p = await cast.desktop('wren');
      const { page } = p;
      await keepSaves(page);
      await page.goto(world.url);
      await page.waitForSelector('#willow-widget');
      expect(await buttons(page)).toEqual({ load: true, save: false, reset: false });
      expect(await widget(page)).toMatchObject({ Games: '0' });

      // A file that is not a model: one OK, and nothing changes.
      await load(page, '#btn-w-import', NOT_A_MODEL);
      const notModel = await question(page);
      expect(notModel).toEqual({ title: 'Invalid or incompatible Willow model file.', body: "Willow keeps the model she had.", buttons: ['OK'] });
      const shots: Record<string, string> = { notModel: await shot(page, 'beside-01-willow-not-a-model') };
      await pressAs(p, '#btn-question-confirm');
      await page.waitForSelector('#game-question', { state: 'detached' });
      expect(gamesStored(await stored(page))).toBe(0);
      expect(await buttons(page)).toEqual({ load: true, save: false, reset: false });

      // A model: the widget shows it, Save and the reset wake up.
      await load(page, '#btn-w-import', JSON.stringify(MODEL));
      await until('the model on the widget', () => widget(page), (w) => w.Games === '3', 10_000);
      expect(await buttons(page)).toEqual({ load: true, save: true, reset: true });
      expect(await stored(page)).toMatchObject({ gp: 3, w: 1, l: 2 });

      // Not a model again: the one she has stays.
      await load(page, '#btn-w-import', NOT_A_MODEL);
      expect((await question(page)).buttons).toEqual(['OK']);
      await pressAs(p, '#btn-question-confirm');
      expect(await stored(page)).toMatchObject({ gp: 3 });

      // Save: the file is the model.
      await pressAs(p, '#btn-w-export');
      const saved = await until('the saved file', () => savedFiles(page), (files) => files.length === 1, 10_000);
      expect(saved[0].name).toMatch(/^willow-model-\d+\.json$/);
      expect(JSON.parse(saved[0].text)).toEqual(MODEL);

      // The reset asks. Cancel keeps the model; Reset clears it.
      await pressAs(p, '#btn-w-reset');
      const asked = await question(page);
      expect(asked).toEqual({ title: 'Reset all Willow learning data?', body: 'This cannot be undone.', buttons: ['Cancel', 'Reset'] });
      shots.reset = await shot(page, 'beside-02-willow-reset-asks');
      await pressAs(p, '#btn-question-cancel');
      await page.waitForSelector('#game-question', { state: 'detached' });
      expect(await stored(page)).toMatchObject({ gp: 3 });
      expect(await widget(page)).toMatchObject({ Games: '3' });
      await pressAs(p, '#btn-w-reset');
      await pressAs(p, '#btn-question-confirm');
      await until('the model gone', () => widget(page), (w) => w.Games === '0', 10_000);
      expect(await stored(page)).toMatchObject({ gp: 0 });
      expect(await buttons(page)).toEqual({ load: true, save: false, reset: false });
      notes.willowStart = { notModel, asked, saved: saved[0].name, shots };
      quiet(p.captures);
    }));

  it("Willow's model buttons in a Willow game's settings", () => scene(world, 'willow-game', async (cast) => {
    const p = await cast.desktop('wren');
    const { page } = p;
    await page.goto(world.url);
    await page.evaluate(([key, model]) => localStorage.setItem(key, model), [MODEL_KEY, JSON.stringify(MODEL)]);
    await page.reload();
    await page.waitForSelector('#willow-widget');
    expect(await widget(page)).toMatchObject({ Games: '3' });
    await pressAs(p, '#btn-play');
    await page.waitForSelector('.ancient-select-card[data-id="nest_of_swarm"]');
    await pressAs(p, '.ancient-select-card[data-id="nest_of_swarm"]');
    await page.waitForSelector('#btn-settings');
    const settings = async () => {
      if (await page.$('#btn-turn-popup-okay')) await pressAs(p, '#btn-turn-popup-okay').catch(() => {});
      await pressAs(p, '#btn-settings');
      await page.waitForSelector('#settings-overlay');
    };

    // A file that is not a model: one OK, and the model stays.
    await settings();
    const block = await read(page, '#settings-overlay');
    expect(block).toContain('Games: 3');
    await load(page, '#btn-willow-import', NOT_A_MODEL);
    const notModel = await question(page);
    expect(notModel).toEqual({ title: 'Failed to import model.', body: 'Invalid or incompatible file. Willow keeps the model she had.', buttons: ['OK'] });
    const shots: Record<string, string> = { notModel: await shot(page, 'beside-03-willow-game-not-a-model') };
    await pressAs(p, '#btn-question-confirm');
    expect(await stored(page)).toMatchObject({ gp: 3 });

    // The reset asks: Cancel keeps it, Reset clears it.
    await settings();
    await pressAs(p, '#btn-willow-reset');
    const asked = await question(page);
    expect(asked).toEqual({ title: 'Reset all Willow learning data?', body: 'This cannot be undone.', buttons: ['Cancel', 'Reset'] });
    await pressAs(p, '#btn-question-cancel');
    await page.waitForSelector('#game-question', { state: 'detached' });
    expect(await stored(page)).toMatchObject({ gp: 3 });
    if (!(await visible(page, '#settings-overlay'))) await settings();
    await pressAs(p, '#btn-willow-reset');
    await pressAs(p, '#btn-question-confirm');
    await until('the model reset', () => stored(page), (m) => (m as { gp?: number } | null)?.gp === 0, 10_000);
    await settings();
    expect(await read(page, '#settings-overlay')).toContain('Games: 0');

    // A model again, through the settings.
    await load(page, '#btn-willow-import', JSON.stringify(MODEL));
    const imported = await question(page);
    expect(imported).toEqual({ title: 'Willow model imported successfully!', body: 'Willow now plays with the model in the file.', buttons: ['OK'] });
    await pressAs(p, '#btn-question-confirm');
    expect(await stored(page)).toMatchObject({ gp: 3 });
    shots.imported = await shot(page, 'beside-04-willow-game-imported');
    notes.willowGame = { notModel, asked, imported, shots };
    quiet(p.captures);
  }));

  it("the admins' Disputes tab on a tablet (1024x768, touch): an open dispute to the applied ruling", () => scene(world, 'disputes-tablet', async (cast) => {
    const one = await cast.desktop('rowan');
    const two = await cast.desktop('juno');
    for (const p of [one, two]) await openLobby(p, world.url);
    await account(one, 'Rowan');
    await account(two, 'Juno');
    const mid = await pairRanked(one, two);
    await pick(one, two, ['nest_of_swarm', 'nest_of_swarm']);
    // The player to act cheats: its page goes, and a move nobody may make is written as that player.
    const m = await until('the first turn', () => world.ns.match(mid), (now) => (now.head?.seq ?? 0) >= 2, 30_000);
    const { state } = await rebuild(mid, m, LIMITS);
    const cheaterUid = toActOf(state);
    const [cheater, honest] = cheaterUid === one.uid ? [one, two] : [two, one];
    await cheater.page.close();
    const card = getPlayerState(state, honest.uid).hand[0].id;
    const action: GameAction = { t: 'playCard', cardId: card };
    const forged: MoveWrite = {
      mid, seq: (m.head as MatchHead).seq + 1, by: cheater.uid, t: action.t, a: encodeAction(action), h: stateDigest(state), toAct: cheater.uid,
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
    const shots: Record<string, string> = { list: await shot(page, 'beside-05-disputes-tablet-list') };
    expect(await read(page, `${row} .mod-why`)).toBe(`move ${forged.seq}: a move the rules do not allow`);

    // The replay, then the ruling for the honest player, by touch.
    await pressAs(admin, `${row} button[data-act="open"]`);
    await until('the verdict', () => page.evaluate(() => document.getElementById('dz-verdict')?.dataset.verdict ?? ''), (v) => v !== '', 30_000);
    expect(await page.getAttribute('#dz-verdict', 'data-verdict')).toBe('fault');
    expect(await read(page, '#dz-verdict-text')).toBe(`The replay fails at move ${forged.seq}: a move the rules do not allow. ${cheater.guest} wrote it.`);
    found.replay = await misfits(page, '#disputes');
    shots.replay = await shot(page, 'beside-06-disputes-tablet-replay');
    await pressAs(admin, '#btn-dz-prev');
    await pressAs(admin, '#btn-dz-last');
    await pressAs(admin, `label.mod-choice:has(input[name="dz-winner"][value="${honest.uid}"])`);
    await page.fill('#dz-note', 'played a card from the opponent\'s hand');
    await pressAs(admin, '#btn-dz-rule');
    await page.waitForSelector('#dz-confirm');
    shots.confirm = await shot(page, 'beside-07-disputes-tablet-confirm');
    await pressAs(admin, '#btn-dz-confirm-confirm');
    const answer = await until('the answer', () => read(page, '#dz-decide-result'), (now) => now.startsWith('The ruling is saved'), 30_000);
    expect(answer).toBe(`The ruling is saved: ${honest.guest} wins, and the ratings have changed.`);
    const ruled = await world.ns.match(mid);
    expect(ruled.result?.ruling).toMatchObject({ w: honest.uid, by: admin.uid });
    expect(ruled.result?.applied).toMatchObject({ w: honest.uid, by: admin.uid });
    await until('the honest screen', () => read(honest.page, '#match-result strong'), (now) => now === 'You win: decided by review', 30_000);
    found.ruled = await misfits(page, '#disputes');
    shots.ruled = await shot(page, 'beside-08-disputes-tablet-ruled');
    notes.disputesTablet = { found, answer, shots };
    expect(Object.values(found).flat(), 'what does not fit on the tablet').toEqual([]);
    // The honest page logs its finding as the contract says (CONTRACT.md §9).
    quiet([...honest.captures, ...cheater.captures, ...admin.captures], [NO_CONTEST_WARNING]);
  }));
});

// ── The page ─────────────────────────────────────────────────────────────────

/** The Willow widget's figures: Games, Win rate, Confidence, Size. */
const widget = (page: Page): Promise<Record<string, string>> => page.$$eval('#willow-widget div[style*="justify-content:space-between"]', (rows) =>
  Object.fromEntries(rows.map((row) => [...row.querySelectorAll('span')].map((s) => (s.textContent ?? '').trim())).filter((pair) => pair.length === 2)));

const buttons = (page: Page) => page.evaluate(() => {
  const on = (id: string) => !(document.getElementById(id) as HTMLButtonElement | null)?.disabled;
  return { load: on('btn-w-import'), save: on('btn-w-export'), reset: on('btn-w-reset') };
});

/** Games in the stored model; 0 without one. */
const gamesStored = (model: unknown): number => (model as { gp?: number } | null)?.gp ?? 0;

/** The model as stored, or null. */
const stored = (page: Page) => page.evaluate((key) => JSON.parse(localStorage.getItem(key) ?? 'null') as unknown, MODEL_KEY);

/** The game's question: its title, its text and its buttons. */
async function question(page: Page): Promise<{ title: string; body: string; buttons: string[] }> {
  await page.waitForSelector('#game-question');
  return page.evaluate(() => ({
    title: document.getElementById('game-question-title')?.textContent ?? '',
    body: document.getElementById('game-question-body')?.textContent ?? '',
    buttons: [...document.querySelectorAll('#game-question button')].map((b) => b.textContent ?? ''),
  }));
}

/** Presses `button`, which asks for a file, and gives it `text` as willow-model.json. */
async function load(page: Page, button: string, text: string): Promise<void> {
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.click(button)]);
  await chooser.setFiles({ name: 'willow-model.json', mimeType: 'application/json', buffer: Buffer.from(text) });
}

/** What the page hands the browser to save is kept in the page instead (the contexts take no downloads). */
async function keepSaves(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const w = window as unknown as { __saved: Array<{ name: string; blob: Blob | null }> };
    w.__saved = [];
    let last: Blob | null = null;
    const make = URL.createObjectURL.bind(URL);
    URL.createObjectURL = (blob: Blob | MediaSource) => {
      if (blob instanceof Blob) last = blob;
      return make(blob);
    };
    // The page clicks an anchor it never puts in the document: catch the click itself.
    const click = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) {
      if (this.download) w.__saved.push({ name: this.download, blob: last });
      else click.call(this);
    };
  });
}

const savedFiles = (page: Page) => page.evaluate(async () => {
  const w = window as unknown as { __saved: Array<{ name: string; blob: Blob | null }> };
  return Promise.all(w.__saved.map(async (s) => ({ name: s.name, text: s.blob ? await s.blob.text() : '' })));
});
