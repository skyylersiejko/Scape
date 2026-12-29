// Whole games for the lineage's tests (not a test file): a player against Willow on a LocalController, every move
// at once, with the tape (match/local/GameTape.ts) listening as it does in the app.
import type { GameState } from '../../src/types';
import type { GameAction, Uid } from '../../src/game/actions/types';
import { willowsChoice, willowsMoves } from '../../src/game/ai';
import { createInitialGameState, getOpponentState, getPlayerState } from '../../src/game/engine';
import { decisionKind } from '../../src/game/lineage/situation';
import type { Lineage } from '../../src/game/lineage/store';
import { getPending } from '../../src/game/pending';
import { applyAction } from '../../src/game/reducer';
import { canAttack, powerOf } from '../../src/game/rules';
import { LocalController } from '../../src/match/LocalController';
import { GameTape } from '../../src/match/local/GameTape';

export const PLAYER = 'guest_1';
export const WILLOW = 'willow_opponent';

export type Policy = (s: GameState, uid: Uid) => readonly GameAction[];

/** Willow, but at every attack she keeps her strongest being back. */
export const keepsOneBack: Policy = (s, uid) => {
  if (decisionKind(s, uid) === 'k') {
    const mine = getPlayerState(s, uid).battlefield.filter(canAttack).sort((a, b) => powerOf(b) - powerOf(a));
    if (mine.length >= 2) return [{ t: 'declareAttackers', cardIds: mine.slice(1).map(c => c.id), on: true }, { t: 'advancePhase' }];
  }
  return willowsMoves(s, uid);
};

/**
 * One game from a seed: the player with `policy`, Willow with `lineage` if any (her lessons played are on the tape),
 * the Nest of Swarm and Misty Isle as their Ancients. `onDecision` sees each state in which somebody is to move.
 */
export function game(
  seed: number, policy: Policy, lineage?: Lineage, onDecision?: (s: GameState, uid: Uid) => void, setup?: (ctl: LocalController) => void,
): { tape: GameTape; end: GameState } {
  const hex = ((seed * 2654435761) >>> 0).toString(16).padStart(8, '0').repeat(4);
  let s = createInitialGameState('local_game', PLAYER, WILLOW, { seed: hex, now: 0 });
  for (const [uid, defId] of [[PLAYER, 'nest_of_swarm'], [WILLOW, 'misty_isle']] as const) {
    const r = applyAction(s, uid, { t: 'selectAncient', defId }, { now: 0, online: false });
    if (!r.ok) throw new Error(r.reason);
    s = r.state;
  }
  const ctl = new LocalController(s, PLAYER, { now: () => 0 });
  setup?.(ctl);
  const tape = new GameTape(ctl, PLAYER);
  for (let n = 0; n < 4000 && !ctl.state.winner; n++) {
    const wait = getPending(ctl.state);
    if (!wait) break;
    const uid = wait.actors[0];
    const before = ctl.state;
    onDecision?.(before, uid);
    let moves: readonly GameAction[];
    if (uid === WILLOW && lineage) {
      const choice = willowsChoice(before, uid, lineage);
      moves = choice.moves;
      if (choice.lesson) tape.lessonPlayed(before, uid, moves, choice.lesson);
    } else {
      moves = (uid === PLAYER ? policy : willowsMoves)(before, uid);
    }
    let made = 0;
    for (const move of moves) {
      if (made > 0 && !getPending(ctl.state)?.actors.includes(uid)) break;
      if (!ctl.actNow(move, uid).ok) break;
      made += 1;
    }
    if (made === 0 && !ctl.actNow({ t: 'claimTimeout' }, uid).ok) break;
  }
  tape.stop();
  return { tape, end: ctl.state };
}

/**
 * The seed of a game against `keepsOneBack` in which Willow learns one thing, and what: which situation, and the move of
 * the player's that beat hers. Another game takes its place whenever a change of the rules, or of how she plays, moves it.
 */
export const LESSON = { seed: 2, k: 'k|me:in,in,in|them:-|wp:1|dp:0', m: 'k:in.in' } as const;

/** Whose WP is lower at the end; for a game cut short. */
export const ahead = (s: GameState, uid: Uid): boolean => getPlayerState(s, uid).willPower > getOpponentState(s, uid).willPower;
