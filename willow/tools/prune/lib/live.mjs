// The owner's way to the real project, shared by the prune and the sweep: --live with
// --database-url, and an access token of the owner's own Google login on stdin, never on the
// command line (docs/multiplayer/OPERATIONS.md, "Pruning old matches"). No test reaches it.
import { readFileSync } from 'node:fs';
import { liveDatabase } from './db.mjs';

/** The token piped in, or '' when nothing came. */
export function readStdin() {
  if (process.stdin.isTTY) return '';
  try {
    return readFileSync(0, 'utf8').trim();
  } catch {
    return '';
  }
}

/**
 * The owner's run on the real project: --live, --database-url and a token on stdin. `parse`
 * is the command's own option parser, for everything else; the emulator's options are refused.
 * @template T
 * @param {string[]} args
 * @param {(rest: string[]) => T} parse
 * @returns {{ o: T, db: import('./db.mjs').Database }}
 */
export function liveOptions(args, parse) {
  const rest = [];
  let url = '';
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--live') continue;
    if (args[i] === '--database-url') {
      url = args[++i] ?? '';
      continue;
    }
    if (args[i] === '--project' || args[i] === '--emulator') throw new Error(`${args[i]} is for the emulator; --live takes --database-url`);
    rest.push(args[i]);
  }
  if (!url) throw new Error('--live needs --database-url https://… (the address of your database)');
  const o = parse(rest);
  const token = readStdin();
  if (!token) throw new Error('--live reads an access token of your own login from stdin, and none came (OPERATIONS.md, "Pruning")');
  return { o, db: liveDatabase({ url, token }) };
}
