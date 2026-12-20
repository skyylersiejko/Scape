import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { coverage, FEATURES } from './coverage.ts';
import { DEFAULT_GOLDEN_FILE, readGolden } from './golden.ts';
import { LogMerger } from './log.ts';
import {
  diffTranscripts, IGNORED_STATE_FIELDS, LineNormalizer, projectionViolations, segmentLog, TRANSCRIPT_FORMAT, type Transcript,
} from './transcript.ts';

/** The game's view of a log: the last six lines. */
const tail = (lines: string[]) => lines.slice(-6);

describe('LogMerger', () => {
  it('rebuilds a log from the six-line windows of successive renders', () => {
    const log: string[] = [];
    const merger = new LogMerger();
    for (let i = 1; i <= 20; i++) {
      log.push(`line ${i}`);
      merger.push(tail(log));
    }
    expect(merger.lines).toEqual(log);
  });

  it('takes several new lines from one window, and repeated lines in a row', () => {
    const merger = new LogMerger();
    merger.push(['Game started!']);
    merger.push(['Game started!', 'a drew 1 card(s).', 'a played a Landscape.', 'a played a Landscape.']);
    expect(merger.push(['a drew 1 card(s).', 'a played a Landscape.', 'a played a Landscape.', 'a played a Landscape.', 'x', 'y']))
      .toEqual(['a played a Landscape.', 'x', 'y']);
    expect(merger.lines).toEqual(['Game started!', 'a drew 1 card(s).', 'a played a Landscape.', 'a played a Landscape.', 'a played a Landscape.', 'x', 'y']);
  });

  it('adds nothing for a window it has already seen', () => {
    const merger = new LogMerger();
    merger.push(['a', 'b', 'c']);
    expect(merger.push(['a', 'b', 'c'])).toEqual([]);
    expect(merger.lines).toEqual(['a', 'b', 'c']);
  });

  it('keeps a whole window when more than six lines arrived between two renders', () => {
    const merger = new LogMerger();
    merger.push(['1', '2', '3', '4', '5', '6']);
    merger.push(['9', '10', '11', '12', '13', '14']);
    expect(merger.lines).toEqual(['1', '2', '3', '4', '5', '6', '9', '10', '11', '12', '13', '14']);
  });
});

describe('LineNormalizer', () => {
  it('replaces uids and numbers card ids by first appearance', () => {
    const n = new LineNormalizer();
    expect(n.normalize('--- Turn 2: guest_1767225601000 ---')).toBe('--- Turn 2: YOU ---');
    expect(n.normalize('bot_opponent cast Spike → ci_a77711c4-1db9-4964-a875-b6da1da4b441 — on stack.'))
      .toBe('WILLOW cast Spike → #1 — on stack.');
    expect(n.normalize('guest_1 cast Ignite → c12 — on stack.')).toBe('YOU cast Ignite → #2 — on stack.');
    expect(n.normalize('again ci_a77711c4-1db9-4964-a875-b6da1da4b441 and c12')).toBe('again #1 and #2');
    expect(n.normalize('Combat resolved.')).toBe('Combat resolved.');
  });

  it('numbers ids of any format once they were seen on screen, whole tokens only', () => {
    const n = new LineNormalizer();
    n.addKnownIds(['card-7', 'card-77', 'card-7']);
    expect(n.normalize('YOU cast Spike → card-77 — on stack.')).toBe('YOU cast Spike → #1 — on stack.');
    expect(n.normalize('WILLOW cast Ignite → card-7 — on stack.')).toBe('WILLOW cast Ignite → #2 — on stack.');
    expect(n.normalize('card-777 and xcard-7 stay')).toBe('card-777 and xcard-7 stay');
    // the known formats still count, in the same numbering
    expect(n.normalize('then c3, then card-77')).toBe('then #3, then #1');
  });

  it('gives the same line for the same game whatever the id values (order of first appearance)', () => {
    const play = (a: string, b: string) => {
      const n = new LineNormalizer();
      return [`YOU cast Spike → ${a} — on stack.`, `WILLOW cast Cancel → ${b} — on stack.`, `x → ${a}`].map((l) => n.normalize(l));
    };
    expect(play('ci_00000000-0000-4000-8000-000000000001', 'ci_00000000-0000-4000-8000-000000000002')).toEqual(play('c41', 'c7'));
  });
});

describe('the golden projection', () => {
  const minimal = (): Transcript => ({
    meta: {
      format: TRANSCRIPT_FORMAT,
      determinism: { version: 1, seed: 'c1', mathRandom: true, getRandomValues: true, randomUUID: true },
      clockStart: '2026-01-01T00:00:00.000Z', stepMs: 100, actionGapMs: 100, policy: 'p', ancient: 'nest_of_swarm', maxTurns: 80,
    },
    start: { playButton: 'Play', willow: null, ancients: [] },
    turns: [],
    end: null,
    after: null,
  });

  it('names the fields the reducer and the rng change add or clear', () => {
    expect([...IGNORED_STATE_FIELDS].sort()).toEqual(
      ['deadline', 'endReason', 'nextId', 'pendingRitualPopup', 'rng', 'seq', 'started', 'timeouts'],
    );
  });

  it('flags an ignored field used as a key, and raw card ids outside meta', () => {
    expect(projectionViolations(minimal())).toEqual([]);
    for (const field of IGNORED_STATE_FIELDS) {
      expect(projectionViolations({ ...minimal(), [field]: 1 })).toEqual([`$.${field}: field the golden ignores`]);
    }
    const leaky = { ...minimal(), turns: [{ log: ['YOU cast Spike → c12 — on stack.', 'ok #1'], extra: { nested: 'ci_1767225601000_k3j9' } }] };
    expect(projectionViolations(leaky)).toEqual([
      '$.turns[0].log[0]: raw card id in "YOU cast Spike → c12 — on stack."',
      '$.turns[0].extra.nested: raw card id in "ci_1767225601000_k3j9"',
    ]);
  });

  it.runIf(existsSync(DEFAULT_GOLDEN_FILE))('holds for the committed golden', () => {
    const golden = readGolden()!;
    expect(golden.meta.format).toBe(TRANSCRIPT_FORMAT);
    expect(projectionViolations(golden)).toEqual([]);
    // A golden only guards what its game exercises: after a re-record, keep a seed
    // that covers at least half of the features (README, "Choosing a seed").
    const got = coverage(golden);
    expect(got.length, `the golden covers only: ${got.join(', ')}`).toBeGreaterThanOrEqual(Math.ceil(Object.keys(FEATURES).length / 2));
  });
});

describe('segmentLog', () => {
  it('opens a segment at every turn marker', () => {
    expect(segmentLog(['Game started!', 'YOU drew 1 card(s).', '--- Turn 2: WILLOW ---', 'x', '--- Turn 3: YOU ---']))
      .toEqual([['Game started!', 'YOU drew 1 card(s).'], ['--- Turn 2: WILLOW ---', 'x'], ['--- Turn 3: YOU ---']]);
  });
});

describe('diffTranscripts', () => {
  it('names the first differing paths', () => {
    const a = { turns: [{ log: ['a', 'b'] }, { log: ['c'] }], end: { result: 'victory' } };
    const b = { turns: [{ log: ['a', 'B'] }, { log: ['c', 'd'] }], end: { result: 'defeat' } };
    expect(diffTranscripts(a, b)).toEqual([
      '$.turns[0].log[1]: expected "b", got "B"',
      '$.turns[1].log[1]: unexpected "d"',
      '$.end.result: expected "victory", got "defeat"',
    ]);
    expect(diffTranscripts(a, structuredClone(a))).toEqual([]);
  });
});
