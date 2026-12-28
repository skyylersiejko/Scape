// The log as a player reads it (src/ui/logText.ts): every kind of line the game writes, from both
// seats, and every line of whole random games. Names are text and never take part in the wording.
import { describe, expect, it } from 'vitest';
import type { GameState } from '../../src/types';
import type { Uid } from '../../src/game/actions/types';
import { CARD_DEFS } from '../../src/game/constants';
import { logText, type LogReader } from '../../src/ui/logText';
import { playGame } from '../legal/games';

const ME = 'u-bo';
/** The other id begins with mine: neither may be cut out of the other. */
const THEM = 'u-bo2';
const reader = (over: Partial<LogReader> = {}): LogReader => ({
  me: ME, them: THEM, name: 'Juno', card: id => ({ c12: "Juno's Pondus", c7: 'your Merfolk' })[id] ?? null, ...over,
});

/** The game's line about a player ($), as I read it when I am that player, and when Juno is. Once: the same for both. */
const LINES: ReadonlyArray<readonly [line: string, mine: string, theirs?: string]> = [
  ['Game started!', 'Game started!'],
  ['--- Turn 9: $ ---', 'Turn 9: your turn', "Turn 9: Juno's turn"],
  ['$ drew 1 card(s).', 'You drew 1 card.', 'Juno drew 1 card.'],
  ['$ drew 3 card(s).', 'You drew 3 cards.', 'Juno drew 3 cards.'],
  ['$ played a Landscape.', 'You played a Landscape.', 'Juno played a Landscape.'],
  ['$ played Insect (exhausted 1 landscape(s)) — on stack.', 'You played Insect for 1 landscape.', 'Juno played Insect for 1 landscape.'],
  ['$ played Shroon (exhausted 5 landscape(s)) — on stack.', 'You played Shroon for 5 landscapes.', 'Juno played Shroon for 5 landscapes.'],
  ['$ cast Grow — on stack.', 'You cast Grow.', 'Juno cast Grow.'],
  ['$ cast Ignite → opponent — on stack.', 'You cast Ignite at Juno.', 'Juno cast Ignite at you.'],
  ['$ cast Spike → c12 — on stack.', "You cast Spike at Juno's Pondus.", "Juno cast Spike at Juno's Pondus."],
  ['$ cast Spike → c7 — on stack.', 'You cast Spike at your Merfolk.', 'Juno cast Spike at your Merfolk.'],
  ['$ cast Spike → c99 — on stack.', 'You cast Spike at a being.', 'Juno cast Spike at a being.'],
  ['Priority timed out — auto-passed.', 'Priority timed out — auto-passed.'],
  ['Merfolk entered the battlefield.', 'Merfolk entered the battlefield.'],
  ['Cancel countered Spike.', 'Cancel countered Spike.'],
  ['⚔ STACK WAR: $ draws a card for playing the last card.', '⚔ STACK WAR: You draw a card for playing the last card.', '⚔ STACK WAR: Juno draws a card for playing the last card.'],
  ['Combat resolved.', 'Combat resolved.'],
  ['$ chose additive unblocked damage.', 'You chose additive damage.', 'Juno chose additive damage.'],
  ['$ sacrificed a Landscape for 1 WP.', 'You sacrificed a Landscape for 1 WP.', 'Juno sacrificed a Landscape for 1 WP.'],
  ['$ used Ancient: Nest of Swarm.', 'You used Nest of Swarm.', 'Juno used Nest of Swarm.'],
  ['$ used Misty Isle — damage prevented this turn.', 'You used Misty Isle — damage prevented this turn.', 'Juno used Misty Isle — damage prevented this turn.'],
  ['$ recycles a card.', 'You recycle a card.', 'Juno recycles a card.'],
  ['$ exiled a Cancel for a new Ancient.', 'You exiled a Cancel for a new Ancient.', 'Juno exiled a Cancel for a new Ancient.'],
  ['$ discarded three cards for a new one.', 'You discarded three cards for a new one.', 'Juno discarded three cards for a new one.'],
  ['$ gets 3 WP back: the Spike makes both Cancels free.', 'You get 3 WP back: the Spike makes both Cancels free.', 'Juno gets 3 WP back: the Spike makes both Cancels free.'],
  ['Ignite deals 3: 1 more for the other Ignite of this stack.', 'Ignite deals 3: 1 more for the other Ignite of this stack.'],
  ['🌱 $ has played no landscape for three turns: one comes from the deck, exhausted.', '🌱 You have played no landscape for three turns: one comes from the deck, exhausted.', '🌱 Juno has played no landscape for three turns: one comes from the deck, exhausted.'],
  ['🍃 $ has cast nothing for three turns and draws a card more.', '🍃 You have cast nothing for three turns and draw a card more.', '🍃 Juno has cast nothing for three turns and draws a card more.'],
  ['🌿 TWO FOR A CARD: $ gave up two of the same name (Insect) and drew a card.', '🌿 TWO FOR A CARD: You gave up two of the same name (Insect) and drew a card.', '🌿 TWO FOR A CARD: Juno gave up two of the same name (Insect) and drew a card.'],
  ['$ placed Landscape in the Ritual Zone (1 card(s)).', 'You placed Landscape in the Ritual Zone (1 card).', 'Juno placed Landscape in the Ritual Zone (1 card).'],
  ['$ placed Grow in the Ritual Zone (2 card(s)).', 'You placed Grow in the Ritual Zone (2 cards).', 'Juno placed Grow in the Ritual Zone (2 cards).'],
  ['🚫 VOID CANCEL: $ loses the whole yard: it is exiled.', '🚫 VOID CANCEL: You lose the whole yard: it is exiled.', '🚫 VOID CANCEL: Juno loses the whole yard: it is exiled.'],
  ['🔥 FLAME WAVE: $ loses a landscape.', '🔥 FLAME WAVE: You lose a landscape.', '🔥 FLAME WAVE: Juno loses a landscape.'],
  ['🔥 FLAME WAVE: $ has no landscape to lose.', '🔥 FLAME WAVE: You have no landscape to lose.', '🔥 FLAME WAVE: Juno has no landscape to lose.'],
  ['🔥 IGNITE SURGE: $ chooses a target for an Ignite that deals 3.', '🔥 IGNITE SURGE: You choose a target for an Ignite that deals 3.', '🔥 IGNITE SURGE: Juno chooses a target for an Ignite that deals 3.'],
  ['🦅 FLOCK CONTROL: $ chooses which being of the other side to take.', '🦅 FLOCK CONTROL: You choose which being of the other side to take.', '🦅 FLOCK CONTROL: Juno chooses which being of the other side to take.'],
  ['⭐ POWER SUMMON: $ gets a 2/2 Merfolk.', '⭐ POWER SUMMON: You get a 2/2 Merfolk.', '⭐ POWER SUMMON: Juno gets a 2/2 Merfolk.'],
  ['🌱 CULTIVATE: $ gets Merfolk back from the yard, exhausted.', '🌱 CULTIVATE: You get Merfolk back from the yard, exhausted.', '🌱 CULTIVATE: Juno gets Merfolk back from the yard, exhausted.'],
  ['🌀 EVOLVE: $ pays 3 WP, and a landscape becomes a 3/1 being.', '🌀 EVOLVE: You pay 3 WP, and a landscape becomes a 3/1 being.', '🌀 EVOLVE: Juno pays 3 WP, and a landscape becomes a 3/1 being.'],
  ['🌿 NOURISH: $ gives up Merfolk for a landscape from the yard.', '🌿 NOURISH: You give up Merfolk for a landscape from the yard.', '🌿 NOURISH: Juno gives up Merfolk for a landscape from the yard.'],
  ['💀 LAST BREATH: $ has 1 WP now and no yard: it is exiled. Nothing deals damage for the rest of this turn.', '💀 LAST BREATH: You have 1 WP now and no yard: it is exiled. Nothing deals damage for the rest of this turn.', '💀 LAST BREATH: Juno has 1 WP now and no yard: it is exiled. Nothing deals damage for the rest of this turn.'],
  ['🌟 ANCIENT SACRIFICE: $ draws three cards, then one card goes to the yard.', '🌟 ANCIENT SACRIFICE: You draw three cards, then one card goes to the yard.', '🌟 ANCIENT SACRIFICE: Juno draws three cards, then one card goes to the yard.'],
  ['$ Ritual Ignite deals 4 damage to target!', 'Your Ritual Ignite deals 4 damage!', "Juno's Ritual Ignite deals 4 damage!"],
  ['📚 STUDY: $ takes 6 damage for casting Spike from the yard. The card leaves the game afterwards.', '📚 STUDY: You take 6 damage for casting Spike from the yard. The card leaves the game afterwards.', '📚 STUDY: Juno takes 6 damage for casting Spike from the yard. The card leaves the game afterwards.'],
  ['⚡ $ hit 0 WP: the stack is emptied (1 card to the yard).', '⚡ You hit 0 WP: the stack is emptied (1 card to the yard).', '⚡ Juno hit 0 WP: the stack is emptied (1 card to the yard).'],
  ['⚡ $ is at 0 WP and may strike a final blow.', '⚡ You are at 0 WP and may strike a final blow.', '⚡ Juno is at 0 WP and may strike a final blow.'],
  ['⚡ FINAL BLOW: Both players at 0 WP! $ wins!', '⚡ FINAL BLOW: Both players at 0 WP! You win!', '⚡ FINAL BLOW: Both players at 0 WP! Juno wins!'],
  ['⚡ FINAL BLOW: $ put the last card on the stack and wins!', '⚡ FINAL BLOW: You put the last card on the stack and win!', '⚡ FINAL BLOW: Juno put the last card on the stack and wins!'],
  ['⚡ FINAL BLOW: $ wins!', '⚡ FINAL BLOW: You win!', '⚡ FINAL BLOW: Juno wins!'],
  ['$ WINS!', 'You win!', 'Juno wins!'],
];

