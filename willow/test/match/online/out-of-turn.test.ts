// Protocol review P1 (fixed by p0/fix-toact's per-entry turn check): the
// review's unit repro, a hidden head.toAct lie behind which the waiting player
// made an any-time move (here sacrificeLandscape, +1 WP) that replay() and
// applyEntry() accepted. Both now find it (toAct). The emulator variants
// (reload, reconnect, a timeout claimed too soon, a connected peer, a lying
// start marker) are in session.emulator.test.ts.
import { describe, expect, it } from 'vitest';
import { applyAction } from '../../../src/game/reducer';
import { getPlayerState } from '../../../src/game/engine';
import { CARD_DEFS } from '../../../src/game/constants';
import { encodeAction } from '../../../src/game/actions/parse';
import { TEST_LIMITS, actionKey, type ActionEntry } from '../../../src/net/contract';
import { applyEntry, checkTip, replay } from '../../../src/match/online/replay';
import { stateDigest, toActOf } from '../../../src/match/online/moves';
import { seatOf } from '../../lib/log';
import { A, B, playLog, start } from './fixtures';

const PLAYER = { a: A, b: B } as const;

describe('protocol review P1: an out-of-turn move behind a toAct lie the peer never saw', () => {
  it('replay() and applyEntry() find the waiting player\'s sacrificeLandscape (toAct)', () => {
    const s = start();
    const log = playLog(s.state, 400, { seed: 7 });
    // The first move after which its mover waits and still has a landscape in play.
    let n = -1;
    for (let i = 1; i < log.states.length && n < 0; i++) {
      const st = log.states[i];
      if (st.winner) break;
      const by = PLAYER[log.actions[actionKey(i)].by];
      const next = toActOf(st);
      if (next === '' || next === by) continue;
      if (getPlayerState(st, by).battlefield.some((c) => CARD_DEFS[c.defId]?.type === 'landscape')) n = i;
    }
    expect(n).toBeGreaterThan(0);
    const C = PLAYER[log.actions[actionKey(n)].by]; // the cheater: move n handed the turn over (its head said C)
    const stN = log.states[n];
    expect(toActOf(stN)).not.toBe(C);
    const land = getPlayerState(stN, C).battlefield.find((c) => CARD_DEFS[c.defId]?.type === 'landscape')!;
    const action = { t: 'sacrificeLandscape' as const, cardId: land.id };
    const at = log.actions[actionKey(n)].at + 50;
    // The online reducer refuses it now; the modified client computes it offline.
    expect(applyAction(stN, C, action, { now: at, online: true }).ok).toBe(false);
    const forged = applyAction(stN, C, action, { now: at, online: false });
    if (!forged.ok) throw new Error(forged.reason);
    const h = stateDigest(forged.state);
    const actions: Record<string, ActionEntry> = {};
    for (let i = 1; i <= n; i++) actions[actionKey(i)] = log.actions[actionKey(i)];
    actions[actionKey(n + 1)] = { by: seatOf(A, C), a: encodeAction(action), at, h };
    // The head as the cheater left it: seq n + 1, toAct told truthfully again.
    const head = { seq: n + 1, by: C, at, toAct: toActOf(forged.state), h, na: 0, nb: 0, ws: at, pw: at, ta: 0, tb: 0 };
    const r = replay(s.state, actions, { limits: TEST_LIMITS, head });
    expect(r).toMatchObject({ ok: false, seq: n, finding: { seq: n + 1, why: 'toAct' } });
    expect(getPlayerState(r.state, C).willPower).toBe(getPlayerState(stN, C).willPower);
    const one = applyEntry(stN, n + 1, actions[actionKey(n + 1)], TEST_LIMITS);
    expect(one).toMatchObject({ ok: false, finding: { seq: n + 1, why: 'toAct' } });
    // The tip check alone would have needed the head at seq n, which a reload or reconnect never sees.
    const right = { ...head, seq: n, toAct: toActOf(stN) };
    expect(checkTip(right, right)).toBeNull();
    expect(checkTip(right, { ...right, toAct: C })).not.toBeNull();
  });
});
