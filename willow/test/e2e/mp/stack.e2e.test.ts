import type { Browser } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { LIMITS } from '../../../src/net/contract.ts';
import { launchChrome } from '../lib/browser.ts';
import { clickVisible } from '../lib/input.ts';
import type { GameView } from '../sp/willow/probe.ts';
import { PROBE_SCRIPT, snapshot } from './duel.ts';
import {
  Namespace, assertConsole, matchView, mpProject, passWhereAsked, sleep, startMatch, suiteEnabled, text, until, withPlayers, type Player,
} from './harness.ts';

/**
 * Cards on the stack in real matches between two browsers, as the owner met them on 28 and 29 Dec 2026: "a player should
 * always be able to add to the stack when allowed", and "grow didnt resolve when on top of the stack until the entire
 * stack resolved".
 *
 * 1. A Cancel is cast with one click, also one that comes before the other player has passed: it goes out with their pass,
 *    at their newest card.
 * 2. A Grow over a card brings its landscape and its player's new Ancient before that card resolves: in the turn of
 *    whoever casts it, and
 * 3. in the other player's, where the choice was refused until 1.5.5.
 *
 * What the two hold is chance, so a scene waits for a turn that has its cards, in as many matches as that takes.
 *
 * Runs only against project demo-scape-e2e, which it clears. From willow/:
 *   VITE_FB_PROJECT_ID=demo-scape-e2e E2E_VITE_MODE=emulator E2E_PORT=5330 \
 *     nice -n 19 npx vitest run --config test/e2e/lib/vitest.e2e.config.ts test/e2e/mp/stack
 */

const PROJECT = mpProject('production');
const ENABLED = suiteEnabled(PROJECT, 'production');
const MATCHES = 12;
const CHOICE = '#ancient-choice-overlay';

/** `turn`: whose turn it is. They hold the cards of `theirs`, and the other player those of `answers`. */
interface Scene {
  readonly theirs: readonly string[];
  readonly answers: readonly string[];
  readonly play: (turn: Player, other: Player) => Promise<void>;
}

const game = async (p: Player): Promise<GameView> => (await until(`${p.name}'s board`, () => snapshot(p.page), (s) => s.game !== null)).game!;
const holds = (g: GameView, defs: readonly string[]): boolean => defs.every((def) => g.hand.some((c) => c.def === def));
/** The stack as a board shows it, the top card first: "you: Cancel → Grow". */
const stackOf = async (p: Player): Promise<string[]> => (await game(p)).stack.map((e) => `${e.owner}: ${e.card}`);

/** Clicks something that may have gone by then. */
const click = (p: Player, selector: string): Promise<boolean> =>
  clickVisible(p.page.locator(selector).first(), { timeout: 700 }).then(() => true, () => false);

async function cast(p: Player, def: string): Promise<void> {
  expect(await click(p, `#hand-cards .card[data-def="${def}"]`), `${p.name} clicks ${def}`).toBe(true);
  await sleep(150);
  if (await p.page.$('#target-overlay')) await click(p, '#target-overlay .btn-target[data-target="opponent"]');
}

/** Passes for whoever is asked, until both boards have `cards` on the stack. */
const passTo = (cards: number, ...players: Player[]): Promise<unknown> => until(`${cards} card(s) on both stacks`, async () => {
  const now = await Promise.all(players.map(stackOf));
  if (now.some((stack) => stack.length > cards)) for (const p of players) await click(p, '#btn-pass-priority:enabled, #btn-pass-in-stack:enabled');
  return now;
}, (stacks) => stacks.every((stack) => stack.length === cards));

const bothShow = (what: string, players: readonly Player[], cards: number): Promise<unknown> =>
  until(what, () => Promise.all(players.map(stackOf)), (stacks) => stacks.every((stack) => stack.length === cards));

/** The turn's Grow, and the other player's Cancel in the same moment. */
async function cancelled(turn: Player, other: Player): Promise<void> {
  const before = (await game(turn)).you.landscapes.length;
  await cast(turn, 'grow');
  await bothShow('a Grow on both boards', [turn, other], 1);
  await cast(other, 'cancel');
  // Whoever cast the Grow may still add a card. With their pass the Cancel goes out, and nothing was clicked again.
  await until('the Cancel over the Grow', async () => {
    const now = await Promise.all([turn, other].map(stackOf));
    if (now[0].length === 1) await click(turn, '#btn-pass-priority:enabled, #btn-pass-in-stack:enabled');
    return now;
  }, ([a, b]) => a.join() === 'them: Cancel,you: Grow' && b.join() === 'you: Cancel,them: Grow');
  await passTo(0, turn, other);
  expect([(await game(turn)).you.landscapes.length, await turn.page.$(CHOICE)]).toEqual([before, null]);
}

