// Willow thinks, off the page (thinker.ts): a position comes in, the best move proved so far goes back each time it
// changes, and at the end the last word. The next position waits until this one is done, or the worker is ended.
import { lookAhead } from '../../game/lookahead';
import type { Question, Answer } from './thinker';

self.onmessage = ({ data }: MessageEvent<Question>) => {
  const { id, state, uid, own } = data;
  const say = (moves: Answer['moves'], done: boolean): void => self.postMessage({ id, moves, done } satisfies Answer);
  const run = lookAhead(state, uid, own);
  let best = own;
  for (;;) {
    const step = run.next();
    if (step.done) return say(step.value, true);
    if (step.value !== best) say((best = step.value), false);
  }
};
