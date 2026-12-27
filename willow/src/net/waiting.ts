// Waiting for the servers, with an end to it: without a connection the SDKs never answer.

/** An answer that takes longer than this counts as none. */
export const ANSWER_MS = 15_000;

/** The servers gave no answer in time. */
export class NoAnswer extends Error {}

/** What `promise` gives, or what `late` gives once `ms` have passed. */
function within<T, L>(promise: Promise<T>, ms: number, late: () => L): Promise<T | L> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const passed = new Promise<void>((resolve) => { timer = setTimeout(resolve, ms); });
  return Promise.race([promise, passed.then(late)]).finally(() => clearTimeout(timer));
}

/** What `promise` gives, or a NoAnswer after ANSWER_MS. `what` is for the error's text. */
export function answered<T>(promise: Promise<T>, what = 'the server'): Promise<T> {
  return within(promise, ANSWER_MS, () => { throw new NoAnswer(`${what}: no answer in ${ANSWER_MS} ms`); });
}

/** What `promise` gives, or undefined after `ms`: for an answer that the page can do without. */
export function inTime<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  return within(promise, ms, () => undefined);
}
