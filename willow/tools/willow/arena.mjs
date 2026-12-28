// Willow against other players, many games at once, without a page: how good is she?
//
//   node tools/willow/arena.mjs [--games 400] [--from 0] [--foes willow,careful,rusher,keeper] [--level strong|normal]
//                               [--jobs 8] [--seconds 3600] [--set deals=16,gain=2] [--limit 1500] [--out file.json]
//
// A deal has a number: the same cards, chance and Ancients every time. Tune on some deals (--from 0) and judge on others
// (--from 1000000), or luck is taken for skill. --limit: the most milliseconds for one move, as in the app (THINK_MS); a
// fourth of it is a phone four times as slow. Every second deal the other player begins. Low priority: nice -n 19.
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const { values: v } = parseArgs({ options: Object.fromEntries(['games', 'from', 'foes', 'level', 'jobs', 'seconds', 'set', 'limit', 'out'].map((name) => [name, { type: 'string' }])) });
const games = Number(v.games ?? 400);
const from = Number(v.from ?? 0);
const seconds = Number(v.seconds ?? 3600);
const level = v.level ?? 'strong';
const settings = v.set ? Object.fromEntries(v.set.split(',').map((one) => one.split('=')).map(([name, value]) => [name, Number(value)])) : undefined;
const here = fileURLToPath(new URL('.', import.meta.url));
const PART = level === 'normal' ? 100 : 10;

const waiting = [];
for (const foe of (v.foes ?? 'willow,careful,rusher,keeper').split(',')) for (let at = 0; at < games; at += PART) waiting.push({ foe, from: from + at, games: Math.min(PART, games - at) });
// Every foe's games go forward together, so that a run that is cut short has some of each.
waiting.sort((a, b) => a.from - b.from);
const end = Date.now() + seconds * 1000;
const done = new Map();
const run = (part) => new Promise((resolve, reject) => {
  const child = spawn('nice', ['-n', '19', process.execPath, '--no-warnings', '--experimental-transform-types', '--import', `${here}hooks.mjs`, `${here}play.ts`, JSON.stringify({ ...part, level, settings, seconds: 3600, ...(v.limit && { limit: Number(v.limit) }) })], { stdio: ['ignore', 'pipe', 'inherit'] });
  let text = '';
  child.stdout.on('data', (chunk) => { text += chunk; });
  child.on('close', (code) => (code === 0 ? resolve(JSON.parse(text)) : reject(new Error(`games ${part.from} against ${part.foe}: exit ${code}`))));
});
await Promise.all(Array.from({ length: Number(v.jobs ?? 8) }, async () => {
  while (waiting.length > 0 && Date.now() < end) {
    const part = waiting.shift();
    const r = await run(part);
    const all = done.get(part.foe) ?? { games: 0, won: 0, stuck: 0, refused: 0, turns: 0, switched: 0, asked: 0, ms: [] };
    for (const key of Object.keys(all)) all[key] = key === 'ms' ? all.ms.concat(r.ms) : all[key] + r[key];
    done.set(part.foe, all);
  }
}));

/** Wilson's 95% interval of a share. */
const range = (won, of) => {
  const p = won / of, z = 1.96, d = 1 + z * z / of, mid = (p + z * z / (2 * of)) / d, half = z * Math.sqrt(p * (1 - p) / of + z * z / (4 * of * of)) / d;
  return [mid - half, mid + half].map((x) => Math.round(1000 * x) / 10);
};
const report = [...done].map(([foe, r]) => {
  const ms = r.ms.sort((a, b) => a - b);
  const at = (share) => ms[Math.min(ms.length - 1, Math.floor(share * ms.length))] ?? 0;
  const [low, high] = range(r.won, r.games);
  return { foe, games: r.games, won: Math.round(1000 * r.won / r.games) / 10, low, high, stuck: r.stuck, refused: r.refused, turns: Math.round(10 * r.turns / r.games) / 10, switched: Math.round(10 * r.switched / r.games) / 10, msHalf: at(.5), ms95: at(.95), msMost: at(1) };
});
console.log(level, JSON.stringify(settings ?? 'as they are'), v.limit ? `at most ${v.limit} ms a move` : '', `deals from ${from}`);
console.table(report);
if (v.out) writeFileSync(v.out, `${JSON.stringify({ level, settings, limit: v.limit, from, report }, null, 1)}\n`);
