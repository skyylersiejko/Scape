// @vitest-environment happy-dom
// What this browser's player has unlocked (src/net/achievements.ts): the record in localStorage, and
// what a match puts into it.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GameState } from '../../src/types';
import type { GameAction } from '../../src/game/actions/types';
import { LocalBotController } from '../../src/match/LocalBotController';
import type { MatchController, MatchListener } from '../../src/match/MatchController';
import { readRecord, willowLine } from '../../src/net/achievementRecord';
import { Achievements, DEVICE_ACHIEVEMENTS_KEY, WILLOW_LESSONS, achievementsOfPage, recordFeats } from '../../src/net/achievements';
import type { AchievementId } from '../../src/net/contract';
import { browserStore, memoryStore, type KeyValueStore } from '../../src/net/store';
import { card, game, P1, P2 } from '../families/fixtures';

const MID = '-Nabcdefghijklmnopqr';
const NOW = Date.UTC(2026, 11, 19, 15);
const EMPTY = { of: null, got: {}, willow: 0, willowGames: 0, willowPast: [], combat: 0 };

/** A record on `store` with everything its listeners heard. */
function open(store: KeyValueStore = memoryStore()) {
  const achievements = new Achievements(store);
  const heard: AchievementId[][] = [];
  achievements.subscribe((fresh) => heard.push([...fresh]));
  return { achievements, heard, store };
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  localStorage.clear();
});
afterEach(() => vi.useRealTimers());

