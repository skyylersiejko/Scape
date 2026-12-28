// An online match for the player's achievements (screens/match/feats.ts): their feats, and the first
// game they finished, with the match as its proof once the server has the result. What counts as a
// feat: test/match/observe.test.ts; a game against Willow: test/shell/wiring.test.ts.
import { beforeEach, expect, it, vi } from 'vitest';
import type { MatchListener } from '../../src/match/MatchController';
import { achievementsOfPage } from '../../src/net/achievements';
import * as chromeItems from '../../src/screens/match/chrome-items';
import type { MatchChromeContext } from '../../src/screens/match/chrome';
import { matchFeats } from '../../src/screens/match/feats';
import { createInitialGameState } from '../../src/game/engine';

const MID = '-Nmatch0000000000001';
let listener: MatchListener | null = null;

function mounted() {
  const session = { mid: MID, outcome: { kind: 'open' } as { kind: string } };
  const controller = {
    kind: 'online', viewerUid: 'me1', state: createInitialGameState('g', 'me1', 'bob1'),
    subscribe: (next: MatchListener) => { listener = next; return () => { listener = null; }; },
  };
  const item = matchFeats.mount({ session, controller } as unknown as MatchChromeContext);
  const now = (kind: string) => {
    session.outcome = { kind };
    item.update!();
    return Object.keys(achievementsOfPage().record.got);
  };
  return { item, now };
}

beforeEach(() => { achievementsOfPage().clear(); });

it('is one of the match screen\'s items, and draws nothing', () => {
  expect(Object.values(chromeItems)).toContain(matchFeats);
  const { item } = mounted();
  expect(item.el).toBeUndefined();
  expect(listener).toBeTypeOf('function');
  item.dispose();
  expect(listener).toBeNull();
});

it('the first game counts with its result, whoever won, and not when there is none', () => {
  const { now } = mounted();
  expect(now('open')).toEqual([]);
  expect(now('nocontest')).toEqual([]);
  expect(now('claimed')).toEqual(['first']);
  expect(achievementsOfPage().record.got.first).toBe(MID);
  achievementsOfPage().clear();
  const told = vi.fn();
  achievementsOfPage().subscribe(told);
  expect(now('final')).toEqual(['first']); // opened again after the match
  now('final');
  expect(told).toHaveBeenCalledOnce();
});
