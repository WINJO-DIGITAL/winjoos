/**
 * Delay before retrying a failed job: 30 s doubled per attempt, capped at 6 hours, with ±20% jitter so a burst of
 * failures does not retry in lockstep. `random` is injectable so tests are exact.
 */
export const BASE_DELAY_MS = 30_000;
export const MAX_DELAY_MS = 6 * 60 * 60 * 1000;

export function retryDelayMs(attempt: number, random: () => number = Math.random): number {
  const n = Math.max(1, Math.floor(attempt));
  const raw = Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** (n - 1));
  const jitter = 0.8 + random() * 0.4;
  return Math.min(MAX_DELAY_MS, Math.round(raw * jitter));
}
