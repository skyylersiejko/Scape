// The call of a friend's challenge (ui/ChallengePopup.ts), the one sound that needs no board on the screen: all the others
// are BoardFx.ts's. So the page has a synth of its own for it, with the player's own switch and volume. And unlike the
// others it sounds in a page in the background too, where the player can't see that somebody asks.
import { pressedSound } from './press';
import { fxSettings } from './settings';
import { Synth } from './synth';

/** What comes within this time of a call is one call with it. */
export const CALLS_APART_MS = 2_000;

export interface ChallengeCall {
  /** Sounds it, unless the player has switched the sound off, or has not pressed anything on this page yet: no browser lets it sound then. */
  ring(): void;
  dispose(): void;
}

export function createChallengeCall(synth: Pick<Synth, 'wake' | 'play' | 'close'> = new Synth(pressedSound, true)): ChallengeCall {
  let last = -Infinity;

  function safely(run: () => void): void {
    try {
      run();
    } catch (error) {
      console.warn('[scape] the call of a challenge failed:', error);
    }
  }

  return {
    ring() {
      const { sound, volume } = fxSettings();
      if (!sound || Date.now() - last < CALLS_APART_MS || navigator.userActivation?.hasBeenActive === false) return;
      last = Date.now();
      safely(() => {
        synth.wake();
        synth.play('challenge', volume);
      });
    },
    dispose() {
      safely(() => synth.close());
    },
  };
}
