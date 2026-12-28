// Willow's lineage (game/lineage/): the codes of the cards, the names of situations and the gists of moves, which
// read the same in either seat, and the store of a player's lessons (the owner, 24 Dec 2026: "holding a copy of all
// learned decisions from the player. call this a lineage"; at most 250).
import { describe, expect, it } from 'vitest';
import type { GameAction } from '../../src/game/actions/types';
import { CARD_DEFS } from '../../src/game/constants';
import { LINEAGE_CODE_RE } from '../../src/net/contract';
import { CODES, codeOf } from '../../src/game/lineage/codes';
import { MOVE_MAX, gistOf, movesOfGist } from '../../src/game/lineage/gist';
import { KEY_MAX, decisionKind, situationOf } from '../../src/game/lineage/situation';
import {
  LINEAGE_MAX, SLOTS, chain, confirm, learn, lessonCount, lessonFor, merge, slotName, used, type Lesson, type Lineage,
} from '../../src/game/lineage/store';
import { idOf, position, type Spec } from '../legal/positions';
import { P1, P2, other } from '../reducer/fixtures';

/** The characters a lineage's text may have (CONTRACT §4.19). */
const TEXT = LINEAGE_CODE_RE;

describe('the codes', () => {
  it('each card of the game has one code of its own, two letters (an evolved being: e and its Will-Power)', () => {
    const codes = Object.keys(CARD_DEFS).map(codeOf);
    expect(codes.filter(c => c === 'xx')).toEqual([]);
    expect(new Set(codes).size).toBe(codes.length);
    for (const [id, code] of Object.entries(CODES)) expect([id, code]).toEqual([id, expect.stringMatching(/^[a-z]{2}$/)]);
    expect(['evolved_1', 'evolved_12'].map(codeOf)).toEqual(['e1', 'e12']);
    expect(codeOf('nothing')).toBe('xx');
  });
});

/** Positions of each kind of decision, from the decider's side ('me'). */
const KINDS: ReadonlyArray<readonly [kind: string, spec: Spec, name: string]> = [
  ['m', { turn: 'me', me: { wp: 14, hand: ['grow', 'ignite', 'shroon', 'landscape', 'ignite'], field: ['landscape', 'landscape', 'landscape', 'landscape', 'merfolk'], zone: ['insect'] }, opp: { wp: 3, field: ['pondus', 'cephalodon'] } },
    'm|wp:3,0|ls:1|pay:gr,ig|bd:b|rz:in'], // the Shroon costs more than four landscapes
  ['k', { turn: 'me', at: 'attackers', me: { field: ['merfolk', 'insect', 'insect', 'shroon*'] }, opp: { wp: 22, field: ['wasp', 'pondus*'] } },
    'k|me:in,in,mf|them:wa|wp:4|dp:0'],
  ['b', { at: 'blocks', me: { wp: 6, field: ['merfolk', 'wasp*', 'insect'] }, opp: { field: ['pondus*', 'insect*'] }, attackers: ['pondus', 'insect'] },
    'b|at:in,po|me:in,mf|wp:1'],
  ['a', { me: { wp: 9, hand: ['cancel', 'spike', 'merfolk', 'cancel'] }, stack: [['opp', 'shroon']] }, 'a|top:sh.t|wp:2|pay:ca,sp'],
  ['d', { turn: 'me', me: { hand: ['wasp', 'ignite', 'landscape'] }, discard: 'me' }, 'd|hand:ig,ls,wa'],
  ['r', { turn: 'me', me: { hand: ['insect'] }, opp: { hand: ['spike', 'grow', 'spike'] }, recycle: 'me' }, 'r|hand:gr,sp,sp'],
];

