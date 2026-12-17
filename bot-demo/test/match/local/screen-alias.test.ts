// screens/BotGameScreen.ts is the game screen's old name, kept for one release: the same
// class and values, and the same types (those are checked by `npm run typecheck`).
import { expect, expectTypeOf, it } from 'vitest';
import * as oldName from '../../../src/screens/BotGameScreen';
import type { BotGameScreen, BotGameScreenOptions } from '../../../src/screens/BotGameScreen';
import { BOT_USER, GameScreen } from '../../../src/screens/GameScreen';
import type { GameScreenOptions } from '../../../src/screens/GameScreen';

it('BotGameScreen is GameScreen under its old name', () => {
  expect(oldName.BotGameScreen).toBe(GameScreen);
  expect(oldName.BOT_USER).toBe(BOT_USER);
  expectTypeOf<BotGameScreen>().toEqualTypeOf<GameScreen>();
  expectTypeOf<BotGameScreenOptions>().toEqualTypeOf<GameScreenOptions>();
});
