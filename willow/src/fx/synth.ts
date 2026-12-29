// Plays the sound library (sounds.ts) with Web Audio. Browsers let a page sound only after the player has pressed
// something, so nothing is opened before `wake`, which the first press calls. It rests when it has been quiet for a
// while, and while the page is hidden: a sound card that is held open costs power.
import { SOUNDS, type SoundName, type Voice } from './sounds';
import type { Volume } from './settings';

/** At most so many voices at a time, those included that are still to come: more only sum up to a crackle. */
export const MOST_VOICES = 8;
const REST_MS = 4000;
/** What a browser holds back for longer (Safari does, until the next press) is dropped: it would sound at the wrong moment. */
const LATE_MS = 500;
const LOUDNESS: Readonly<Record<Volume, number>> = { 1: 0.05, 2: 0.12, 3: 0.24, 4: 0.42 };

/** Noise as the old consoles made it: a shift register of 15 bits. The same every time. */
export function noise(length: number): Float32Array<ArrayBuffer> {
  const out = new Float32Array(length);
  let bits = 1;
  for (let i = 0; i < length; i++) {
    bits = (bits >> 1) | (((bits ^ (bits >> 1)) & 1) << 14);
    out[i] = bits & 1 ? 1 : -1;
  }
  return out;
}

type Context = Pick<AudioContext, 'currentTime' | 'sampleRate' | 'state' | 'destination' | 'createGain' | 'createOscillator' | 'createBuffer' | 'createBufferSource' | 'resume' | 'suspend' | 'close'>;

const newContext = (): Context | null => (typeof AudioContext === 'undefined' ? null : new AudioContext());

export class Synth {
  private ctx: Context | null = null;
  private grain: AudioBuffer | null = null;
  /** The voices that sound or are still to come, with their times by the context's clock. */
  private voices: Array<{ readonly from: number; readonly to: number; readonly stop: () => void }> = [];
  private rest: ReturnType<typeof setTimeout> | null = null;

  /** `whileHidden`: it sounds in a page in the background too (call.ts). */
  constructor(private readonly open: () => Context | null = newContext, private readonly whileHidden = false) {}

  /** From a press of the player's: from now on it can be heard. */
  wake(): void {
    this.ctx ??= this.open();
    this.resume();
  }

  /** Play one, `delay` ms from now. Before the first press, or while the page is hidden, nothing. */
  play(name: SoundName, volume: Volume, delay = 0): void {
    const { ctx } = this;
    if (!ctx || (document.hidden && !this.whileHidden)) return;
    this.resume();
    const start = ctx.currentTime + delay / 1000;
    this.voices = this.voices.filter(v => v.to > ctx.currentTime);
    for (const voice of SOUNDS[name] as readonly Voice[]) {
      const at = start + (voice.at ?? 0);
      if (this.voices.filter(v => v.from < at + voice.for && v.to > at).length < MOST_VOICES) this.voice(ctx, voice, at, LOUDNESS[volume]);
    }
  }

  /** Quiet at once, until the next sound. */
  hush(): void {
    this.drop();
    if (this.rest !== null) clearTimeout(this.rest);
    this.rest = null;
    if (this.ctx?.state === 'running') this.ctx.suspend().catch(() => {});
  }

  close(): void {
    this.hush();
    this.ctx?.close().catch(() => {});
    this.ctx = null;
    this.grain = null;
  }

  /** What was still to come doesn't come any more. */
  private drop(): void {
    for (const { stop } of this.voices) stop();
    this.voices = [];
  }

  private resume(): void {
    if (!this.ctx) return;
    // Not only 'suspended': on an iPhone a call or the locked screen leaves it 'interrupted'.
    if (this.ctx.state !== 'running' && this.ctx.state !== 'closed') {
      this.ctx.resume().catch(() => {});
      setTimeout(() => { if (this.ctx?.state !== 'running') this.drop(); }, LATE_MS);
    }
    if (this.rest !== null) clearTimeout(this.rest);
    this.rest = setTimeout(() => this.hush(), REST_MS);
  }

  private voice(ctx: Context, { wave, hz, for: long, loud = 0.5 }: Voice, at: number, loudness: number): void {
    const [from, to] = typeof hz === 'number' ? [hz, hz] : hz;
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(loud * loudness, at);
    gain.gain.exponentialRampToValueAtTime(0.0001, at + long);
    gain.connect(ctx.destination);
    let source: AudioScheduledSourceNode;
    let pitch: AudioParam;
    let unit = 1;
    if (wave === 'noise') {
      if (!this.grain) {
        this.grain = ctx.createBuffer(1, 16384, ctx.sampleRate);
        this.grain.copyToChannel(noise(16384), 0);
      }
      const buffer = ctx.createBufferSource();
      buffer.buffer = this.grain;
      buffer.loop = true;
      [source, pitch, unit] = [buffer, buffer.playbackRate, 1 / 8000];
    } else {
      const tone = ctx.createOscillator();
      tone.type = wave;
      [source, pitch] = [tone, tone.frequency];
    }
    pitch.setValueAtTime(from * unit, at);
    if (to !== from) pitch.exponentialRampToValueAtTime(to * unit, at + long);
    source.connect(gain);
    source.onended = () => gain.disconnect();
    source.start(at);
    source.stop(at + long);
    this.voices.push({
      from: at, to: at + long,
      stop: () => {
        source.stop();
        gain.disconnect();
      },
    });
  }
}
