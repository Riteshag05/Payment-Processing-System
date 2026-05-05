import { v4 as uuidv4 } from 'uuid';
import { config } from '../config';
import { paymentRepo } from '../models/paymentRepo';
import { logger } from '../utils/logger';
import { PaymentService } from '../services/paymentService';

export interface PaymentQueueOptions {
  concurrency?: number;
  pollIntervalMs?: number;
  /** Override the lock TTL the queue applies when discovering work. */
  lockTtlMs?: number;
}

/**
 * In-process pull-based queue.
 *
 * The DB *is* the queue: PENDING rows whose next_retry_at has passed are
 * "ready". A pool of N async workers polls findDueForProcessing(), each
 * trying to atomically acquire the lock via paymentRepo.acquireProcessingLock.
 * The atomic UPDATE ensures exactly one worker per payment, so we don't even
 * need an in-memory work-stealing queue.
 *
 * Why this design (instead of e.g. BullMQ + Redis):
 *  - Self-contained: no external broker required to demo / run tests.
 *  - The atomic lock semantics are identical to what you'd build on Postgres
 *    via SELECT ... FOR UPDATE SKIP LOCKED, so the swap to a real backend
 *    later is one repo method change.
 *  - Failure recovery is built-in: stuck PROCESSING rows whose lock TTL
 *    expires get reaped back to PENDING by the same poll loop.
 */
export class PaymentQueue {
  private readonly concurrency: number;
  private readonly pollIntervalMs: number;
  private readonly lockTtlMs: number;
  private readonly workerId: string;

  private running = false;
  private inflight = 0;
  private timer: NodeJS.Timeout | null = null;
  private stopPromise: Promise<void> | null = null;
  private resolveStop: (() => void) | null = null;

  constructor(
    private readonly paymentService: PaymentService,
    opts: PaymentQueueOptions = {}
  ) {
    this.concurrency = opts.concurrency ?? config.worker.concurrency;
    this.pollIntervalMs = opts.pollIntervalMs ?? config.worker.pollIntervalMs;
    this.lockTtlMs = opts.lockTtlMs ?? config.lock.processingTtlMs;
    this.workerId = `worker-${uuidv4().slice(0, 8)}`;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    logger.info('queue.started', {
      workerId: this.workerId,
      concurrency: this.concurrency,
      pollIntervalMs: this.pollIntervalMs,
    });
    this.scheduleNext();
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.inflight === 0) return;
    this.stopPromise = new Promise<void>((res) => {
      this.resolveStop = res;
    });
    await this.stopPromise;
    logger.info('queue.stopped');
  }

  /** Process whatever's ready right now without waiting for the next tick. */
  async drain(maxBatches = 50): Promise<void> {
    for (let i = 0; i < maxBatches; i += 1) {
      const did = await this.tick();
      if (!did) return;
    }
  }

  private scheduleNext(): void {
    if (!this.running) return;
    this.timer = setTimeout(() => {
      this.tick()
        .catch((err) => logger.error('queue.tick_error', { error: String(err) }))
        .finally(() => this.scheduleNext());
    }, this.pollIntervalMs);
  }

  /**
   * One poll iteration. Returns true if any work was performed (so callers
   * who are draining can keep looping until the queue is empty).
   */
  async tick(): Promise<boolean> {
    let didWork = false;

    // 1. Reap stuck PROCESSING rows whose lock has expired.
    const stuck = paymentRepo.findStuckProcessing(Date.now(), this.lockTtlMs, 20);
    for (const s of stuck) {
      const released = paymentRepo.updateWithCas(s.id, s.version, {
        status: 'PENDING',
        lockedAt: null,
        lockedBy: null,
        nextRetryAt: Date.now(),
      });
      if (released) {
        paymentRepo.appendEvent(s.id, 'STUCK_LOCK_REAPED', 'PROCESSING', 'PENDING', {
          previousLockedBy: s.lockedBy,
          previousLockedAt: s.lockedAt,
        });
        logger.warn('queue.reaped_stuck_payment', {
          paymentId: s.id,
          previousLockedBy: s.lockedBy,
        });
        didWork = true;
      }
    }

    // 2. Pick up ready PENDING rows and dispatch into the worker pool.
    const slots = Math.max(0, this.concurrency - this.inflight);
    if (slots === 0) return didWork;

    const due = paymentRepo.findDueForProcessing(Date.now(), this.lockTtlMs, slots);
    if (due.length === 0) return didWork;

    const work = due.map((p) => this.spawn(p.id));
    await Promise.allSettled(work);
    return true;
  }

  private async spawn(paymentId: string): Promise<void> {
    this.inflight += 1;
    try {
      await this.paymentService.processPayment(paymentId);
    } catch (err) {
      logger.error('queue.process_error', {
        paymentId,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      this.inflight -= 1;
      if (!this.running && this.inflight === 0 && this.resolveStop) {
        this.resolveStop();
        this.resolveStop = null;
      }
    }
  }
}
