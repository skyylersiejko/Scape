// Willow learns after the game, never during it (src/match/local/learning.ts; the owner: "teaching should be done after
// the game", "just make sure teaching doesnt intterupt gameplay flow"): during the game the decisions are only noted;
// once it is over she goes over them and keeps what beat her; a new game, a game left before its end, or learning
// turned off meanwhile leaves the lineage as it was.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEVICE_ACHIEVEMENTS_KEY } from '../../../src/net/achievementRecord';
import { DEVICE_LINEAGE_KEY, EMPTY_LINEAGE, readLineage, writeLineage } from '../../../src/net/lineageRecord';
import { memoryStore, type KeyValueStore } from '../../../src/net/store';
import { STUDY_AFTER_MS, onLearning, willowLearning, type LearningNews } from '../../../src/match/local/learning';
import type { LocalBotController } from '../../../src/match/LocalBotController';
import { PLAYER, game, keepsOneBack } from '../../willow/lineage-games';

const LEARNED = 'k|me:in,in,mf|them:wa|wp:4|dp:0';
/** A device where the account u1 plays, learning on (or off). */
function device(on = true): KeyValueStore {
  const store = memoryStore({ [DEVICE_ACHIEVEMENTS_KEY]: JSON.stringify({ of: 'u1', got: {}, willow: 0, combat: 0 }) });
  writeLineage(store, { ...EMPTY_LINEAGE, of: 'u1', on, v: 2 });
  return store;
}
let heard: LearningNews['phase'][] = [];
let off: () => void = () => {};
/** Seed 4 against the player who keeps a blocker back: the game in which Willow learns that. */
const play = (setup: (ctl: LocalBotController) => void) => game(4, keepsOneBack, undefined, undefined, setup);
/** Lets the game's window come in, and the study run on the page. */
const after = () => vi.advanceTimersByTimeAsync(STUDY_AFTER_MS + 2_000);

beforeEach(() => {
  vi.useFakeTimers();
  heard = [];
  off = onLearning((news) => heard.push(news.phase));
});
afterEach(() => {
  off();
  vi.useRealTimers();
});

describe('Willow learns after the game', () => {
  it('learning off, or nobody\'s: she plays as always, and nothing is noted', () => {
    expect(willowLearning(PLAYER, device(false))).toBeNull();
    expect(willowLearning(PLAYER, memoryStore())).toBeNull();
    expect(heard).toEqual(['quiet', 'quiet']);
  });

  it('during the game nothing is studied; once it is over and its window is up, she goes over it and keeps the lesson', async () => {
    const store = device();
    const learning = willowLearning(PLAYER, store, { worker: () => null })!;
    expect(learning.lessons.lineage).toEqual({});
    let ended = false;
    play((ctl) => {
      learning.follow(ctl);
      ctl.subscribe((u) => { if (u.events.some((e) => e.k === 'gameOver')) ended = true; });
    });
    expect([ended, heard]).toEqual([true, ['quiet']]); // the game is over: nothing yet
    await vi.advanceTimersByTimeAsync(STUDY_AFTER_MS - 1);
    expect(heard).toEqual(['quiet']);
    await after();
    expect(heard).toEqual(['quiet', 'studying', 'learned']);
    const kept = readLineage(store);
    expect(Object.values(kept.e).map((l) => l.k)).toEqual([LEARNED]);
    expect([kept.v, kept.dirty.length]).toEqual([2, 1]); // the database's copy follows at the next round
  });

  it('a new game before the study: nothing studied, nothing told', async () => {
    const store = device();
    const learning = willowLearning(PLAYER, store, { worker: () => null })!;
    play((ctl) => learning.follow(ctl));
    willowLearning('guest_2', store); // "play again"
    await after();
    expect(heard).toEqual(['quiet', 'quiet']);
    expect(readLineage(store).e).toEqual({});
  });

  it('a game left before its end is not studied', async () => {
    const store = device();
    const learning = willowLearning(PLAYER, store, { worker: () => null })!;
    let moves = 0;
    play((ctl) => {
      learning.follow(ctl);
      ctl.subscribe(() => { if (++moves === 20) ctl.dispose(); });
    });
    await after();
    expect(heard).toEqual(['quiet']);
    expect(readLineage(store).e).toEqual({});
  });

  it('learning turned off during the game: the game is not studied', async () => {
    const store = device();
    const learning = willowLearning(PLAYER, store, { worker: () => null })!;
    play((ctl) => learning.follow(ctl));
    writeLineage(store, { ...readLineage(store), on: false });
    await after();
    expect(heard).toEqual(['quiet']);
    expect(store.getItem(DEVICE_LINEAGE_KEY)).toContain('"on":false');
    expect(readLineage(store).e).toEqual({});
  });
});
