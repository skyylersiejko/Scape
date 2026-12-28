import { beforeAll, describe, expect, inject, it } from 'vitest';
import { launchChrome } from '../lib/browser.ts';
import { formatEntry, KNOWN_PREEXISTING } from '../lib/console.ts';
import { describeCoverage } from './willow/coverage.ts';
import { assertReplayable, runMeta, runWillowGame, type WillowRunResult } from './willow/driver.ts';
import { compareWithGolden, describeTranscript, readGolden } from './willow/golden.ts';

/**
 * Play vs Willow, end to end, in Chrome: start screen → Play vs Willow → pick
 * an Ancient → a full scripted game (seeded randomness, paused fake clock) →
 * game-over screen → back to the start screen. The game is played once; the
 * tests below check different things about that one run, the last one being
 * the golden transcript (test/e2e/sp/golden/willow.json). It is played at the level "Normal", so it also says that
 * Normal is Willow as she always was. A second game is played at "Strong", which has no golden: she thinks in real time.
 */
const golden = readGolden();
let replayError: string | null = null;
if (golden) {
  try {
    assertReplayable(golden.meta);
  } catch (e) {
    replayError = (e as Error).message;
  }
}

describe('Play vs Willow (seeded, scripted player)', () => {
  let run: WillowRunResult;

  beforeAll(async () => {
    const meta = golden && !replayError ? golden.meta : runMeta();
    run = await runWillowGame({ baseURL: inject('e2eBaseURL'), meta, artifactsName: 'e2e-sp-willow' });
    console.log(`Willow game: ${describeTranscript(run.transcript)}; ${describeCoverage(run.transcript)} (${(run.stats.realMs / 1000).toFixed(1)} s real)`);
  });

  it('opens on the start screen and offers the five Ancients', () => {
    expect(run.flow.startScreen).toBe(true);
    expect(run.transcript.start.playButton).toBeTruthy();
    expect(run.flow.ancientOptions).toEqual([
      'nest_of_swarm', 'misty_isle', 'smoldering_volcano', 'cavern_of_the_see', 'field_of_imagination',
    ]);
  });

  it('plays a full game to a natural end within the turn limit', () => {
    const t = run.transcript;
    expect(run.flow.board).toBe(true);
    expect(run.flow.gameOver).toBe(true);
    expect(t.end?.result === 'victory' || t.end?.result === 'defeat').toBe(true);
    expect(t.turns.length).toBeGreaterThan(1);
    expect(t.turns.length).toBeLessThanOrEqual(t.meta.maxTurns);
    // The engine announced the winner in the game log (a natural end, not a concede).
    const lastLog = t.turns[t.turns.length - 1].log;
    expect(lastLog.some((line) => / WINS!$|FINAL BLOW/.test(line))).toBe(true);
  });

  it('returns to the start screen', () => {
    expect(run.flow.backToStart).toBe(true);
    expect(run.transcript.after?.playButton).toBeTruthy();
  });

  it('unlocks what the player did: the win and its last combat of 32 (Multiplied), and no more, for beings of theirs were lost', () => {
    expect(run.flow.unlocked).toEqual(['times', 'willow']);
    expect(run.flow.notice).toContain('2 achievements unlocked');
    expect(run.flow.notice).toContain('Multiplied, Willow bows');
  });

  it('logs no unexpected console errors', () => {
    const unexpected = run.console.unexpected(KNOWN_PREEXISTING).map(formatEntry);
    expect(unexpected).toEqual([]);
  });

  it('the strong Willow: a full game to a natural end, thinking off the page, with no console errors', async () => {
    const workers: string[] = [];
    const browser = await launchChrome({ headless: true });
    try {
      const strong = await runWillowGame({ baseURL: inject('e2eBaseURL'), level: 'strong', browser, onPage: (page) => page.on('worker', (w) => { workers.push(w.url()); }), artifactsName: 'e2e-sp-willow-strong' });
      console.log(`Strong Willow: ${describeTranscript(strong.transcript)} (${(strong.stats.realMs / 1000).toFixed(1)} s real)`);
      expect([strong.flow.gameOver, strong.flow.backToStart]).toEqual([true, true]);
      expect(workers.some((url) => url.includes('think.worker'))).toBe(true);
      expect(strong.console.unexpected(KNOWN_PREEXISTING).map(formatEntry)).toEqual([]);
    } finally {
      await browser.close();
    }
  });

  it('matches the golden transcript', () => {
    if (!golden) throw new Error('No golden transcript yet: run `npm run golden:record` and commit test/e2e/sp/golden/willow.json');
    if (replayError) throw new Error(replayError);
    const cmp = compareWithGolden(golden, run.transcript);
    if (!cmp.identical) {
      throw new Error(`The game differs from the golden transcript (actual: ${cmp.actualFile}):\n  ${cmp.differences.join('\n  ')}`);
    }
  });
});