describe('the name of a situation', () => {
  it.each(KINDS)('%s: from either seat the same, in the characters a lineage may hold', (kind, spec, name) => {
    for (const me of [P1, P2]) {
      const s = position(spec, me);
      expect(decisionKind(s, me), me).toBe(kind);
      expect(situationOf(s, me), me).toBe(name);
      expect(name).toMatch(TEXT);
    }
  });

  it("what the decider can't see doesn't change it: the other player's hand and both decks", () => {
    for (const [, spec, name] of KINDS.filter(([kind]) => kind !== 'r')) {
      const hidden: Spec = { ...spec, opp: { ...spec.opp, hand: ['wasp', 'wasp', 'grow'], deck: ['spike', 'ignite'] }, me: { ...spec.me, deck: ['cancel'] } };
      expect(situationOf(position(hidden, P1), P1)).toBe(name);
    }
  });

  it('no name where the game waits for somebody else, or for nothing a lesson is about', () => {
    const theirs = position({ turn: 'opp', holder: 'opp' }, P1);
    expect([decisionKind(theirs, P1), situationOf(theirs, P1)]).toEqual([null, null]);
    expect(decisionKind(position({ turn: 'me', at: 'draw' }, P1), P1)).toBeNull();
  });

  it('never longer than its limit', () => {
    const crowd = position({ turn: 'me', at: 'attackers', me: { field: Array(14).fill('pondus') }, opp: { field: Array(14).fill('cephalodon') } }, P1);
    const name = situationOf(crowd, P1)!;
    expect(name.length).toBeLessThanOrEqual(KEY_MAX);
    expect(name).toBe('k|me:po,po,po,po,po,po,po,po,po,po|them:ce,ce,ce,ce,ce,ce,ce,ce,ce,ce|wp:2|dp:0');
  });
});

