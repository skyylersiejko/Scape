// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SOUNDS, type SoundName, type Voice } from '../../src/fx/sounds';
import { MOST_VOICES, Synth, noise } from '../../src/fx/synth';

/** A Web Audio context that only writes down what is asked of it. */
function fakeContext() {
  const param = () => ({ setValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() });
  const started: number[] = [];
  const stop = vi.fn();
  const source = () => ({ connect: vi.fn(), start: (at: number) => { started.push(at); }, stop, frequency: param(), playbackRate: param(), onended: null });
  const ctx = {
    currentTime: 0, sampleRate: 48000, state: 'running', destination: {},
    createGain: () => ({ gain: param(), connect: vi.fn(), disconnect: vi.fn() }), createOscillator: source, createBufferSource: source,
    createBuffer: () => ({ copyToChannel: vi.fn() }),
    suspend: vi.fn(async () => { ctx.state = 'suspended'; }), resume: vi.fn(async () => { ctx.state = 'running'; }), close: vi.fn(async () => {}),
  };
  return { ctx, started, stop };
}
let hidden = false;
beforeEach(() => {
  vi.useFakeTimers();
  hidden = false;
  vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

it('is silent, and opens nothing, before the player has pressed something', () => {
  const open = vi.fn(() => null);
  const synth = new Synth(open);
  synth.play('cast', 2);
  expect(open).not.toHaveBeenCalled();
  synth.wake();
  synth.play('cast', 2); // no Web Audio here
  expect(open).toHaveBeenCalledOnce();
});

describe('with a context', () => {
  const awake = () => {
    const fake = fakeContext();
    const synth = new Synth(() => fake.ctx as never);
    synth.wake();
    return { ...fake, synth };
  };

  it('plays every sound of the library, at its time', () => {
    for (const name of Object.keys(SOUNDS) as SoundName[]) {
      const { synth, started } = awake();
      synth.play(name, 2, 500);
      expect(started, name).toEqual((SOUNDS[name] as readonly Voice[]).map(v => 0.5 + (v.at ?? 0)));
    }
  });

  it('never has more than eight voices, and has room again when they have ended', () => {
    const { synth, started, ctx } = awake();
    for (let i = 0; i < 12; i++) synth.play('press', 2);
    expect(started).toHaveLength(MOST_VOICES);
    ctx.currentTime = 10;
    synth.play('press', 2);
    expect(started).toHaveLength(MOST_VOICES + 1);
  });

  it('counts only what sounds at the same time: the tune at the end of a long stack is whole', () => {
    const { synth, started } = awake();
    [0, 170, 340].forEach(at => { synth.play('ignite', 2, at); synth.play('hit', 2, at + 170); });
    const before = started.length;
    synth.play('win', 2, 850);
    expect(started.length - before).toBe(SOUNDS.win.length);
  });

  it('hushed in the middle of a tune, the rest of it doesn\'t come later', () => {
    const { synth, started, stop } = awake();
    synth.play('win', 2);
    stop.mockClear();
    synth.hush();
    expect(stop).toHaveBeenCalledTimes(SOUNDS.win.length);
    synth.play('ritual', 2);
    expect(started).toHaveLength(SOUNDS.win.length + SOUNDS.ritual.length);
  });

  it('what the browser holds back until the next press doesn\'t come with that press', async () => {
    const { synth, started, stop, ctx } = awake();
    ctx.state = 'suspended';
    ctx.resume.mockImplementation(async () => {});
    synth.play('opening', 2);
    expect(started).toHaveLength(SOUNDS.opening.length);
    stop.mockClear();
    await vi.advanceTimersByTimeAsync(600);
    expect(stop, 'each of them called off').toHaveBeenCalledTimes(SOUNDS.opening.length);
    // One that has only rested is there again in a moment, and plays on.
    ctx.resume.mockImplementation(async () => { ctx.state = 'running'; });
    synth.play('win', 2);
    stop.mockClear();
    await vi.advanceTimersByTimeAsync(600);
    expect(stop).not.toHaveBeenCalled();
  });

  it('wakes again after a call or a locked iPhone', () => {
    const { synth, ctx } = awake();
    ctx.state = 'interrupted';
    synth.wake();
    expect(ctx.resume).toHaveBeenCalledOnce();
  });

  it('rests when it has been quiet, wakes for the next, and is silent while the page is hidden', async () => {
    const { synth, started, ctx } = awake();
    synth.play('press', 1);
    await vi.advanceTimersByTimeAsync(5000);
    expect(ctx.state).toBe('suspended');
    synth.play('press', 1);
    expect([ctx.resume.mock.calls.length, started.length]).toEqual([1, 2]);
    hidden = true;
    synth.play('press', 1);
    expect(started).toHaveLength(2);
  });
});

it('the noise is the same every time, and no tone', () => {
  expect([...noise(200)]).toEqual([...noise(200)]);
  const high = noise(16384).filter(v => v > 0).length;
  expect(high).toBeGreaterThan(7000);
  expect(high).toBeLessThan(9400);
});

it('each sound is short, and within its bounds', () => {
  for (const [name, voices] of Object.entries(SOUNDS) as Array<[string, readonly Voice[]]>) {
    for (const v of voices) {
      expect((v.at ?? 0) + v.for, name).toBeLessThan(1);
      expect(v.loud ?? 0.5, name).toBeLessThanOrEqual(1);
      for (const hz of [v.hz].flat()) expect(hz as number, name).toBeGreaterThan(40);
    }
  }
});
