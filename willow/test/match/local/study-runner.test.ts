// Where Willow's study of a game runs (src/match/local/studyRunner.ts): in a worker, or on the page in slices where
// no worker starts or one breaks off; either way it gives up when a new game begins.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { studyAll, type StudyInput, type StudyResult } from '../../../src/game/lineage/study';
import { SLICE_MS, runStudy } from '../../../src/match/local/studyRunner';
import { LESSON, PLAYER, game, keepsOneBack } from '../../willow/lineage-games';

type Reply = 'answer' | 'error' | 'silent';

/** A stand-in for the study's worker: it answers later, as a real one does, or breaks off, or says nothing. */
class FakeWorker {
  onmessage: ((event: MessageEvent<StudyResult>) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  posted: StudyInput[] = [];
  terminated = false;
  constructor(private readonly reply: Reply) {}
  postMessage(input: StudyInput): void {
    this.posted.push(input);
    setTimeout(() => {
      if (this.reply === 'answer') this.onmessage?.({ data: studyAll(input) } as MessageEvent<StudyResult>);
      if (this.reply === 'error') this.onerror?.({ preventDefault: () => {} } as Event);
    }, 5);
  }
  terminate(): void {
    this.terminated = true;
  }
}
const worker = (reply: Reply) => {
  const w = new FakeWorker(reply);
  return { w, make: () => w as unknown as Worker };
};

const { tape } = game(LESSON.seed, keepsOneBack);
const INPUT: StudyInput = { decisions: tape.decisions, player: PLAYER, lineage: {}, seed: `g${LESSON.seed}`, at: 7 };
const ALL = studyAll(INPUT);

afterEach(() => vi.restoreAllMocks());

describe("where Willow's study runs", () => {
  it('a game to study, with a lesson in it', () => {
    expect(ALL.compared).toBeGreaterThan(0);
    expect(ALL.slots.length).toBeGreaterThan(0);
  });

  it('on the page where no worker starts: the same lessons, in slices of about SLICE_MS with the page free between', async () => {
    let t = 0;
    const now = () => (t += 4);
    const timeout = vi.spyOn(globalThis, 'setTimeout');
    expect(await runStudy(INPUT, { worker: () => null, now })).toEqual(ALL);
    // Each slice ends once SLICE_MS have gone by on its clock, and hands the page back with a timeout.
    expect(timeout.mock.calls.length).toBeGreaterThan(Math.min(ALL.compared, 3));
    expect(SLICE_MS).toBeLessThanOrEqual(16);
  });

  it("in a worker: the worker's lessons, and the worker closed after", async () => {
    const { w, make } = worker('answer');
    expect(await runStudy(INPUT, { worker: make })).toEqual(ALL);
    expect([w.posted.length, w.terminated]).toEqual([1, true]);
  });

  it('a worker that breaks off: the page studies the game instead', async () => {
    const { w, make } = worker('error');
    expect(await runStudy(INPUT, { worker: make })).toEqual(ALL);
    expect(w.terminated).toBe(true);
  });

  it('a new game first: nothing, and the worker closed; on the page it stops at the next slice', async () => {
    const { w, make } = worker('silent');
    let over = false;
    setTimeout(() => (over = true), 20);
    expect(await runStudy(INPUT, { worker: make, stopped: () => over })).toBeNull();
    expect(w.terminated).toBe(true);
    let calls = 0;
    expect(await runStudy(INPUT, { worker: () => null, stopped: () => ++calls > 2 })).toBeNull();
  });

  it("a worker's answer that comes after a new game began counts for nothing", async () => {
    const { w, make } = worker('answer');
    let over = false;
    const stopped = () => over;
    const run = runStudy(INPUT, { worker: make, stopped });
    over = true;
    expect(await run).toBeNull();
    expect(w.terminated).toBe(true);
  });
});
