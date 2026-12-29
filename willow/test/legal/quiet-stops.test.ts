// stopReasons in a quiet window (legal.ts isQuiet), which goes by as a rule even with a card that could be cast: only what
// waiting would lose stops it. And the windows next to them that are none.
import { describe, expect, it } from 'vitest';
import type { GameState } from '../../src/types';
import type { GameAction, Uid } from '../../src/game/actions/types';
import { isQuiet, responseReasons, stopReasons, type ResponseReason } from '../../src/game/legal';
import { getPending } from '../../src/game/pending';
import { applyAction } from '../../src/game/reducer';
import { other } from '../reducer/fixtures';
import { ONLINE, SEATS, changed, idOf, position, times, type Spec } from './positions';

const THEIRS = ['draw', 'play1', 'play2', 'after'] as const;
const MINE = ['draw', 'pre', 'attacked', 'after', 'end'] as const;
const LANDS = times(2, 'landscape');
/** Both have landscapes, so that no turn's end decides the game. */
const BOTH: Spec = { me: { field: LANDS }, opp: { field: LANDS } };

describe.each(SEATS)('a quiet window of %s', (_, me) => {
  const stops = (spec: Spec): ResponseReason[] => {
    const s = position(changed(BOTH, spec), me);
    expect(isQuiet(s, me)).toBe(true);
    return stopReasons(s, me, ONLINE);
  };
  const couldDo = (spec: Spec): ResponseReason[] => responseReasons(position(changed(BOTH, spec), me), me, ONLINE);

  describe.each([
    ...THEIRS.map(at => ({ at, turn: 'opp' as const, name: `the other player's ${at}` })),
    ...MINE.map(at => ({ at, turn: 'me' as const, name: `my own ${at}` })),
  ])('$name', ({ at, turn }) => {
    const here: Spec = { at, turn };

    it.each<[string, Spec, ResponseReason[]]>([
      ['a spell', { me: { hand: ['ignite'] } }, ['spell']],
      ['a spell that a landscape given up would pay for', { me: { wp: 2, hand: ['spike'], field: ['landscape'] } }, ['spellAfterSacrifice']],
      ['a ritual that is ready', { me: { zone: LANDS } }, ['ritualFires']],
    ])('goes by with %s', (_what, spec, could) => {
      expect(couldDo({ ...here, ...spec })).toEqual(could);
      expect(stops({ ...here, ...spec })).toEqual([]);
    });

    it.each<[string, Spec]>([
      ['an Ancient that wins', { me: { ancient: 'smoldering_volcano' }, opp: { wp: 3 } }],
      ['a spell of the yard that wins', { me: { yard: ['spike'], field: times(4, 'landscape') }, opp: { wp: 4 } }],
      ['a Grow of the yard that brings the tenth landscape', { me: { yard: ['grow'], field: [...times(9, 'landscape'), 'pondus'], deck: ['landscape'] } }],
    ])('stops for %s', (_what, spec) => {
      expect(stops({ ...here, ...spec })).toEqual(['ability']);
    });

    it("stops for a ritual's target that is still to choose; a new Ancient that is owed is no window at all", () => {
      expect(stops({ ...here, ritualOf: 'me', opp: { field: [...LANDS, 'pondus'] } })).toEqual(['decision']);
      const owed = position(changed(BOTH, { ...here, me: { needsNewAncient: true } }), me);
      expect([isQuiet(owed, me), stopReasons(owed, me, ONLINE)]).toEqual([false, ['decision']]);
    });

    // In my own turn my play phase comes before anything of theirs, but for its last step.
    const waits = turn === 'me' && at !== 'end';
    it.each<[string, Spec, ResponseReason]>([
      ['an Ignite', { me: { hand: ['ignite'] }, opp: { wp: 2 } }, 'spell'],
      ['two Ignites at 1 WP, the second one paid for with a landscape', { me: { wp: 1, hand: ['ignite', 'ignite'], field: ['landscape'] }, opp: { wp: 4 } }, 'spell'],
      ['a Spike that a landscape given up pays for', { me: { wp: 2, hand: ['spike'], field: ['landscape'] }, opp: { wp: 4 } }, 'spellAfterSacrifice'],
      ['a Grow for my tenth landscape', { me: { hand: ['grow'], field: times(9, 'landscape'), deck: ['landscape'] } }, 'spell'],
      ['two Grows for my ninth and tenth', { me: { hand: ['grow', 'grow'], field: times(8, 'landscape'), deck: ['landscape', 'landscape'] } }, 'spell'],
    ])(`${waits ? 'goes by with' : 'stops for'} a win: %s`, (_what, spec, reason) => {
      expect(couldDo({ ...here, ...spec })).toEqual([reason]);
      expect(stops({ ...here, ...spec })).toEqual(waits ? [] : [reason]);
    });
  });

  it('one WP or one landscape short of a win it goes by; that the other player might strike back changes nothing', () => {
    for (const at of THEIRS) {
      expect(stops({ at, me: { hand: ['ignite'] }, opp: { wp: 3 } })).toEqual([]);
      expect(stops({ at, me: { hand: ['grow'], field: times(8, 'landscape'), deck: ['landscape'] } })).toEqual([]);
      expect(stops({ at, me: { hand: ['grow'], field: times(9, 'landscape'), deck: ['merfolk'] } })).toEqual([]);
      // Whether they could strike back is theirs to know: it stops either way.
      expect(stops({ at, me: { hand: ['ignite'] }, opp: { wp: 2, hand: ['ignite'] } })).toEqual(['spell']);
      expect(stops({ at, me: { hand: ['ignite'] }, opp: { wp: 2, hand: ['insect'] } })).toEqual(['spell']);
    }
  });

  it('a danger stops it where it can be new: with the card they have just drawn, and after the damage', () => {
    // Any card of theirs could be the Ignite that their zone wants.
    const near: Spec = { me: { wp: 3 }, opp: { zone: [...LANDS, 'insect'], hand: ['grow'] } };
    expect(THEIRS.map(at => stops({ ...near, at }))).toEqual([['danger'], [], [], ['danger']]);
  });

  it('my own end step stops when the turn would end with a loss, and only then', () => {
    const end = (mine: Spec['me'], theirs: Spec['opp'] = {}) => stops({ turn: 'me', at: 'end', me: mine, opp: theirs });
    expect(end({ field: [], had: true })).toEqual(['danger']);
    expect(end({ field: [], had: false })).toEqual([]);
    expect(end({ field: [], zone: ['landscape'], had: true })).toEqual([]);
    // The card that they draw next could bring them a Volcano before I am asked again, and one of two landscapes given up now saves me.
    expect(end({ wp: 3 })).toEqual(['danger']);
    expect(end({ wp: 4 })).toEqual([]);
    expect(end({ wp: 3, field: ['landscape'] })).toEqual([]);
  });
});

