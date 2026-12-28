// The results of one run of check-packaged.mjs. Pure: nothing here starts anything, so
// test/electron tests it in plain `npm test`.

export const STATUSES = ['pass', 'fail', 'pending', 'skipped'];

/** The first line of an error, for a problem's text. */
export function firstLine(error) {
  const text = error instanceof Error ? error.message : String(error);
  return text.split('\n')[0].trim();
}

/**
 * One check, filled in while the app runs: several checks share a run of the app, and some (the
 * console, the ways back) go on through all of them.
 *
 * - `fact`: what was found, equal on every run of the same build (compared between two runs).
 * - `measure`: numbers and names that differ from run to run.
 * - `note`: something that works, but that someone should know.
 * - `problem`: why the check fails, with its cause and what would fix it.
 *
 * A check with a problem fails. One that was looked at and has none passes. One that nobody
 * looked at is skipped.
 */
export class Check {
  constructor(id, title) {
    this.id = id;
    this.title = title;
    this.facts = {};
    this.measured = {};
    this.notes = [];
    this.problems = [];
    this.ms = 0;
    this.looked = false;
    /** { status, reason } once pending() or skip() was called. */
    this.forced = null;
  }

  fact(name, value) {
    this.looked = true;
    this.facts[name] = value;
  }

  measure(name, value) {
    this.looked = true;
    this.measured[name] = value;
  }

  note(text) {
    if (!this.notes.includes(text)) this.notes.push(text);
  }

  /** `more` is { cause, fix, when }: why it happens, what would change it, and when that can be done ('now', or the step that brings it). */
  problem(what, more = {}) {
    this.looked = true;
    if (!this.problems.some((p) => p.what === what)) this.problems.push({ what, ...more });
  }

  /** Adds a problem unless `ok`. Returns `ok`. */
  expect(ok, what, more = {}) {
    this.looked = true;
    if (!ok) this.problem(what, more);
    return Boolean(ok);
  }

  /** Takes over what another check found, under its name (C13 repeats C1, C3, C5 and C8). */
  include(name, other) {
    this.fact(name, other.facts);
    this.measure(name, other.measured);
    for (const { what, ...more } of other.problems) this.problem(`${name}: ${what}`, more);
  }

  /** Not decided: this script can't play what is there. */
  pending(reason) {
    this.forced = { status: 'pending', reason };
  }

  /** Not done, with the reason. */
  skip(reason) {
    this.forced = { status: 'skipped', reason };
  }

  get status() {
    if (this.problems.length > 0) return 'fail';
    if (this.forced) return this.forced.status;
    return this.looked ? 'pass' : 'skipped';
  }

  get reason() {
    if (this.problems.length > 0) return this.problems.map((p) => p.what).join(' ');
    if (this.forced) return this.forced.reason;
    return this.looked ? null : 'Not reached: an earlier step failed.';
  }

  /**
   * Runs one part of the check and adds its time. An error becomes a problem, and the result is
   * undefined; one that says the run cannot go on (CannotRun) goes through.
   */
  async part(what, run, onError) {
    const from = performance.now();
    try {
      return await run();
    } catch (error) {
      if (error?.stopsTheRun) throw error;
      this.problem(`${what}: ${firstLine(error)}`);
      await onError?.(error);
      return undefined;
    } finally {
      this.ms += performance.now() - from;
    }
  }

  toJSON() {
    return {
      title: this.title,
      status: this.status,
      ...(this.reason === null ? {} : { reason: this.reason }),
      ms: Math.round(this.ms),
      facts: this.facts,
      measured: this.measured,
      notes: this.notes,
      problems: this.problems,
    };
  }
}

/** The order the checks are shown in. */
export const TITLES = {
  C1: 'The page runs from app://scape',
  C2: 'SHA-256 in the page',
  C3: 'Pictures, arena and fonts',
  C4: 'Hash routes, and a way back on every screen',
  C5: 'No console errors, no blocked content',
  C6: 'Guest sign-in',
  C7: 'Email and password',
  C8: 'The same player after a relaunch',
  C9: 'Presence and the server clock',
  C10: 'A whole match against a browser, with a relaunch in the middle',
  C11: 'Storage, locks, channels, clipboard, download',
  C12: 'What the page stored is there after a relaunch',
  C13: 'The real package (electron-builder)',
  C14: 'The window goes nowhere else',
  C15: 'A dropped file is ignored',
  C16: "Willow's study runs after the game, in a worker; the strong one thinks in another",
  C17: "Play Online's window: Sign in, or Continue as guest",
};

export function newChecks() {
  return Object.fromEntries(Object.entries(TITLES).map(([id, title]) => [id, new Check(id, title)]));
}

/** A line per check for the terminal. */
export function table(checks) {
  return Object.entries(checks).map(([id, check]) => {
    const data = check instanceof Check ? check.toJSON() : check;
    const line = `${id.padEnd(4)} ${data.status.padEnd(8)} ${`${(data.ms / 1000).toFixed(1)} s`.padStart(8)}  ${data.title}`;
    return data.reason ? `${line}\n       ${data.reason}` : line;
  }).join('\n');
}

function same(a, b) {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  const keys = Object.keys(a);
  return Array.isArray(a) === Array.isArray(b)
    && keys.length === Object.keys(b).length
    && keys.every((key) => Object.hasOwn(b, key) && same(a[key], b[key]));
}

/**
 * What two reports disagree on: a check's status, or a fact. Times and measured values are not
 * compared, because they differ on every run. Empty when the runs agree.
 */
export function differences(before, after) {
  const out = [];
  const ids = new Set([...Object.keys(before.checks ?? {}), ...Object.keys(after.checks ?? {})]);
  for (const id of ids) {
    const a = before.checks?.[id];
    const b = after.checks?.[id];
    if (!a || !b) {
      out.push(`${id}: only in ${a ? 'the first' : 'the second'} report`);
      continue;
    }
    if (a.status !== b.status) out.push(`${id}: ${a.status}, then ${b.status}`);
    const names = new Set([...Object.keys(a.facts ?? {}), ...Object.keys(b.facts ?? {})]);
    for (const name of names) {
      const x = a.facts?.[name];
      const y = b.facts?.[name];
      if (!same(x, y)) out.push(`${id} ${name}: ${JSON.stringify(x)}, then ${JSON.stringify(y)}`);
    }
  }
  return out;
}
