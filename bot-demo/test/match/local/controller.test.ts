// LocalBotController: applies, rejects and notifies (seam, Phase 0).
import { describe, expect, it } from 'vitest';
import { createInitialGameState, getPlayerState } from '../../../src/game/engine';
import { LocalBotController } from '../../../src/match/LocalBotController';
import type { MatchUpdate } from '../../../src/match/MatchController';
import { DEFAULT_TIMERS } from '../../../src/game/pending';
import type { GameState } from '../../../src/types';
import { deepFreeze } from '../../engine/helpers';

const HUMAN = 'guest_1';
const BOT = 'bot_opponent';
const SEED = '00112233445566778899aabbccddeeff';
const T = 1_700_000_000_000;

function genesis(): GameState {
  return deepFreeze(createInitialGameState('local_bot_game', HUMAN, BOT, 100, 100, { seed: SEED, now: T }));
}

/** A controller whose clock is a variable the test moves. */
function controller(state = genesis()) {
  const clock = { t: T };
  const ctl = new LocalBotController(state, HUMAN, { now: () => clock.t });
  const updates: MatchUpdate[] = [];
  ctl.subscribe((u) => updates.push(u));
  return { ctl, clock, updates };
}

describe('LocalBotController', () => {
  it('starts on the given state and seat', () => {
    const g = genesis();
    const { ctl } = controller(g);
    expect(ctl.kind).toBe('local');
    expect(ctl.viewerUid).toBe(HUMAN);
    expect(ctl.state).toBe(g);
    expect(ctl.now()).toBe(T);
  });

  it('refuses a viewer who is not a player', () => {
    expect(() => new LocalBotController(genesis(), 'someone_else')).toThrow(/not a player/);
  });

  it('applies an accepted move, stores it and notifies once with the events', () => {
    const { ctl, updates } = controller();
    const r = ctl.actNow({ t: 'selectAncient', defId: 'nest_of_swarm' });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(ctl.state).toBe(r.state);
    expect(getPlayerState(ctl.state, HUMAN).ancient?.defId).toBe('nest_of_swarm');
    expect(updates).toHaveLength(1);
    expect(updates[0].state).toBe(r.state);
    expect(updates[0].events).toBe(r.events);
    expect(updates[0].move).toEqual({ by: HUMAN, action: { t: 'selectAncient', defId: 'nest_of_swarm' } });
    expect(ctl.state.seq).toBe(1);
  });

  it('moves either seat: Willow acts as its own player', () => {
    const { ctl, updates } = controller();
    ctl.actNow({ t: 'selectAncient', defId: 'nest_of_swarm' });
    const r = ctl.actNow({ t: 'selectAncient', defId: 'misty_isle' }, BOT);
    expect(r.ok).toBe(true);
    expect(getPlayerState(ctl.state, BOT).ancient?.defId).toBe('misty_isle');
    expect(ctl.state.started).toBe(true);
    expect(updates.map((u) => u.move?.by)).toEqual([HUMAN, BOT]);
  });

  it('rejects an illegal move: nothing changes and nobody is notified', () => {
    const { ctl, updates } = controller();
    const before = ctl.state;
    // Nothing but the Ancient picks (and concede/claimTimeout) before both are chosen.
    const r = ctl.actNow({ t: 'advancePhase' });
    expect(r).toEqual({ ok: false, reason: 'both Ancients must be chosen first' });
    expect(ctl.state).toBe(before);
    expect(updates).toHaveLength(0);
    // A malformed action is refused by the strict parser, also locally.
    const bad = ctl.actNow({ t: 'playCard', cardId: '' } as never);
    expect(bad.ok).toBe(false);
    expect(ctl.state).toBe(before);
    expect(updates).toHaveLength(0);
  });

  it('act() resolves like actNow for the viewer', async () => {
    const { ctl, updates } = controller();
    const ok = await ctl.act({ t: 'selectAncient', defId: 'misty_isle' });
    expect(ok.ok).toBe(true);
    expect(updates).toHaveLength(1);
    const refused = await ctl.act({ t: 'selectAncient', defId: 'misty_isle' });
    expect(refused).toEqual({ ok: false, reason: 'you have already chosen your Ancient' });
    expect(updates).toHaveLength(1);
  });

  it('passes its clock to the reducer (deadlines run from now())', () => {
    const { ctl, clock } = controller();
    ctl.actNow({ t: 'selectAncient', defId: 'nest_of_swarm' });
    clock.t = T + 5_000;
    ctl.actNow({ t: 'selectAncient', defId: 'nest_of_swarm' }, BOT);
    const d = ctl.state.deadline;
    expect(d).toBeTruthy();
    expect(d!.kind).toBe('early');
    expect(d!.at).toBe(T + 5_000 + DEFAULT_TIMERS.early);
  });

  it('never mutates the states it is given or returns', () => {
    const { ctl } = controller();
    // Frozen genesis: a write would throw in this strict-mode module.
    expect(ctl.actNow({ t: 'selectAncient', defId: 'nest_of_swarm' }).ok).toBe(true);
    const first = deepFreeze(ctl.state);
    expect(ctl.actNow({ t: 'selectAncient', defId: 'nest_of_swarm' }, BOT).ok).toBe(true);
    expect(getPlayerState(first, BOT).ancient).toBeNull();
  });

  it('a throwing listener does not stop the others, and the error reaches the caller', () => {
    const { ctl, updates } = controller();
    const later: MatchUpdate[] = [];
    ctl.subscribe(() => { throw new Error('boom'); });
    ctl.subscribe((u) => later.push(u));
    expect(() => ctl.actNow({ t: 'selectAncient', defId: 'nest_of_swarm' })).toThrow('boom');
    expect(updates).toHaveLength(1);
    expect(later).toHaveLength(1);
    expect(getPlayerState(ctl.state, HUMAN).ancient).not.toBeNull();
  });

  it('unsubscribe and dispose stop notifications; a disposed controller refuses moves', async () => {
    const { ctl, updates } = controller();
    const extra: MatchUpdate[] = [];
    const off = ctl.subscribe((u) => extra.push(u));
    off();
    ctl.actNow({ t: 'selectAncient', defId: 'nest_of_swarm' });
    expect(updates).toHaveLength(1);
    expect(extra).toHaveLength(0);
    ctl.dispose();
    const before = ctl.state;
    expect(ctl.actNow({ t: 'selectAncient', defId: 'nest_of_swarm' }, BOT)).toEqual({ ok: false, reason: 'the match is closed' });
    expect(await ctl.act({ t: 'concede' })).toEqual({ ok: false, reason: 'the match is closed' });
    expect(ctl.state).toBe(before);
    expect(updates).toHaveLength(1);
  });
});
