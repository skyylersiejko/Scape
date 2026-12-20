// The game's log as a player reads it.
//
// The log is part of the game's state and the same for both players, so the engine writes players
// and cards into it by their ids: "<uid> drew 1 card(s).", "<uid> cast Spike → c68 — on stack.".
// Who "You" are and what a card is called is decided here, on the screen. The state keeps every
// line as the engine wrote it.
import type { Uid } from '../game/actions/types';

export interface LogReader {
  readonly me: Uid;
  readonly them: Uid;
  /** What the other player is called. */
  readonly name: string;
  /** What to call a card that a line names by its id ("your Insect"); null: no such card. */
  readonly card: (id: string) => string | null;
}

// The reader, the other player and a card's name while a line is put into words. They are put in
// last, so that no rule below ever reads, or changes, a word of a name.
const ME = '\uE000';
const THEM = '\uE001';
const CARD = '\uE002';

const RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/^--- Turn (\d+): \uE000 ---$/, 'Turn $1: your turn'],
  [/^--- Turn (\d+): \uE001 ---$/, `Turn $1: ${THEM}'s turn`],
  // The engine writes about a player in the third person.
  [/\uE000 is at 0 WP/, `${ME} are at 0 WP`],
  [/\uE000 (draw|take)s /, `${ME} $1 `],
  [/\uE000 WINS!/, `${ME} win!`],
  [/\uE001 WINS!/, `${THEM} wins!`],
  [/\uE000 wins!/, `${ME} win!`],
  [/(\uE000 put the last card on the stack and) wins!/, '$1 win!'],
  [/(\uE000 sacrificed) their Ancient/, '$1 your Ancient'],
  [/^\uE000 (Ritual Ignite deals \d+ damage) to target!$/, 'Your $1!'],
  [/^\uE001 (Ritual Ignite deals \d+ damage) to target!$/, `${THEM}'s $1!`],
  [/ used Ancient: /, ' used '],
  // "Opponent" is said from the side of the one who acted.
  [/^(\uE000 .*) — opponent recycled a card\.$/, `$1: ${THEM} recycled a card.`],
  [/^(\uE001 .*) — opponent recycled a card\.$/, '$1: you recycled a card.'],
  [/^(\uE000 .*) — exiled opponent's yard\.$/, `$1: ${THEM}'s yard is exiled.`],
  [/^(\uE001 .*) — exiled opponent's yard\.$/, '$1: your yard is exiled.'],
  [/ chose (\w+) unblocked damage\.$/, ' chose $1 damage.'],
  [/ \(exhausted (\d+ landscape\(s\))\) — on stack\.$/, ' for $1.'],
  [/ — on stack\.$/, '.'],
  [/\b1 (card|landscape)\(s\)/g, '1 $1'],
  [/\b(card|landscape)\(s\)/g, '$1s'],
];

/** Plain text, not HTML: escape it before it goes into a template. */
export function logText(line: string, reader: LogReader): string {
  const { me, them } = reader;
  // The longer id first, so that an id that begins the other one never cuts it short.
  const ids = [me, them].filter((id) => id !== '').sort((a, b) => b.length - a.length)
    .map((id) => id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  let text = ids.length === 0 ? line : line.replace(new RegExp(ids.join('|'), 'g'), (id) => (id === me ? ME : THEM));

  let card = '';
  text = text.replace(/ → (\S+)(?= — on stack\.$)/, (_, target: string) => {
    if (target === ME || (target === 'opponent' && text[0] === THEM)) return ' at you';
    if (target === THEM || target === 'opponent') return ` at ${THEM}`;
    card = reader.card(target) ?? 'a being';
    return ` at ${CARD}`;
  });

  for (const [from, to] of RULES) text = text.replace(from, to);
  const names: Record<string, string> = { [ME]: 'You', [THEM]: reader.name, [CARD]: card };
  return text.replace(/[\uE000-\uE002]/g, (which) => names[which]);
}
