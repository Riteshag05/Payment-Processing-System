/**
 * End-to-end demo: spins up the full system in-process, creates a batch of
 * payments with random characteristics, lets the worker drive them through
 * the gateway, and prints the final state.
 *
 * Run with:  npm run demo
 */
import { v4 as uuidv4 } from 'uuid';
import { useInMemoryDb } from '../src/db';
import { MockPaymentGateway } from '../src/services/gatewaySimulator';
import { CircuitBreaker } from '../src/services/circuitBreaker';
import { exponentialBackoff } from '../src/services/retryPolicy';
import { PaymentService } from '../src/services/paymentService';
import { PaymentQueue } from '../src/queue/paymentQueue';
import { paymentRepo } from '../src/models/paymentRepo';

async function main() {
  useInMemoryDb();

  const gateway = new MockPaymentGateway({
    successRate: 0.6,
    failureRate: 0.3,
    timeoutRate: 0.1,
    minLatencyMs: 5,
    maxLatencyMs: 30,
    timeoutMs: 200,
  });

  const paymentService = new PaymentService({
    gateway,
    circuitBreaker: new CircuitBreaker(gateway.name, { failureThreshold: 50 }),
    retryPolicy: exponentialBackoff({ baseDelayMs: 50, maxDelayMs: 200, maxAttempts: 3 }),
  });

  const queue = new PaymentQueue(paymentService, {
    concurrency: 8,
    pollIntervalMs: 50,
  });
  queue.start();

  const N = 30;
  for (let i = 0; i < N; i += 1) {
    paymentService.createPayment({
      idempotencyKey: `demo-${uuidv4()}`,
      amount: 100 * (i + 1),
      currency: 'USD',
      customerId: `cust_${i % 5}`,
      description: `Demo payment ${i}`,
    });
  }

  // Wait for the queue to settle. Polling on counts is fine for a demo.
  for (let i = 0; i < 50; i += 1) {
    await new Promise((r) => setTimeout(r, 200));
    const c = paymentRepo.countByStatus();
    if (c.PENDING === 0 && c.PROCESSING === 0) break;
  }

  await queue.stop();

  const counts = paymentRepo.countByStatus();
  // eslint-disable-next-line no-console
  console.log('\n=== DEMO RESULTS ===');
  // eslint-disable-next-line no-console
  console.log(JSON.stringify({ totalCreated: N, finalCounts: counts }, null, 2));
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error(err);
  process.exit(1);
});
