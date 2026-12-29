import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Browser, Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { CARD_DEFS } from '../../../src/game/constants.ts';
import { getPlayerState } from '../../../src/game/engine.ts';
import { LIMITS } from '../../../src/net/contract.ts';
import { resultsDir } from '../lib/artifacts.ts';
import { AUTO_PASS_STORAGE_KEY } from '../../../src/match/autoPassSetting.ts';
import { launchChrome, newE2EContext } from '../lib/browser.ts';
import { PROBE_SCRIPT, snapshot } from '../mp/duel.ts';
import {
  Namespace, assertConsole, matchView, press, projectFromEnv, sleep, startMatch, suiteEnabled, text, until, withPlayers,
  type Player,
} from '../mp/harness.ts';
import { PATIENCE_MS, WATCH_SCRIPT, person, playTogether, readLog, type Answered, type Person } from './play.ts';

/**
 * Auto-pass in two real browsers, on the production rules and limits.
 *
 * 1. Whole matches, played from both screens by people in no hurry: one holds on to their
 *    spells, the other casts them at once. In every window where a player can do nothing but
 *    pass, the game passes for them within about a second, and says so; where there is nothing
 *    new to see either, at once and without a word; in no other window does it; and a press
 *    that comes just too late, with Space and where the pass button was, does nothing.
 *    It also counts the clicks this saves (test-results/autopass/whole-matches.json).
 * 2. The switch: explained the first time, and switched off it stays off on this device.
 * 3. While it is off no window is passed; once it is on again, the next one is.
 * 4. A game against Willow has the switch in its settings, and the same one: off here is off there.
 *
 * The deal decides who has an answer when, so 1 and 3 play another match, up to MATCHES,
 * until what they are about has happened. Every match is checked.
 *
 * Needs the emulators. Runs only against its own project, E2E_AUTOPASS_PROJECT (default
 * demo-scape-autopass-e2e), which it clears. From willow/:
 *   VITE_FB_PROJECT_ID=demo-scape-autopass-e2e VITE_FB_LIMITS= E2E_VITE_MODE=emulator E2E_PORT=5630 \
 *     nice -n 19 npx vitest run --config test/e2e/lib/vitest.e2e.config.ts test/e2e/autopass
 * Screenshots of the switch and the notice go to test-results/autopass/ too.
 */

const PROJECT = projectFromEnv('E2E_AUTOPASS_PROJECT', 'demo-scape-autopass-e2e');
const MATCHES = 4;
const NOTICE = 'Passed automatically: no response';
const EXPLANATION = 'The game passes for you, and stops where it matters. Turn this off to stop at every step.';

