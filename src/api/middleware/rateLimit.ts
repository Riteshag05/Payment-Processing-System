import { RequestHandler } from 'express';
import { RateLimitedError } from '../../utils/errors';

interface Bucket {
  tokens: number;
  lastRefillMs: number;
}

interface RateLimitOptions {
  /** Tokens added per second. */
  refillPerSec: number;
  /** Maximum burst capacity. */
  burst: number;
  /** Function to derive the bucket key from a request — default by IP. */
  keyFn?: (req: Express.Request) => string;
}

/**
 * Token bucket rate limiter, in-memory. Per-process — fine for a single API
 * instance. For a horizontally scaled deployment, replace the Map with a
 * Redis-backed equivalent (e.g. INCR with TTL) — the algorithm is identical.
 */
export const rateLimit = (opts: RateLimitOptions): RequestHandler => {
  const buckets = new Map<string, Bucket>();
  const keyFn = opts.keyFn ?? ((req: Express.Request) => (req as { ip?: string }).ip ?? 'anon');

  return (req, _res, next) => {
    const key = keyFn(req);
    const now = Date.now();
    let b = buckets.get(key);
    if (!b) {
      b = { tokens: opts.burst, lastRefillMs: now };
      buckets.set(key, b);
    } else {
      const elapsedSec = (now - b.lastRefillMs) / 1000;
      b.tokens = Math.min(opts.burst, b.tokens + elapsedSec * opts.refillPerSec);
      b.lastRefillMs = now;
    }

    if (b.tokens < 1) {
      const retryAfterMs = Math.ceil(((1 - b.tokens) / opts.refillPerSec) * 1000);
      next(new RateLimitedError(retryAfterMs));
      return;
    }

    b.tokens -= 1;
    next();
  };
};
