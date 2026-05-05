import { freshDb } from './setup';
import { PaymentService } from '../src/services/paymentService';
import { ScriptedGateway } from '../src/services/gatewaySimulator';
import { CircuitBreaker } from '../src/services/circuitBreaker';
import { exponentialBackoff } from '../src/services/retryPolicy';
import { WebhookService, signPayload } from '../src/services/webhookService';
import { paymentRepo } from '../src/models/paymentRepo';
import { ConflictError } from '../src/utils/errors';
import { config } from '../src/config';

// Use whatever secret config loaded with — the tests don't care about the
// value, only that signing and verifying both use the same one.
const SECRET = config.webhook.secret;

const mkSvc = () => {
  const g = new ScriptedGateway();
  const ps = new PaymentService({
    gateway: g,
    circuitBreaker: new CircuitBreaker('test'),
    retryPolicy: exponentialBackoff({ baseDelayMs: 1, maxDelayMs: 5, maxAttempts: 3 }),
  });
  return { ps, ws: new WebhookService(ps), g };
};

const create = (ps: PaymentService) =>
  ps.createPayment({
    idempotencyKey: 'kkkkkkkkkk',
    amount: 1000,
    currency: 'USD',
    customerId: 'c1',
  }).payment;

describe('webhook handling', () => {
  beforeEach(() => freshDb());

  it('applies a payment.succeeded webhook to a pending payment', () => {
    const { ps, ws } = mkSvc();
    const p = create(ps);

    const body = JSON.stringify({
      event_id: 'evt_1',
      event_type: 'payment.succeeded',
      gateway_payment_id: 'gw_xyz',
      payment_id: p.id,
      occurred_at: Date.now(),
      data: { status: 'SUCCESS' },
    });
    const sig = signPayload(body, SECRET);
    const result = ws.process(body, sig, JSON.parse(body));

    expect(result.applied).toBe(true);
    expect(result.duplicate).toBe(false);
    expect(paymentRepo.getById(p.id)!.status).toBe('SUCCESS');
  });

  it('deduplicates a webhook delivered twice', () => {
    const { ps, ws } = mkSvc();
    const p = create(ps);

    const payload = {
      event_id: 'evt_dup',
      event_type: 'payment.succeeded' as const,
      gateway_payment_id: 'gw_xyz',
      payment_id: p.id,
      occurred_at: Date.now(),
      data: { status: 'SUCCESS' as const },
    };
    const body = JSON.stringify(payload);
    const sig = signPayload(body, SECRET);

    const r1 = ws.process(body, sig, payload);
    const r2 = ws.process(body, sig, payload);

    expect(r1.duplicate).toBe(false);
    expect(r2.duplicate).toBe(true);
    // status didn't flip-flop
    expect(paymentRepo.getById(p.id)!.status).toBe('SUCCESS');
  });

  it('rejects an invalid signature', () => {
    const { ps, ws } = mkSvc();
    const p = create(ps);
    const payload = {
      event_id: 'evt_bad',
      event_type: 'payment.succeeded' as const,
      gateway_payment_id: 'gw_xyz',
      payment_id: p.id,
      occurred_at: Date.now(),
      data: { status: 'SUCCESS' as const },
    };
    const body = JSON.stringify(payload);
    expect(() => ws.process(body, 't=1,v1=deadbeef', payload)).toThrow();
  });

  it('rejects a conflicting webhook against a terminal payment', () => {
    const { ps, ws } = mkSvc();
    const p = create(ps);

    const ok = {
      event_id: 'evt_ok',
      event_type: 'payment.succeeded' as const,
      gateway_payment_id: 'gw_xyz',
      payment_id: p.id,
      occurred_at: Date.now(),
      data: { status: 'SUCCESS' as const },
    };
    const okBody = JSON.stringify(ok);
    ws.process(okBody, signPayload(okBody, SECRET), ok);

    const bad = {
      event_id: 'evt_bad',
      event_type: 'payment.failed' as const,
      gateway_payment_id: 'gw_xyz',
      payment_id: p.id,
      occurred_at: Date.now(),
      data: { status: 'FAILED' as const, failure_reason: 'mystery' },
    };
    const badBody = JSON.stringify(bad);
    expect(() => ws.process(badBody, signPayload(badBody, SECRET), bad)).toThrow(ConflictError);
    expect(paymentRepo.getById(p.id)!.status).toBe('SUCCESS');
  });

  it('parks a webhook for an unknown payment instead of crashing', () => {
    const { ws } = mkSvc();
    const payload = {
      event_id: 'evt_orphan',
      event_type: 'payment.succeeded' as const,
      gateway_payment_id: 'gw_unknown',
      occurred_at: Date.now(),
      data: { status: 'SUCCESS' as const },
    };
    const body = JSON.stringify(payload);
    const result = ws.process(body, signPayload(body, SECRET), payload);
    expect(result.applied).toBe(false);
    expect(result.reason).toBe('unknown_payment');
  });

  it('handles an early callback that arrives before the worker runs', () => {
    const { ps, ws } = mkSvc();
    const p = create(ps);
    expect(p.status).toBe('PENDING');

    const payload = {
      event_id: 'evt_early',
      event_type: 'payment.succeeded' as const,
      gateway_payment_id: 'gw_xyz',
      payment_id: p.id,
      occurred_at: Date.now(),
      data: { status: 'SUCCESS' as const },
    };
    const body = JSON.stringify(payload);
    ws.process(body, signPayload(body, SECRET), payload);

    expect(paymentRepo.getById(p.id)!.status).toBe('SUCCESS');
  });
});