describe.skipIf(!suiteEnabled(PROJECT, 'production'))(`auto-pass in two browsers (${PROJECT}, production rules)`, () => {
  const ns = new Namespace(PROJECT);
  let browser: Browser | undefined;
  let url = '';

  beforeAll(async () => {
    url = inject('e2eBaseURL');
    await ns.prepare('production');
    browser = await launchChrome();
  });
  afterAll(async () => {
    await browser?.close();
    await ns.restore();
  });

  const chip = (page: Page) => text(page, '#btn-auto-pass');
  const closeTurnPopup = async (page: Page) => {
    if (await page.$('#btn-turn-popup-okay')) await press(page, '#btn-turn-popup-okay');
  };
  /** Clicks the switch. A turn can begin just then, and its popup covers the whole page. */
  async function turnSwitch(page: Page, to: 'on' | 'off') {
    for (let tries = 1; ; tries++) {
      try {
        await closeTurnPopup(page);
        // A new Ancient to choose (after a Grow or a Cancel) covers the whole board, the switch too: chosen first.
        if (await page.locator('#ancient-choice-overlay').count() > 0) {
          await sleep(600); // that window takes no press in its first half second
          await press(page, '#ancient-choice-overlay .btn-ancient-choice >> nth=0');
        }
        await press(page, '#btn-auto-pass');
        break;
      } catch (error) {
        if (tries === 3) throw error;
      }
    }
    expect(await chip(page)).toBe(`Auto-pass: ${to}`);
  }
  /** Two screenshots, at 1280x800 and at 390x844. */
  async function shots(page: Page, name: string) {
    const before = page.viewportSize()!;
    for (const [width, height] of [[1280, 800], [390, 844]]) {
      await page.setViewportSize({ width, height });
      await sleep(100);
      await page.screenshot({ path: join(resultsDir('autopass'), `${name}-${width}x${height}.png`) });
    }
    await page.setViewportSize(before);
  }

  async function match(one: Player, two: Player) {
    for (const p of [one, two]) {
      await p.ctx.context.addInitScript(PROBE_SCRIPT);
      await p.ctx.context.addInitScript(WATCH_SCRIPT);
    }
    const m = await startMatch(ns, one, two, url, LIMITS, ['nest_of_swarm', 'nest_of_swarm']);
    for (const p of [one, two]) await until(`${p.name}'s board`, async () => (await snapshot(p.page)).screen, (s) => s === 'game', 30_000);
    return m;
  }

  /** The windows `p` answered, those auto-pass passed, those it may pass, and those of them that they passed. (With nothing new to see it may pass a window that they cast a spell in.) */
  function windowsOf(p: Person, log: readonly Answered[]) {
    const mine = log.filter((move) => move.window !== null && move.by === p.player.uid);
    const isPass = (move: Answered) => ['passPriority', 'finishBlocks'].includes(move.t);
    const passable = mine.filter((move) => move.reasons.length === 0);
    return { mine, automatic: mine.filter((move) => isPass(move) && !p.passed.includes(move.seq - 1)), passable, passed: passable.filter(isPass) };
  }
  const brief = (move: Answered) => `seq ${move.seq}: ${move.t} after ${move.after} ms`;
  const times = (moves: readonly Answered[]) => moves.map((move) => move.after).join(', ') || '-';
  /** In this window the opponent has just cast a spell at them. */
  const facesSpell = (move: Answered) => {
    const top = move.before.stack.at(-1);
    return top !== undefined && top.playerId !== move.by && CARD_DEFS[top.cardDefId].type === 'spell';
  };

  /** Why a window was left to them, and which spells they could cast: "own turn, predamage: spell (cancel)". */
  const stopOf = ({ before, by, window, reasons }: Answered) => {
    const { hand, willPower } = getPlayerState(before, by);
    const spells = hand.map((c) => CARD_DEFS[c.defId]).filter((def) => def.type === 'spell' && willPower >= (def.cost ?? 0)).map((def) => def.id);
    const why = reasons.map((reason) => (reason === 'spell' ? `spell (${[...new Set(spells)].sort().join(' ')})` : reason));
    return `${before.currentTurn === by ? 'own' : 'their'} turn, ${window}: ${why.join(', ')}`;
  };

  it('whole matches: passed within about a second where there is nothing to do, never elsewhere, and a late press does nothing', async () => {
    const seen = { passed: 0, wentBy: 0, spellPassed: 0, spellLeftToThem: 0, latePress: 0 };
    const matches: unknown[] = [];
    while (matches.length < MATCHES && (seen.passed < 4 || Object.values(seen).includes(0))) {
      await withPlayers(browser!, 'autopass', ['alice', 'bob'], async (alice, bob) => {
        const { mid } = await match(alice, bob);
        const people = [person(alice, { late: true }), person(bob, { eager: true, late: true })] as const;
        await playTogether(people);
        expect(people.map((p) => p.result).sort()).toEqual(['defeat', 'victory']);

        const log = await readLog(ns, mid);
        const players = people.map((p) => {
          const { mine, automatic } = windowsOf(p, log);
          const stops: Record<string, number> = {};
          for (const stop of mine.filter((move) => move.reasons.length > 0).map(stopOf)) stops[stop] = (stops[stop] ?? 0) + 1;
          return {
            who: p.eager ? 'casts every spell at once' : 'holds on to spells', result: p.result, clicks: p.clicks,
            windows: mine.length, saved: automatic.length, wentBy: automatic.filter((move) => move.quiet).length,
            after: automatic.filter((move) => !move.quiet).map((move) => move.after).sort((a, b) => a - b), stops,
          };
        });
        matches.push({ mid, moves: log.length, players });
        for (const r of players) {
          console.log(`[autopass] ${r.who}: ${r.clicks} clicks, ${r.saved} more saved; ${r.windows} windows, ${r.wentBy} of them went by; the others passed after ${r.after.join(', ') || '-'} ms`);
        }

        for (const p of people) {
          const { mine, automatic, passable } = windowsOf(p, log);
          expect(automatic.map(brief), `${p.player.name}: passed automatically`).toEqual(passable.map(brief));
          const told = automatic.filter((move) => !move.quiet);
          expect(new Set(p.notices)).toEqual(new Set(told.length > 0 ? [NOTICE] : []));
          expect(p.notices.length, 'a word for no more than the windows with something to see').toBeLessThanOrEqual(told.length);
          for (const move of automatic) {
            expect(move.after, brief(move)).toBeGreaterThanOrEqual(move.quiet ? 140 : 790);
            expect(move.after, brief(move)).toBeLessThan(move.quiet ? 1_000 : 2_000);
          }
          // They pressed too late after each of these. Where it was their move again, nothing happened for as long as they
          // waited, but for a window that went by on its own at once.
          const next = p.pressedLate.map((seq) => log[seq]).filter((move) => move?.by === p.player.uid && !(move.quiet && automatic.includes(move)));
          for (const move of next) expect(move.after, `after a late press, ${brief(move)}`).toBeGreaterThanOrEqual(600);

          seen.passed += told.length;
          seen.wentBy += automatic.length - told.length;
          seen.spellPassed += automatic.filter(facesSpell).length;
          seen.spellLeftToThem += mine.filter((move) => facesSpell(move) && !automatic.includes(move)).length;
          seen.latePress += next.length;
        }
        assertConsole([alice.console, bob.console]);
      });
    }
    writeFileSync(join(resultsDir('autopass'), 'whole-matches.json'), `${JSON.stringify({ seen, matches }, null, 2)}\n`);
    expect(seen.passed, 'windows passed').toBeGreaterThanOrEqual(4);
    expect(seen.spellPassed, 'spells against a player without an answer').toBeGreaterThan(0);
    expect(seen.spellLeftToThem, 'spells against a player with an answer').toBeGreaterThan(0);
    expect(seen.latePress, 'late presses at their own next decision').toBeGreaterThan(0);
  });

  it('the switch: explained once, and kept on this device', async () => {
    await withPlayers(browser!, 'autopass-switch', ['alice', 'bob'], async (alice, bob) => {
      const { first, second } = await match(alice, bob);
      const { page } = first;
      const hint = () => page.evaluate(() => {
        const el = document.getElementById('auto-pass-hint');
        return el && el.getClientRects().length > 0 ? el.querySelector('p')!.textContent : null;
      });

      // On, and explained, the first time on this device.
      expect(await chip(page)).toBe('Auto-pass: on');
      expect(await hint()).toBe(EXPLANATION);
      await until('the first main phase', async () => (await snapshot(page)).game?.phase ?? '', (phase) => phase === 'PLAY 1');
      await closeTurnPopup(page);
      await shots(page, 'explanation');
      expect(await hint(), 'until it is read').toBe(EXPLANATION);
      await press(page, '#btn-auto-pass-ok');
      expect(await hint()).toBeNull();

      // Switched off with a click, which leaves the focus on it. Space is still the board's, held down too: it ends
      // the phase, and the switch stays as it is.
      await turnSwitch(page, 'off');
      const before = Number((await matchView(page)).seq);
      for (const key of ['down', 'down', 'up'] as const) await page.keyboard[key]('Space');
      await until('Space to end the phase', async () => Number((await matchView(page)).seq), (seq) => seq > before);
      expect(await chip(page)).toBe('Auto-pass: off');

      await page.reload();
      await until('the board after a reload', async () => [(await matchView(page)).session, (await snapshot(page)).screen],
        ([session, screen]) => session === 'playing' && screen === 'game', 30_000);
      expect(await chip(page)).toBe('Auto-pass: off');
      expect(await hint()).toBeNull();
      assertConsole([...first.captures, ...second.captures]);
    });
  });

  it('switched off, no window is passed; switched on again, the next one is', async () => {
    let passedAgain = false;
    for (let round = 1; round <= MATCHES && !passedAgain; round++) {
      await withPlayers(browser!, 'autopass-off', ['alice', 'bob'], async (alice, bob) => {
        const { mid } = await match(alice, bob);
        const both = () => [person(alice, { eager: true }), person(bob, { eager: true })] as const;
        for (const p of [alice, bob]) await turnSwitch(p.page, 'off');

        // Until there have been three windows with nothing to do.
        const off = both();
        await playTogether(off, async () => {
          await sleep(1_500);
          const log = await readLog(ns, mid);
          return off.flatMap((p) => windowsOf(p, log).passed).length >= 3;
        });
        const log = await readLog(ns, mid);
        for (const p of off) {
          const { mine, automatic, passable, passed } = windowsOf(p, log);
          expect(automatic.map(brief), `${p.player.name}: passed automatically`).toEqual([]);
          expect(p.notices).toEqual([]);
          for (const move of passed) expect(move.after, brief(move)).toBeGreaterThanOrEqual(PATIENCE_MS - 100);
          console.log(`[autopass] switched off, match ${round}, ${p.player.name}: nothing to do in ${passable.length} of ${mine.length} windows; `
            + `passed by hand after ${times(passed)} ms`);
        }

        if (off.every((p) => p.result === null)) {
          for (const p of [alice, bob]) await turnSwitch(p.page, 'on');
          await playTogether(both(), async () => {
            for (const { page } of [alice, bob]) {
              const notice = await text(page, '#auto-pass-notice');
              if (notice === '') continue;
              expect(notice).toBe(NOTICE);
              passedAgain = true;
              await shots(page, 'notice');
            }
            return passedAgain;
          });
        }
        assertConsole([alice.console, bob.console]);
      });
    }
    expect(passedAgain, 'a window passed after it was switched on again').toBe(true);
  });

  it('a game against Willow has the switch in its settings: the same one, kept on this device', async () => {
    const ctx = await newE2EContext(browser!, { clock: false });
    try {
      const { page } = await ctx.newPage('willow');
      await page.goto(`${url}#/willow`);
      await page.waitForSelector('.ancient-select-card');
      await press(page, '.ancient-select-card[data-id="misty_isle"]');
      await page.waitForSelector('.game-info-bar');
      await sleep(1_000);
      expect(await page.locator('.auto-pass, #btn-auto-pass, .match-chrome').count(), "an online match's own controls").toBe(0);
      const stored = () => page.evaluate((key) => JSON.parse(localStorage.getItem(key) ?? 'null') as unknown, AUTO_PASS_STORAGE_KEY);
      await closeTurnPopup(page);
      await press(page, '#btn-settings');
      const setting = () => page.locator('#btn-settings-autopass').innerText();
      expect(await setting()).toMatch(/Auto-pass: On/i);
      await press(page, '#btn-settings-autopass');
      expect(await setting()).toMatch(/Auto-pass: Off/i);
      expect(await stored()).toEqual({ on: false, explained: true });
      await press(page, '#btn-settings-autopass');
      expect(await setting()).toMatch(/Auto-pass: On/i);
      expect(await stored()).toEqual({ on: true, explained: true });
    } finally {
      await ctx.close();
    }
  });
});
