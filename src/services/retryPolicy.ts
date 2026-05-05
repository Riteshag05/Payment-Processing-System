import { config } from '../config';

export interface RetryPolicy {
  maxAttempts: number;
  /** Returns the delay (ms) for the *next* attempt given the attempt number we just completed. */
  delayMs(completedAttempt: number): number;
}

/**
 * Exponential backoff with full jitter, in the style of AWS's recommendation:
 *   sleep = random_between(0, min(cap, base * 2^attempt))
 *
 * Full jitter spreads thundering herds better than equal/decorrelated jitter
 * for our workload (many independent payments retried in parallel).
 */
export const exponentialBackoff = (overrides: Partial<{
  baseDelayMs: number;
  maxDelayMs: number;
  maxAttempts: number;
}> = {}): RetryPolicy => {
  const baseDelayMs = overrides.baseDelayMs ?? config.retry.baseDelayMs;
  const maxDelayMs = overrides.maxDelayMs ?? config.retry.maxDelayMs;
  const maxAttempts = overrides.maxAttempts ?? config.retry.maxAttempts;

  return {
    maxAttempts,
    delayMs(completedAttempt: number): number {
      const exp = Math.min(maxDelayMs, baseDelayMs * 2 ** Math.max(0, completedAttempt - 1));
      return Math.floor(Math.random() * exp);
    },
  };
};
