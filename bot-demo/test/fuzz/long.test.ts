// The fuzz harness's long run (retention design §7.2, §4.9), started by hand: many seeds
// with every check on every move, hostile logs from every online game that ran clean,
// auto-pass measured in every window (also in legal's seeded natural and wild games), and
// each finding shortened. Skipped unless FUZZ_LONG is set. tools/fuzz/long.mjs runs it
// in shards with a progress line and merges what they write:
//
//   nice -n 19 node tools/fuzz/long.mjs --from 1 --to 5000
//
// One range, in one process:
//   FUZZ_LONG=1 FUZZ_FROM=1 FUZZ_TO=200 npx vitest run test/fuzz/long.test.ts
// Repeat one finding from its file (failures/*.json), with every check:
//   FUZZ_LONG=1 FUZZ_REPRO=test-results/fuzz/long/failures/<file>.json npx vitest run test/fuzz/long.test.ts
//
// Environment: FUZZ_FROM, FUZZ_TO (1, 5000), FUZZ_LEVEL (full), FUZZ_OUT (where the
// summary, progress and failures go: test-results/fuzz/long), FUZZ_RATES (where
// autopass-rates.json and autopass-table.md go: test-results/fuzz; `none` for a shard),
// FUZZ_LONG=merge (merge the shards' summaries in FUZZ_OUT/shard-*).
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Level } from './lib/game';
import { ratesJson, ratesTable } from './lib/autopass';
import { replaySteps, type Repro } from './lib/shrink';
import { mergeSummaries, reproText, runSeeds, summaryText, type RunSummary } from './lib/run';

const env = process.env;
const mode = env.FUZZ_LONG;
const OUT = env.FUZZ_OUT ?? 'test-results/fuzz/long';
const RATES = env.FUZZ_RATES ?? 'test-results/fuzz';
const DAY = 24 * 3_600_000;

const writeJson = (file: string, v: unknown) => writeFileSync(file, `${JSON.stringify(v, null, 1)}\n`);

/** What a whole run leaves behind: the summary, the findings in words, the auto-pass rates. */
function writeResults(summary: RunSummary, repros: readonly Repro[], about: Record<string, unknown>): string {
  mkdirSync(OUT, { recursive: true });
  writeJson(join(OUT, 'summary.json'), summary);
  const texts = [summaryText(summary), ...summary.findings.map(f => {
    const r = repros.find(x => x.seed === f.seed);
    return r ? reproText(r) : `seed ${f.seed} (${f.game}): ${f.id} at step ${f.step}: ${f.detail}${f.short ? ` (shortened to ${f.short.steps} steps)` : ''}`;
  })];
  writeFileSync(join(OUT, 'summary.txt'), `${texts.join('\n\n')}\n`);
  if (RATES !== 'none') {
    mkdirSync(RATES, { recursive: true });
    writeJson(join(RATES, 'autopass-rates.json'), ratesJson(summary.autopass, about));
    writeFileSync(join(RATES, 'autopass-table.md'), ratesTable(summary.autopass));
  }
  return texts.join('\n\n');
}

describe.skipIf(!mode)('fuzz: the long run (by hand)', () => {
  it.runIf(mode !== 'merge' && !env.FUZZ_REPRO)('seeds FUZZ_FROM..FUZZ_TO keep every invariant', { timeout: DAY }, () => {
    const from = Number(env.FUZZ_FROM ?? 1);
    const to = Number(env.FUZZ_TO ?? 5_000);
    const level = (env.FUZZ_LEVEL ?? 'full') as Level;
    mkdirSync(join(OUT, 'failures'), { recursive: true });
    let lastWrite = 0;
    const { summary, repros } = runSeeds({
      from, to, level, hostileEvery: 1, autopass: true, legalEvery: 1, shrink: true,
      onSeed: (s, seed) => {
        if (seed !== to && performance.now() - lastWrite < 5_000) return;
        lastWrite = performance.now();
        writeJson(join(OUT, 'progress.json'), {
          from, to, done: s.seeds.done, steps: s.steps, findings: s.findings.length, hostileWrong: s.hostile.wrong.length, ms: s.ms,
        });
      },
    });
    for (const r of repros) {
      const name = `seed-${r.seed}-${r.found.id}`;
      writeJson(join(OUT, 'failures', `${name}.json`), r);
      writeFileSync(join(OUT, 'failures', `${name}.txt`), `${reproText(r)}\n`);
    }
    const text = writeResults(summary, repros, { seeds: [from, to], level, players: 'legal natural and wild, one game each per seed; fuzz policies by the player waited on' });
    console.log(text);
    expect(summary.findings.map(f => `seed ${f.seed}: ${f.id} at ${f.step}`)).toEqual([]);
    expect(summary.hostile.wrong).toEqual([]);
  });

  it.runIf(mode === 'merge')('merges the shards', () => {
    const dirs = readdirSync(OUT).filter(d => d.startsWith('shard-') && existsSync(join(OUT, d, 'summary.json'))).sort();
    expect(dirs.length).toBeGreaterThan(0);
    const parts = dirs.map(d => JSON.parse(readFileSync(join(OUT, d, 'summary.json'), 'utf8')) as RunSummary);
    const summary = parts.reduce(mergeSummaries);
    const repros = dirs.flatMap(d => {
      const f = join(OUT, d, 'failures');
      return existsSync(f) ? readdirSync(f).filter(x => x.endsWith('.json')).map(x => JSON.parse(readFileSync(join(f, x), 'utf8')) as Repro) : [];
    });
    const text = writeResults(summary, repros, {
      seeds: [summary.seeds.from, summary.seeds.to], level: summary.level, shards: dirs.length,
      players: 'legal natural and wild, one game each per seed; fuzz policies by the player waited on',
    });
    console.log(text);
  });

  it.runIf(!!env.FUZZ_REPRO)('repeats one finding', () => {
    const r = JSON.parse(readFileSync(env.FUZZ_REPRO!, 'utf8')) as Repro;
    const g = replaySteps(r.spec, r.steps, r.idleSince, { then: r.violation.refused });
    console.log(reproText(r));
    console.log(g.violations.map(v => `${v.id} at step ${v.step}: ${v.detail}`).join('\n') || 'no finding');
    expect(g.violations.map(v => v.id)).toContain(r.found.id);
  });
});
