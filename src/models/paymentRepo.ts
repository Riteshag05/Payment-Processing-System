import { getDb } from '../db';
import {
  Payment,
  PaymentEvent,
  PaymentStatus,
  isTransitionAllowed,
} from './types';
import { StateTransitionError } from '../utils/errors';

interface PaymentRow {
  id: string;
  idempotency_key: string;
  amount: number;
  currency: string;
  customer_id: string;
  description: string | null;
  metadata: string | null;
  status: PaymentStatus;
  gateway_payment_id: string | null;
  gateway_name: string | null;
  failure_reason: string | null;
  attempts: number;
  max_attempts: number;
  next_retry_at: number | null;
  version: number;
  locked_at: number | null;
  locked_by: string | null;
  created_at: number;
  updated_at: number;
}

const rowToPayment = (row: PaymentRow): Payment => ({
  id: row.id,
  idempotencyKey: row.idempotency_key,
  amount: row.amount,
  currency: row.currency,
  customerId: row.customer_id,
  description: row.description,
  metadata: row.metadata ? JSON.parse(row.metadata) : null,
  status: row.status,
  gatewayPaymentId: row.gateway_payment_id,
  gatewayName: row.gateway_name,
  failureReason: row.failure_reason,
  attempts: row.attempts,
  maxAttempts: row.max_attempts,
  nextRetryAt: row.next_retry_at,
  version: row.version,
  lockedAt: row.locked_at,
  lockedBy: row.locked_by,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

export interface InsertPaymentParams {
  id: string;
  idempotencyKey: string;
  amount: number;
  currency: string;
  customerId: string;
  description: string | null;
  metadata: Record<string, unknown> | null;
  maxAttempts: number;
}

export const paymentRepo = {
  insert(p: InsertPaymentParams): Payment {
    const now = Date.now();
    const db = getDb();
    db.prepare(
      `INSERT INTO payments (
        id, idempotency_key, amount, currency, customer_id, description, metadata,
        status, attempts, max_attempts, version, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'PENDING', 0, ?, 0, ?, ?)`
    ).run(
      p.id,
      p.idempotencyKey,
      p.amount,
      p.currency,
      p.customerId,
      p.description,
      p.metadata ? JSON.stringify(p.metadata) : null,
      p.maxAttempts,
      now,
      now
    );
    return this.getById(p.id)!;
  },

  getById(id: string): Payment | null {
    const row = getDb().prepare('SELECT * FROM payments WHERE id = ?').get(id) as
      | PaymentRow
      | undefined;
    return row ? rowToPayment(row) : null;
  },

  getByIdempotencyKey(key: string): Payment | null {
    const row = getDb()
      .prepare('SELECT * FROM payments WHERE idempotency_key = ?')
      .get(key) as PaymentRow | undefined;
    return row ? rowToPayment(row) : null;
  },

  getByGatewayPaymentId(gpid: string): Payment | null {
    const row = getDb()
      .prepare('SELECT * FROM payments WHERE gateway_payment_id = ?')
      .get(gpid) as PaymentRow | undefined;
    return row ? rowToPayment(row) : null;
  },

  /**
   * Compare-and-swap update gated on `version`. Throws StateTransitionError if
   * the requested transition is illegal. Returns the new payment if the CAS
   * succeeded, or null if another writer mutated the row first.
   */
  updateWithCas(
    id: string,
    expectedVersion: number,
    patch: Partial<{
      status: PaymentStatus;
      gatewayPaymentId: string | null;
      gatewayName: string | null;
      failureReason: string | null;
      attempts: number;
      nextRetryAt: number | null;
      lockedAt: number | null;
      lockedBy: string | null;
    }>
  ): Payment | null {
    const db = getDb();
    const current = this.getById(id);
    if (!current) return null;

    if (patch.status && patch.status !== current.status) {
      if (!isTransitionAllowed(current.status, patch.status)) {
        throw new StateTransitionError(current.status, patch.status);
      }
    }

    const fields: string[] = [];
    const values: unknown[] = [];

    const pushField = (col: string, v: unknown) => {
      fields.push(`${col} = ?`);
      values.push(v);
    };

    if (patch.status !== undefined) pushField('status', patch.status);
    if (patch.gatewayPaymentId !== undefined) pushField('gateway_payment_id', patch.gatewayPaymentId);
    if (patch.gatewayName !== undefined) pushField('gateway_name', patch.gatewayName);
    if (patch.failureReason !== undefined) pushField('failure_reason', patch.failureReason);
    if (patch.attempts !== undefined) pushField('attempts', patch.attempts);
    if (patch.nextRetryAt !== undefined) pushField('next_retry_at', patch.nextRetryAt);
    if (patch.lockedAt !== undefined) pushField('locked_at', patch.lockedAt);
    if (patch.lockedBy !== undefined) pushField('locked_by', patch.lockedBy);

    if (fields.length === 0) return current;

    fields.push('version = version + 1');
    fields.push('updated_at = ?');
    values.push(Date.now());

    values.push(id, expectedVersion);
    const sql = `UPDATE payments SET ${fields.join(', ')} WHERE id = ? AND version = ?`;
    const res = db.prepare(sql).run(...values);

    if (res.changes === 0) return null;
    return this.getById(id);
  },

  /**
   * Atomically claim a payment for processing. Returns the locked payment if
   * the lock was acquired, otherwise null. Re-acquires expired stale locks.
   */
  acquireProcessingLock(
    id: string,
    workerId: string,
    lockTtlMs: number
  ): Payment | null {
    const db = getDb();
    const now = Date.now();
    const staleBefore = now - lockTtlMs;

    const result = db
      .prepare(
        `UPDATE payments
         SET status = 'PROCESSING',
             locked_at = ?,
             locked_by = ?,
             attempts = attempts + 1,
             version = version + 1,
             updated_at = ?
         WHERE id = ?
           AND status IN ('PENDING')
           AND (locked_at IS NULL OR locked_at < ?)`
      )
      .run(now, workerId, now, id, staleBefore);

    if (result.changes === 0) return null;
    return this.getById(id);
  },

  releaseLock(id: string): void {
    getDb()
      .prepare('UPDATE payments SET locked_at = NULL, locked_by = NULL WHERE id = ?')
      .run(id);
  },

  /**
   * Find PENDING payments that are due (no next_retry_at, or next_retry_at <= now)
   * and not currently locked. Used by the queue poller.
   */
  findDueForProcessing(now: number, lockTtlMs: number, limit: number): Payment[] {
    const staleBefore = now - lockTtlMs;
    const rows = getDb()
      .prepare(
        `SELECT * FROM payments
         WHERE status = 'PENDING'
           AND (next_retry_at IS NULL OR next_retry_at <= ?)
           AND (locked_at IS NULL OR locked_at < ?)
         ORDER BY COALESCE(next_retry_at, created_at) ASC
         LIMIT ?`
      )
      .all(now, staleBefore, limit) as PaymentRow[];
    return rows.map(rowToPayment);
  },

  /**
   * Find PROCESSING payments whose lock has expired — these are likely stuck
   * because the worker crashed mid-call. Reaper resets them to PENDING.
   */
  findStuckProcessing(now: number, lockTtlMs: number, limit: number): Payment[] {
    const staleBefore = now - lockTtlMs;
    const rows = getDb()
      .prepare(
        `SELECT * FROM payments
         WHERE status = 'PROCESSING'
           AND locked_at IS NOT NULL
           AND locked_at < ?
         ORDER BY locked_at ASC
         LIMIT ?`
      )
      .all(staleBefore, limit) as PaymentRow[];
    return rows.map(rowToPayment);
  },

  appendEvent(
    paymentId: string,
    eventType: string,
    fromStatus: PaymentStatus | null,
    toStatus: PaymentStatus | null,
    metadata?: Record<string, unknown> | null
  ): void {
    getDb()
      .prepare(
        `INSERT INTO payment_events (payment_id, event_type, from_status, to_status, metadata, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(
        paymentId,
        eventType,
        fromStatus,
        toStatus,
        metadata ? JSON.stringify(metadata) : null,
        Date.now()
      );
  },

  listEvents(paymentId: string): PaymentEvent[] {
    const rows = getDb()
      .prepare(
        `SELECT id, payment_id, event_type, from_status, to_status, metadata, created_at
         FROM payment_events WHERE payment_id = ? ORDER BY id ASC`
      )
      .all(paymentId) as Array<{
      id: number;
      payment_id: string;
      event_type: string;
      from_status: PaymentStatus | null;
      to_status: PaymentStatus | null;
      metadata: string | null;
      created_at: number;
    }>;

    return rows.map((r) => ({
      id: r.id,
      paymentId: r.payment_id,
      eventType: r.event_type,
      fromStatus: r.from_status,
      toStatus: r.to_status,
      metadata: r.metadata ? JSON.parse(r.metadata) : null,
      createdAt: r.created_at,
    }));
  },

  countByStatus(): Record<PaymentStatus, number> {
    const rows = getDb()
      .prepare('SELECT status, COUNT(*) as c FROM payments GROUP BY status')
      .all() as Array<{ status: PaymentStatus; c: number }>;
    const out: Record<PaymentStatus, number> = {
      PENDING: 0,
      PROCESSING: 0,
      SUCCESS: 0,
      FAILED: 0,
    };
    for (const r of rows) out[r.status] = r.c;
    return out;
  },
};
