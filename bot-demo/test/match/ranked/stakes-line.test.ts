// @vitest-environment happy-dom
// The stakes line on the match screen (src/ui/match/StakesLine.ts): what each player wins or
// loses in a ranked match, in the lobby's words, capped at the rating floor; nothing in a
// casual match, and nothing once the match has a result.
import { describe, expect, it } from 'vitest';
import * as chromeItems from '../../../src/screens/match/chrome-items';
import { mountStakesLine, stakesLine, stakesLineText } from '../../../src/ui/match/StakesLine';
import type { ClientConfig } from '../../../src/net/config';
import type { FirebaseClient } from '../../../src/net/firebase';
import type { SessionPhase } from '../../../src/match/online/types';
import type { MatchMeta, RankedMeta } from '../../../src/net/contract';
import { A, B, CONFIG, META } from './world';

describe('stakesLineText()', () => {
  it("the worked example: each player's own stakes", () => {
    expect(stakesLineText(META, A, 100)).toBe('Ranked · win +13 / lose −19');
    expect(stakesLineText(META, B, 100)).toBe('Ranked · win +19 / lose −13');
  });

  it('just above the floor a loss costs only what is left; placement moves nothing; casual says nothing', () => {
    const erin: RankedMeta = { ...META, ra: 110, sa: 29, sb: 16 };
    expect(stakesLineText(erin, A, 100)).toBe('Ranked · win +29 / lose −10');
    expect(stakesLineText({ ...META, ra: 100 } as RankedMeta, A, 100)).toBe('Ranked · win +13 / lose 0');
    expect(stakesLineText({ ...META, pl: true } as RankedMeta, B, 100)).toBe('Ranked · Placement game: no rating change');
    expect(stakesLineText({ a: A, b: B, mode: 'casual', v: 2, at: 1 }, A, 100)).toBeNull();
    expect(stakesLineText(null, A, 100)).toBeNull();
  });
});

describe('the item', () => {
  it('is listed in the side column, above the match chat', () => {
    expect(Object.values(chromeItems)).toContain(stakesLine);
    expect(stakesLine).toMatchObject({ id: 'match-stakes', slot: 'side', order: 10 });
  });

  it('shows the line, follows the floor in /config, and goes once the match has a result', () => {
    let phase: SessionPhase = 'playing';
    let meta: MatchMeta | null = null;
    const session = { viewerUid: A, meta: () => meta, get phase() { return phase; } };
    let listener: (c: ClientConfig) => void = () => {};
    const config = { value: { elo: { ...CONFIG.elo, floor: 100 } } as ClientConfig, subscribe: (l: (c: ClientConfig) => void) => ((listener = l), () => {}) };
    const item = mountStakesLine({ client: {} as FirebaseClient, session }, config);
    const line = item.el!;
    document.body.append(line);
    expect(line.hidden).toBe(true);
    meta = { ...META, ra: 110, sa: 29, sb: 16 } as RankedMeta;
    item.update!();
    expect(line.hidden).toBe(false);
    expect(line.textContent).toBe('Ranked · win +29 / lose −10');
    expect(parseFloat(line.style.fontSize)).toBeGreaterThanOrEqual(11);
    expect(line.style.pointerEvents).toBe('none');
    (config as { value: ClientConfig }).value = { elo: { ...CONFIG.elo, floor: 50 } } as ClientConfig;
    listener(config.value);
    expect(line.textContent).toBe('Ranked · win +29 / lose −16');
    phase = 'ended';
    item.update!();
    expect(line.hidden).toBe(true);
    item.dispose();
  });
});
