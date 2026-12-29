import type { Browser, Page } from 'playwright-core';
import { launchChrome, newE2EContext, type E2EContext } from '../../lib/browser.ts';
import { DEFAULT_CLOCK_START } from '../../lib/clock.ts';
import type { ConsoleCapture } from '../../lib/console.ts';
import { DETERMINISM_VERSION, resolveDeterminism, type DeterminismInfo } from '../../lib/determinism.ts';
import { saveFailureArtifacts } from '../../lib/artifacts.ts';
import { clickVisible } from '../../lib/input.ts';
import { installLogRecorder, LogMerger, type LogRecorderState } from './log.ts';
import { decide, DEFAULT_POLICY_OPTIONS, newTurnMemory, POLICY_VERSION, type Action, type TurnMemory } from './policy.ts';
import { probePage, type GameView, type Snapshot } from './probe.ts';
import {
  LineNormalizer, projectionViolations, segmentLog, summarizeSide, TRANSCRIPT_FORMAT,
  type Transcript, type TranscriptMeta, type TurnRecord,
} from './transcript.ts';

export interface WillowRunOptions {
  /** Game URL with the base path, e.g. http://127.0.0.1:5220/willow/ */
  baseURL: string;
  /** Master seed for Math.random / crypto (see lib/determinism.ts). */
  seed?: string;
  /** Turn individual stubs off, e.g. to see the game with real randomness. */
  stubs?: { mathRandom?: boolean; getRandomValues?: boolean; randomUUID?: boolean };
  /** Fake-clock start (ms since epoch). */
  clockStart?: number;
  /** Ancient picked on the selection screen (card def). */
  ancient?: string;
  /** How strong Willow plays, chosen on the Ancient selection as a player does. Normal: her rules alone, the same game every time; the strong one thinks in a worker, in real time. */
  level?: 'normal' | 'strong';
  /** Virtual ms per wait step and after each action. */
  stepMs?: number;
  actionGapMs?: number;
  /** Fail when the game has not ended after this many turns. */
  maxTurns?: number;
  /** Reuse a browser (a fresh context is still made); otherwise one is launched and closed. */
  browser?: Browser;
  headless?: boolean;
  /** Hears of the game's page before it loads. */
  onPage?: (page: Page) => void;
  /** Folder name under test-results/ for failure artefacts. */
  artifactsName?: string;
  /** Replay the setup of a recorded transcript (overrides the fields above). */
  meta?: TranscriptMeta;
}

export interface WillowRunResult {
  transcript: Transcript;
  console: ConsoleCapture;
  /** What the run saw on the way, for flow assertions. */
  flow: {
    startScreen: boolean;
    ancientOptions: string[];
    board: boolean;
    gameOver: boolean;
    backToStart: boolean;
    /** The achievements in this browser's record after the game, by id, and the notice that is on screen then. */
    unlocked: string[];
    notice: string;
  };
  stats: {
    steps: number;
    actions: number;
    virtualMs: number;
    realMs: number;
    random: DeterminismInfo['calls'] | null;
  };
}

export const DEFAULT_ANCIENT = 'nest_of_swarm';
export const DEFAULT_STEP_MS = 100;
export const DEFAULT_MAX_TURNS = 80;
/** Fail if nothing on screen changes for this long (the game's own timeouts are 30 s). */
const STUCK_MS = 120_000;
/** src/net/achievements.ts DEVICE_ACHIEVEMENTS_KEY (written out: golden.ts runs this file in plain Node, which can't load src/). */
const ACHIEVEMENTS_KEY = 'scape_achievements_v1';
/** The notice waits this long at most for what else the end of a game unlocks (src/ui/AchievementNotice.ts GATHER_MS). */
const NOTICE_MS = 300;
/** Real-time limit for one action's click (the page clock is paused meanwhile). */
const ACTION_TIMEOUT_MS = 10_000;

declare global {
  interface Window {
    __willowLog?: LogRecorderState;
    __willowProbe?: () => Snapshot;
    __e2eDeterminism?: DeterminismInfo;
  }
}

