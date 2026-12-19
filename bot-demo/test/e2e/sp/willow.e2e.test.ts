import { beforeAll, describe, expect, inject, it } from 'vitest';
import { formatEntry, KNOWN_PREEXISTING } from '../lib/console.ts';
import { describeCoverage } from './willow/coverage.ts';
import { assertReplayable, runMeta, runWillowGame, type WillowRunResult } from './willow/driver.ts';
import { compareWithGolden, describeTranscript, readGolden } from './willow/golden.ts';

/**
 * Play vs Willow, end to end, in Chrome: start screen → Play vs Willow → pick
 * an Ancient → a full scripted game (seeded randomness, paused fake clock) →
 * game-over screen → back to the start screen. The game is played once; the
 * tests below check different things about that one run, the last one being
 * the golden transcript (test/e2e/sp/golden/willow.json).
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
    expect(run.transcript.start.willow?.Games).toBe('0');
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

  it('returns to the start screen, where Willow counts the game', () => {
    expect(run.flow.backToStart).toBe(true);
    expect(run.transcript.after?.playButton).toBeTruthy();
    expect(run.transcript.after?.willow?.Games).toBe('1');
  });

  it('unlocks what the player did: a Cancel that exiled Willow\'s yard, 32 damage in the last combat, the win, with 1 WP left', () => {
    expect(run.flow.unlocked).toEqual(['ritual', 'thread', 'times', 'willow']);
    expect(run.flow.notice).toContain('3 achievements unlocked');
    expect(run.flow.notice).toContain('Multiplied, By a thread, Willow bows');
  });

  it('logs no unexpected console errors', () => {
    const unexpected = run.console.unexpected(KNOWN_PREEXISTING).map(formatEntry);
    expect(unexpected).toEqual([]);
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
