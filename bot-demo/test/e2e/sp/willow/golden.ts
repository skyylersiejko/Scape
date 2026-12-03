import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resultsDir } from '../../lib/artifacts.ts';
import { diffTranscripts, serializeTranscript, type Transcript } from './transcript.ts';

/** test/e2e/sp/golden/ */
export const GOLDEN_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'golden');

/** The canonical Willow golden. GOLDEN_FILE overrides it (absolute or relative to bot-demo/). */
export const DEFAULT_GOLDEN_FILE = join(GOLDEN_DIR, 'willow.json');

export function readGolden(file: string = DEFAULT_GOLDEN_FILE): Transcript | null {
  if (!existsSync(file)) return null;
  return JSON.parse(readFileSync(file, 'utf8')) as Transcript;
}

export function writeGolden(t: Transcript, file: string = DEFAULT_GOLDEN_FILE): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, serializeTranscript(t));
}

export interface GoldenComparison {
  identical: boolean;
  /** Field-level differences (empty when identical). */
  differences: string[];
  /** Where the actual transcript was written when it differs. */
  actualFile: string | null;
}

/** Byte-for-byte comparison of the serialised transcripts, with a readable diff when they differ. */
export function compareWithGolden(expected: Transcript, actual: Transcript, label = 'willow'): GoldenComparison {
  if (serializeTranscript(expected) === serializeTranscript(actual)) return { identical: true, differences: [], actualFile: null };
  const dir = resultsDir('golden');
  const actualFile = join(dir, `${label}.actual.json`);
  writeFileSync(actualFile, serializeTranscript(actual));
  writeFileSync(join(dir, `${label}.expected.json`), serializeTranscript(expected));
  return { identical: false, differences: diffTranscripts(expected, actual), actualFile };
}

/** One-paragraph description of a transcript, for logs. */
export function describeTranscript(t: Transcript): string {
  const lines = t.turns.reduce((n, turn) => n + turn.log.length, 0);
  const actions = t.turns.reduce((n, turn) => n + turn.actions.length, 0);
  const end = t.end ? `${t.end.result} (${t.end.title}) at ${(t.end.at / 1000).toFixed(1)} s game time` : 'no end';
  return `seed ${JSON.stringify(t.meta.determinism.seed)}: ${end}, ${t.turns.length} turns, ${actions} player actions, ${lines} log lines`;
}
