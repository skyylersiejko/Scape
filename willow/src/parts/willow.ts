// A game against Willow: the part of the app that works without a network. main.ts fetches it as soon
// as the start page stands.

import { createInitialGameState } from '../game/engine';
import type { AppScreen } from '../main';
import { LocalController } from '../match/LocalController';
import { willowLearning } from '../match/local/learning';
import { readWillowLevel } from '../match/local/willowLevel';
import { recordFeats } from '../net/achievements';
import { beginPlacement, endPlacement, placementEndOf } from '../net/placementRecord';
import { keptSkin } from '../net/skins';
import { browserStore, type KeyValueStore } from '../net/store';
import { WILLOW_USER, GameScreen } from '../screens/GameScreen';
import { showAchievements } from '../ui/AchievementNotice';
import { showWillowNotice } from '../ui/WillowNotice';

/**
 * A new game. The page's achievements follow it, as they do an online match (screens/match/feats.ts). While
 * learning is on for the account that plays here, Willow plays what she has learned from it, and goes over the
 * game once it is over (match/local/learning.ts).
 */
export function createWillowScreen(onLeave: () => void): AppScreen {
  showAchievements();
  showWillowNotice();
  const uid = `guest_${Date.now()}`;
  const learning = willowLearning(uid);
  const controller = new LocalController(createInitialGameState('local_game', uid, WILLOW_USER.uid), uid, { willow: learning?.lessons, level: readWillowLevel() });
  learning?.follow(controller);
  recordFeats(controller);
  return new GameScreen((nav: string) => {
    if (nav === 'lobby') onLeave();
  }, { controller, cardBacks: { mine: keptSkin().skin, theirs: null } });
}

/**
 * The placement game against Willow that the lobby has noted (N20.10, net/placementRecord.ts), once. Willow
 * plays as she always has (never strong, N29: the first rank stays comparable), and still goes over the game afterwards while learning is on (the owner's answer
 * 2). How it ends is noted for the lobby, which counts it: a win or a loss does; a concede, or leaving before the
 * end, doesn't. Throws when no game waits (main.ts looks first).
 */
export function createPlacementScreen(onLeave: () => void, store: KeyValueStore | null = browserStore()): AppScreen {
  if (!beginPlacement(store)) throw new Error('no placement game waits on this device');
  showAchievements();
  showWillowNotice();
  const uid = `guest_${Date.now()}`;
  const learning = willowLearning(uid);
  const controller = new LocalController(createInitialGameState('local_game', uid, WILLOW_USER.uid), uid);
  learning?.follow(controller);
  recordFeats(controller);
  const off = controller.subscribe((update) => {
    const over = update.events.find((e) => e.k === 'gameOver');
    if (!over || over.k !== 'gameOver') return;
    off();
    endPlacement(store, placementEndOf(over.winner, over.why, uid));
  });
  // A page that goes away before the end leaves the game, as the way back does.
  const left = () => endPlacement(store, 'left');
  window.addEventListener('pagehide', left);
  const screen = new GameScreen((nav: string) => {
    if (nav === 'lobby') onLeave();
  }, { controller, cardBacks: { mine: keptSkin().skin, theirs: null }, placement: true });
  return {
    getElement: () => screen.getElement(),
    destroy() {
      window.removeEventListener('pagehide', left);
      off();
      left(); // nothing once it has ended
      screen.destroy();
    },
  };
}
