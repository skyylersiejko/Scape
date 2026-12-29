// Safari lets a page sound only through what was opened in a press. The press that leads online comes before the online
// part of the app is there (parts/online.ts), and until a friend's challenge calls (call.ts) it may stay the only one. So
// the page hears its presses from the start on (main.ts), and opens in one of them what the call will sound through.
import { fxSettings } from './settings';

/** What a press has opened. `runs`: the browser has let it run, so it may sound from now on without another press. */
let opened: { readonly sound: AudioContext; runs: boolean; taken: boolean } | null = null;

const isGone = (): boolean => opened === null || opened.sound.state === 'closed';

function press(): void {
  if (isGone()) opened = null;
  if (opened?.runs || typeof AudioContext === 'undefined' || !fxSettings().sound) return;
  if (navigator.userActivation?.hasBeenActive === false) return; // Escape, say: the browser takes it for no press
  try {
    const mine = (opened ??= { sound: new AudioContext(), runs: false, taken: false });
    mine.sound.resume().then(() => {
      mine.runs = true;
      return mine.taken ? undefined : mine.sound.suspend(); // at rest until it is needed: held open it costs power (synth.ts)
    }).catch(() => {});
  } catch {
    // No sound on this device.
  }
}

/** From the page's start on. A click and not the pointer's coming down: on an iPhone only the end of a touch counts. */
export function hearPresses(): void {
  document.addEventListener('click', press, true);
  document.addEventListener('keydown', press, true);
}

/** What a press has opened, for a synth of its own; without one a new one, which may stay silent in Safari. */
export function pressedSound(): AudioContext | null {
  if (opened && !isGone()) {
    opened.taken = true;
    return opened.sound;
  }
  return typeof AudioContext === 'undefined' ? null : new AudioContext();
}
