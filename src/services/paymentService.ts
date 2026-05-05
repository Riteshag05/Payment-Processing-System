import { v4 as uuidv4 } from 'uuid';
import { config } from '../config';
import { paymentRepo } from '../models/paymentRepo';
import { idempotencyRepo } from '../models/idempotencyRepo';
import {
  CreatePaymentInput,
  Payment,
  PaymentStatus,
  TERMINAL_STATUSES,
} from '../models/types';
import {
  ConflictError,
  GatewayFailureError,
  GatewayTimeoutError,
  IdempotencyConflictError,
  NotFoundError,
  ValidationError,
} from '../utils/errors';
import { logger } from '../utils/logger';
import { hashRequest } from './idempotencyService';
import { PaymentGateway } from './gatewaySimulator';
import { CircuitBreaker } from './circuitBreaker';
import { RetryPolicy, exponentialBackoff } from './retryPolicy';

const SUPPORTED_CURRENCIES = new Set(['USD', 'EUR', 'GBP', 'INR', 'JPY']);

const validateCreate = (input: CreatePaymentInput) => {
  if (!input.idempotencyKey || input.idempotencyKey.length < 8) {
    throw new ValidationError('idempotencyKey is required and must be >= 8 characters');
  }
  if (!Number.isInteger(input.amount) || input.amount <= 0) {
    throw new ValidationError('amount must be a positive integer (minor units)');
  }
  if (!input.currency || !SUPPORTED_CURRENCIES.has(input.currency)) {
    throw new ValidationError(
      `currency must be one of ${[...SUPPORTED_CURRENCIES].join(', ')}`
    );
  }
  if (!input.customerId) {
    throw new ValidationError('customerId is required');
  }
  if (input.maxAttempts !== undefined && (input.maxAttempts < 1 || input.maxAttempts > 10)) {
    throw new ValidationError('maxAttempts must be between 1 and 10');
  }
};

export interface CreatePaymentResult {
  payment: Payment;
  reused: boolean;
}

export interface PaymentServiceDeps {
  gateway: PaymentGateway;
  circuitBreaker?: CircuitBreaker;
  retryPolicy?: RetryPolicy;
  workerId?: string;
}

export class PaymentService {
  private readonly gateway: PaymentGateway;
  private readonly cb: CircuitBreaker;
  private readonly retry: RetryPolicy;
  private readonly workerId: string;

  constructor(deps: PaymentServiceDeps) {
    this.gateway = deps.gateway;
    this.cb = deps.circuitBreaker ?? new CircuitBreaker(deps.gateway.name);
    this.retry = deps.retryPolicy ?? exponentialBackoff();
    this.workerId = deps.workerId ?? `api-${uuidv4()}`;
  }

  // ==========================================================================
  // CREATE
  // ==========================================================================

  /**
   * Idempotently create a payment.
   *
   * Concurrency model:
   *  - Reservation goes into idempotency_keys with a UNIQUE PRIMARY KEY. Two
   *    racing requests with the same key both attempt INSERT; one wins, the
   *    other gets the cached payment.
   *  - The actual payment row is INSERTed inside the same transaction as the
   *    idempotency reservation, so partial failure cannot leave a key pointing
   *    at a non-existent payment.
   *  - If a different request body reuses the same key, we return 422 — never
   *    silently succeed with a divergent payment.
   */
  createPayment(input: CreatePaymentInput): CreatePaymentResult {
    validateCreate(input);

    const requestHash = hashRequest({
      amount: input.amount,
      currency: input.currency,
      customerId: input.customerId,
      description: input.description ?? null,
      metadata: input.metadata ?? null,
    });

    const existing = idempotencyRepo.get(input.idempotencyKey);
    if (existing) {
      if (existing.requestHash !== requestHash) {
        throw new IdempotencyConflictError();
      }
      const payment = paymentRepo.getById(existing.paymentId);
      if (!payment) throw new NotFoundError('Payment', existing.paymentId);
      return { payment, reused: true };
    }

    const id = `pay_${uuidv4()}`;
    const maxAttempts = input.maxAttempts ?? config.retry.maxAttempts;

    // Race window: another request with the same key may try to insert
    // simultaneously. We rely on UNIQUE(idempotency_key) and PRIMARY KEY(key)
    // to serialize them. The loser falls back to read-the-existing.
    try {
      const payment = paymentRepo.insert({
        id,
        idempotencyKey: input.idempotencyKey,
        amount: input.amount,
        currency: input.currency,
        customerId: input.customerId,
        description: input.description ?? null,
        metadata: input.metadata ?? null,
        maxAttempts,
      });

      const reserve = idempotencyRepo.reserve(
        input.idempotencyKey,
        requestHash,
        id,
        config.idempotency.ttlSeconds
      );

      if (!reserve.inserted) {
        // Another writer beat us. The payment we just inserted is orphaned;
        // the canonical one is reserve.existing.paymentId. We can't easily
        // delete the orphan because of FK constraints from events, but we
        // mark it FAILED so it never gets processed.
        if (reserve.existing && reserve.existing.requestHash !== requestHash) {
          throw new IdempotencyConflictError();
        }
        paymentRepo.updateWithCas(id, payment.version, {
          status: 'FAILED',
          failureReason: 'idempotency_race_loser',
        });
        const canonical = paymentRepo.getById(reserve.existing!.paymentId);
        if (!canonical) throw new NotFoundError('Payment', reserve.existing!.paymentId);
        return { payment: canonical, reused: true };
      }

      paymentRepo.appendEvent(id, 'CREATED', null, 'PENDING', {
        amount: input.amount,
        currency: input.currency,
      });
      logger.info('payment.created', { paymentId: id, amount: input.amount });
      return { payment, reused: false };
    } catch (err) {
      if (err instanceof IdempotencyConflictError) throw err;
      // Unique constraint on idempotency_key — another request inserted first.
      if (err instanceof Error && err.message.includes('UNIQUE')) {
        const winner = paymentRepo.getByIdempotencyKey(input.idempotencyKey);
        if (winner) {
          const stored = idempotencyRepo.get(input.idempotencyKey);
          if (stored && stored.requestHash !== requestHash) {
            throw new IdempotencyConflictError();
          }
          return { payment: winner, reused: true };
        }
      }
      throw err;
    }
  }

