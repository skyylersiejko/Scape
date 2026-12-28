// A part of the app in a file of its own, fetched when it is needed first.

/** The file couldn't be fetched: there is no network, or a new version of the app has taken its place. */
export class PartMissing extends Error {
  constructor(cause: unknown) {
    super('a part of the app could not be fetched', { cause });
    this.name = 'PartMissing';
  }
}

export interface Part<T> {
  /** The part, once it has been fetched. */
  readonly here: T | null;
  /** Fetches it, once. Rejects with PartMissing; the next call then tries again. */
  load(): Promise<T>;
}

export function part<T>(fetch: () => Promise<T>): Part<T> {
  let here: T | null = null;
  let loading: Promise<T> | null = null;
  return {
    get here() {
      return here;
    },
    load() {
      return (loading ??= fetch().then(
        (fetched) => (here = fetched),
        (error: unknown) => {
          loading = null;
          throw new PartMissing(error);
        },
      ));
    },
  };
}
