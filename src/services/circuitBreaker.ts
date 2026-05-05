import { config } from '../config';
import { CircuitOpenError } from '../utils/errors';
import { logger } from '../utils/logger';

export type CircuitState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

export interface CircuitBreakerOptions {
  failureThreshold?: number;
  successThreshold?: number;
  timeoutMs?: number;
  /** Optional clock for tests. */
  now?: () => number;
}

/**
 * Per-gateway circuit breaker.
 *
 * CLOSED: calls pass through. Failures increment a counter; if it crosses
 *   `failureThreshold`, the breaker trips OPEN.
 * OPEN: all calls are rejected with CircuitOpenError until `timeoutMs` has
 *   elapsed, at which point the breaker moves to HALF_OPEN.
 * HALF_OPEN: a small number of probe calls is allowed. Each success increments
 *   a counter; reaching `successThreshold` closes the breaker. Any failure
 *   re-opens it immediately.
 */
export class CircuitBreaker {
  private state: CircuitState = 'CLOSED';
  private failureCount = 0;
  private successCount = 0;
  private openedAt = 0;

  private readonly opts: Required<Omit<CircuitBreakerOptions, 'now'>> & { now: () => number };

  constructor(public readonly name: string, opts: CircuitBreakerOptions = {}) {
    this.opts = {
      failureThreshold: opts.failureThreshold ?? config.circuitBreaker.failureThreshold,
      successThreshold: opts.successThreshold ?? config.circuitBreaker.successThreshold,
      timeoutMs: opts.timeoutMs ?? config.circuitBreaker.timeoutMs,
      now: opts.now ?? Date.now,
    };
  }

  getState(): CircuitState {
    if (this.state === 'OPEN' && this.opts.now() - this.openedAt >= this.opts.timeoutMs) {
      this.transition('HALF_OPEN');
    }
    return this.state;
  }

  async execute<T>(fn: () => Promise<T>): Promise<T> {
    const state = this.getState();
    if (state === 'OPEN') {
      throw new CircuitOpenError(this.name);
    }

    try {
      const result = await fn();
      this.onSuccess();
      return result;
    } catch (err) {
      this.onFailure();
      throw err;
    }
  }

  reset(): void {
    this.state = 'CLOSED';
    this.failureCount = 0;
    this.successCount = 0;
    this.openedAt = 0;
  }

  // ---- internal -------------------------------------------------------------

  private onSuccess(): void {
    if (this.state === 'HALF_OPEN') {
      this.successCount += 1;
      if (this.successCount >= this.opts.successThreshold) {
        this.transition('CLOSED');
      }
      return;
    }
    this.failureCount = 0;
  }

  private onFailure(): void {
    if (this.state === 'HALF_OPEN') {
      this.transition('OPEN');
      return;
    }
    this.failureCount += 1;
    if (this.failureCount >= this.opts.failureThreshold) {
      this.transition('OPEN');
    }
  }

  private transition(to: CircuitState): void {
    const from = this.state;
    if (from === to) return;
    this.state = to;
    this.failureCount = 0;
    this.successCount = 0;
    if (to === 'OPEN') this.openedAt = this.opts.now();
    logger.warn('circuit_breaker.transition', { name: this.name, from, to });
  }
}