describe('the log in words', () => {
  for (const [line, mine, theirs = mine] of LINES) {
    it(line, () => {
      expect(logText(line.replace('$', ME), reader())).toBe(mine);
      expect(logText(line.replace('$', THEM), reader())).toBe(theirs);
    });
  }

  it('a name is only ever put in, whatever it says', () => {
    for (const name of ['$& $1', '<img src=x onerror=alert(1)>', 'is at 0 WP WINS! 1 card(s)', 'c12 → opponent', 'bo']) {
      expect(logText(`${THEM} drew 1 card(s).`, reader({ name }))).toBe(`${name} drew 1 card.`);
      expect(logText(`${THEM} WINS!`, reader({ name }))).toBe(`${name} wins!`);
      expect(logText(`${ME} cast Ignite → opponent — on stack.`, reader({ name }))).toBe(`You cast Ignite at ${name}.`);
      expect(logText(`${ME} cast Spike → c12 — on stack.`, reader({ card: () => `${name}'s Pondus` }))).toBe(`You cast Spike at ${name}'s Pondus.`);
    }
  });

  it('ids with the signs of a pattern in them are read as written', () => {
    expect(logText('a.b+c drew 1 card(s).', reader({ me: 'a.b+c' }))).toBe('You drew 1 card.');
    expect(logText('aXb+c drew 1 card(s).', reader({ me: 'a.b+c' }))).toBe('aXb+c drew 1 card.');
  });

  it('in whole random games no line shows an id, "(s)", an arrow or a "---", from either seat', () => {
    const kinds = new Set<string>();
    for (const style of ['natural', 'wild'] as const) {
      for (let seed = 1; seed <= 6; seed++) {
        for (const s of playGame(seed, style)) {
          for (const me of [s.player1, s.player2]) {
            const them = me === s.player1 ? s.player2 : s.player1;
            const lines = s.log.map(line => logText(line, { me, them, name: 'Juno', card: id => owned(s, me, id) }));
            for (const line of lines) {
              expect(line).not.toMatch(/alice1|bob2|\bc\d+\b|\(s\)|→|---|undefined|null/);
              kinds.add(line.replace(/\d+/g, '#'));
            }
          }
        }
      }
    }
    expect(kinds.size).toBeGreaterThan(100);
  }, 30_000);
});

/** The card `id` as the screen calls it, where it is now (GameScreen's loggedCard). */
function owned(s: GameState, me: Uid, id: string): string | null {
  for (const ps of [s.p1State, s.p2State]) {
    const card = [ps.battlefield, ps.yard, ps.exile, ps.hand, ps.limbo, ps.ritualZone, ps.deck].flat().find(c => c.id === id);
    if (card) return `${ps.uid === me ? 'your' : "Juno's"} ${CARD_DEFS[card.defId].name}`;
  }
  return null;
}
