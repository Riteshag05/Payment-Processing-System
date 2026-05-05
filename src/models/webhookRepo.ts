import { getDb } from '../db';
import { WebhookEventRecord } from './types';

interface Row {
  id: string;
  payment_id: string | null;
  gateway_payment_id: string | null;
  event_type: string;
  payload: string;
  signature: string | null;
  processed: number;
  processed_at: number | null;
  error: string | null;
  received_at: number;
}

const fromRow = (r: Row): WebhookEventRecord => ({
  id: r.id,
  paymentId: r.payment_id,
  gatewayPaymentId: r.gateway_payment_id,
  eventType: r.event_type,
  payload: r.payload,
  signature: r.signature,
  processed: r.processed,
  processedAt: r.processed_at,
  error: r.error,
  receivedAt: r.received_at,
});

export const webhookRepo = {
  /**
   * Insert a webhook event with PRIMARY KEY = event_id. Returns false if a
   * duplicate (same event_id) was already recorded — webhook is deduped.
   */
  insertIfNew(p: {
    id: string;
    paymentId: string | null;
    gatewayPaymentId: string | null;
    eventType: string;
    payload: string;
    signature: string | null;
  }): boolean {
    const res = getDb()
      .prepare(
        `INSERT OR IGNORE INTO webhook_events
           (id, payment_id, gateway_payment_id, event_type, payload, signature, processed, received_at)
         VALUES (?, ?, ?, ?, ?, ?, 0, ?)`
      )
      .run(
        p.id,
        p.paymentId,
        p.gatewayPaymentId,
        p.eventType,
        p.payload,
        p.signature,
        Date.now()
      );
    return res.changes > 0;
  },

  markProcessed(id: string): void {
    getDb()
      .prepare('UPDATE webhook_events SET processed = 1, processed_at = ?, error = NULL WHERE id = ?')
      .run(Date.now(), id);
  },

  markError(id: string, err: string): void {
    getDb().prepare('UPDATE webhook_events SET error = ? WHERE id = ?').run(err, id);
  },

  get(id: string): WebhookEventRecord | null {
    const row = getDb().prepare('SELECT * FROM webhook_events WHERE id = ?').get(id) as
      | Row
      | undefined;
    return row ? fromRow(row) : null;
  },

  listForPayment(paymentId: string): WebhookEventRecord[] {
    const rows = getDb()
      .prepare('SELECT * FROM webhook_events WHERE payment_id = ? ORDER BY received_at ASC')
      .all(paymentId) as Row[];
    return rows.map(fromRow);
  },

  listUnprocessed(limit = 50): WebhookEventRecord[] {
    const rows = getDb()
      .prepare('SELECT * FROM webhook_events WHERE processed = 0 ORDER BY received_at ASC LIMIT ?')
      .all(limit) as Row[];
    return rows.map(fromRow);
  },
};
