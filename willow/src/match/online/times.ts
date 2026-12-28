// When a claim that waits for a time by the server's clock is sent, and how often.

/** How long after that time a page sends it: its own clock may be a little ahead of the server's. */
export const DEADLINE_MARGIN_MS = 150;
/** After a refusal ("not yet", by the server's clock), the soonest it is sent again. */
export const DEADLINE_RETRY_MS = 500;
/** So often at that pace. A page whose clock is further ahead than that goes on slowly: the time comes. */
export const DEADLINE_QUICK_TRIES = 40;
export const DEADLINE_SLOW_RETRY_MS = 10_000;

/** How long to wait after the refusal of attempt number `tries`. */
export const retryAfter = (tries: number): number => (tries < DEADLINE_QUICK_TRIES ? DEADLINE_RETRY_MS : DEADLINE_SLOW_RETRY_MS);
