import { freshDb } from './setup';
import { PaymentService } from '../src/services/paymentService';
import { ScriptedGateway } from '../src/services/gatewaySimulator';
import { CircuitBreaker } from '../src/services/circuitBreaker';
import { exponentialBackoff } from '../src/services/retryPolicy';
import { IdempotencyConflictError } from '../src/utils/errors';

const mkService = () =>
  new PaymentService({
    gateway: new ScriptedGateway(),
    circuitBreaker: new CircuitBreaker('test'),
    retryPolicy: exponentialBackoff({ baseDelayMs: 1, maxDelayMs: 1, maxAttempts: 1 }),
  });

describe('idempotency', () => {
  beforeEach(() => freshDb());

  it('returns the same payment for repeated requests with the same key', () => {
    const svc = mkService();
    const input = {
      idempotencyKey: 'key-aaaaaaaa',
      amount: 1000,
      currency: 'USD',
      customerId: 'c1',
    };
    const a = svc.createPayment(input);
    const b = svc.createPayment(input);
    expect(b.payment.id).toBe(a.payment.id);
    expect(a.reused).toBe(false);
    expect(b.reused).toBe(true);
  });

  it('rejects same key with a different request body', () => {
    const svc = mkService();
    svc.createPayment({
      idempotencyKey: 'key-bbbbbbbb',
      amount: 1000,
      currency: 'USD',
      customerId: 'c1',
    });
    expect(() =>
      svc.createPayment({
        idempotencyKey: 'key-bbbbbbbb',
        amount: 9999, // changed
        currency: 'USD',
        customerId: 'c1',
      })
    ).toThrow(IdempotencyConflictError);
  });

  it('treats key reuse with semantically-equivalent body as the same request', () => {
    const svc = mkService();
    const a = svc.createPayment({
      idempotencyKey: 'key-cccccccc',
      amount: 1000,
      currency: 'USD',
      customerId: 'c1',
      metadata: { foo: 1, bar: 2 },
    });
    const b = svc.createPayment({
      idempotencyKey: 'key-cccccccc',
      amount: 1000,
      currency: 'USD',
      customerId: 'c1',
      // key order shuffled — canonicalization should still produce same hash
      metadata: { bar: 2, foo: 1 },
    });
    expect(b.payment.id).toBe(a.payment.id);
  });
});