describe.each(SEATS)('as my own turn ends, for %s', (_, me) => {
  const end = (mine: Spec['me'], theirs: Spec['opp'] = {}): ResponseReason[] => stopReasons(position(changed(BOTH, { turn: 'me', at: 'end', me: mine, opp: theirs }), me), me, ONLINE);

  it('a ritual that lies ready and takes my own turn stops it', () => {
    expect(end({ zone: ['wasp', 'wasp'] }, { field: ['pondus'] })).toEqual(['ritualFires']);
    expect(end({ zone: ['cancel'], yard: times(5, 'insect') }, { yard: ['insect'] })).toEqual(['ritualFires']);
  });

  it('one that wants another card does not, nor one that can still be formed in the other player\'s turn', () => {
    expect(end({ zone: ['wasp'], field: ['landscape', 'wasp'] }, { field: ['pondus'] })).toEqual([]);
    expect(end({ field: ['landscape', 'wasp', 'wasp'] }, { field: ['pondus'] })).toEqual([]);
    expect(end({ hand: ['cancel'], yard: times(5, 'insect') }, { yard: ['insect'] })).toEqual([]);
    expect(end({ zone: LANDS })).toEqual([]);
    expect(end({ zone: ['landscape', 'landscape', 'insect', 'ignite'] })).toEqual([]);
  });
});

/** `s` after these moves, all of them accepted. */
const after = (s: GameState, ...moves: Array<readonly [Uid, GameAction]>): GameState => moves.reduce((at, [uid, a]) => {
  const r = applyAction(at, uid, a, ONLINE);
  if (!r.ok) throw new Error(`${a.t}: ${r.reason}`);
  return r.state;
}, s);

describe.each(SEATS)('no quiet window for %s', (_, me) => {
  const PASS: GameAction = { t: 'passPriority' };
  const ATTACK: Spec = { at: 'attacked', holder: 'opp', me: { field: LANDS }, opp: { field: ['pondus', ...LANDS] }, attackers: ['pondus'] };

  it('an attack that a being of my ritual zone could block once it is back: the blocks come, and I am asked there', () => {
    const s = after(position({ ...ATTACK, me: { zone: ['merfolk'], field: LANDS } }, me), [other(me), PASS]);
    expect(isQuiet(s, me)).toBe(false);
    const blocks = after(s, [me, PASS]);
    expect([getPending(blocks)?.kind, stopReasons(blocks, me, ONLINE)]).toEqual(['blocks', ['block']]);
    const [mine, theirs] = [idOf(blocks, me, 'merfolk'), idOf(blocks, other(me), 'pondus')];
    const blocked = after(blocks, [me, { t: 'ritualRemove', cardId: mine }], [me, { t: 'declareBlockers', pairs: [[mine, theirs]] }]);
    // The block can be taken back, so the end of the blocks stays mine to say.
    expect(stopReasons(blocked, me, ONLINE)).toEqual(['block']);
  });

  it('without a being of mine nobody can block: the attack is a quiet window, and no blocks step comes', () => {
    const s = after(position(ATTACK, me), [other(me), PASS]);
    expect(isQuiet(s, me)).toBe(true);
    expect(getPending(after(s, [me, PASS]))?.kind).toBe('damageChoice');
  });

  it.each(['pre', 'end'] as const)("the other player's %s, and the last answers before the damage in either turn", at => {
    expect(isQuiet(position({ ...BOTH, at }, me), me)).toBe(false);
    for (const turn of ['me', 'opp'] as const) expect(isQuiet(position({ ...BOTH, at: 'pre-damage', turn }, me), me)).toBe(false);
  });
});
