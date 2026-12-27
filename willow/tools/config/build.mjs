#!/usr/bin/env node
// Writes the JSON files of /config and of the launch seed beside this script,
// from the values in lib/config.mjs. Plain Node 24, no dependencies; it never
// opens a connection.
//
//   node tools/config/build.mjs                     write the three files
//   node tools/config/build.mjs --check             exit 1 if one is stale
//   node tools/config/build.mjs --print prod|test|seed
//                                                   print one of them
//
// The files:
//   config.prod.json  the whole of /config in production. Setting it again later
//                     also resets the admins' switches (flags).
//   config.test.json  the same for emulator tests.
//   seed.json         one multi-path update from the root, for the launch only:
//                     never apply it again (see launchSeed in lib/config.mjs).
// Who is an admin is in none of them: the owner adds /admins by hand.
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { launchSeed, productionConfig, testConfig } from './lib/config.mjs';

const FILES = {
  prod: { name: 'config.prod.json', value: productionConfig },
  test: { name: 'config.test.json', value: testConfig },
  seed: { name: 'seed.json', value: launchSeed },
};
const pathOf = (file) => fileURLToPath(new URL(file.name, import.meta.url));
const textOf = (file) => `${JSON.stringify(file.value(), null, 2)}\n`;

function committed(file) {
  try {
    return readFileSync(pathOf(file), 'utf8');
  } catch {
    return null;
  }
}

function main(args) {
  if (args[0] === '--print' && args.length === 2 && Object.hasOwn(FILES, args[1])) {
    process.stdout.write(textOf(FILES[args[1]]));
    return 0;
  }
  if (args.length === 1 && args[0] === '--check') {
    const stale = Object.values(FILES).filter((file) => committed(file) !== textOf(file));
    for (const file of stale) console.error(`config:check: ${file.name} is stale or missing; run node tools/config/build.mjs and commit it`);
    if (!stale.length) console.log('config:check: the three files are up to date');
    return stale.length ? 1 : 0;
  }
  if (args.length) {
    console.error('usage: node tools/config/build.mjs [--check | --print prod|test|seed]');
    return 2;
  }
  for (const file of Object.values(FILES)) {
    writeFileSync(pathOf(file), textOf(file));
    console.log(`config:build: wrote ${file.name}`);
  }
  return 0;
}

process.exitCode = main(process.argv.slice(2));
