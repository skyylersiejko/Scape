// A game against Willow: the part of the app that works without a network. main.ts fetches it as soon
// as the start page stands.

import { createInitialGameState } from '../game/engine';
import type { AppScreen } from '../main';
import { LocalBotController } from '../match/LocalBotController';
import { willowLearning } from '../match/local/learning';
import { recordFeats } from '../net/achievements';
import { keptSkin } from '../net/skins';
import { BOT_USER, GameScreen } from '../screens/GameScreen';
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
  const controller = new LocalBotController(createInitialGameState('local_bot_game', uid, BOT_USER.uid), uid, { willow: learning?.lessons });
  learning?.follow(controller);
  recordFeats(controller);
  return new GameScreen((nav: string) => {
    if (nav === 'lobby') onLeave();
  }, { controller, cardBacks: { mine: keptSkin().skin, theirs: null } });
}
