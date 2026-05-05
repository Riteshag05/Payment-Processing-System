import crypto from 'crypto';
import { config } from '../config';
import { webhookRepo } from '../models/webhookRepo';
import { paymentRepo } from '../models/paymentRepo';
import { WebhookPayload } from '../models/types';
import { ValidationError } from '../utils/errors';
import { logger } from '../utils/logger';
import { PaymentService } from './paymentService';

export interface WebhookProcessResult {
  duplicate: boolean;
  applied: boolean;
  paymentId: string | null;
  status: string | null;
  reason?: string;
}

/**
 * Verify HMAC-SHA256 signature.
 * Header format: "t=<unix_ms>,v1=<hex>"
 * Signing string: `${t}.${rawBody}`. Includes a 5-minute freshness window
 * to limit replay.
 */
export function verifySignature(
  rawBody: string,
  signatureHeader: string | undefined,
  secret = config.webhook.secret,
  toleranceMs = 5 * 60 * 1000
): { ok: true } | { ok: false; reason: string } {
  if (!signatureHeader) return { ok: false, reason: 'missing_signature' };
  const parts = signatureHeader.split(',').reduce<Record<string, string>>((acc, p) => {
    const [k, v] = p.split('=');
    if (k && v) acc[k.trim()] = v.trim();
    return acc;
  }, {});
  const t = Number(parts.t);
  const v1 = parts.v1;
  if (!Number.isFinite(t) || !v1) return { ok: false, reason: 'malformed_signature' };
  if (Math.abs(Date.now() - t) > toleranceMs) {
    return { ok: false, reason: 'stale_signature' };
  }
  const expected = crypto
    .createHmac('sha256', secret)
    .update(`${t}.${rawBody}`)
    .digest('hex');
  const a = Buffer.from(expected, 'hex');
  const b = Buffer.from(v1, 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { ok: false, reason: 'signature_mismatch' };
  }
  return { ok: true };
}

export function signPayload(rawBody: string, secret = config.webhook.secret): string {
  const t = Date.now();
  const v1 = crypto.createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  return `t=${t},v1=${v1}`;
}

export class WebhookService {
  constructor(private readonly paymentService: PaymentService) {}

  /**
   * Idempotently process an inbound webhook.
   *
   * Three classes of weirdness we handle:
   *  1. Duplicate delivery: same event_id arrives twice. We INSERT OR IGNORE
   *     into webhook_events and return early on the duplicate.
   *  2. Early callback: webhook arrives before our worker has even started
   *     processing (status still PENDING). We accept it and skip the worker
   *     run — the lock acquisition will then no-op because status is no
   *     longer PENDING.
   *  3. Conflicting state: gateway sends both a "succeeded" and a "failed"
   *     for the same payment. The first terminal one wins; the second is
   *     recorded but rejected as a conflict (logged as a real bug).
   */
  process(
    rawBody: string,
    signatureHeader: string | undefined,
    payload: WebhookPayload
  ): WebhookProcessResult {
    if (!payload.event_id || typeof payload.event_id !== 'string') {
      throw new ValidationError('event_id is required');
    }
    if (!payload.event_type) {
      throw new ValidationError('event_type is required');
    }
    if (!payload.gateway_payment_id && !payload.payment_id) {
      throw new ValidationError('gateway_payment_id or payment_id is required');
    }

    const sig = verifySignature(rawBody, signatureHeader);
    if (!sig.ok) {
      throw new ValidationError(`invalid signature: ${sig.reason}`);
    }

    // Resolve payment: prefer the internal id if the gateway echoed it back,
    // otherwise look it up by gateway_payment_id.
    let payment = payload.payment_id ? paymentRepo.getById(payload.payment_id) : null;
    if (!payment && payload.gateway_payment_id) {
      payment = paymentRepo.getByGatewayPaymentId(payload.gateway_payment_id);
    }

    const inserted = webhookRepo.insertIfNew({
      id: payload.event_id,
      paymentId: payment?.id ?? null,
      gatewayPaymentId: payload.gateway_payment_id ?? null,
      eventType: payload.event_type,
      payload: rawBody,
      signature: signatureHeader ?? null,
    });

    if (!inserted) {
      logger.info('webhook.duplicate', { eventId: payload.event_id });
      return { duplicate: true, applied: false, paymentId: payment?.id ?? null, status: null };
    }

    if (!payment) {
      // Early callback before we even have a record. Park it; a reconciliation
      // job (or a follow-up create) can pick it up later via gateway_payment_id.
      webhookRepo.markError(payload.event_id, 'unknown_payment');
      logger.warn('webhook.unknown_payment', {
        eventId: payload.event_id,
        gatewayPaymentId: payload.gateway_payment_id,
      });
      return {
        duplicate: false,
        applied: false,
        paymentId: null,
        status: null,
        reason: 'unknown_payment',
      };
    }

    const targetStatus = mapEventToStatus(payload);
    if (!targetStatus) {
      webhookRepo.markProcessed(payload.event_id);
      return {
        duplicate: false,
        applied: false,
        paymentId: payment.id,
        status: null,
        reason: 'no_status_change',
      };
    }

    try {
      const updated = this.paymentService.applyExternalStatus(payment.id, targetStatus, {
        gatewayPaymentId: payload.gateway_payment_id ?? payment.gatewayPaymentId ?? undefined,
        reason: payload.data?.failure_reason,
        source: 'webhook',
      });
      webhookRepo.markProcessed(payload.event_id);
      return {
        duplicate: false,
        applied: !!updated,
        paymentId: payment.id,
        status: updated?.status ?? payment.status,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'unknown';
      webhookRepo.markError(payload.event_id, message);
      throw err;
    }
  }
}

function mapEventToStatus(p: WebhookPayload) {
  if (p.event_type === 'payment.succeeded') return 'SUCCESS' as const;
  if (p.event_type === 'payment.failed') return 'FAILED' as const;
  return null;
}