describe('the record', () => {
  it('starts empty, keeps what is unlocked with its proof, and is still there for the next page', () => {
    const { achievements, heard, store } = open();
    expect(achievements.record).toEqual(EMPTY);
    achievements.unlock('ritual');
    achievements.unlock('first', MID);
    expect(heard).toEqual([['ritual'], ['first']]);
    expect(open(store).achievements.record.got).toEqual({ ritual: NOW, first: MID });
  });

  it('unlocks once: the first proof stays, and nobody hears of it again', () => {
    const { achievements, heard } = open();
    achievements.unlock('ritual');
    vi.setSystemTime(NOW + 5_000);
    achievements.unlock('ritual');
    expect(achievements.record.got).toEqual({ ritual: NOW });
    expect(heard).toEqual([['ritual']]);
  });

  it('counts the games won against Willow', () => {
    const { achievements, heard } = open();
    for (let won = 1; won < WILLOW_LESSONS; won += 1) achievements.beatWillow();
    expect([achievements.record.willow, Object.keys(achievements.record.got)]).toEqual([WILLOW_LESSONS - 1, ['willow']]);
    achievements.beatWillow();
    expect(Object.keys(achievements.record.got).sort()).toEqual(['teacher', 'willow']);
    expect(heard.filter((fresh) => fresh.length > 0)).toEqual([['willow'], ['teacher']]);
  });

  it('counts the games against Willow and the wins among them, and keeps the last 20 of them', () => {
    const { achievements, heard, store } = open();
    const game = (r: 'won' | 'lost', at: number) => ({ r, a: 'misty_isle', b: 'nest_of_swarm', t: 12, l: 300, at } as const);
    achievements.playedWillow(game('lost', NOW));
    achievements.playedWillow(game('won', NOW + 1));
    expect(achievements.record).toMatchObject({ willow: 1, willowGames: 2, got: { willow: NOW } });
    expect(willowLine(achievements.record)).toBe('Against Willow: 2 games, 1 win');
    expect(heard.filter((fresh) => fresh.length > 0)).toEqual([['willow']]);
    for (let n = 2; n < 25; n += 1) achievements.playedWillow(game(n % 2 ? 'won' : 'lost', NOW + n));
    const again = open(store).achievements.record; // the next page, also the start page's light reader
    expect([again.willowGames, again.willow, again.willowPast.length, again.willowPast[0]!.at]).toEqual([25, 12, 20, NOW + 5]);
    expect(readRecord(store)).toEqual(again);
    expect(willowLine(again, 'You')).toBe('You: 25 games, 12 wins');
    expect(willowLine(EMPTY)).toBeNull();
  });

  it('a record from before games were counted has its wins as games', () => {
    const store = memoryStore({ [DEVICE_ACHIEVEMENTS_KEY]: JSON.stringify({ of: null, got: {}, willow: 3, combat: 0 }) });
    expect(open(store).achievements.record).toMatchObject({ willow: 3, willowGames: 3, willowPast: [] });
  });

  it('keeps the most damage of one combat', () => {
    const { achievements, heard } = open();
    for (const damage of [4, 12, 7, 12]) achievements.dealt(damage);
    expect(achievements.record.combat).toBe(12);
    expect(heard).toEqual([[], []]);
  });

  it("takes an account's rows without a word, and keeps what a guest did before", () => {
    const { achievements, heard } = open();
    achievements.unlock('ritual');
    achievements.beatWillow();
    heard.length = 0;
    achievements.belongTo('ann1', { win1: 5, willow: 6 });
    expect(achievements.record).toEqual({ ...EMPTY, of: 'ann1', got: { ritual: NOW, willow: 6, win1: 5 }, willow: 1, willowGames: 1 });
    expect(heard).toEqual([[]]);
    // The same account again: nothing of it is lost.
    achievements.belongTo('ann1', {});
    expect(Object.keys(achievements.record.got).sort()).toEqual(['ritual', 'willow', 'win1']);
  });

  it("never gives one account what another one left in this browser", () => {
    const { achievements } = open();
    achievements.belongTo('ann1', { win1: 5 });
    achievements.beatWillow();
    achievements.belongTo('bob1', { run3: 7 });
    expect(achievements.record).toEqual({ ...EMPTY, of: 'bob1', got: { run3: 7 } });
  });

  it('takes one back, and forgets everything for the next player', () => {
    const { achievements, heard } = open();
    achievements.unlock('first', MID);
    achievements.unlock('ritual');
    achievements.drop('first');
    achievements.drop('giant'); // not there
    expect(achievements.record.got).toEqual({ ritual: NOW });
    expect(heard).toEqual([['first'], ['ritual'], []]);
    achievements.clear();
    expect(achievements.record).toEqual(EMPTY);
  });

  it.each([
    ['no JSON', '{'], ['null', 'null'], ['a list', '[]'], ['a word', '"x"'], ['got is no object', '{"got":7}'],
    ['rows that are none', JSON.stringify({
      got: { win1: 'soon', ritual: -1, giant: null, nights: 1.5, first: 'x/../y', toString: 4, unknown: 5 }, willow: 'many', combat: -3, of: 7,
      willowGames: -1, willowPast: [null, 7, { r: 'drawn', t: 1, l: 1, at: 1 }, { r: 'won', t: -1, l: 1, at: 1 }, { r: 'won', t: 1, l: 1 }],
    })],
    ['games that are no list', JSON.stringify({ willowPast: { r: 'won', t: 1, l: 1, at: 1 } })],
  ])('reads %s as nothing', (_what, text) => {
    expect(open(memoryStore({ [DEVICE_ACHIEVEMENTS_KEY]: text })).achievements.record).toEqual(EMPTY);
  });

  it('keeps of a game what it knows: an Ancient that is none is left out', () => {
    const text = JSON.stringify({ willowGames: 1, willowPast: [{ r: 'lost', a: 'misty_isle', b: 'dragon', t: 9, l: 61, at: NOW, x: 1 }] });
    expect(open(memoryStore({ [DEVICE_ACHIEVEMENTS_KEY]: text })).achievements.record.willowPast).toEqual([{ r: 'lost', a: 'misty_isle', t: 9, l: 61, at: NOW }]);
  });

  it('holds for the page when nothing can be stored', () => {
    const full: KeyValueStore = { ...memoryStore(), setItem: () => { throw new Error('full'); } };
    const { achievements, heard } = open(full);
    achievements.unlock('ritual');
    achievements.beatWillow();
    expect(achievements.record).toMatchObject({ got: { ritual: NOW, willow: NOW }, willow: 1 });
    expect(heard.filter((fresh) => fresh.length > 0)).toEqual([['ritual'], ['willow']]);
  });

  it('a listener that fails keeps nobody else from hearing, and one that left hears nothing', () => {
    const failed = vi.spyOn(console, 'error').mockImplementation(() => {});
    const achievements = new Achievements(memoryStore());
    const heard: string[] = [];
    achievements.subscribe(() => { throw new Error('no'); });
    achievements.subscribe(() => heard.push('stays'));
    achievements.subscribe(() => heard.push('leaves'))();
    achievements.unlock('ritual');
    expect(heard).toEqual(['stays']);
    expect(failed).toHaveBeenCalledOnce();
    failed.mockRestore();
  });

  it('the page has one, in localStorage, and hears what another tab wrote: nothing to announce here', () => {
    const page = achievementsOfPage();
    expect(achievementsOfPage()).toBe(page);
    page.clear();
    const heard: AchievementId[][] = [];
    const off = page.subscribe((fresh) => heard.push([...fresh]));
    new Achievements(browserStore()!).unlock('ritual'); // the other tab
    window.dispatchEvent(new StorageEvent('storage', { key: 'something else' }));
    expect(heard).toEqual([]);
    window.dispatchEvent(new StorageEvent('storage', { key: DEVICE_ACHIEVEMENTS_KEY }));
    expect(heard).toEqual([[]]);
    expect(page.record.got).toEqual({ ritual: NOW });
    off();
  });
});

