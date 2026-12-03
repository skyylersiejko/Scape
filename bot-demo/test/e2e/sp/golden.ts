/**
 * Record or check the golden transcript of a seeded Play vs Willow game.
 *
 *   npm run golden:record            play twice, require identical transcripts, write the golden
 *   npm run golden:check             replay the golden's setup, compare byte for byte, show the diff
 *   node test/e2e/sp/golden.ts play  play once per seed and print a summary (for trying seeds)
 *
 * Options:
 *   --runs N   record: 2 (at least 2 to prove determinism), check: 1, play: 1
 *   --seed S   record: the seed to record (default E2E_SEED, else the current
 *              golden's seed, else the harness default); play: repeatable, one
 *              game per seed; check: not allowed (it replays the golden's seed)
 *   --file P   golden file (default GOLDEN_FILE or test/e2e/sp/golden/willow.json)
 * The server comes from E2E_PORT / E2E_SERVER / E2E_BASE_URL (lib/env.ts).
 * Exit codes: 0 ok, 1 mismatch or failure, 2 usage.
 */
import { isAbsolute, join, relative } from 'node:path';
import { writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { launchChrome } from '../lib/browser.ts';
import { readE2EEnv } from '../lib/env.ts';
import { BOT_DEMO_DIR } from '../lib/paths.ts';
import { resultsDir } from '../lib/artifacts.ts';
import { startServerFromEnv } from '../lib/server.ts';
import { describeCoverage } from './willow/coverage.ts';
import { assertReplayable, runMeta, runWillowGame } from './willow/driver.ts';
import { compareWithGolden, DEFAULT_GOLDEN_FILE, describeTranscript, readGolden, writeGolden } from './willow/golden.ts';
import { diffTranscripts, serializeTranscript, type Transcript, type TranscriptMeta } from './willow/transcript.ts';

function usage(msg?: string): never {
  if (msg) console.error(msg);
  console.error('usage: node test/e2e/sp/golden.ts <record|check|play> [--runs N] [--seed S]... [--file PATH]');
  process.exit(2);
}

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { runs: { type: 'string' }, seed: { type: 'string', multiple: true }, file: { type: 'string' } },
});
const command = positionals[0];
if (command !== 'record' && command !== 'check' && command !== 'play') usage();
const runs = values.runs !== undefined ? Number(values.runs) : command === 'record' ? 2 : 1;
if (!Number.isInteger(runs) || runs < 1) usage('--runs must be a positive integer');
if (command === 'record' && runs < 2) usage('record needs --runs 2 or more: the runs must agree before the golden is written');
const seeds = values.seed ?? [];
if (command === 'check' && seeds.length > 0) usage("check replays the golden's own seed; to change it, use record --seed S");
if (command === 'record' && seeds.length > 1) usage('record takes one --seed');
const fileArg = values.file ?? process.env.GOLDEN_FILE;
const goldenFile = fileArg ? (isAbsolute(fileArg) ? fileArg : join(BOT_DEMO_DIR, fileArg)) : DEFAULT_GOLDEN_FILE;
const shown = relative(BOT_DEMO_DIR, goldenFile);

/** The current golden's seed, if there is a readable golden. */
function currentGoldenSeed(): string | undefined {
  try {
    return readGolden(goldenFile)?.meta?.determinism?.seed;
  } catch {
    return undefined;
  }
}

let metas: TranscriptMeta[];
let golden: Transcript | null = null;
if (command === 'check') {
  golden = readGolden(goldenFile);
  if (!golden) usage(`No golden at ${shown}. Record one first: npm run golden:record`);
  assertReplayable(golden.meta);
  metas = [golden.meta];
} else if (command === 'record') {
  metas = [runMeta({ seed: seeds[0] ?? process.env.E2E_SEED ?? currentGoldenSeed() })];
} else {
  metas = (seeds.length > 0 ? seeds : [process.env.E2E_SEED]).map((seed) => runMeta({ seed }));
}

const env = readE2EEnv();
const server = await startServerFromEnv(env);
const browser = await launchChrome({ headless: !env.headed });
let failed = false;

async function playSetup(meta: TranscriptMeta): Promise<void> {
  console.log(`golden ${command}: ${server.url} (${server.kind}), ${runs} run(s), seed ${JSON.stringify(meta.determinism.seed)}`);
  const transcripts: Transcript[] = [];
  for (let i = 1; i <= runs; i++) {
    const result = await runWillowGame({ baseURL: server.url, browser, meta, artifactsName: `golden-${command}-run${i}` });
    const t = result.transcript;
    transcripts.push(t);
    const r = result.stats.random;
    console.log(`  run ${i}: ${describeTranscript(t)}; ${result.stats.steps} clock steps, ${(result.stats.realMs / 1000).toFixed(1)} s real` +
      (r ? `; random calls: Math.random ${r.mathRandom}, getRandomValues ${r.getRandomValues}, randomUUID ${r.randomUUID}` : ''));
    if (i === 1) console.log(`  run 1: ${describeCoverage(t)}`);

    if (command === 'check') {
      const cmp = compareWithGolden(golden!, t);
      if (cmp.identical) {
        console.log(`  run ${i}: IDENTICAL to ${shown}`);
      } else {
        failed = true;
        console.log(`  run ${i}: DIFFERS from ${shown} (first differences):`);
        for (const d of cmp.differences) console.log(`    ${d}`);
        console.log(`  actual transcript: ${relative(BOT_DEMO_DIR, cmp.actualFile!)}`);
      }
    } else if (i > 1) {
      if (serializeTranscript(transcripts[0]) !== serializeTranscript(t)) {
        failed = true;
        console.log(`  run ${i}: DIFFERS from run 1, so this setup is not deterministic:`);
        for (const d of diffTranscripts(transcripts[0], t)) console.log(`    ${d}`);
      } else {
        console.log(`  run ${i}: identical to run 1`);
      }
    }
  }

  if (command === 'record') {
    if (failed) {
      console.log(`Not written: the runs disagree. ${shown} is unchanged.`);
    } else {
      writeGolden(transcripts[0], goldenFile);
      console.log(`Wrote ${shown}`);
    }
  } else if (command === 'play') {
    const out = join(resultsDir('golden'), `play-${meta.determinism.seed.replace(/[^A-Za-z0-9._-]+/g, '-')}.json`);
    writeFileSync(out, serializeTranscript(transcripts[0]));
    console.log(`  transcript: ${relative(BOT_DEMO_DIR, out)}`);
  }
}

try {
  for (const meta of metas) {
    try {
      await playSetup(meta);
    } catch (e) {
      // play goes on to the next seed; record and check stop at the first failure.
      if (command !== 'play') throw e;
      failed = true;
      console.log(`  FAILED: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
} catch (e) {
  failed = true;
  console.error(e instanceof Error ? e.stack ?? e.message : e);
} finally {
  await browser.close().catch(() => {});
  await server.close();
}
process.exit(failed ? 1 : 0);