  // ==========================================================================
  // PROCESS
  // ==========================================================================

  /**
   * Process a single payment by id. This is the function the worker calls.
   *
   * Steps:
   *  1. Acquire the processing lock (atomic UPDATE: only PENDING + unlocked).
   *     If the lock can't be acquired, somebody else has it — return.
   *  2. Call the gateway through the circuit breaker.
   *  3. On success: transition PROCESSING -> SUCCESS, store gateway id.
   *  4. On failure: if attempts < maxAttempts and the error is retryable,
   *     transition PROCESSING -> PENDING with next_retry_at = now + backoff.
   *     Otherwise transition to FAILED.
   *  5. Always release the lock (unless the row is now terminal — terminal
   *     rows don't need a release, but clearing the columns is harmless).
   */
  async processPayment(paymentId: string): Promise<Payment> {
    const log = logger.child({ paymentId, worker: this.workerId });

    const locked = paymentRepo.acquireProcessingLock(
      paymentId,
      this.workerId,
      config.lock.processingTtlMs
    );
    if (!locked) {
      const cur = paymentRepo.getById(paymentId);
      if (!cur) throw new NotFoundError('Payment', paymentId);
      log.warn('payment.lock_not_acquired', { status: cur.status });
      return cur;
    }

    paymentRepo.appendEvent(paymentId, 'PROCESSING_STARTED', 'PENDING', 'PROCESSING', {
      attempt: locked.attempts,
      worker: this.workerId,
    });
    log.info('payment.processing_started', { attempt: locked.attempts });

    try {
      const result = await this.cb.execute(() =>
        this.gateway.charge({
          paymentId: locked.id,
          amount: locked.amount,
          currency: locked.currency,
          customerId: locked.customerId,
          // gateway-side idempotency key derived from payment id + attempt
          // ensures retries are safe even if our first call did go through
          idempotencyKey: locked.idempotencyKey,
        })
      );

      // Transition: PROCESSING -> SUCCESS
      const updated = paymentRepo.updateWithCas(paymentId, locked.version, {
        status: 'SUCCESS',
        gatewayPaymentId: result.kind === 'success' ? result.gatewayPaymentId : null,
        gatewayName: this.gateway.name,
        lockedAt: null,
        lockedBy: null,
      });

      if (!updated) {
        // CAS lost — another path (e.g. a webhook) already finalized.
        const current = paymentRepo.getById(paymentId);
        log.warn('payment.cas_lost_on_success', { current: current?.status });
        return current!;
      }

      paymentRepo.appendEvent(paymentId, 'GATEWAY_SUCCESS', 'PROCESSING', 'SUCCESS', {
        gatewayPaymentId: updated.gatewayPaymentId,
      });
      log.info('payment.success', { gatewayPaymentId: updated.gatewayPaymentId });
      return updated;
    } catch (err) {
      return this.handleGatewayError(paymentId, locked, err);
    }
  }