async function look(page: Page): Promise<{ windows: string[][]; snap: Snapshot }> {
  return page.evaluate(() => ({
    windows: window.__willowLog ? window.__willowLog.windows.splice(0) : [],
    snap: window.__willowProbe!(),
  }));
}

async function perform(page: Page, action: Action): Promise<void> {
  await clickVisible(page.locator(action.selector), {
    timeout: ACTION_TIMEOUT_MS,
    button: action.how === 'rightclick' ? 'right' : 'left',
  });
  // The clock stands still between the two clicks, so nothing else happens in the game between them.
  if (action.then) await clickVisible(page.locator(action.then), { timeout: ACTION_TIMEOUT_MS });
}

/** The state the "already tried here" guard keys on: everything but the ticking countdown. */
function stateKey(g: GameView): string {
  return JSON.stringify({ ...g, timer: null });
}

/** Every card id (data-id) on screen, so log lines can number ids of any format. */
function collectIds(g: GameView, into: Set<string>): void {
  for (const side of [g.you, g.them]) {
    for (const c of [...side.landscapes, ...side.beings]) into.add(c.id);
    if (side.ancient) into.add(side.ancient.id);
  }
  for (const c of g.hand) into.add(c.id);
  for (const t of [...(g.overlays.target ?? []), ...(g.overlays.ritualTarget ?? [])]) {
    if (t.target !== 'opponent') into.add(t.target);
  }
  for (const c of g.overlays.waspDiscard ?? []) into.add(c.id);
}

/** Resolve the run's setup, from a recorded transcript's meta when given. */
export function runMeta(opts: Omit<WillowRunOptions, 'baseURL'> = {}): TranscriptMeta {
  if (opts.meta) return opts.meta;
  const d = resolveDeterminism({ seed: opts.seed, ...opts.stubs });
  const step = opts.stepMs ?? DEFAULT_STEP_MS;
  return {
    format: TRANSCRIPT_FORMAT,
    determinism: { version: DETERMINISM_VERSION, ...d },
    clockStart: new Date(opts.clockStart ?? DEFAULT_CLOCK_START).toISOString(),
    stepMs: step,
    actionGapMs: opts.actionGapMs ?? step,
    policy: POLICY_VERSION,
    ancient: opts.ancient ?? DEFAULT_ANCIENT,
    maxTurns: opts.maxTurns ?? DEFAULT_MAX_TURNS,
  };
}

/** Throws when a transcript was recorded by a different harness version than this one. */
export function assertReplayable(meta: TranscriptMeta): void {
  const problems: string[] = [];
  if (meta.format !== TRANSCRIPT_FORMAT) problems.push(`transcript format ${meta.format} (this harness writes ${TRANSCRIPT_FORMAT})`);
  if (meta.policy !== POLICY_VERSION) problems.push(`policy ${meta.policy} (this harness plays ${POLICY_VERSION})`);
  if (meta.determinism.version !== DETERMINISM_VERSION) {
    problems.push(`determinism v${meta.determinism.version} (this harness injects v${DETERMINISM_VERSION})`);
  }
  if (problems.length) throw new Error(`The golden was recorded by another harness version: ${problems.join('; ')}. Re-record it (npm run golden:record).`);
}

/**
 * Play one complete, deterministic game against Willow in a fresh browser
 * context: start screen → Play vs Willow → pick an Ancient → scripted turns
 * until the game-over screen → Return to Lobby → start screen. Returns the
 * transcript (read from the DOM only) and the console capture.
 */
