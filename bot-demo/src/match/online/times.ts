// When a claim that waits for a time by the server's clock is sent, and how often.

/** How long after that time a page sends it: its own clock may be a little ahead of the server's. */
export const DEADLINE_MARGIN_MS = 150;
/** After a refusal ("not yet", by the server's clock), the soonest it is sent again. */
export const DEADLINE_RETRY_MS = 500;
/** The most refused attempts at one claim. */
export const DEADLINE_MAX_TRIES = 40;
