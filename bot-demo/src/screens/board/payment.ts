// The sums of a price paid with cards in play: what is given up has to be worth it exactly (a spell or a
// being of the yard, dialogs.ts). Pure functions; the rules themselves decide in the end (game/legal.ts).
import type { CardInstance } from '../../types';

/** Every amount that some of `amounts` come to together, up to `most`; 0 is always one. */
function sums(amounts: readonly number[], most: number): ReadonlySet<number> {
  let reached = new Set([0]);
  for (const n of amounts) reached = new Set([...reached, ...[...reached].map(sum => sum + n).filter(sum => sum <= most)]);
  return reached;
}

/** The cards that can be given up besides the `ticked` ones so that all are worth `need` in the end; the ticked ones too, which can be taken back. */
export function canStillPay(
  cards: readonly CardInstance[], ticked: readonly string[], need: number, worth: (c: CardInstance) => number,
): ReadonlySet<string> {
  const left = need - cards.filter(c => ticked.includes(c.id)).reduce((sum, c) => sum + worth(c), 0);
  const free = cards.filter(c => !ticked.includes(c.id));
  return new Set([
    ...ticked,
    ...free.filter(c => sums(free.filter(o => o !== c).map(worth), left).has(left - worth(c))).map(c => c.id),
  ]);
}

/** The cards of the one way there is to pay `need`, copies in the same condition (`kind`) being alike; null when there are several, or none. */
export function onlyWay(
  cards: readonly CardInstance[], need: number, worth: (c: CardInstance) => number, kind: (c: CardInstance) => string,
): string[] | null {
  const alike = new Map<string, CardInstance[]>();
  for (const c of cards.filter(card => worth(card) > 0)) alike.set(kind(c), [...(alike.get(kind(c)) ?? []), c]);
  const kinds = [...alike.values()];
  const ways: string[][] = [];
  const pay = (at: number, left: number, given: readonly string[]): void => {
    if (ways.length > 1) return;
    if (left === 0) ways.push([...given]);
    else if (at < kinds.length) {
      const each = worth(kinds[at][0]);
      for (let n = 0; n <= kinds[at].length && n * each <= left; n++) pay(at + 1, left - n * each, [...given, ...kinds[at].slice(0, n).map(c => c.id)]);
    }
  };
  pay(0, need, []);
  return ways.length === 1 ? ways[0] : null;
}