export async function runWillowGame(opts: WillowRunOptions): Promise<WillowRunResult> {
  const meta = runMeta(opts);
  const started = Date.now();
  const ownBrowser = !opts.browser;
  const browser = opts.browser ?? await launchChrome({ headless: opts.headless ?? true });
  let e2e: E2EContext | null = null;
  let page: Page | null = null;
  let capture: ConsoleCapture | null = null;

  const transcript: Transcript = {
    meta,
    start: { playButton: null, ancients: [] },
    turns: [],
    end: null,
    after: null,
  };
  const flow: WillowRunResult['flow'] = {
    startScreen: false, ancientOptions: [], board: false, gameOver: false, backToStart: false, unlocked: [], notice: '',
  };
  const stats = { steps: 0, actions: 0, virtualMs: 0, realMs: 0, random: null as DeterminismInfo['calls'] | null };
  const merger = new LogMerger();

  try {
    e2e = await newE2EContext(browser, {
      determinism: {
        seed: meta.determinism.seed,
        mathRandom: meta.determinism.mathRandom,
        getRandomValues: meta.determinism.getRandomValues,
        randomUUID: meta.determinism.randomUUID,
      },
      clock: { start: Date.parse(meta.clockStart) },
    });
    const ctx = e2e;
    await ctx.context.addInitScript(installLogRecorder);
    await ctx.context.addInitScript(`window.__willowProbe = ${probePage.toString()};`);
    const opened = await ctx.newPage('player');
    page = opened.page;
    opts.onPage?.(page);
    capture = opened.console;
    const p = page;

    let virtual = 0;
    const tick = async (ms: number) => {
      await ctx.advance(ms);
      virtual += ms;
      stats.virtualMs += ms;
      stats.steps++;
    };
    /** Advance until `pred` holds for a snapshot, or fail after `limitMs` of virtual time. */
    const until = async (what: string, pred: (s: Snapshot) => boolean, limitMs = 30_000): Promise<Snapshot> => {
      for (let waited = 0; ; waited += meta.stepMs) {
        const { windows, snap } = await look(p);
        for (const w of windows) merger.push(w);
        if (pred(snap)) return snap;
        if (waited >= limitMs) throw new Error(`Timed out (${limitMs} ms virtual) waiting for ${what}; screen is '${snap.screen}'`);
        await tick(meta.stepMs);
      }
    };

    await p.goto(opts.baseURL, { waitUntil: 'load' });

    // Start screen.
    const start = await until('the start screen', (s) => s.screen === 'start' && !!s.start?.playButton);
    flow.startScreen = true;
    transcript.start.playButton = start.start!.playButton;
    const willowButton = p.getByRole('button', { name: /play vs willow/i });
    await ((await willowButton.count()) > 0 ? willowButton.first() : p.locator('#btn-play')).click({ timeout: ACTION_TIMEOUT_MS });
    await tick(meta.actionGapMs);

    // Ancient selection.
    const pick = await until('the Ancient selection', (s) => s.screen === 'ancients');
    flow.ancientOptions = pick.ancients!.map((a) => a.def);
    transcript.start.ancients = pick.ancients!.map((a) => a.name);
    if (!flow.ancientOptions.includes(meta.ancient)) throw new Error(`Ancient '${meta.ancient}' is not offered (${flow.ancientOptions.join(', ')})`);
    await p.locator(`#btn-level-${opts.level ?? 'normal'}`).click({ timeout: ACTION_TIMEOUT_MS });
    // Willow picks hers on the game's clock, which stands still: she does it now, however long the screen took to come.
    await tick(meta.actionGapMs);
    await p.locator(`.ancient-select-card[data-id="${meta.ancient}"]`).click({ timeout: ACTION_TIMEOUT_MS });
    virtual = 0;

    // The game.
    const seenIds = new Set<string>();
    let mem: TurnMemory = newTurnMemory();
    let current: TurnRecord | null = null;
    let lastKey = '';
    let tried = new Set<string>();
    let quiet = 0;
    for (;;) {
      const { windows, snap } = await look(p);
      for (const w of windows) merger.push(w);
      if (snap.screen !== 'game' || !snap.game) throw new Error(`Left the game screen unexpectedly (screen '${snap.screen}')`);
      const g = snap.game;
      flow.board = true;
      collectIds(g, seenIds);
      if (g.overlays.other.length > 0) {
        throw new Error(`Unexpected overlay on screen: ${g.overlays.other.map((o) => `${o.id} "${o.title}"`).join(', ')}`);
      }

      if (g.turn && (!current || g.turn !== current.who)) {
        if (transcript.turns.length >= meta.maxTurns) throw new Error(`No natural end after ${meta.maxTurns} turns`);
        current = {
          turn: transcript.turns.length + 1,
          who: g.turn,
          at: virtual,
          phase: g.phase,
          you: summarizeSide(g.you, g.hand.map((c) => c.name)),
          them: summarizeSide(g.them),
          actions: [],
          log: [],
        };
        transcript.turns.push(current);
        mem = newTurnMemory();
      }

      if (g.overlays.win) {
        flow.gameOver = true;
        transcript.end = {
          result: g.overlays.win.result,
          title: g.overlays.win.title,
          text: g.overlays.win.text,
          at: virtual,
          you: summarizeSide(g.you, g.hand.map((c) => c.name)),
          them: summarizeSide(g.them),
        };
        break;
      }

      const key = stateKey(g);
      if (key !== lastKey) {
        lastKey = key;
        tried = new Set();
        quiet = 0;
      }
      const action = decide(g, mem, DEFAULT_POLICY_OPTIONS).find((a) => !tried.has(a.key));
      if (action) {
        tried.add(action.key);
        if (action.selector.includes('.btn-ancient-choice')) await tick(600); // that window takes no press in its first half second
        await perform(p, action);
        action.remember?.(mem);
        current?.actions.push(action.label);
        stats.actions++;
        await tick(meta.actionGapMs);
      } else {
        await tick(meta.stepMs);
        quiet += meta.stepMs;
        if (quiet > STUCK_MS) throw new Error(`Nothing changed on screen for ${STUCK_MS / 1000} s of game time (phase '${g.phase}', turn '${g.turn}')`);
      }
    }

    // Game-log lines, split per turn at the "--- Turn N ---" markers.
    const norm = new LineNormalizer();
    norm.addKnownIds(seenIds);
    const segments = segmentLog(merger.lines.map((l) => norm.normalize(l)));
    transcript.turns.forEach((t, i) => { t.log = segments[i] ?? []; });
    if (segments.length > transcript.turns.length && transcript.turns.length > 0) {
      transcript.turns[transcript.turns.length - 1].log.push(...segments.slice(transcript.turns.length).flat());
    }

    // Back to the start screen.
    await p.locator('#btn-back-lobby').click({ timeout: ACTION_TIMEOUT_MS });
    await tick(meta.actionGapMs);
    const after = await until('the start screen after the game', (s) => s.screen === 'start' && !!s.start?.playButton);
    flow.backToStart = true;
    transcript.after = { playButton: after.start!.playButton };

    // What the game unlocked. It is not part of the transcript, so it is read once that is complete.
    await tick(NOTICE_MS);
    const record = await p.evaluate((key) => localStorage.getItem(key), ACHIEVEMENTS_KEY);
    flow.unlocked = Object.keys((JSON.parse(record ?? '{}') as { got?: object }).got ?? {}).sort();
    flow.notice = await p.locator('#achievement-notice').innerText();

    const leaks = projectionViolations(transcript);
    if (leaks.length) throw new Error(`The transcript records what the golden must not compare:\n  ${leaks.join('\n  ')}`);

    stats.random = await p.evaluate(() => window.__e2eDeterminism?.calls ?? null);
    stats.realMs = Date.now() - started;
    return { transcript, console: capture, flow, stats };
  } catch (e) {
    const dir = await saveFailureArtifacts(page, opts.artifactsName ?? 'willow-run', {
      console: capture ?? undefined,
      json: { transcript: { ...transcript, partialLog: merger.lines }, flow },
      error: e,
    });
    const err = e instanceof Error ? e : new Error(String(e));
    err.message += `\n  (artefacts: ${dir})`;
    throw err;
  } finally {
    await e2e?.close();
    if (ownBrowser) await browser.close().catch(() => {});
  }
}
