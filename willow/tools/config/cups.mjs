#!/usr/bin/env node
// Prints the calendar of the Saturday Cup as JSON, for /config/cups: the last Saturday and the next 13.
// Plain Node 24, no dependencies; it never opens a connection. When to run it, and how its output gets
// into the database: docs/multiplayer/OPERATIONS.md, "The Saturday Cup".
//
//   node tools/config/cups.mjs                from today on
//   node tools/config/cups.mjs 2027-03-20     from another day on
import { cupCalendar } from './lib/cups.mjs';

const [day, ...more] = process.argv.slice(2);
const now = day === undefined ? Date.now() : /^\d{4}-\d{2}-\d{2}$/.test(day) ? Date.parse(day) : NaN;
if (more.length > 0 || Number.isNaN(now)) {
  console.error('usage: node tools/config/cups.mjs [YYYY-MM-DD]');
  process.exitCode = 2;
} else {
  console.log(JSON.stringify(cupCalendar(now), null, 2));
}
