// What the database answers, for everybody who writes to it or reads from it.

/** True when the rules said no. The SDK says it in the error's code, or only in its words. */
export function isPermissionDenied(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const { code, message } = error as { code?: unknown; message?: unknown };
  return [code, message].some((said) => typeof said === 'string' && /permission[_ ]denied/i.test(said));
}

/** The words of whatever was thrown. */
export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
