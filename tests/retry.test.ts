import { freshDb } from './setup';
import { PaymentService } from '../src/services/paymentService';
import { ScriptedGateway } from '../src/services/gatewaySimulator';
import { CircuitBreaker } from '../src/services/circuitBreaker';
import { exponentialBackoff } from '../src/services/retryPolicy';
import { paymentRepo } from '../src/models/paymentRepo';

const mkSvc = (g: ScriptedGateway, maxAttempts = 3) =>
  new PaymentService({
    gateway: g,
    circuitBreaker: new CircuitBreaker('test', { failureThreshold: 100 }),
    retryPolicy: exponentialBackoff({ baseDelayMs: 1, maxDelayMs: 5, maxAttempts }),
  });

const create = (svc: PaymentService, key = 'kkkkkkkkkk') =>
  svc.createPayment({
    idempotencyKey: key,
    amount: 1000,
    currency: 'USD',
    customerId: 'c1',
    maxAttempts: 3,
  }).payment;

describe('retry behavior', () => {
  beforeEach(() => freshDb());

  it('eventually succeeds after transient failures', async () => {
    const g = new ScriptedGateway();
    g.enqueue('failure', 'timeout', 'success');
    const svc = mkSvc(g, 3);
    const p = create(svc);

    let cur = await svc.processPayment(p.id);
    expect(cur.status).toBe('PENDING');
    expect(cur.attempts).toBe(1);

    cur = await svc.processPayment(p.id);
    expect(cur.status).toBe('PENDING');
    expect(cur.attempts).toBe(2);

    cur = await svc.processPayment(p.id);
    expect(cur.status).toBe('SUCCESS');
    expect(cur.attempts).toBe(3);
    expect(g.calls).toBe(3);
  });

  it('moves to FAILED after exhausting maxAttempts', async () => {
    const g = new ScriptedGateway();
    g.enqueue('failure', 'failure', 'failure', 'failure');
    const svc = mkSvc(g, 3);
    const p = create(svc);

    await svc.processPayment(p.id);
    await svc.processPayment(p.id);
    const final = await svc.processPayment(p.id);

    expect(final.status).toBe('FAILED');
    expect(final.attempts).toBe(3);
    expect(g.calls).toBe(3);
  });

  it('records every attempt as an event', async () => {
    const g = new ScriptedGateway();
    g.enqueue('failure', 'success');
    const svc = mkSvc(g, 3);
    const p = create(svc);

    await svc.processPayment(p.id);
    await svc.processPayment(p.id);

    const events = paymentRepo.listEvents(p.id);
    const types = events.map((e) => e.eventType);
    expect(types).toContain('CREATED');
    expect(types).toContain('PROCESSING_STARTED');
    expect(types).toContain('RETRY_SCHEDULED');
    expect(types).toContain('GATEWAY_SUCCESS');
  });

  it('schedules next_retry_at into the future after a failure', async () => {
    const g = new ScriptedGateway();
    g.enqueue('failure');
    const svc = mkSvc(g, 3);
    const p = create(svc);

    const before = Date.now();
    const after = await svc.processPayment(p.id);
    expect(after.status).toBe('PENDING');
    expect(after.nextRetryAt).not.toBeNull();
    expect(after.nextRetryAt!).toBeGreaterThanOrEqual(before);
  });
});