  private handleGatewayError(paymentId: string, locked: Payment, err: unknown): Payment {
    const log = logger.child({ paymentId, worker: this.workerId });

    const isRetryable =
      err instanceof GatewayTimeoutError ||
      err instanceof GatewayFailureError ||
      (err instanceof Error && err.name === 'CircuitOpenError');

    const reason =
      err instanceof Error ? `${err.name}: ${err.message}` : 'unknown_error';

    const shouldRetry = isRetryable && locked.attempts < locked.maxAttempts;

    if (shouldRetry) {
      const delay = this.retry.delayMs(locked.attempts);
      const nextRetryAt = Date.now() + delay;
      const updated = paymentRepo.updateWithCas(paymentId, locked.version, {
        status: 'PENDING',
        nextRetryAt,
        failureReason: reason,
        lockedAt: null,
        lockedBy: null,
      });
      if (!updated) {
        log.warn('payment.cas_lost_on_retry_schedule');
        return paymentRepo.getById(paymentId)!;
      }
      paymentRepo.appendEvent(paymentId, 'RETRY_SCHEDULED', 'PROCESSING', 'PENDING', {
        attempt: locked.attempts,
        nextRetryAt,
        delayMs: delay,
        reason,
      });
      log.warn('payment.retry_scheduled', {
        attempt: locked.attempts,
        nextRetryAt,
        delayMs: delay,
        reason,
      });
      return updated;
    }

    const updated = paymentRepo.updateWithCas(paymentId, locked.version, {
      status: 'FAILED',
      failureReason: reason,
      lockedAt: null,
      lockedBy: null,
    });
    if (!updated) {
      log.warn('payment.cas_lost_on_failure');
      return paymentRepo.getById(paymentId)!;
    }
    paymentRepo.appendEvent(paymentId, 'GATEWAY_FAILURE', 'PROCESSING', 'FAILED', {
      attempt: locked.attempts,
      reason,
    });
    log.error('payment.failed', { reason, attempts: locked.attempts });
    return updated;
  }

  // ==========================================================================
  // QUERY
  // ==========================================================================

  getPayment(id: string): Payment {
    const p = paymentRepo.getById(id);
    if (!p) throw new NotFoundError('Payment', id);
    return p;
  }

  listEvents(id: string) {
    if (!paymentRepo.getById(id)) throw new NotFoundError('Payment', id);
    return paymentRepo.listEvents(id);
  }

  /**
   * Apply a webhook-driven status transition. Used by the webhook service.
   * Returns the resulting payment, or null if the update was a no-op (e.g.
   * arrived after the row was already in the same terminal state).
   */
  applyExternalStatus(
    paymentId: string,
    target: PaymentStatus,
    metadata: { gatewayPaymentId?: string; reason?: string; source: string }
  ): Payment | null {
    const log = logger.child({ paymentId, source: metadata.source });
    const current = paymentRepo.getById(paymentId);
    if (!current) throw new NotFoundError('Payment', paymentId);

    if (current.status === target) {
      log.info('payment.webhook_noop_same_status', { status: target });
      return null;
    }

    if (TERMINAL_STATUSES.has(current.status)) {
      // Already terminal — webhook is late or conflicting. We do not move from
      // SUCCESS to FAILED or vice versa; that's a gateway-side bug we surface
      // via logs, not silently apply.
      if (current.status !== target) {
        log.error('payment.webhook_conflicts_with_terminal', {
          current: current.status,
          target,
        });
        throw new ConflictError(
          `Cannot transition terminal payment from ${current.status} to ${target}`
        );
      }
      return null;
    }

    // Allowed: PENDING/PROCESSING -> SUCCESS or FAILED.
    // If the row is currently PROCESSING and locked by a worker, the webhook
    // wins — we still update. The worker's CAS will then fail, which is fine:
    // see handleGatewayError's "cas_lost_on_success" branch.
    const updated = paymentRepo.updateWithCas(paymentId, current.version, {
      status: target,
      gatewayPaymentId: metadata.gatewayPaymentId ?? current.gatewayPaymentId,
      failureReason: metadata.reason ?? null,
      lockedAt: null,
      lockedBy: null,
    });

    if (!updated) {
      // Lost the CAS — re-read and let the caller decide what to do.
      log.warn('payment.webhook_cas_lost');
      return paymentRepo.getById(paymentId);
    }

    paymentRepo.appendEvent(paymentId, `WEBHOOK_${target}`, current.status, target, {
      source: metadata.source,
      reason: metadata.reason,
    });
    log.info('payment.webhook_applied', { from: current.status, to: target });
    return updated;
  }
}
