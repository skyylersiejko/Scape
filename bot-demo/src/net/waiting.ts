// Waiting for the servers, with an end to it.

/** What `promise` gives, or a rejection after `ms` without an answer. `what` is for the error's text. */
export function answered<T>(promise: Promise<T>, ms: number, what = 'a read'): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what}: no answer in ${ms} ms`)), ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}
