import { getDb } from '../db';
import { IdempotencyRecord } from './types';

interface Row {
  key: string;
  request_hash: string;
  payment_id: string;
  response_body: string | null;
  response_status: number | null;
  created_at: number;
  expires_at: number;
}

const fromRow = (r: Row): IdempotencyRecord => ({
  key: r.key,
  requestHash: r.request_hash,
  paymentId: r.payment_id,
  responseBody: r.response_body,
  responseStatus: r.response_status,
  createdAt: r.created_at,
  expiresAt: r.expires_at,
});

export const idempotencyRepo = {
  /**
   * Atomically reserve an idempotency key. Returns:
   *  - { inserted: true } if this caller now owns the key.
   *  - { inserted: false, existing } if the key already exists (caller should
   *    compare request hashes and return the cached response).
   */
  reserve(
    key: string,
    requestHash: string,
    paymentId: string,
    ttlSeconds: number
  ): { inserted: boolean; existing: IdempotencyRecord | null } {
    const db = getDb();
    const now = Date.now();
    const expiresAt = now + ttlSeconds * 1000;

    try {
      db.prepare(
        `INSERT INTO idempotency_keys
           (key, request_hash, payment_id, response_body, response_status, created_at, expires_at)
         VALUES (?, ?, ?, NULL, NULL, ?, ?)`
      ).run(key, requestHash, paymentId, now, expiresAt);
      return { inserted: true, existing: null };
    } catch (err) {
      const existing = this.get(key);
      if (existing) return { inserted: false, existing };
      throw err;
    }
  },

  get(key: string): IdempotencyRecord | null {
    const row = getDb()
      .prepare('SELECT * FROM idempotency_keys WHERE key = ?')
      .get(key) as Row | undefined;
    if (!row) return null;
    if (row.expires_at < Date.now()) {
      this.delete(key);
      return null;
    }
    return fromRow(row);
  },

  saveResponse(key: string, status: number, body: string): void {
    getDb()
      .prepare(
        'UPDATE idempotency_keys SET response_status = ?, response_body = ? WHERE key = ?'
      )
      .run(status, body, key);
  },

  delete(key: string): void {
    getDb().prepare('DELETE FROM idempotency_keys WHERE key = ?').run(key);
  },

  purgeExpired(now = Date.now()): number {
    const res = getDb()
      .prepare('DELETE FROM idempotency_keys WHERE expires_at < ?')
      .run(now);
    return res.changes;
  },
};
