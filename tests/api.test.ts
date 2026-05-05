import request from 'supertest';
import { freshDb } from './setup';
import { buildApp } from '../src/api/server';
import { PaymentService } from '../src/services/paymentService';
import { WebhookService, signPayload } from '../src/services/webhookService';
import { ScriptedGateway } from '../src/services/gatewaySimulator';
import { CircuitBreaker } from '../src/services/circuitBreaker';
import { exponentialBackoff } from '../src/services/retryPolicy';
import { config } from '../src/config';

const SECRET = config.webhook.secret;

const mkApp = () => {
  const g = new ScriptedGateway();
  const ps = new PaymentService({
    gateway: g,
    circuitBreaker: new CircuitBreaker('test', { failureThreshold: 100 }),
    retryPolicy: exponentialBackoff({ baseDelayMs: 1, maxDelayMs: 1, maxAttempts: 1 }),
  });
  const ws = new WebhookService(ps);
  const app = buildApp({ paymentService: ps, webhookService: ws });
  return { app, g };
};

describe('HTTP API', () => {
  beforeEach(() => freshDb());

  it('rejects POST /payments without an Idempotency-Key', async () => {
    const { app } = mkApp();
    const res = await request(app)
      .post('/payments')
      .send({ amount: 100, currency: 'USD', customerId: 'c1' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('creates a payment, then is idempotent on replay', async () => {
    const { app } = mkApp();
    const body = { amount: 1000, currency: 'USD', customerId: 'c1' };

    const r1 = await request(app)
      .post('/payments')
      .set('Idempotency-Key', 'apikey-1234')
      .send(body);
    expect(r1.status).toBe(201);
    const id = r1.body.payment.id;

    const r2 = await request(app)
      .post('/payments')
      .set('Idempotency-Key', 'apikey-1234')
      .send(body);
    expect(r2.status).toBe(200);
    expect(r2.body.payment.id).toBe(id);
  });

  it('GET /payments/:id returns the payment and its events', async () => {
    const { app, g } = mkApp();
    g.enqueue('success');
    const r1 = await request(app)
      .post('/payments')
      .set('Idempotency-Key', 'apikey-9999')
      .send({ amount: 100, currency: 'USD', customerId: 'c1' });
    const id = r1.body.payment.id;

    await request(app).post(`/payments/${id}/process`);

    const r2 = await request(app).get(`/payments/${id}`);
    expect(r2.body.payment.status).toBe('SUCCESS');

    const r3 = await request(app).get(`/payments/${id}/events`);
    expect(r3.body.events.length).toBeGreaterThan(1);
  });

  it('accepts a signed webhook', async () => {
    const { app, g } = mkApp();
    g.enqueue('success');
    const r1 = await request(app)
      .post('/payments')
      .set('Idempotency-Key', 'apikey-web1')
      .send({ amount: 100, currency: 'USD', customerId: 'c1' });
    const id = r1.body.payment.id;

    const payload = {
      event_id: 'evt_api_1',
      event_type: 'payment.succeeded',
      gateway_payment_id: 'gw_x',
      payment_id: id,
      occurred_at: Date.now(),
      data: { status: 'SUCCESS' },
    };
    const body = JSON.stringify(payload);
    const sig = signPayload(body, SECRET);

    const res = await request(app)
      .post('/webhooks/gateway')
      .set('Content-Type', 'application/json')
      .set('X-Signature', sig)
      .send(body);
    expect(res.status).toBe(200);
    expect(res.body.applied).toBe(true);
  });

  it('rejects an unsigned webhook', async () => {
    const { app } = mkApp();
    const res = await request(app)
      .post('/webhooks/gateway')
      .send({ event_id: 'x', event_type: 'payment.succeeded', gateway_payment_id: 'g' });
    expect(res.status).toBe(400);
  });
});
