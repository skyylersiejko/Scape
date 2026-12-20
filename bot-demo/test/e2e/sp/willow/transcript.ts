import type { CardView, SideView } from './probe.ts';

/** Bump when the transcript's shape changes (then re-record the golden). */
export const TRANSCRIPT_FORMAT = 'scape-willow-transcript/1';

/**
 * GameState fields the golden comparison ignores, so that routing play through
 * the reducer (seam) and the state-carried RNG (rng) do not count as behaviour
 * changes:
 *  - seq, started, deadline, timeouts, endReason: reducer bookkeeping (reduce-a);
 *  - pendingRitualPopup: cleared by the reducer before every action;
 *  - rng, nextId: RNG state and card-id counter (rng).
 *
 * The transcript is a projection of what the screen shows, read from the DOM
 * only (see `Transcript`), so none of these is ever recorded. Card and stack ids
 * are not recorded either: snapshots list cards by name, and where an id appears
 * in a game-log line (a spell's target) LineNormalizer replaces it by #1, #2, ...
 * in order of first appearance, so ids compare by order, never by value.
 * `projectionViolations` finds any of these names used as a key, or a raw card
 * id; the driver throws on one, and the transcript unit test checks the
 * committed golden with it.
 */
export const IGNORED_STATE_FIELDS = [
  'seq', 'started', 'deadline', 'timeouts', 'endReason', 'pendingRitualPopup', 'rng', 'nextId',
] as const;

/** How a run was set up; golden:check replays exactly this. */
export interface TranscriptMeta {
  format: string;
  determinism: { version: number; seed: string; mathRandom: boolean; getRandomValues: boolean; randomUUID: boolean };
  /** ISO time the fake clock starts at. */
  clockStart: string;
  /** Virtual ms the clock advances while the player waits, and after each action. */
  stepMs: number;
  actionGapMs: number;
  policy: string;
  /** Ancient picked on the selection screen (card def). */
  ancient: string;
  maxTurns: number;
}

/** One side of the board as the player sees it. Counts, names, flags; never card ids. */
export interface SideSummary {
  wp: number | null;
  hand: number | null;
  /** The player's own hand, by name, in screen order. Absent for Willow. */
  handCards?: string[];
  deck: number | null;
  landscapes: number;
  landscapesExhausted: number;
  /** e.g. "Pondus", "Merfolk (exhausted)", "Wasp (summoning sick)", "Shroon (damage 2)", "Insect (on stack)" */
  beings: string[];
  yard: number | null;
  exile?: number | null;
  ancient: string | null;
}

export interface TurnRecord {
  /** 1-based count of turns as shown on screen. */
  turn: number;
  who: 'you' | 'bot';
  /** Virtual ms since the Ancient was picked, when this turn first showed. */
  at: number;
  /** Phase banner when the turn first showed. */
  phase: string;
  you: SideSummary;
  bot: SideSummary;
  /** The scripted player's inputs during this turn. */
  actions: string[];
  /** Game-log lines from this turn's "--- Turn N ---" marker up to the next one. */
  log: string[];
}

export interface Transcript {
  meta: TranscriptMeta;
  start: {
    playButton: string | null;
    willow: Record<string, string> | null;
    ancients: string[];
  };
  turns: TurnRecord[];
  end: {
    result: 'victory' | 'defeat' | 'unknown';
    title: string;
    text: string;
    at: number;
    you: SideSummary;
    bot: SideSummary;
  } | null;
  /** The start screen after "Return to Lobby" (Willow has learned from the game). */
  after: { playButton: string | null; willow: Record<string, string> | null } | null;
}

function flags(c: CardView): string[] {
  const out: string[] = [];
  if (c.onStack) out.push('on stack');
  if (c.exhausted) out.push('exhausted');
  if (c.sick) out.push('summoning sick');
  if (c.attacker) out.push('attacking');
  if (c.blocker) out.push('blocking');
  if (c.damage > 0) out.push(`damage ${c.damage}`);
  return out;
}

function describe(c: CardView): string {
  const f = flags(c);
  return f.length ? `${c.name} (${f.join(', ')})` : c.name;
}

export function summarizeSide(side: SideView, handCards?: string[]): SideSummary {
  const out: SideSummary = {
    wp: side.wp,
    hand: side.hand,
    deck: side.deck,
    landscapes: side.landscapes.length,
    landscapesExhausted: side.landscapes.filter((c) => c.exhausted).length,
    beings: side.beings.map(describe),
    yard: side.yard,
    ancient: side.ancient ? describe(side.ancient) : null,
  };
  if (handCards) {
    out.handCards = handCards;
    out.exile = side.exile;
  }
  return out;
}

/** Card-id formats: `ci_<uuid>` (today), `ci_<ms>_<base36>` (no randomUUID), `c<n>` (after the rng change). */
const ID_FORMATS = String.raw`\bci_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b|\bci_\d+_[0-9a-z]+\b|\bc\d+\b`;

