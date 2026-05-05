import { v4 as uuidv4 } from 'uuid';
import { config } from '../config';
import { GatewayFailureError, GatewayTimeoutError } from '../utils/errors';

export type GatewayResult =
  | { kind: 'success'; gatewayPaymentId: string; latencyMs: number }
  | { kind: 'failure'; gatewayPaymentId: string | null; reason: string; latencyMs: number };

export interface GatewayChargeRequest {
  paymentId: string;
  amount: number;
  currency: string;
  customerId: string;
  /** Caller-supplied dedupe key — gateway uses this so retries don't double-charge. */
  idempotencyKey: string;
}

export interface PaymentGateway {
  readonly name: string;
  charge(req: GatewayChargeRequest): Promise<GatewayResult>;
}

interface SimulatorOptions {
  successRate?: number;
  failureRate?: number;
  timeoutRate?: number;
  minLatencyMs?: number;
  maxLatencyMs?: number;
  timeoutMs?: number;
  /** If set, the same idempotencyKey returns the same result (gateway-side idempotency). */
  enableGatewayIdempotency?: boolean;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const FAILURE_REASONS = [
  'insufficient_funds',
  'card_declined',
  'do_not_honor',
  'expired_card',
  'processing_error',
];

/**
 * Mocks a real-world payment gateway.
 *
 * Behaviors simulated:
 *  - Random latency in [min, max].
 *  - Probabilistic outcome: success / failure / timeout (rates configurable).
 *  - Hard timeout: the call rejects with GatewayTimeoutError if it exceeds
 *    timeoutMs, even if the gateway would have eventually responded.
 *  - Optional gateway-side idempotency: same idempotencyKey returns same result.
 */
export class MockPaymentGateway implements PaymentGateway {
  public readonly name = 'mock-gateway';

  private readonly opts: Required<SimulatorOptions>;
  private readonly idempotencyCache = new Map<string, GatewayResult>();

  constructor(opts: SimulatorOptions = {}) {
    this.opts = {
      successRate: opts.successRate ?? config.gateway.successRate,
      failureRate: opts.failureRate ?? config.gateway.failureRate,
      timeoutRate: opts.timeoutRate ?? config.gateway.timeoutRate,
      minLatencyMs: opts.minLatencyMs ?? config.gateway.minLatencyMs,
      maxLatencyMs: opts.maxLatencyMs ?? config.gateway.maxLatencyMs,
      timeoutMs: opts.timeoutMs ?? config.gateway.timeoutMs,
      enableGatewayIdempotency: opts.enableGatewayIdempotency ?? true,
    };
  }

  async charge(req: GatewayChargeRequest): Promise<GatewayResult> {
    if (this.opts.enableGatewayIdempotency) {
      const cached = this.idempotencyCache.get(req.idempotencyKey);
      if (cached) return cached;
    }

    const outcome = this.pickOutcome();
    const latencyMs = this.randomLatency();

    if (outcome === 'timeout') {
      // Simulate a hung call: never resolves before timeout.
      await sleep(this.opts.timeoutMs + 50);
      throw new GatewayTimeoutError();
    }

    // Real network call would be subject to a deadline. Race the simulated
    // latency against the configured timeout.
    const racing = sleep(latencyMs);
    let timedOut = false;
    const deadline = sleep(this.opts.timeoutMs).then(() => {
      timedOut = true;
    });
    await Promise.race([racing, deadline]);
    if (timedOut) throw new GatewayTimeoutError();

    let result: GatewayResult;
    if (outcome === 'success') {
      result = {
        kind: 'success',
        gatewayPaymentId: `gw_${uuidv4()}`,
        latencyMs,
      };
    } else {
      const reason = FAILURE_REASONS[Math.floor(Math.random() * FAILURE_REASONS.length)];
      result = {
        kind: 'failure',
        gatewayPaymentId: `gw_${uuidv4()}`,
        reason,
        latencyMs,
      };
    }

    if (this.opts.enableGatewayIdempotency) {
      this.idempotencyCache.set(req.idempotencyKey, result);
    }

    if (result.kind === 'failure') {
      throw new GatewayFailureError(result.reason, { gatewayPaymentId: result.gatewayPaymentId });
    }

    return result;
  }

  // ---- test helpers ---------------------------------------------------------

  clearIdempotencyCache(): void {
    this.idempotencyCache.clear();
  }

  private pickOutcome(): 'success' | 'failure' | 'timeout' {
    const r = Math.random();
    const total = this.opts.successRate + this.opts.failureRate + this.opts.timeoutRate;
    const s = this.opts.successRate / total;
    const f = (this.opts.successRate + this.opts.failureRate) / total;
    if (r < s) return 'success';
    if (r < f) return 'failure';
    return 'timeout';
  }

  private randomLatency(): number {
    const { minLatencyMs, maxLatencyMs } = this.opts;
    return Math.floor(minLatencyMs + Math.random() * (maxLatencyMs - minLatencyMs));
  }
}

/**
 * Deterministic gateway for tests — returns whatever the script says, in order.
 * If the script is exhausted, falls through to the default behavior.
 */
export class ScriptedGateway implements PaymentGateway {
  public readonly name = 'scripted-gateway';

  private script: Array<'success' | 'failure' | 'timeout' | { kind: 'failure'; reason: string }> = [];
  private callCount = 0;

  enqueue(...steps: typeof this.script): void {
    this.script.push(...steps);
  }

  reset(): void {
    this.script = [];
    this.callCount = 0;
  }

  get calls(): number {
    return this.callCount;
  }

  async charge(_req: GatewayChargeRequest): Promise<GatewayResult> {
    this.callCount += 1;
    const step = this.script.shift() ?? 'success';
    if (step === 'success') {
      return { kind: 'success', gatewayPaymentId: `gw_${uuidv4()}`, latencyMs: 1 };
    }
    if (step === 'timeout') {
      throw new GatewayTimeoutError();
    }
    if (step === 'failure') {
      throw new GatewayFailureError('declined', { gatewayPaymentId: `gw_${uuidv4()}` });
    }
    throw new GatewayFailureError(step.reason, { gatewayPaymentId: `gw_${uuidv4()}` });
  }
}
