// Two letters for each card, the same for both seats: what Willow's lineage names situations and moves with
// (situation.ts, gist.ts; docs/multiplayer/CONTRACT.md §4.19). A being evolved from a landscape is `e` and its
// Will-Power, as its own card is (constants.ts, evolved_<wp>).
import { CARD_DEFS } from '../constants';

export const CODES: Readonly<Record<string, string>> = {
  nest_of_swarm: 'ns', misty_isle: 'mi', smoldering_volcano: 'sv', cavern_of_the_see: 'cv', field_of_imagination: 'fi',
  landscape: 'ls', spike: 'sp', cancel: 'ca', ignite: 'ig', grow: 'gr',
  insect: 'in', merfolk: 'mf', pondus: 'po', cephalodon: 'ce', shroon: 'sh', wasp: 'wa', flyer_token: 'fl',
};

/** The card's code; `xx` for one the game doesn't have, which no lesson then fits. */
export function codeOf(defId: string): string {
  const evolved = /^evolved_(\d{1,2})$/.exec(defId);
  if (evolved && CARD_DEFS[defId]) return `e${evolved[1]}`;
  return CODES[defId] ?? 'xx';
}

/** The codes of these cards, in order, so that the same cards always read the same. */
export const codesOf = (defIds: readonly string[]): string[] => defIds.map(codeOf).sort();
