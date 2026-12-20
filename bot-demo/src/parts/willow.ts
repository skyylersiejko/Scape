// A game against Willow: the part of the app that works without a network. main.ts fetches it as soon
// as the start page stands.

import { createInitialGameState } from '../game/engine';
import type { AppScreen } from '../main';
import { LocalBotController } from '../match/LocalBotController';
import { recordFeats } from '../net/achievements';
import { keptSkin } from '../net/skins';
import { BOT_USER, BotGameScreen } from '../screens/BotGameScreen';
import { showAchievements } from '../ui/AchievementNotice';

/** A new game. The page's achievements follow it, as they do an online match (screens/match/feats.ts). */
export function createWillowScreen(onLeave: () => void): AppScreen {
  showAchievements();
  const uid = `guest_${Date.now()}`;
  const controller = new LocalBotController(createInitialGameState('local_bot_game', uid, BOT_USER.uid), uid);
  recordFeats(controller);
  return new BotGameScreen((nav: string) => {
    if (nav === 'lobby') onLeave();
  }, { controller, cardBacks: { mine: keptSkin().skin, theirs: null } });
}
