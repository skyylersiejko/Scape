// @vitest-environment happy-dom
// No emoji reaches the screen: the game draws its signs as its pixel icons (ui/icons.ts). The engine still writes its
// own signs into the log, which both players' games compare after every move; the screen draws each as its icon
// (LOG_SIGNS in ui/logText.ts). What players write (chat, names) may hold emoji: that is theirs, and not looked at here.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CardInstance, GameState } from '../../src/types';
import { getPlayerState } from '../../src/game/engine';
import { LocalController } from '../../src/match/LocalController';
import { GameScreen } from '../../src/screens/GameScreen';
import {
  damageChoicePopup, finalBlowPopup, newAncientPopup, noContestPopup, pausePopup, resultPopup, ritualPopup, ritualTargetPopup, ritualsPopup,
  settingsPopup, stackColumn, stackPopup, stopPopup, stoppedPopup, turnPopup, yardPopup,
} from '../../src/screens/board/popups';
import { logHtml, type Seat } from '../../src/screens/board/words';
import { LOG_SIGNS, logLineHtml } from '../../src/ui/logText';
import { WILLOW, DESKTOP, HUMAN, PHONE, T, TABLET, genesis, mount, windowSize, withPlayer } from '../match/local/fakes';
import { iconOf, seen } from './seen';

/** An emoji, or a symbol drawn as one (✓ ✕ ⋯ ▴ ▶): what the game shows as an icon instead. */
const EMOJI = /[\p{Extended_Pictographic}\u2713-\u2717\u22EF\u25B2-\u25C5\uFE0F]/u;

const GAME_DIR = join(__dirname, '../..');

function filesIn(folder: string): string[] {
  return readdirSync(folder).flatMap((name) => {
    const path = join(folder, name);
    return statSync(path).isDirectory() ? filesIn(path) : [path];
  });
}

/** Where a text of the screen holds an emoji: its text, or the words of its attributes. */
function emojiIn(root: Element): string[] {
  const found: string[] = [];
  const walk = (node: Node): void => {
    if (node.nodeType === 3 && EMOJI.test(node.textContent ?? '')) found.push(`text: ${node.textContent!.trim()}`);
    if (node.nodeType !== 1) return;
    const el = node as Element;
    for (const name of ['alt', 'title', 'aria-label', 'placeholder', 'value']) {
      const words = el.getAttribute(name);
      if (words && EMOJI.test(words)) found.push(`${name}: ${words}`);
    }
    el.childNodes.forEach(walk);
  };
  walk(root);
  return found;
}

const drawn = (html: string): HTMLElement => {
  const box = document.createElement('div');
  box.innerHTML = html;
  return box;
};