describe('the gist of a decision', () => {
  /** A main phase with something of every kind to do. */
  const MAIN: Spec = {
    turn: 'me', me: { wp: 20, hand: ['ignite', 'spike', 'cancel'], field: ['landscape', 'landscape', 'merfolk'], ancient: 'smoldering_volcano', yard: ['ignite', 'insect'] },
    opp: { field: ['pondus', 'wasp'], hand: ['grow'] },
  };

  it('each move in codes and roles, from either seat the same', () => {
    for (const me of [P1, P2]) {
      const s = position(MAIN, me);
      const id = (who: 'me' | 'opp', name: string) => idOf(s, who === 'me' ? me : other(me), name);
      const rows: Array<[GameAction[], string]> = [
        [[{ t: 'passPriority' }], 'pass'],
        [[{ t: 'advancePhase' }], 'next'],
        [[{ t: 'playCard', cardId: id('me', 'ignite'), target: 'opponent' }], 'p:ig>o'],
        [[{ t: 'playCard', cardId: id('me', 'ignite'), target: other(me) }], 'p:ig>o'],
        [[{ t: 'playCard', cardId: id('me', 'spike'), target: id('opp', 'pondus') }], 'p:sp>tpo'],
        [[{ t: 'playCard', cardId: id('me', 'spike'), target: id('me', 'merfolk') }], 'p:sp>mmf'],
        [[{ t: 'useAncient', target: id('opp', 'wasp') }], 'u:sv>twa'],
        [[{ t: 'sacrificeLandscape', cardId: id('me', 'landscape') }, { t: 'sacrificeLandscape', cardId: id('me', 'landscape#2') }], 'sl2'],
        [[{ t: 'ritualAdd', cardId: id('me', 'landscape') }, { t: 'ritualAdd', cardId: id('me', 'merfolk') }, { t: 'ritualForm' }, { t: 'resolveRitualTarget', target: 'opponent' }], 'r+ls;r+mf;rf;ra>o'],
        [[{ t: 'exileCancel', cardId: id('me', 'cancel') }, { t: 'reselectAncient', defId: 'misty_isle' }], 'x;n:mi'],
        [[{ t: 'discardThree', cardIds: [id('me', 'spike'), id('me', 'ignite'), id('me', 'cancel')] }], 'd3:ca.ig.sp'],
        [[{ t: 'study', yardSpellId: id('me', 'ignite#2'), sacrificeIds: [], target: 'opponent' }], 'st:ig>o'],
        [[{ t: 'cultivate', yardBeingId: id('me', 'insect'), sacrificeIds: [] }], 'cu:in'],
        [[{ t: 'evolve', wp: 4, landscapeId: id('me', 'landscape') }], 'ev:4'],
        [[{ t: 'lastBreath' }], 'lb'],
      ];
      for (const [moves, gist] of rows) {
        expect(gistOf(s, me, 'm', moves), `${me}: ${gist}`).toBe(gist);
        expect(gist).toMatch(TEXT);
      }
    }
  });

  it('a card on the stack by its card and whose it is; a card of their hand by its card', () => {
    const s = position({ me: { wp: 20, hand: ['cancel'] }, stack: [['opp', 'shroon'], ['me', 'ignite']] }, P2);
    expect(gistOf(s, P2, 'a', [{ t: 'playCard', cardId: idOf(s, P2, 'cancel'), target: s.stack[0].id }])).toBe('p:ca>ksh.t');
    expect(gistOf(s, P2, 'a', [{ t: 'playCard', cardId: idOf(s, P2, 'cancel'), target: s.stack[1].id }])).toBe('p:ca>kig.m');
    const cavern = position({ turn: 'me', opp: { hand: ['grow', 'spike'] }, recycle: 'me' }, P1);
    expect(gistOf(cavern, P1, 'r', [{ t: 'recycle', cardId: idOf(cavern, P2, 'spike') }])).toBe('rc:sp');
  });

  it('the attackers and the blocks by what they come to, and back to moves in the other seat', () => {
    const attack: Spec = { turn: 'me', at: 'attackers', me: { field: ['merfolk', 'insect', 'insect', 'shroon*'] }, opp: { field: ['wasp'] } };
    const a1 = position(attack, P1);
    const moves: GameAction[] = [{ t: 'declareAttackers', cardIds: [idOf(a1, P1, 'insect#2'), idOf(a1, P1, 'insect')], on: true }, { t: 'advancePhase' }];
    expect(gistOf(a1, P1, 'k', moves)).toBe('k:in.in');
    expect(gistOf(a1, P1, 'k', [{ t: 'advancePhase' }])).toBe('k:-');
    const a2 = position(attack, P2);
    const back = movesOfGist(a2, P2, 'k', 'k:in.in')!;
    expect(gistOf(a2, P2, 'k', back)).toBe('k:in.in');
    expect(back.at(-1)).toEqual({ t: 'advancePhase' });
    expect(movesOfGist(a2, P2, 'k', 'k:po')).toBeNull();
    expect(movesOfGist(a2, P2, 'k', 'k:sh'), 'the Shroon is exhausted').toBeNull();

    // Two Insects attack: blocked one each before either twice.
    const blocks: Spec = { at: 'blocks', me: { field: ['merfolk', 'wasp', 'insect'] }, opp: { field: ['insect*', 'insect*', 'pondus*'] }, attackers: ['insect', 'insect#2', 'pondus'] };
    const b1 = position(blocks, P1);
    const pairs: [string, string][] = [[idOf(b1, P1, 'merfolk'), idOf(b1, P2, 'insect')], [idOf(b1, P1, 'wasp'), idOf(b1, P2, 'insect#2')]];
    expect(gistOf(b1, P1, 'b', [{ t: 'declareBlockers', pairs }, { t: 'finishBlocks' }])).toBe('b:mf>in,wa>in');
    const b2 = position(blocks, P2);
    const made = movesOfGist(b2, P2, 'b', 'b:mf>in,wa>in')!;
    const blocked = made.flatMap(m => (m.t === 'declareBlockers' ? m.pairs.map(([, at]) => at) : []));
    expect(new Set(blocked).size, 'two Insects, one blocker each').toBe(2);
    expect(movesOfGist(b2, P2, 'b', 'b:-')).toEqual([{ t: 'finishBlocks' }]);
    expect(movesOfGist(b2, P2, 'b', 'b:ce>in')).toBeNull();
    // An attacker that its player has put into the ritual zone is one all the same.
    const zone = position({ at: 'blocks', me: { field: ['pondus'] }, opp: { zone: ['merfolk*'] }, attackers: ['merfolk'] }, P2);
    expect(situationOf(zone, P2)).toBe('b|at:mf|me:po|wp:2');
    expect(movesOfGist(zone, P2, 'b', 'b:po>mf')).toEqual([
      { t: 'declareBlockers', pairs: [[idOf(zone, P2, 'pondus'), idOf(zone, P1, 'merfolk')]] }, { t: 'finishBlocks' },
    ]);
  });

  it('a decision longer than its limit is none a lesson keeps', () => {
    const s = position({ turn: 'me', me: { field: Array(20).fill('landscape') } }, P1);
    const adds: GameAction[] = s.p1State.battlefield.slice(0, 12).map(c => ({ t: 'ritualAdd', cardId: c.id }));
    expect(gistOf(s, P1, 'm', adds)).toBeNull();
    expect(MOVE_MAX).toBe(48);
  });
});

