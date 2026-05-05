import { freshDb } from './setup';
import { PaymentService } from '../src/services/paymentService';
import { ScriptedGateway } from '../src/services/gatewaySimulator';
import { CircuitBreaker } from '../src/services/circuitBreaker';
import { exponentialBackoff } from '../src/services/retryPolicy';
import { PaymentQueue } from '../src/queue/paymentQueue';
import { paymentRepo } from '../src/models/paymentRepo';

describe('PaymentQueue', () => {
  beforeEach(() => freshDb());

  it('drives a batch of payments to terminal states', async () => {
    const g = new ScriptedGateway();
    // Mix of outcomes
    for (let i = 0; i < 10; i += 1) g.enqueue('success');
    for (let i = 0; i < 5; i += 1) g.enqueue('failure');
    for (let i = 0; i < 5; i += 1) g.enqueue('success'); // for retries

    const ps = new PaymentService({
      gateway: g,
      circuitBreaker: new CircuitBreaker('test', { failureThreshold: 100 }),
      retryPolicy: exponentialBackoff({ baseDelayMs: 1, maxDelayMs: 5, maxAttempts: 3 }),
    });

    const queue = new PaymentQueue(ps, { concurrency: 4, pollIntervalMs: 5 });

    for (let i = 0; i < 15; i += 1) {
      ps.createPayment({
        idempotencyKey: `k-${i.toString().padStart(8, '0')}`,
        amount: 100 + i,
        currency: 'USD',
        customerId: 'c1',
        maxAttempts: 3,
      });
    }

    queue.start();
    // Spin until everything is terminal.
    const start = Date.now();
    while (Date.now() - start < 5000) {
      const c = paymentRepo.countByStatus();
      if (c.PENDING === 0 && c.PROCESSING === 0) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    await queue.stop();

    const counts = paymentRepo.countByStatus();
    expect(counts.PENDING).toBe(0);
    expect(counts.PROCESSING).toBe(0);
    expect(counts.SUCCESS + counts.FAILED).toBe(15);
  });

  it('reaps stuck PROCESSING rows back to PENDING', async () => {
    const g = new ScriptedGateway();
    g.enqueue('success');
    const ps = new PaymentService({
      gateway: g,
      circuitBreaker: new CircuitBreaker('test'),
      retryPolicy: exponentialBackoff({ baseDelayMs: 1, maxDelayMs: 5, maxAttempts: 3 }),
    });

    // Use a tiny lock TTL so the simulated stuck row immediately qualifies for reaping.
    const queue = new PaymentQueue(ps, {
      concurrency: 1,
      pollIntervalMs: 5,
      lockTtlMs: 1,
    });

    const p = ps.createPayment({
      idempotencyKey: 'kkkkkkkkkk',
      amount: 100,
      currency: 'USD',
      customerId: 'c1',
    }).payment;

    // Manually force a stuck PROCESSING.
    paymentRepo.acquireProcessingLock(p.id, 'dead-worker', 1);
    await new Promise((r) => setTimeout(r, 5));

    queue.start();
    const start = Date.now();
    while (Date.now() - start < 2000) {
      const cur = paymentRepo.getById(p.id)!;
      if (cur.status === 'SUCCESS') break;
      await new Promise((r) => setTimeout(r, 10));
    }
    await queue.stop();

    expect(paymentRepo.getById(p.id)!.status).toBe('SUCCESS');
  });
});