describe('the code', () => {
  it("has no emoji in what the screen shows: the game's code outside the engine, its page and the desktop app", () => {
    const files = [...filesIn(join(GAME_DIR, 'src')), ...filesIn(join(GAME_DIR, 'electron')), join(GAME_DIR, 'index.html')]
      .filter((path) => /\.(ts|css|html|cjs|js)$/.test(path) && !relative(GAME_DIR, path).startsWith(join('src', 'game')));
    const found = files.flatMap((path) => {
      let text = readFileSync(path, 'utf8');
      // The one place the engine's signs stand outside the engine: the map that draws them.
      if (path.endsWith(join('src', 'ui', 'logText.ts'))) text = text.replace(/export const LOG_SIGNS[\s\S]*?\n\};/, '');
      return text.split('\n').flatMap((line, i) => (EMOJI.test(line) ? [`${relative(GAME_DIR, path)}:${i + 1}: ${line.trim()}`] : []));
    });
    expect(found).toEqual([]);
  });

  it('draws every sign the engine writes at the start of a line, and knows no sign the engine does not write', () => {
    const engine = filesIn(join(GAME_DIR, 'src', 'game')).filter((path) => path.endsWith('.ts')).map((path) => readFileSync(path, 'utf8')).join('\n');
    const written = new Set([...engine.matchAll(/[`'"](\p{Extended_Pictographic})\uFE0F? /gu)].map((m) => m[1]));
    expect([...written].filter((sign) => !(sign in LOG_SIGNS))).toEqual([]);
    expect(Object.keys(LOG_SIGNS).filter((sign) => !written.has(sign))).toEqual([]);
  });
});

describe('the log', () => {
  it('shows each sign as its icon, before the words', () => {
    for (const [sign, name] of Object.entries(LOG_SIGNS)) {
      const line = drawn(logLineHtml(`${sign} FINAL BLOW: <b>You</b> win!`));
      expect([iconOf(line.firstElementChild!), seen(line), emojiIn(line)]).toEqual([name, `[${name}] FINAL BLOW: <b>You</b> win!`, []]);
    }
    expect(seen(drawn(logLineHtml('Combat resolved.')))).toBe('Combat resolved.');
  });

  it('as the board shows it: the lines as the game wrote them stay in data-line', () => {
    const lines = Object.keys(LOG_SIGNS).map((sign) => `${sign} ${HUMAN} drew 1 card(s).`);
    const gs: GameState = { ...genesis(), log: lines };
    const seat: Seat = { uid: HUMAN, opponent: 'Willow', online: false };
    const log = drawn(logHtml(gs, seat, lines.length));
    expect(emojiIn(log)).toEqual([]);
    expect([...log.querySelectorAll<HTMLElement>('.game-log-entry')].map((e) => e.dataset.line)).toEqual(lines);
  });
});

describe('the windows over the board', () => {
  const willow: Seat = { uid: HUMAN, opponent: 'Willow', online: false };
  const online: Seat = { uid: HUMAN, opponent: 'Bo', online: true };

  it('none of them has an emoji', () => {
    const gs = genesis();
    const me = getPlayerState(gs, HUMAN);
    const card = (defId: string): CardInstance => me.deck.find((c) => c.defId === defId)!;
    const zone = withPlayer(gs, HUMAN, (p) => ({ ...p, ritualZone: [card('landscape'), card('ignite')], yard: [card('spike')] }));
    const stacked: GameState = { ...zone, priorityPlayer: HUMAN, stack: [{ id: 's1', cardDefId: 'ignite', playerId: WILLOW, target: 'opponent' }] as GameState['stack'] };
    const aims = [{ target: 'opponent' as const, label: 'Willow' }];
    const windows = [
      turnPopup(true, willow), turnPopup(false, willow), turnPopup(false, online),
      stackPopup(stacked, willow), stackColumn(stacked, willow), ritualPopup(zone, willow),
      yardPopup(zone, willow, 'mine'), yardPopup(zone, online, 'opp'),
      resultPopup({ ...gs, winner: HUMAN }, willow), resultPopup({ ...gs, winner: WILLOW }, online), noContestPopup('The match was called off.'),
      newAncientPopup(gs, willow), newAncientPopup(stacked, willow),
      ritualTargetPopup({ ...gs, pendingRitualTarget: { ritualName: 'Flock Control', uid: HUMAN } }, willow, aims),
      ritualTargetPopup({ ...gs, pendingRitualTarget: { ritualName: 'Ignite Surge', uid: HUMAN, igniteBoost: 1 } }, willow, aims),
      damageChoicePopup(gs), finalBlowPopup(gs, willow), ritualsPopup(() => true),
      settingsPopup(false, false), settingsPopup(false, true), settingsPopup(true, false), pausePopup(),
      stopPopup(null), stopPopup('combat'), stoppedPopup('play1'),
    ];
    for (const html of windows) expect(emojiIn(drawn(html)), html.slice(0, 120)).toEqual([]);
  });
});

describe('the boards', () => {
  let screen: GameScreen | null = null;

  beforeEach(() => vi.useFakeTimers({ now: T }));
  afterEach(() => {
    screen?.destroy();
    screen = null;
    vi.useRealTimers();
  });

  /** Both Ancients chosen, then (test setup) the player's play 1 with cards in every zone of both sides. */
  function busy(): GameState {
    const ctl = new LocalController(genesis(), HUMAN, { now: () => T });
    ctl.actNow({ t: 'selectAncient', defId: 'smoldering_volcano' });
    ctl.actNow({ t: 'selectAncient', defId: 'misty_isle' }, WILLOW);
    let s: GameState = { ...ctl.state, currentTurn: HUMAN, priorityPlayer: HUMAN, phase: 'play1', combatStep: 'none' };
    for (const uid of [HUMAN, WILLOW]) {
      s = withPlayer(s, uid, (p) => {
        const take = (defId: string, n = 1) => p.deck.filter((c) => c.defId === defId).slice(0, n);
        const lands = take('landscape', 4);
        const beings = [...take('insect'), ...take('pondus')];
        const ritual = take('ignite');
        const yard = take('spike');
        const used = new Set([...lands, ...beings, ...ritual, ...yard].map((c) => c.id));
        return { ...p, battlefield: [...p.battlefield, ...lands, ...beings], ritualZone: ritual, yard, deck: p.deck.filter((c) => !used.has(c.id)) };
      });
    }
    return s;
  }

  it.each([['wide', DESKTOP], ['small', TABLET], ['phone', PHONE]] as const)('the %s board, its card box and a question: no emoji', (_, size) => {
    windowSize(size);
    const ctl = new LocalController(busy(), HUMAN, { now: () => Date.now() });
    screen = new GameScreen(() => {}, { controller: ctl });
    const el = mount(screen.getElement());
    expect(el.querySelector('#hand-cards .card')).not.toBeNull();
    expect(emojiIn(el)).toEqual([]);
    // The box of a card: its moves and its line.
    el.querySelector('#my-landscapes .card')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    expect(el.querySelector('#card-sheet')).not.toBeNull();
    expect(emojiIn(el)).toEqual([]);
    el.querySelector<HTMLElement>('#btn-sheet-close')!.click();
    // The settings, and the question before conceding.
    el.querySelector<HTMLElement>('#btn-settings')!.click();
    el.querySelector<HTMLElement>('#btn-settings-concede')!.click();
    expect(el.querySelector('#game-question')).not.toBeNull();
    expect(emojiIn(el)).toEqual([]);
  });
});
