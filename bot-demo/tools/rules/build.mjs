#!/usr/bin/env node
// Generates the Realtime Database rules (repo root database.rules.json) from
// the readable sources in tools/rules/lib. Plain Node 24, no dependencies.
//
//   node tools/rules/build.mjs           write database.rules.json, print sizes
//   node tools/rules/build.mjs --check   exit 1 if the committed file is stale
//   node tools/rules/build.mjs --print [--test]
//                                        print the rules (--test: TEST_LIMITS)
//
// npm scripts (from bot-demo/): rules:build, rules:check.
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { buildRules, checkLimits, MAX_EXPRESSION_BYTES, MAX_RULES_BYTES, renderRules } from './lib/rules.mjs';
import { TEST_LIMITS } from './lib/params.mjs';

const OUT = fileURLToPath(new URL('../../../database.rules.json', import.meta.url));
const args = new Set(process.argv.slice(2));

function generate(limits) {
  const obj = buildRules(limits ? { limits } : {});
  const text = renderRules(obj);
  const sizes = checkLimits(text, obj);
  return { text, sizes };
}

function main() {
  const unknown = [...args].filter((a) => !['--check', '--print', '--test'].includes(a));
  if (unknown.length) {
    console.error(`build.mjs: unknown option ${unknown.join(' ')}`);
    return 2;
  }
  if (args.has('--test') && !args.has('--print')) {
    console.error('build.mjs: --test only goes with --print (the committed file always uses production limits)');
    return 2;
  }
  const { text, sizes } = generate(args.has('--test') ? TEST_LIMITS : undefined);

  if (args.has('--print')) {
    process.stdout.write(text);
    return 0;
  }

  if (args.has('--check')) {
    let committed = '';
    try {
      committed = readFileSync(OUT, 'utf8');
    } catch {
      console.error(`rules:check: ${OUT} is missing; run npm run rules:build`);
      return 1;
    }
    if (committed !== text) {
      console.error(`rules:check: ${OUT} is stale; run npm run rules:build and commit it`);
      return 1;
    }
    console.log(`rules:check: database.rules.json is up to date (${sizes.total} bytes)`);
    return 0;
  }

  writeFileSync(OUT, text);
  const pct = (n, of) => `${((100 * n) / of).toFixed(1)}%`;
  console.log(
    `rules:build: wrote ${OUT}\n` +
      `  ${sizes.total} bytes (${pct(sizes.total, MAX_RULES_BYTES)} of ${MAX_RULES_BYTES})\n` +
      `  largest expression: ${sizes.largest.path} ${sizes.largest.kind}, ${sizes.largest.bytes} bytes ` +
      `(${pct(sizes.largest.bytes, MAX_EXPRESSION_BYTES)} of ${MAX_EXPRESSION_BYTES})`,
  );
  return 0;
}

process.exitCode = main();
