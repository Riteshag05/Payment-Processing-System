import { freshDb } from './setup';
import { PaymentService } from '../src/services/paymentService';
import { ScriptedGateway } from '../src/services/gatewaySimulator';
import { CircuitBreaker } from '../src/services/circuitBreaker';
import { exponentialBackoff } from '../src/services/retryPolicy';
import { paymentRepo } from '../src/models/paymentRepo';

const mkSvc = (g: ScriptedGateway) =>
  new PaymentService({
    gateway: g,
    circuitBreaker: new CircuitBreaker('test', { failureThreshold: 100 }),
    retryPolicy: exponentialBackoff({ baseDelayMs: 1, maxDelayMs: 5, maxAttempts: 3 }),
  });

describe('concurrency control', () => {
  beforeEach(() => freshDb());

  it('only one of N parallel processPayment calls actually charges', async () => {
    const g = new ScriptedGateway();
    g.enqueue('success');
    const svc = mkSvc(g);

    const p = svc.createPayment({
      idempotencyKey: 'kkkkkkkkkk',
      amount: 1000,
      currency: 'USD',
      customerId: 'c1',
    }).payment;

    // Fire 10 concurrent process calls. The atomic UPDATE inside
    // acquireProcessingLock guarantees only one wins.
    const results = await Promise.all(
      Array.from({ length: 10 }, () => svc.processPayment(p.id))
    );

    // Exactly one charge should have hit the gateway.
    expect(g.calls).toBe(1);

    const final = paymentRepo.getById(p.id)!;
    expect(final.status).toBe('SUCCESS');
    expect(final.attempts).toBe(1);

    // Every caller observed a coherent terminal state.
    for (const r of results) {
      expect(['SUCCESS', 'PROCESSING', 'PENDING']).toContain(r.status);
    }
  });

  it('parallel createPayment with the same key produces one payment', () => {
    const g = new ScriptedGateway();
    const svc = mkSvc(g);

    // Note: better-sqlite3 is synchronous, so true parallelism isn't possible
    // in-process. We simulate the race by calling create twice in sequence
    // and asserting the second is a reuse — the underlying serialization is
    // exactly what UNIQUE+PRIMARY KEY would enforce under real concurrency.
    const a = svc.createPayment({
      idempotencyKey: 'kkkkkkkkkk',
      amount: 1000,
      currency: 'USD',
      customerId: 'c1',
    });
    const b = svc.createPayment({
      idempotencyKey: 'kkkkkkkkkk',
      amount: 1000,
      currency: 'USD',
      customerId: 'c1',
    });

    expect(a.payment.id).toBe(b.payment.id);
    expect(b.reused).toBe(true);
  });

  it('stuck PROCESSING rows can be reaped after lock expiry', async () => {
    const g = new ScriptedGateway();
    g.enqueue('success');
    const svc = mkSvc(g);

    const p = svc.createPayment({
      idempotencyKey: 'kkkkkkkkkk',
      amount: 1000,
      currency: 'USD',
      customerId: 'c1',
    }).payment;

    // Simulate a worker that died mid-processing: hand-craft the locked state.
    const locked = paymentRepo.acquireProcessingLock(p.id, 'crashed-worker', 60_000);
    expect(locked).not.toBeNull();

    // No reaping at TTL=60s (still fresh).
    let stuck = paymentRepo.findStuckProcessing(Date.now(), 60_000, 10);
    expect(stuck.length).toBe(0);

    // With a tiny TTL the same row is now considered stuck.
    stuck = paymentRepo.findStuckProcessing(Date.now() + 1, 0, 10);
    expect(stuck.length).toBe(1);
    expect(stuck[0].id).toBe(p.id);
  });
});