/** The turn's Ignite, a Grow of `grower` over it, and both pass: the Grow has resolved, and the Ignite waits for the new Ancient. */
async function grown(turn: Player, grower: Player, foe: Player): Promise<void> {
  await cast(turn, 'ignite');
  await bothShow('an Ignite on both boards', [turn, foe, grower], 1);
  if (turn !== grower) {
    await until(`${grower.name} may answer`, async () => {
      await click(turn, '#btn-pass-priority:enabled, #btn-pass-in-stack:enabled');
      return (await game(grower)).priority;
    }, (priority) => priority === 'you');
  }
  const before = (await game(grower)).you.landscapes.length;
  await cast(grower, 'grow');
  await bothShow('a Grow over it on both boards', [grower, foe], 2);
  await passTo(1, grower, foe);

  await grower.page.waitForSelector(CHOICE, { state: 'visible', timeout: 6_000 });
  expect(await text(grower.page, CHOICE)).toMatch(/Next on the stack: .*Ignite/);
  await until('the other board says whom the game waits for', () => text(foe.page, '.center-phase-desc'), (line) => / chooses a new Ancient\.$/.test(line));
  expect([(await game(grower)).you.landscapes.length, (await game(foe)).them.landscapes.length]).toEqual([before + 1, before + 1]);
  expect((await game(foe)).buttons['btn-pass-priority'], 'nobody passes before the choice').toBeUndefined();
  await sleep(1_500); // longer than an automatic pass takes: the Ignite still waits
  expect([(await stackOf(grower)).length, (await stackOf(foe)).length]).toEqual([1, 1]);

  expect(await click(grower, `${CHOICE} .btn-ancient-choice[data-defid="smoldering_volcano"]`)).toBe(true);
  await until('the new Ancient on both boards', async () => [(await game(grower)).you.ancient?.def, (await game(foe)).them.ancient?.def],
    (defs) => defs.every((def) => def === 'smoldering_volcano'));
  await passTo(0, grower, foe);
  const { log } = await game(foe);
  const [chosen, struck] = [log.findLastIndex((line) => line.endsWith('chose a new Ancient: Smoldering Volcano.')), log.lastIndexOf('Ignite resolved.')];
  expect(chosen, log.slice(-8).join(' | ')).toBeGreaterThan(-1);
  expect(struck, log.slice(-8).join(' | ')).toBeGreaterThan(chosen);
}

const SCENES: Readonly<Record<string, Scene>> = {
  'a Cancel clicked before the other player has passed': { theirs: ['grow'], answers: ['cancel'], play: cancelled },
  "a Grow over one's own Ignite": { theirs: ['ignite', 'grow'], answers: [], play: (turn, other) => grown(turn, turn, other) },
  "a Grow in the other player's turn, over their Ignite": { theirs: ['ignite'], answers: ['grow'], play: (turn, other) => grown(turn, other, turn) },
};

describe.skipIf(!ENABLED)(`cards on the stack between two browsers (${PROJECT}, production rules)`, () => {
  const ns = new Namespace(PROJECT);
  let browser: Browser | undefined;

  beforeAll(async () => {
    await ns.prepare('production');
    browser = await launchChrome();
  });
  afterAll(async () => {
    await browser?.close();
    await ns.restore();
  });

  it('a Cancel is cast with one click, and a Grow does all it says before the next card resolves', async () => {
    const left = new Map(Object.entries(SCENES));
    for (let n = 1; n <= MATCHES && left.size > 0; n++) {
      await withPlayers(browser!, `stack-${n}`, ['ann', 'bo'], async (one, two) => {
        for (const p of [one, two]) await p.ctx.context.addInitScript(PROBE_SCRIPT);
        await startMatch(ns, one, two, inject('e2eBaseURL'), LIMITS);
        for (const stopAt = Date.now() + 120_000; left.size > 0 && Date.now() < stopAt; await sleep(60)) {
          const [a, b] = [await game(one), await game(two)];
          if (a.overlays.win || b.overlays.win) break; // the next match has the scenes that are left
          for (const p of [one, two]) for (const ok of ['#btn-turn-popup-okay', '#btn-told-ok', '#btn-auto-pass-ok', `${CHOICE} .btn-ancient-choice`]) if (await p.page.$(ok)) await click(p, ok);
          const [turn, other] = a.turn === 'you' ? [one, two] : [two, one];
          const [mine, theirs] = turn === one ? [a, b] : [b, a];
          if (mine.stack.length === 0 && mine.priority === 'you' && /^PLAY/.test(mine.phase)) {
            // With a tenth landscape a Grow wins at once, and nobody chooses an Ancient.
            const next = [...left].find(([, scene]) => /^PLAY 1/.test(mine.phase) && holds(mine, scene.theirs) && holds(theirs, scene.answers)
              && [mine, theirs].every((g) => g.you.landscapes.length < 9));
            const land = mine.hand.find((c) => c.def === 'landscape');
            if (next) {
              const [name, scene] = next;
              await scene.play(turn, other);
              left.delete(name);
              console.log(`match ${n}: ${name}`);
            } else if (land && (mine.landsPlayed ?? 0) < 1) await click(turn, `#hand-cards .hand-card[data-id="${land.id}"]`);
            else await click(turn, '#btn-end-turn');
          }
          await passWhereAsked(one.page, two.page);
        }
        await until('both pages at the same move', async () => [(await matchView(one.page)).seq, (await matchView(two.page)).seq], ([x, y]) => x !== undefined && x === y);
        assertConsole([...one.captures, ...two.captures]);
      });
    }
    expect([...left.keys()], `not played in ${MATCHES} matches`).toEqual([]);
  }, 900_000);
});
