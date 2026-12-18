// The fuzz harness's long run (retention design §7.2, §4.9), started by hand: the seeds
// in shards, each a vitest process of test/fuzz/long.test.ts, a progress line every
// minute, then one summary, the auto-pass rates and the failures, each shortened.
//
// From bot-demo, under nice (the shards inherit it):
//   nice -n 19 node tools/fuzz/long.mjs [--from 1] [--to 5000] [--shards 4] [--level full] [--out test-results/fuzz/long] [--every 60]
//
// It writes <out>/summary.json and summary.txt, <out>/shard-*/failures/*.{json,txt}
// (repeat one with FUZZ_REPRO, see test/fuzz/long.test.ts), and
// test-results/fuzz/autopass-rates.json and autopass-table.md. Exit code 1 when anything
// was found. Ctrl-C stops the shards it started.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, openSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import os from 'node:os';

const opts = { from: 1, to: 5000, shards: 4, level: 'full', out: 'test-results/fuzz/long', every: 60 };
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i += 2) {
  const key = argv[i].replace(/^--/, '');
  if (!(key in opts) || argv[i + 1] === undefined) {
    console.error(`usage: node tools/fuzz/long.mjs ${Object.keys(opts).map(k => `[--${k} ${opts[k]}]`).join(' ')}`);
    process.exit(2);
  }
  opts[key] = typeof opts[key] === 'number' ? Number(argv[i + 1]) : argv[i + 1];
}
if (!existsSync('test/fuzz/long.test.ts')) {
  console.error('run it from bot-demo');
  process.exit(2);
}
try {
  os.setPriority(19);
} catch {
  // Already as low as it goes, or not allowed: the caller's nice stands.
}

const VITEST = join('node_modules', '.bin', 'vitest');
const started = Date.now();
const fmt = n => n.toLocaleString('en-US');
const dur = ms => {
  const s = Math.round(ms / 1000);
  return s >= 3600 ? `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min` : s >= 60 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${s} s`;
};

rmSync(opts.out, { recursive: true, force: true });
mkdirSync(opts.out, { recursive: true });
const total = opts.to - opts.from + 1;
const size = Math.ceil(total / opts.shards);
const shards = [];
for (let i = 0; i < opts.shards; i++) {
  const from = opts.from + i * size;
  const to = Math.min(opts.to, from + size - 1);
  if (from > to) break;
  const dir = join(opts.out, `shard-${i + 1}`);
  mkdirSync(dir, { recursive: true });
  const log = openSync(join(dir, 'vitest.log'), 'w');
  const child = spawn(VITEST, ['run', 'test/fuzz/long.test.ts'], {
    env: { ...process.env, FUZZ_LONG: '1', FUZZ_FROM: String(from), FUZZ_TO: String(to), FUZZ_LEVEL: opts.level, FUZZ_OUT: dir, FUZZ_RATES: 'none' },
    stdio: ['ignore', log, log],
  });
  const shard = { from, to, dir, child, code: null };
  child.on('exit', code => { shard.code = code ?? 1; });
  shards.push(shard);
}
console.log(`fuzz long: seeds ${opts.from}-${opts.to} in ${shards.length} shards (pids ${shards.map(s => s.child.pid).join(', ')}), level ${opts.level}, out ${opts.out}`);

const stop = () => {
  for (const s of shards) if (s.code === null) s.child.kill('SIGTERM');
  process.exit(130);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);

function progress() {
  let done = 0, steps = 0, findings = 0, wrong = 0;
  for (const s of shards) {
    const file = join(s.dir, 'progress.json');
    if (!existsSync(file)) continue;
    try {
      const p = JSON.parse(readFileSync(file, 'utf8'));
      done += p.done; steps += p.steps; findings += p.findings; wrong += p.hostileWrong;
    } catch {
      // Being written: the next line will have it.
    }
  }
  const ms = Date.now() - started;
  const left = done > 0 ? dur((ms / done) * (total - done)) : '?';
  console.log(`fuzz long: ${fmt(done)} of ${fmt(total)} seeds (${((100 * done) / total).toFixed(1)}%), ${fmt(steps)} moves, ${findings} findings, ${wrong} wrong hostile cases, ${dur(ms)}, about ${left} left`);
}

const timer = setInterval(progress, opts.every * 1000);
await Promise.all(shards.map(s => new Promise(resolve => (s.code !== null ? resolve() : s.child.on('exit', resolve)))));
clearInterval(timer);
progress();

const failed = shards.filter(s => !existsSync(join(s.dir, 'summary.json')));
for (const s of failed) console.log(`fuzz long: shard ${s.from}-${s.to} wrote no summary (exit ${s.code}); see ${join(s.dir, 'vitest.log')}`);

// One summary from the shards' (the same test file, in its merge mode).
const merge = spawn(VITEST, ['run', 'test/fuzz/long.test.ts'], {
  env: { ...process.env, FUZZ_LONG: 'merge', FUZZ_OUT: opts.out },
  stdio: ['ignore', openSync(join(opts.out, 'merge.log'), 'w'), 'inherit'],
});
const mergeCode = await new Promise(resolve => merge.on('exit', code => resolve(code ?? 1)));
const text = existsSync(join(opts.out, 'summary.txt')) ? readFileSync(join(opts.out, 'summary.txt'), 'utf8') : '';
console.log(text || `fuzz long: the merge wrote nothing (exit ${mergeCode}); see ${join(opts.out, 'merge.log')}`);
console.log(`fuzz long: done in ${dur(Date.now() - started)}`);
const bad = failed.length > 0 || mergeCode !== 0 || shards.some(s => s.code !== 0);
process.exit(bad ? 1 : 0);
