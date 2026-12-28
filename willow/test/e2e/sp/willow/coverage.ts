import type { Transcript } from './transcript.ts';

type Check = (actions: readonly string[], log: readonly string[]) => boolean;

/**
 * Game features a transcript exercises, read from the scripted player's actions
 * and the game log. It measures how much of the game a seed's golden covers: a
 * change to the engine's randomness makes the same seed play a different game,
 * so when re-recording, try a few seeds (`golden.ts play --seed A --seed B`) and
 * keep one that covers most of these.
 */
export const FEATURES: Readonly<Record<string, Check>> = {
  spike: (a) => a.some((x) => x.startsWith('cast Spike')),
  ignite: (a) => a.some((x) => x.startsWith('cast Ignite')),
  igniteInFight: (a) => a.some((x) => /^cast Ignite .* before the damage$/.test(x)),
  grow: (a) => a.some((x) => x.startsWith('cast Grow')),
  regrow: (a) => a.some((x) => x.startsWith('choose new Ancient')),
  cancel: (a) => a.some((x) => x.startsWith('cast Cancel')),
  wasp: (a) => a.some((x) => x.startsWith('pay for Wasp')),
  block: (a) => a.some((x) => x.startsWith('block ')),
  multiplicative: (a) => a.some((x) => x.startsWith('multiplicative damage')),
  additive: (a) => a.some((x) => x.startsWith('additive damage')),
  sacrifice: (a) => a.some((x) => x.startsWith('sacrifice')),
  attackOne: (a) => a.some((x) => /^attack with (?!all)/.test(x)),
  attackAll: (a) => a.some((x) => x.startsWith('attack with all')),
  ancient: (a) => a.some((x) => x.startsWith('use Ancient')),
  spellAtWillow: (a) => a.some((x) => /^cast (Spike|Ignite) at Willow( before the damage)?$/.test(x)),
  willowSpell: (_a, l) => l.some((x) => /^WILLOW cast (Spike|Ignite|Grow)\b/.test(x)),
  willowCancel: (_a, l) => l.some((x) => x.startsWith('WILLOW cast Cancel')),
  ritual: (_a, l) => l.some((x) => /RITUAL|STACK WAR|FINAL BLOW/.test(x)),
};

/** The FEATURES a transcript exercises, in FEATURES order. */
export function coverage(t: Transcript): string[] {
  const actions = t.turns.flatMap((turn) => turn.actions);
  const log = t.turns.flatMap((turn) => turn.log);
  return Object.entries(FEATURES).filter(([, covered]) => covered(actions, log)).map(([name]) => name);
}

/** e.g. "covers 12/17: spike, grow, ..." */
export function describeCoverage(t: Transcript): string {
  const got = coverage(t);
  return `covers ${got.length}/${Object.keys(FEATURES).length}: ${got.join(', ') || 'nothing'}`;
}