describe('what a match puts into it', () => {
  const evolve: GameAction = { t: 'evolve', wp: 1, landscapeId: 'c1' };
  const start = (): GameState => game({ p1: { battlefield: [card('c1', 'landscape')], hand: [card('c2', 'ignite')] }, p2: { willPower: 2 } });

  it('against Willow: what they did, and the win', () => {
    const { achievements } = open();
    const match = new LocalBotController(start(), P1, { now: () => NOW });
    recordFeats(match, achievements);
    match.actNow(evolve);
    expect(achievements.record).toMatchObject({ got: { ritual: NOW }, willow: 0 });
    match.actNow({ t: 'playCard', cardId: 'c2', target: 'opponent' });
    match.actNow({ t: 'passPriority' }, P2);
    match.actNow({ t: 'passPriority' });
    expect(match.state.winner).toBe(P1);
    expect(achievements.record).toMatchObject({ willow: 1, willowGames: 1, willowPast: [{ r: 'won', a: 'nest_of_swarm', b: 'nest_of_swarm', t: match.state.turnNumber, l: 0, at: NOW }] });
    expect(Object.keys(achievements.record.got).sort()).toEqual(['ritual', 'untouched', 'willow']);
  });

  it("a lost game, and Willow's own rituals, are none", () => {
    const { achievements } = open();
    const match = new LocalBotController(game({ turn: P2, p1: { ancient: card('a1', 'misty_isle') }, p2: { battlefield: [card('c1', 'landscape')] } }), P1, { now: () => NOW });
    recordFeats(match, achievements);
    match.actNow(evolve, P2);
    match.actNow({ t: 'concede' });
    expect(match.state.winner).toBe(P2);
    expect(achievements.record).toMatchObject({ got: {}, willow: 0, willowGames: 1, willowPast: [{ r: 'lost', a: 'misty_isle', b: 'nest_of_swarm' }] });
  });

  it('online the opponent is not Willow', () => {
    const { achievements } = open();
    const local = new LocalBotController(start(), P1, { now: () => NOW });
    const online = { ...local, kind: 'online', viewerUid: P1, state: local.state, subscribe: (l: MatchListener) => local.subscribe(l) } as unknown as MatchController;
    recordFeats(online, achievements);
    local.actNow({ t: 'concede' }, P2);
    expect(local.state.winner).toBe(P1);
    expect(achievements.record).toMatchObject({ got: {}, willow: 0, willowGames: 0, willowPast: [] });
  });

  it('stops when told, and an error in here never reaches the match', () => {
    const failed = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { achievements } = open();
    const match = new LocalBotController(start(), P1, { now: () => NOW });
    const stop = recordFeats(match, achievements);
    const broken = new Achievements(memoryStore());
    broken.dealt = () => { throw new Error('broken'); };
    recordFeats(match, broken);
    stop();
    expect(match.actNow(evolve).ok).toBe(true);
    expect(achievements.record.got).toEqual({});
    expect(failed).toHaveBeenCalledOnce();
    expect(match.actNow({ t: 'advancePhase' }).ok).toBe(true);
    expect(failed).toHaveBeenCalledOnce();
    failed.mockRestore();
  });
});