describe("the store of a player's lessons", () => {
  const lesson = (k: string, m: string, n: number, g: number, at: number): Lesson => ({ k, m, n, g, u: 0, at });

  it('a new situation takes the first free slot; the same move again is confirmed, its gain the average', () => {
    const one = learn({}, 'k|a', 'k:in', 4, 10);
    expect(one).toEqual({ lineage: { e000: lesson('k|a', 'k:in', 1, 4, 10) }, slots: ['e000'] });
    const two = learn(one.lineage, 'k|a', 'k:in', 8, 20);
    expect(two.lineage.e000).toEqual(lesson('k|a', 'k:in', 2, 6, 20));
    expect(learn(two.lineage, 'k|b', 'k:-', 3, 30).slots).toEqual(['e001']);
  });

  it('another move for a known situation takes its place only if it gains more', () => {
    const l: Lineage = { e000: lesson('k|a', 'k:in', 3, 5, 10) };
    expect(learn(l, 'k|a', 'k:mf', 4, 20).slots).toEqual([]);
    expect(learn(l, 'k|a', 'k:mf', 6, 20).lineage.e000).toEqual(lesson('k|a', 'k:mf', 1, 6, 20));
  });

  it(`full at ${LINEAGE_MAX}: a new lesson takes the weakest's place (least n x g, then the oldest), only if stronger`, () => {
    const full: Record<string, Lesson> = {};
    SLOTS.forEach((slot, i) => { full[slot] = lesson(`m|${i}`, 'next', 2, 5, 100 + i); });
    full.e007 = lesson('m|7', 'next', 1, 4, 107); // the weakest: 4
    full.e100 = lesson('m|100', 'next', 2, 2, 50); // 4 as well, but older
    expect(lessonCount(full)).toBe(LINEAGE_MAX);
    expect(learn(full, 'm|new', 'pass', 4, 999).slots, 'not stronger').toEqual([]);
    const taken = learn(full, 'm|new', 'pass', 4.5, 999);
    expect(taken.slots).toEqual(['e100']);
    expect(lessonCount(taken.lineage)).toBe(LINEAGE_MAX);
    expect(lessonFor(taken.lineage, 'm|100')).toBeNull();
  });

  it('a lesson Willow played: counted; proved worse, one confirmation less, and gone at none', () => {
    const l: Lineage = { e004: lesson('b|x', 'b:-', 2, 3, 1) };
    expect(used(l, 'b|x', 5).lineage.e004).toEqual({ ...lesson('b|x', 'b:-', 2, 3, 5), u: 1 });
    const down = chain(l, [x => confirm(x, 'b|x', 'b:-', -1, 6), x => confirm(x, 'b|x', 'b:-', -1, 7)]);
    expect(down).toEqual({ lineage: {}, slots: ['e004'] });
    expect(confirm(l, 'b|x', 'b:mf>in', -1, 6).slots, 'another move').toEqual([]);
    expect(confirm(l, 'b|x', 'b:-', 1, 6).lineage.e004.n).toBe(3);
  });

  it("two devices' copies: theirs as written, with what ours changed brought in", () => {
    const theirs: Lineage = { e000: lesson('k|a', 'k:in', 2, 5, 10), e001: lesson('k|b', 'k:-', 1, 3, 10) };
    const ours: Lineage = { e000: lesson('k|b', 'k:mf', 3, 4, 20), e001: lesson('k|c', 'pass', 1, 2, 20), e002: lesson('k|a', 'k:in', 4, 6, 20) };
    const merged = merge(theirs, ours, ['e000', 'e001', 'e002']);
    expect(merged.lineage).toEqual({
      e000: { ...lesson('k|a', 'k:in', 4, 6, 20) },
      e001: lesson('k|b', 'k:mf', 3, 4, 20), // 12 > 3
      e002: lesson('k|c', 'pass', 1, 2, 20),
    });
    expect([...merged.slots].sort()).toEqual(['e000', 'e001', 'e002']);
    expect(merge(theirs, ours, []).lineage).toBe(theirs);
  });

  it('slots are e000 to e249', () => {
    expect([slotName(0), slotName(249), SLOTS.length]).toEqual(['e000', 'e249', 250]);
  });
});
