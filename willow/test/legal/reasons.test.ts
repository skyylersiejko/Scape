// responseReasons: when auto-pass must stop. Every reason from a hand-built window, and
// then the same window with one detail changed, where that reason is gone. What is listed
// is all there is: every row checks the whole answer, in both seats.
import { describe, expect, it } from 'vitest';
import { responseReasons, type ResponseReason } from '../../src/game/legal';
import { getPending } from '../../src/game/pending';
import { STRANGER, other } from '../reducer/fixtures';
import { ONLINE, SEATS, changed, position, times, type Spec } from './positions';

interface Row {
  when: string;
  spec: Spec;
  stop: ResponseReason[];
  /** The same window but for this detail: [the detail, the change, what is left to stop for]. */
  but: Array<[string, Spec, ResponseReason[]]>;
}

/** The opponent's Pondus on the stack: a window in which nothing can go wrong. */
const QUIET: Spec = { stack: [['opp', 'pondus']] };
/** The same on my own turn, with my own Pondus. */
const MY_TURN: Spec = { turn: 'me', stack: [['me', 'pondus']] };
/** The opponent's Pondus attacks me. */
const ATTACKED: Spec = { opp: { field: ['pondus'] }, attackers: ['pondus'] };

const ROWS: Record<ResponseReason, Row[]> = {
  spell: [
    {
      when: 'a spell I can pay for',
      spec: { ...QUIET, me: { wp: 3, hand: ['spike'] } },
      stop: ['spell'],
      but: [
        ['one WP short', { me: { wp: 2 } }, []],
        ['it is in the yard', { me: { hand: [], yard: ['spike'] } }, []],
        ['it is a being, and not my turn', { me: { hand: ['insect'], field: ['landscape'] } }, []],
      ],
    },
    {
      when: 'any spell counts, also a Cancel over my own card alone',
      spec: { turn: 'me', me: { hand: ['cancel'] }, stack: [['me', 'pondus']] },
      stop: ['spell'],
      but: [
        ['2 WP', { me: { wp: 2 } }, []],
        ['nothing is on the stack: it has no card to take', { turn: 'opp', at: 'pre-damage', stack: [] }, []],
        // A pass brings the empty stack that these need.
        ['a being, also as the fifth card', { stack: times(4, 'pondus').map(x => ['me', x] as const), me: { hand: ['insect'], field: ['landscape'] } }, []],
        ['a landscape, also the tenth', { me: { hand: ['landscape'], field: times(9, 'landscape') } }, []],
      ],
    },
  ],

  spellAfterSacrifice: [
    {
      when: 'a Spike at 1 WP, with two landscapes to give up',
      spec: { ...QUIET, me: { wp: 1, hand: ['spike'], field: ['landscape', 'landscape*'] } },
      stop: ['spellAfterSacrifice'],
      but: [
        ['only one landscape', { me: { field: ['landscape'] } }, []],
        ['3 WP: no sacrifice needed', { me: { wp: 3 } }, ['spell']],
      ],
    },
    {
      when: 'the landscape to give up is in the ritual zone',
      spec: { ...QUIET, me: { wp: 2, hand: ['spike'], zone: ['landscape'] } },
      stop: ['spellAfterSacrifice'],
      but: [
        ['the zone is empty', { me: { zone: [] } }, []],
      ],
    },
  ],

  ability: [
    {
      when: 'Last Breath at 1 WP, which saves a being',
      spec: { ...ATTACKED, at: 'pre-damage', me: { wp: 1, yard: times(10, 'insect'), field: ['merfolk'] }, blocks: [['merfolk', 'pondus']] },
      stop: ['ability'],
      but: [
        ['at 10 WP it would cost nine', { me: { wp: 10 } }, []],
        ['nine cards in the yard', { me: { yard: times(9, 'insect') } }, []],
        ['nobody attacks', { attackers: [], blocks: [] }, []],
      ],
    },
    {
      when: 'a Misty Isle before damage that is about to be dealt',
      spec: { ...ATTACKED, at: 'pre-damage', me: { ancient: 'misty_isle' } },
      stop: ['ability'],
      but: [
        ['nobody attacks: it can wait', { attackers: [] }, []],
        ['the attack is mine: preventing its damage only costs me', { turn: 'me', me: { ancient: 'misty_isle', field: ['pondus'] }, opp: { field: [] } }, []],
        ['over a card that does me nothing', { ...QUIET, at: 'play1', attackers: [] }, []],
        ['over an Ignite', { stack: [['opp', 'ignite']], at: 'play1', attackers: [] }, ['ability']],
        ['a Field of Imagination is as good afterwards', { me: { ancient: 'field_of_imagination', hand: ['insect'] } }, []],
        ['so is a Cavern of the See', { me: { ancient: 'cavern_of_the_see' }, opp: { hand: ['insect'] } }, []],
      ],
    },
    {
      when: 'a Smoldering Volcano at an attacker before its damage',
      spec: { at: 'pre-damage', me: { ancient: 'smoldering_volcano' }, opp: { field: ['pondus'] }, attackers: ['pondus'] },
      stop: ['ability'],
      but: [
        ['it does not attack', { attackers: [] }, []],
        ['it would live', { opp: { field: ['cephalodon'] }, attackers: ['cephalodon'] }, []],
        ['it would win now', { opp: { wp: 3, field: ['cephalodon'] }, attackers: ['cephalodon'] }, ['ability']],
      ],
    },
    {
      when: 'an attack is declared, and the Insects of my Nest of Swarm could block it: they have to come before the blocks',
      spec: { ...ATTACKED, at: 'attacked', me: { ancient: 'nest_of_swarm' } },
      stop: ['ability'],
      but: [
        ['the attacker flies', { opp: { field: ['wasp'] }, attackers: ['wasp'] }, []],
        ['nobody attacks yet', { at: 'pre', attackers: [] }, []],
        ['the attack is mine', { turn: 'me', me: { ancient: 'nest_of_swarm', field: ['pondus'] }, opp: { field: ['merfolk'] } }, []],
        ['the blocks are over', { at: 'pre-damage' }, []],
        ['no Nest, but a Spike in the yard at the attacker: it does as much in the window before the damage', { me: { ancient: undefined, yard: ['spike'], field: times(3, 'landscape') } }, []],
      ],
    },
    {
      when: 'my Grow on the stack brings a new Ancient, and the Nest of Swarm that I have is gone by then: its Insects have to come now',
      spec: { ...MY_TURN, stack: [['me', 'grow']], me: { ancient: 'nest_of_swarm' } },
      stop: ['ability'],
      but: [
        ['a Smoldering Volcano, which would do damage', { me: { ancient: 'smoldering_volcano' } }, ['ability']],
        ['a Misty Isle with no damage about', { me: { ancient: 'misty_isle' } }, []],
        ['no Ancient', { me: { ancient: undefined } }, []],
        ["the Grow is the opponent's", { stack: [['opp', 'grow']] }, []],
        ['their Cancel lies over it', { stack: [['me', 'grow'], ['opp', 'cancel']] }, []],
        ['the Grow lies under another card', { stack: [['me', 'grow'], ['me', 'pondus']] }, ['ability']],
        ['a Grow of each: an Ancient Stasis, and I keep the Nest', { stack: [['me', 'grow'], ['opp', 'grow']] }, []],
      ],
    },
    {
      when: "a Grow in the yard over the opponent's Grow: an Ancient Stasis, and they choose no new one",
      spec: { stack: [['opp', 'grow']], me: { wp: 10, yard: ['grow'], field: times(3, 'landscape') } },
      stop: ['ability'],
      but: [
        ['they still have one: they keep it, which is one as well', { opp: { ancient: 'misty_isle' } }, []],
        ["the Grow under it is mine", { turn: 'me', stack: [['me', 'grow']] }, []],
      ],
    },
    {
      when: 'a Cancel in the hand, for a new Ancient: a Misty Isle before damage',
      spec: { ...ATTACKED, at: 'pre-damage', me: { hand: ['cancel'] } },
      stop: ['ability'],
      but: [
        ['nobody attacks', { attackers: [] }, []],
        ['another card', { me: { hand: ['grow'], wp: 2 } }, ['danger']],
        ['it would take my last WP', { me: { wp: 3 } }, ['danger']],
        ['with a landscape to give up first I live', { me: { wp: 3, field: ['landscape'] } }, ['ability', 'danger']],
      ],
    },
    {
      when: 'a Cancel in the hand, for a Smoldering Volcano that wins at once',
      spec: { at: 'pre-damage', me: { hand: ['cancel'] }, opp: { wp: 3 } },
      stop: ['ability'],
      but: [
        ['the opponent has one WP more', { opp: { wp: 4 } }, []],
        ['another card', { me: { hand: ['grow'], wp: 2 } }, []],
        ['it would take my last WP', { me: { wp: 3 } }, []],
      ],
    },
    {
      when: 'a Cancel in the hand, for the fifth Field of Imagination',
      spec: { at: 'pre-damage', me: { hand: ['cancel'] }, over: { p1FieldOfImaginationSacCount: 4, p2FieldOfImaginationSacCount: 4 } },
      stop: ['ability'],
      but: [['for the fourth', { over: { p1FieldOfImaginationSacCount: 3, p2FieldOfImaginationSacCount: 3 } }, []]],
    },
    {
      when: 'a Grow in the yard that could be studied for a being alone, and brings my tenth landscape',
      spec: { at: 'pre-damage', me: { yard: ['grow'], field: [...times(9, 'landscape'), 'pondus'], deck: ['landscape'] } },
      stop: ['ability'],
      but: [
        ['my ninth', { me: { field: [...times(8, 'landscape'), 'pondus'] } }, []],
        ['it costs landscapes', { me: { field: times(9, 'landscape') } }, []],
        ['no landscape is left in the deck', { me: { deck: ['merfolk'] } }, []],
      ],
    },
    {
      when: 'a Cancel in the yard that could be studied, and takes the card on the stack',
      spec: { ...QUIET, me: { yard: ['cancel'], field: ['pondus'] } },
      stop: ['ability'],
      but: [
        ['nothing in play is worth its 3', { me: { field: ['merfolk'] } }, []],
        ["it saves my Pondus from the opponent's Cancel, for three landscapes and not for a Pondus like it", { me: { field: ['pondus', ...times(3, 'landscape')] }, stack: [['me', 'pondus'], ['opp', 'cancel']] }, ['ability']],
        ['... also from the lower of two', { me: { field: ['pondus', ...times(3, 'landscape')] }, stack: [['me', 'pondus'], ['opp', 'cancel'], ['opp', 'ignite']] }, ['ability']],
        ['... with a Pondus alone it would only take one for the other', { stack: [['me', 'pondus'], ['opp', 'cancel']] }, []],
        ['its damage would finish me', { me: { wp: 6 } }, []],
        ['with a landscape to give up first I live', { me: { wp: 6, field: ['pondus', 'landscape'] } }, ['ability']],
        ['a Spike does the same later', { me: { yard: ['spike'] } }, []],
        ['a Spike that wins now', { me: { yard: ['spike'] }, opp: { wp: 4 } }, ['ability']],
        ['a Spike that would be the fifth card on the stack draws a card', { me: { yard: ['spike'] }, stack: times(4, 'pondus').map(x => ['opp', x] as const) }, ['ability']],
      ],
    },
    {
      when: "a Cancel in the yard that could be studied at the opponent's Shroon, under my own Ignite on the stack",
      spec: { stack: [['opp', 'shroon'], ['me', 'ignite']], me: { yard: ['cancel'], field: ['pondus'] } },
      stop: ['ability'],
      but: [['only my own card is on the stack: taking it gains me nothing', { stack: [['me', 'ignite']] }, []]],
    },
    {
      when: "a Spike in the yard that wins now, in the opponent's turn with nothing on the stack",
      spec: { at: 'play1', me: { yard: ['spike'], field: times(3, 'landscape') }, opp: { wp: 4 } },
      stop: ['ability'],
      but: [['one WP more: it does the same later', { opp: { wp: 5 } }, []]],
    },
    {
      when: 'an Ignite in the yard that could be studied, and kills an attacker before its damage',
      spec: { at: 'pre-damage', me: { yard: ['ignite'], field: ['landscape'] }, opp: { field: ['merfolk'] }, attackers: ['merfolk'] },
      stop: ['ability'],
      but: [
        ['it does not attack', { attackers: [] }, []],
        ['it would live', { opp: { field: ['pondus'] }, attackers: ['pondus'] }, []],
        ['it is my own', { turn: 'me', me: { field: ['landscape', 'merfolk'] }, opp: { field: [] } }, []],
      ],
    },
    {
      when: 'the fifth Field of Imagination at 0 WP, with a landscape to give up for the 1 WP it needs',
      spec: {
        ...QUIET, me: { wp: 0, ancient: 'field_of_imagination', field: ['landscape'] },
        over: { p1FieldOfImaginationSacCount: 4, p2FieldOfImaginationSacCount: 4 },
      },
      stop: ['ability', 'danger'],
      but: [['no landscape', { me: { field: [] } }, ['danger']]],
    },
  ],

  ritualFires: [
    {
      when: 'two landscapes in the ritual zone: a card for them',
      spec: { ...QUIET, me: { zone: ['landscape', 'landscape'] } },
      stop: ['ritualFires'],
      but: [
        ['one there and one to add: that takes two moves', { me: { zone: ['landscape'], field: ['landscape'] } }, []],
        ['both on the battlefield: that takes three', { me: { zone: [], field: ['landscape', 'landscape'] } }, []],
      ],
    },
    {
      when: 'a Wasp in the ritual zone and one to add on my turn, with a being to take: Flock Control',
      spec: { ...MY_TURN, me: { zone: ['wasp'], field: ['wasp'] }, opp: { field: ['insect'] } },
      stop: ['ritualFires'],
      but: [
        ['a Merfolk to add', { me: { field: ['merfolk'] } }, []],
        ['the opponent has no being', { opp: { field: ['landscape'] } }, []],
        ["on the opponent's turn", { turn: 'opp' }, []],
      ],
    },
    {
      when: 'a Cancel with nothing to take, and five cards in my yard, on my turn: Void Cancel',
      spec: { turn: 'me', at: 'pre-damage', me: { wp: 4, hand: ['cancel'], yard: times(5, 'insect') } },
      stop: ['ritualFires'],
      but: [
        ['four cards', { me: { yard: times(4, 'insect') } }, []],
        ['it can\'t be paid for', { me: { wp: 2 } }, []],
        ["on the opponent's turn", { turn: 'opp' }, []],
      ],
    },
  ],

  block: [
    {
      when: 'a being that can block',
      spec: { ...ATTACKED, at: 'blocks', me: { field: ['merfolk'] } },
      stop: ['block'],
      but: [
        ['it is tapped', { me: { field: ['merfolk*'] } }, []],
        ['the attacker flies', { opp: { field: ['wasp'] }, attackers: ['wasp'] }, []],
        ['it blocks that attacker already: until I say Done Blocking I can take it back', { blocks: [['merfolk', 'pondus']] }, ['block']],
        ['the blocks are over', { at: 'pre-damage' }, []],
      ],
    },
    {
      when: 'a being that blocks one attacker and could block another',
      spec: { at: 'blocks', me: { field: ['merfolk'] }, opp: { field: ['pondus', 'insect'] }, attackers: ['pondus', 'insect'], blocks: [['merfolk', 'pondus']] },
      stop: ['block'],
      but: [
        ['the other does not attack, but the block can be taken back', { attackers: ['pondus'] }, ['block']],
        ['the same, and nothing is blocked by a being that is tapped', { me: { field: ['merfolk*'] }, blocks: [] }, []],
      ],
    },
    {
      when: 'a Wasp that can come back from the ritual zone',
      spec: { ...ATTACKED, at: 'blocks', me: { zone: ['wasp'] } },
      stop: ['block'],
      but: [
        ['a landscape in the zone', { me: { zone: ['landscape'] } }, []],
        ['it is tapped, and comes back as it is', { me: { zone: ['wasp*'] } }, []],
      ],
    },
  ],

  danger: [
    {
      when: 'a lethal Ignite, and a landscape that would save me',
      spec: { me: { wp: 2, field: ['landscape'] }, stack: [['opp', 'ignite']] },
      stop: ['danger'],
      but: [
        ['one WP more', { me: { wp: 3 } }, []],
        ['nothing can save me: still my call', { me: { field: [] } }, ['danger']],
      ],
    },
    {
      when: 'my own Ignite is about to win',
      spec: { turn: 'me', opp: { wp: 2 }, stack: [['me', 'ignite']] },
      stop: ['danger'],
      but: [
        ['the opponent has one WP more', { opp: { wp: 3 } }, []],
        ['the opponent could still strike a final blow: it looks the same to me', { opp: { hand: ['ignite'], field: ['landscape'] } }, ['danger']],
      ],
    },
    {
      when: 'I have paid my last WP, and lose when the stack has resolved',
      spec: { ...QUIET, me: { wp: 0 } },
      stop: ['danger'],
      but: [['1 WP', { me: { wp: 1 } }, []]],
    },
    {
      when: 'combat damage that is lethal because the attacker multiplies it',
      spec: {
        at: 'pre-damage', me: { wp: 12, field: ['landscape'] }, opp: { field: ['pondus', 'cephalodon'] }, attackers: ['pondus', 'cephalodon'],
        over: { damageMode: 'multiplicative' },
      },
      stop: ['danger'],
      but: [
        ['one WP more', { me: { wp: 13 } }, []],
        ['it is added up', { over: { damageMode: 'additive' } }, []],
      ],
    },
    {
      when: 'a Spike at one of my two Merfolk, which I could give up for a card together',
      spec: { me: { field: ['merfolk', 'merfolk'] }, stack: [['opp', 'spike', 'merfolk']] },
      stop: ['danger'],
      but: [
        ['one Merfolk', { me: { field: ['merfolk'] } }, []],
        ['one of them and an Insect', { me: { field: ['merfolk', 'insect'] } }, []],
        ['one is in the ritual zone already', { me: { field: ['merfolk'], zone: ['merfolk'] } }, ['danger']],
        ['a Cancel of mine is on top of it', { stack: [['opp', 'spike', 'merfolk'], ['me', 'cancel']] }, []],
      ],
    },
    {
      when: 'Flame Wave (Ignite, Ignite, Grow) is about to take a landscape I could give up myself',
      spec: { me: { field: ['landscape'] }, stack: [['opp', 'ignite'], ['opp', 'ignite'], ['opp', 'grow']] },
      stop: ['danger'],
      but: [['no second Ignite', { stack: [['opp', 'ignite'], ['opp', 'grow']] }, []]],
    },
    {
      when: 'I have no landscape in play any more, and the opponent can end the turn',
      spec: { ...QUIET, me: { had: true } },
      stop: ['danger'],
      but: [
        ['I have never had one', { me: { had: false } }, []],
        ['one lies there', { me: { field: ['landscape'] } }, []],
        ['one waits in the ritual zone', { me: { zone: ['landscape'] } }, []],
        ['on my own turn, which I end myself', MY_TURN, []],
      ],
    },
    {
      when: "with one more card in my yard, my Cancel would exile the opponent's",
      spec: { turn: 'me', me: { field: ['landscape'], yard: times(4, 'insect') }, opp: { yard: ['insect'] }, stack: [['opp', 'ignite'], ['me', 'cancel']] },
      stop: ['danger'],
      but: [
        ['three cards of my hand for a new one will do as well', { me: { field: [], hand: times(3, 'insect') } }, ['danger']],
        ['it takes them and the landscape', { me: { hand: times(3, 'insect'), yard: ['insect'] } }, ['danger']],
        ['two cards more are missing', { me: { yard: times(3, 'insect') } }, []],
        ['the opponent has none to exile', { opp: { yard: [] } }, []],
      ],
    },
    {
      when: 'on my turn Flock Control would take the blocker before it deals its damage',
      spec: { turn: 'me', at: 'pre-damage', me: { field: ['wasp', 'wasp', 'merfolk'] }, opp: { field: ['pondus'] }, attackers: ['merfolk'], blocks: [['pondus', 'merfolk']] },
      stop: ['danger'],
      but: [
        ['one Wasp', { me: { field: ['wasp', 'merfolk'] } }, []],
        ['nobody attacks, so it can be taken later', { attackers: [], blocks: [] }, []],
        ["on the opponent's turn", { turn: 'opp', me: { field: ['wasp', 'wasp'] }, attackers: ['pondus'], blocks: [] }, []],
      ],
    },
    {
      when: "the opponent's next move could be a Smoldering Volcano that finishes me, and a landscape would save me",
      spec: { ...QUIET, me: { wp: 3, field: ['landscape'] }, opp: { ancient: 'smoldering_volcano' } },
      stop: ['danger'],
      but: [
        ['one WP more', { me: { wp: 4 } }, []],
        ['it is used', { opp: { ancient: undefined } }, []],
        ['it is another Ancient', { opp: { ancient: 'misty_isle' } }, []],
        ['another one, and a Grow of theirs on the stack, which brings a new one', { opp: { ancient: 'misty_isle' }, stack: [['opp', 'grow']] }, ['danger']],
        ['none, but a card that could be a Cancel for a new one', { opp: { ancient: undefined, hand: ['insect'] } }, ['danger']],
        ['that card, and too little WP for a Cancel', { opp: { ancient: undefined, hand: ['insect'], wp: 3 } }, []],
        ['nothing to give up', { me: { field: [] } }, []],
        ['... but ten cards in the yard: Last Breath would save me', { me: { field: [], yard: times(10, 'insect') } }, ['danger']],
        ['... or seven, and three cards of the hand for them', { me: { field: [], hand: times(3, 'insect'), yard: times(7, 'insect') } }, ['danger']],
        ['... or eight, and two landscapes for them', { me: { wp: 1, field: times(2, 'landscape'), yard: times(8, 'insect') } }, ['danger']],
        ['... seven and two are too few', { me: { wp: 1, field: times(2, 'landscape'), yard: times(7, 'insect') } }, []],
        ['... nine are too few', { me: { field: [], yard: times(9, 'insect') } }, []],
        ['on my own turn, with my card on the stack', MY_TURN, ['danger']],
        ['in the end step too: it needs only priority', { at: 'end' }, ['danger']],
        ['as the turn ends, with two landscapes', { at: 'end', stack: [], me: { field: times(2, 'landscape') } }, ['danger']],
        ['... with one: without it I lose there', { at: 'end', stack: [] }, []],
        ['... with one that would be the tenth card in the yard, for Last Breath', { at: 'end', stack: [], me: { yard: times(9, 'insect') } }, []],
        ['... with one, and ten cards there', { at: 'end', stack: [], me: { yard: times(10, 'insect') } }, ['danger']],
      ],
    },
    {
      when: "the opponent's next moves could complete a ritual with an Ignite",
      spec: { ...QUIET, me: { wp: 3, field: ['landscape'] }, opp: { zone: ['landscape', 'landscape', 'ignite'], field: ['merfolk'] } },
      stop: ['danger'],
      but: [
        ['one WP more', { me: { wp: 4 } }, []],
        ['the last card for it is missing', { opp: { field: [] } }, []],
        ['nothing to give up', { me: { field: [] } }, []],
        ['... but ten cards in the yard: Last Breath would save me', { me: { field: [], yard: times(10, 'insect') } }, ['danger']],
        ['on my own turn', MY_TURN, []],
      ],
    },
    {
      when: "any card of the opponent's hand could be the Ignite that a ritual in their zone still wants",
      spec: { ...QUIET, me: { wp: 3, field: ['landscape'] }, opp: { zone: ['landscape', 'landscape', 'insect'], hand: ['grow'] } },
      stop: ['danger'],
      but: [
        ['it is one: the same to me', { opp: { hand: ['ignite'] } }, ['danger']],
        ['their hand is empty', { opp: { hand: [] } }, []],
        ['one WP more', { me: { wp: 4 } }, []],
      ],
    },
    {
      when: "the opponent's next move could be a ritual Ignite whose target is still open",
      spec: { ...QUIET, me: { wp: 3, field: ['landscape'] }, ritualOf: ['opp', 'Ignite Surge'] },
      stop: ['danger'],
      but: [['one WP more', { me: { wp: 4 } }, []]],
    },
  ],

  decision: [
    {
      when: 'a new Ancient to choose, after Grow',
      spec: { ...QUIET, me: { needsNewAncient: true } },
      stop: ['decision'],
      but: [["the opponent's to choose: the game waits for them", { me: { needsNewAncient: false }, opp: { needsNewAncient: true } }, ['decision']]],
    },
    {
      when: "a ritual's target to choose",
      spec: { ...QUIET, opp: { field: ['pondus'] }, ritualOf: 'me' },
      stop: ['decision'],
      but: [["the opponent's to choose", { ritualOf: 'opp' }, []]],
    },
    {
      when: "a ritual's message has just come up",
      spec: { ...QUIET, over: { pendingRitualPopup: 'STACK WAR' } },
      stop: ['decision'],
      but: [['it is gone', { over: { pendingRitualPopup: undefined } }, []]],
    },
  ],
};

