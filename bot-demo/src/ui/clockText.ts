// A length of time, as a clock shows it.

/**
 * 90_000 → "1:30", 3_661_000 → "1:01:01". Rounds up, so that a countdown reaches 0:00 only when it
 * is over; Math.floor is for time that has gone by. Below 0, or not a number: "0:00".
 */
export function clockText(ms: number, round: (seconds: number) => number = Math.ceil): string {
  const total = Number.isFinite(ms) ? Math.max(0, round(ms / 1000)) : 0;
  const two = (n: number) => String(n).padStart(2, '0');
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  return hours > 0 ? `${hours}:${two(minutes)}:${two(total % 60)}` : `${minutes}:${two(total % 60)}`;
}