/**
 * Makes log lines independent of values the test does not control or care
 * about: the player's uid (`guest_<Date.now()>`), Willow's uid, and card
 * instance ids, which become #1, #2, ... in order of first appearance. Ids are
 * recognised by their known formats and, whatever their format, when they were
 * seen on screen as a card's data-id (`addKnownIds`).
 */
export class LineNormalizer {
  private readonly ids = new Map<string, string>();
  private pattern = new RegExp(ID_FORMATS, 'g');

  /** Card ids seen on screen (data-id attributes). */
  addKnownIds(ids: Iterable<string>): void {
    const known = [...new Set(ids)].filter((id) => id !== '').sort((a, b) => b.length - a.length);
    const escaped = known.map((id) => id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    const alternatives = escaped.length ? [String.raw`(?<![\w-])(?:${escaped.join('|')})(?![\w-])`, ID_FORMATS] : [ID_FORMATS];
    this.pattern = new RegExp(alternatives.join('|'), 'g');
  }

  normalize(line: string): string {
    return line
      .replace(/\bguest_\d+\b/g, 'YOU')
      .replace(/\bbot_opponent\b/g, 'WILLOW')
      .replace(this.pattern, (id) => {
        let name = this.ids.get(id);
        if (!name) {
          name = `#${this.ids.size + 1}`;
          this.ids.set(id, name);
        }
        return name;
      });
  }
}

/**
 * Where a transcript breaks its projection: a key named in IGNORED_STATE_FIELDS
 * anywhere, or a raw card id in any string outside `meta` (the run's setup).
 * Empty when clean. The driver refuses to return a transcript that is not.
 */
export function projectionViolations(t: unknown): string[] {
  const out: string[] = [];
  const ignored = new Set<string>(IGNORED_STATE_FIELDS);
  const rawId = new RegExp(ID_FORMATS);
  const walk = (v: unknown, path: string): void => {
    if (typeof v === 'string') {
      if (path !== '$.meta' && !path.startsWith('$.meta.') && !path.startsWith('$.meta[') && rawId.test(v)) {
        out.push(`${path}: raw card id in ${JSON.stringify(v)}`);
      }
    } else if (Array.isArray(v)) {
      v.forEach((x, i) => walk(x, `${path}[${i}]`));
    } else if (v && typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) {
        if (ignored.has(k)) out.push(`${path}.${k}: field the golden ignores`);
        walk(x, `${path}.${k}`);
      }
    }
  };
  walk(t, '$');
  return out;
}

const TURN_MARKER = /^--- Turn \d+: .* ---$/;

/** Split the whole log at "--- Turn N: <who> ---" lines (each marker opens a segment). */
export function segmentLog(lines: readonly string[]): string[][] {
  const segments: string[][] = [[]];
  for (const line of lines) {
    if (TURN_MARKER.test(line) && segments[segments.length - 1].length > 0) segments.push([]);
    segments[segments.length - 1].push(line);
  }
  return segments;
}

/** Stable text form: what is written to disk and compared byte for byte. */
export function serializeTranscript(t: Transcript): string {
  return `${JSON.stringify(t, null, 2)}\n`;
}

/**
 * Field-level differences between two transcripts (JSON paths), at most `limit`.
 * Arrays are compared index by index, so one inserted log line shows up at its
 * index and the lines after it; the first entry is the one to read.
 */
export function diffTranscripts(expected: unknown, actual: unknown, limit = 25): string[] {
  const out: string[] = [];
  const show = (v: unknown): string => {
    const s = JSON.stringify(v);
    return s === undefined ? 'undefined' : s.length > 160 ? `${s.slice(0, 157)}...` : s;
  };
  const walk = (a: unknown, b: unknown, path: string): void => {
    if (out.length >= limit) return;
    if (a === b) return;
    if (Array.isArray(a) && Array.isArray(b)) {
      const n = Math.max(a.length, b.length);
      for (let i = 0; i < n && out.length < limit; i++) {
        if (i >= a.length) out.push(`${path}[${i}]: unexpected ${show(b[i])}`);
        else if (i >= b.length) out.push(`${path}[${i}]: missing ${show(a[i])}`);
        else walk(a[i], b[i], `${path}[${i}]`);
      }
      return;
    }
    if (a && b && typeof a === 'object' && typeof b === 'object' && !Array.isArray(a) && !Array.isArray(b)) {
      const ao = a as Record<string, unknown>;
      const bo = b as Record<string, unknown>;
      const keys = [...new Set([...Object.keys(ao), ...Object.keys(bo)])];
      for (const k of keys) {
        if (out.length >= limit) return;
        if (!(k in bo)) out.push(`${path}.${k}: missing ${show(ao[k])}`);
        else if (!(k in ao)) out.push(`${path}.${k}: unexpected ${show(bo[k])}`);
        else walk(ao[k], bo[k], `${path}.${k}`);
      }
      return;
    }
    out.push(`${path}: expected ${show(a)}, got ${show(b)}`);
  };
  walk(expected, actual, '$');
  return out;
}