describe.each(SEATS)('responseReasons for %s', (_, me) => {
  const reasons = (spec: Spec): ResponseReason[] => responseReasons(position(spec, me), me, ONLINE);

  describe.each(Object.entries(ROWS).flatMap(([reason, rows]) => rows.map(row => [reason, row.when, row] as const)))('%s: %s', (reason, _when, { spec, stop, but }) => {
    it('stops', () => {
      expect(stop).toContain(reason);
      expect(reasons(spec)).toEqual(stop);
    });

    it.each(but)('but: %s', (_detail, change, want) => {
      expect(reasons(changed(spec, change))).toEqual(want);
    });
  });

  it.each<[string, Spec]>([
    ['stack', QUIET],
    ['stack', MY_TURN],
    ['stack', { at: 'pre-damage', stack: [['opp', 'ignite']] }],
    ['predamage', { at: 'pre-damage' }],
    ['predamage', { at: 'pre-damage', turn: 'me' }],
    ['respond', {}],
    ['respond', { at: 'end' }],
    ['blocks', { ...ATTACKED, at: 'blocks' }],
  ])('nothing to stop for with an empty hand and nothing in play: %s', (kind, spec) => {
    const s = position(spec, me);
    expect(getPending(s)).toEqual({ kind, actors: [me] });
    expect(responseReasons(s, me, ONLINE)).toEqual([]);
    // Nor with what can be done just as well later: landscapes to give up, a Wasp to park, a being to play.
    const later: Spec = { me: { field: ['landscape', 'landscape', ...(kind === 'blocks' ? [] : ['wasp', 'merfolk'])], hand: ['landscape', 'insect', 'pondus'] } };
    expect(reasons(changed(spec, later))).toEqual([]);
  });

  it.each<[string, Spec]>([
    ['main', { turn: 'me' }],
    ['main', { turn: 'me', at: 'attackers', me: { field: ['merfolk'] } }],
    ['early', { turn: 'me', at: 'replenish' }],
    ['damageChoice', { turn: 'me', at: 'pre-damage', me: { field: ['pondus'] }, attackers: ['pondus'], over: { pendingDamageChoice: true } }],
    ['discard', { ...QUIET, discard: 'me', me: { hand: ['insect'] } }],
    ['recycle', { ...QUIET, recycle: 'me', opp: { hand: ['insect'] } }],
    ['pregame', { over: { started: false } }],
  ])('every other wait is a decision: %s', (kind, spec) => {
    const s = position(spec, me);
    expect(getPending(s)!.kind).toBe(kind);
    expect(responseReasons(s, me, ONLINE)).toEqual(['decision']);
  });

  it('a window that is not mine, a stranger and a finished game are a decision too: empty means "pass for me"', () => {
    const s = position({ ...QUIET, holder: 'opp' }, me);
    expect(responseReasons(s, me, ONLINE)).toEqual(['decision']);
    expect(responseReasons(s, other(me), ONLINE)).toEqual([]);
    expect(responseReasons(s, STRANGER, ONLINE)).toEqual(['decision']);
    expect(responseReasons(position({ ...QUIET, over: { winner: me } }, me), me, ONLINE)).toEqual(['decision']);
  });
});
