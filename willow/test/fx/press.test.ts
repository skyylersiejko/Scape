// @vitest-environment happy-dom
// The sound that the page opens in a press (fx/press.ts), for the call of a challenge: Safari lets nothing sound that was
// not started in one. The sound here is a stand-in that is as strict: outside a press it doesn't run.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setSound } from '../../src/fx/settings';

let inPress: boolean;
let made: Sound[];

class Sound {
  state = 'suspended';
  readonly asked: string[] = [];
  private free = false;
  private readonly waits: Array<() => void> = [];
  constructor() {
    made.push(this);
  }
  resume(): Promise<void> {
    this.asked.push('resume');
    this.free ||= inPress;
    if (!this.free) return new Promise((resolve) => this.waits.push(resolve));
    this.state = 'running';
    for (const go of this.waits.splice(0)) go();
    return Promise.resolve();
  }
  async suspend(): Promise<void> {
    this.asked.push('suspend');
    this.state = 'suspended';
  }
  async close(): Promise<void> {
    this.state = 'closed';
  }
}

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
/** A press of the player's; `counts`: the browser takes it for one (Escape or Shift alone it doesn't). */
async function press(counts = true, event: Event = new MouseEvent('click', { bubbles: true })): Promise<void> {
  inPress = counts;
  document.body.dispatchEvent(event);
  inPress = false;
  await settle();
}

let pressedSound: () => AudioContext | null;
beforeEach(async () => {
  localStorage.clear();
  made = [];
  inPress = false;
  vi.stubGlobal('AudioContext', Sound);
  vi.resetModules(); // each test is a page of its own
  const page = await import('../../src/fx/press');
  page.hearPresses();
  pressedSound = page.pressedSound;
});
afterEach(() => {
  vi.unstubAllGlobals();
  document.body.replaceWith(document.createElement('body'));
});

it('the first press opens it, and it rests until it is needed; then it sounds without another press', async () => {
  expect(made).toHaveLength(0);
  await press();
  await press();
  expect([made.length, made[0]!.asked]).toEqual([1, ['resume', 'suspend']]);
  expect(pressedSound()).toBe(made[0]);
  await made[0]!.resume(); // the synth's, when a challenge comes
  expect([made.length, made[0]!.state]).toEqual([1, 'running']);
});

it('a key counts too, and one that the browser doesn\'t count is made good by the next', async () => {
  await press(false, new KeyboardEvent('keydown', { key: 'Shift', bubbles: true }));
  expect([made.length, made[0]!.state, made[0]!.asked]).toEqual([1, 'suspended', ['resume']]);
  await press(true, new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  expect([made.length, made[0]!.asked.filter((one) => one === 'resume').length]).toEqual([1, 2]);
  await made[0]!.resume();
  expect(made[0]!.state).toBe('running');
});

it('where the browser says that nothing was pressed yet, it doesn\'t try: that would only be a warning', async () => {
  const activation = { hasBeenActive: false };
  vi.stubGlobal('navigator', { userActivation: activation });
  await press(false, new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  expect(made).toHaveLength(0);
  activation.hasBeenActive = true;
  await press();
  expect(made).toHaveLength(1);
});

it('with the sound switched off nothing is opened; switched on, the next press does it', async () => {
  setSound(false);
  await press();
  expect(made).toHaveLength(0);
  setSound(true);
  await press();
  expect(made).toHaveLength(1);
});

it('what sounds already is not put to rest', async () => {
  inPress = true;
  document.body.click();
  inPress = false;
  pressedSound(); // the call takes it before the browser has said that it runs
  await settle();
  expect([made[0]!.state, made[0]!.asked]).toEqual(['running', ['resume']]);
});

it('after the online part has closed it, as when another tab takes over, the next press opens a new one', async () => {
  await press();
  await pressedSound()!.close();
  await press();
  expect([made.length, pressedSound() === (made[1] as unknown)]).toEqual([2, true]);
});

it('a page without a press gets a new one, and a device without sound none and no error', async () => {
  expect(pressedSound()).toBe(made[0]);
  vi.stubGlobal('AudioContext', undefined);
  vi.resetModules();
  const silent = await import('../../src/fx/press');
  silent.hearPresses();
  await press();
  expect(silent.pressedSound()).toBeNull();
});
