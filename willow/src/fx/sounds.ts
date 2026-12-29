// The sound library: every effect as data, played by synth.ts. Nothing here is a recording: each is one to nine short
// voices of an old game console (square, triangle, saw, noise), so the whole library is a few lines and no download.

export type Wave = 'square' | 'triangle' | 'sawtooth' | 'noise';

export interface Voice {
  readonly wave: Wave;
  /** Its pitch in Hz, or from one to another. For noise: how fast the noise runs, the higher the brighter. */
  readonly hz: number | readonly [from: number, to: number];
  /** When it begins and how long it lasts, in seconds. */
  readonly at?: number;
  readonly for: number;
  /** 0 to 1, against the other voices. Default 0.5. */
  readonly loud?: number;
}

/** Notes one after the other. */
const run = (wave: Wave, step: number, hz: readonly number[], loud = 0.5): Voice[] =>
  hz.map((f, i) => ({ wave, hz: f, at: i * step, for: step * 1.4, loud }));

/** A tune for a music box: a square voice sings it, a triangle an octave over it rings, and one an octave under it gives it a body. */
const tune = (notes: ReadonlyArray<readonly [hz: number, at: number, long: number]>): Voice[] => notes.flatMap(([hz, at, long]) => [
  { wave: 'square', hz, at, for: long, loud: 0.26 } as const,
  { wave: 'triangle', hz: hz * 2, at, for: long, loud: 0.34 } as const,
  { wave: 'triangle', hz: hz / 2, at, for: long, loud: 0.5 } as const,
]);

/** A call on a horn: a saw as rough as brass, a square under it that fills it, and a triangle an octave lower. */
const horn = (notes: ReadonlyArray<readonly [hz: number, at: number, long: number]>): Voice[] => notes.flatMap(([hz, at, long]) => [
  { wave: 'sawtooth', hz, at, for: long, loud: 0.42 } as const,
  { wave: 'square', hz, at, for: long, loud: 0.16 } as const,
  { wave: 'triangle', hz: hz / 2, at, for: long, loud: 0.6 } as const,
]);

export const SOUNDS = {
  // The starting jingle, while the Ancients are shown (the owner's choice, 28 Dec 2026): la, so, do. A small step down,
  // then a hop up, long, short, long, as a nursery rhyme skips.
  opening: tune([[880, 0, 0.26], [784, 0.26, 0.15], [1046.5, 0.39, 0.6]]),
  // A friend's challenge (N35): a herald's horn, three short and one long, the same note three times and then a leap up a
  // fifth. Low, rough and in step, where the jingle is a high music box that skips.
  challenge: horn([[392, 0, 0.1], [392, 0.12, 0.1], [392, 0.24, 0.1], [587.3, 0.36, 0.55]]),
  // Cards
  cast: [{ wave: 'square', hz: [330, 660], for: 0.12, loud: 0.35 }],
  landscape: [{ wave: 'triangle', hz: [196, 147], for: 0.14, loud: 0.8 }, { wave: 'noise', hz: 900, for: 0.07, loud: 0.25 }],
  arrive: [...run('square', 0.06, [262, 392], 0.4), { wave: 'triangle', hz: 131, for: 0.16, loud: 0.7 }],
  draw: [{ wave: 'noise', hz: [2500, 6000], for: 0.06, loud: 0.3 }],
  discard: [{ wave: 'noise', hz: [4000, 1200], for: 0.09, loud: 0.3 }],
  ignite: [{ wave: 'noise', hz: [5000, 800], for: 0.24, loud: 0.5 }, { wave: 'sawtooth', hz: [440, 110], for: 0.2, loud: 0.3 }],
  spike: [{ wave: 'square', hz: [1400, 300], for: 0.09, loud: 0.4 }, { wave: 'noise', hz: 3000, at: 0.06, for: 0.12, loud: 0.5 }],
  cancel: [{ wave: 'square', hz: [880, 440], for: 0.09, loud: 0.35 }, { wave: 'square', hz: [660, 220], at: 0.08, for: 0.14, loud: 0.35 }],
  grow: run('triangle', 0.07, [262, 330, 392, 523], 0.7),
  countered: [{ wave: 'sawtooth', hz: [300, 80], for: 0.22, loud: 0.35 }],
  // Combat
  attack: [{ wave: 'noise', hz: [800, 3500], for: 0.12, loud: 0.45 }, { wave: 'square', hz: [165, 247], for: 0.12, loud: 0.35 }],
  block: [{ wave: 'square', hz: 740, for: 0.04, loud: 0.4 }, { wave: 'square', hz: 988, at: 0.03, for: 0.1, loud: 0.3 }],
  hit: [{ wave: 'noise', hz: [1800, 400], for: 0.14, loud: 0.7 }, { wave: 'triangle', hz: [160, 60], for: 0.16, loud: 0.9 }],
  death: [{ wave: 'square', hz: [294, 73], for: 0.28, loud: 0.35 }, { wave: 'noise', hz: [900, 200], at: 0.05, for: 0.2, loud: 0.3 }],
  sacrifice: [{ wave: 'triangle', hz: [440, 220], for: 0.18, loud: 0.7 }],
  heal: run('triangle', 0.05, [523, 659], 0.6),
  // The game
  ritual: [...run('square', 0.07, [330, 415, 494, 659, 831], 0.3), { wave: 'triangle', hz: 165, for: 0.45, loud: 0.7 }],
  ancient: [{ wave: 'triangle', hz: [82, 110], for: 0.5, loud: 0.9 }, ...run('square', 0.1, [220, 330, 440], 0.25)],
  lastBreath: [{ wave: 'noise', hz: [400, 3000], for: 0.5, loud: 0.3 }, { wave: 'triangle', hz: [523, 131], for: 0.6, loud: 0.7 }],
  turn: run('square', 0.09, [523, 784], 0.3),
  win: [...run('square', 0.12, [523, 659, 784, 1047], 0.35), { wave: 'triangle', hz: 262, at: 0.36, for: 0.5, loud: 0.8 }],
  lose: run('triangle', 0.18, [392, 330, 262, 196], 0.8),
  rope: [{ wave: 'noise', hz: [2000, 7000], for: 0.7, loud: 0.3 }, { wave: 'square', hz: 880, at: 0.05, for: 0.06, loud: 0.25 }, { wave: 'square', hz: 880, at: 0.25, for: 0.06, loud: 0.25 }],
  // Buttons
  press: [{ wave: 'square', hz: 520, for: 0.025, loud: 0.2 }],
  refused: run('square', 0.08, [185, 139], 0.35),
} as const satisfies Record<string, readonly Voice[]>;

export type SoundName = keyof typeof SOUNDS;
