// @vitest-environment happy-dom
// The call of a challenge (fx/call.ts): when it sounds and when it doesn't. The synth is a stand-in; how the sounds are
// made is synth.test.ts's, and how the page may sound at all press.test.ts's.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CALLS_APART_MS, createChallengeCall, type ChallengeCall } from '../../src/fx/call';
import { setSound } from '../../src/fx/settings';
import { SOUNDS, type Voice } from '../../src/fx/sounds';
import { Synth } from '../../src/fx/synth';

let said: string[];
let call: ChallengeCall;
const synth = {
  wake: () => { said.push('wake'); },
  play: (name: string, volume: number) => { said.push(`${name} ${volume}`); },
  close: () => { said.push('close'); },
};

beforeEach(() => {
  localStorage.clear();
  vi.useFakeTimers({ now: 1_000_000 });
  said = [];
  call = createChallengeCall(synth);
});
afterEach(() => {
  call.dispose();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const heard = () => said.splice(0);

it('sounds with the player\'s volume, and two challenges at once are one call', () => {
  call.ring();
  call.ring();
  expect(heard()).toEqual(['wake', 'challenge 2']);
  vi.advanceTimersByTime(CALLS_APART_MS);
  localStorage.setItem('scape.volume.v1', '4');
  call.ring();
  expect(heard()).toEqual(['wake', 'challenge 4']);
});

it('obeys the switch: off it neither opens the sound nor plays, and switched on again it does both', () => {
  setSound(false);
  call.ring();
  expect(heard()).toEqual([]);
  setSound(true);
  call.ring();
  expect(heard()).toEqual(['wake', 'challenge 2']);
});

it('says nothing on a page that was never pressed: the browser would hold it back', () => {
  vi.stubGlobal('navigator', { userActivation: { hasBeenActive: false } });
  call.ring();
  expect(heard()).toEqual([]);
});

it('a sound that fails stops nothing', () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const broken = createChallengeCall({ ...synth, wake: () => { throw new Error('no sound card'); } });
  expect(() => broken.ring()).not.toThrow();
  expect(warn).toHaveBeenCalledOnce();
  broken.dispose();
});

it('sounds in the background too, where the other sounds are silent', () => {
  const starts: number[] = [];
  const node = () => ({ connect() {}, disconnect() {}, start: (at: number) => starts.push(at), stop() {}, gain: param(), frequency: param(), type: '' });
  const param = () => ({ setValueAtTime() {}, exponentialRampToValueAtTime() {} });
  const context = { currentTime: 0, sampleRate: 44_100, state: 'running', destination: {}, createGain: node, createOscillator: node, resume: async () => {}, suspend: async () => {}, close: async () => {} };
  const open = () => context as unknown as AudioContext;
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  for (const [whileHidden, voices] of [[false, 0], [true, SOUNDS.challenge.length]] as const) {
    const one = new Synth(open, whileHidden);
    one.wake();
    one.play('challenge', 2);
    expect(starts.splice(0)).toHaveLength(voices);
    one.close();
  }
});

it('is a horn: one note three times and a leap up, where the jingle of the Ancients is three notes of a music box', () => {
  const tune = (voices: readonly Voice[], wave: string) => voices.filter((voice) => voice.wave === wave).map(({ hz, at }) => [at, hz]);
  expect(tune(SOUNDS.challenge, 'sawtooth')).toEqual([[0, 392], [0.12, 392], [0.24, 392], [0.36, 587.3]]);
  expect(tune(SOUNDS.opening, 'sawtooth')).toEqual([]);
  expect(tune(SOUNDS.opening, 'square').map(([, hz]) => hz)).toEqual([880, 784, 1046.5]);
});
