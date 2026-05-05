import { MockPaymentGateway } from '../src/services/gatewaySimulator';
import { GatewayFailureError, GatewayTimeoutError } from '../src/utils/errors';

describe('MockPaymentGateway', () => {
  it('returns success deterministically when successRate=1', async () => {
    const g = new MockPaymentGateway({
      successRate: 1,
      failureRate: 0,
      timeoutRate: 0,
      minLatencyMs: 1,
      maxLatencyMs: 2,
      timeoutMs: 100,
      enableGatewayIdempotency: false,
    });
    const r = await g.charge({
      paymentId: 'p1',
      amount: 100,
      currency: 'USD',
      customerId: 'c1',
      idempotencyKey: 'k1',
    });
    expect(r.kind).toBe('success');
  });

  it('throws GatewayFailureError when failureRate=1', async () => {
    const g = new MockPaymentGateway({
      successRate: 0,
      failureRate: 1,
      timeoutRate: 0,
      minLatencyMs: 1,
      maxLatencyMs: 2,
      timeoutMs: 100,
      enableGatewayIdempotency: false,
    });
    await expect(
      g.charge({
        paymentId: 'p1',
        amount: 100,
        currency: 'USD',
        customerId: 'c1',
        idempotencyKey: 'k1',
      })
    ).rejects.toBeInstanceOf(GatewayFailureError);
  });

  it('throws GatewayTimeoutError when timeoutRate=1', async () => {
    const g = new MockPaymentGateway({
      successRate: 0,
      failureRate: 0,
      timeoutRate: 1,
      minLatencyMs: 1,
      maxLatencyMs: 2,
      timeoutMs: 20,
      enableGatewayIdempotency: false,
    });
    await expect(
      g.charge({
        paymentId: 'p1',
        amount: 100,
        currency: 'USD',
        customerId: 'c1',
        idempotencyKey: 'k1',
      })
    ).rejects.toBeInstanceOf(GatewayTimeoutError);
  });

  it('returns the same result for the same idempotencyKey when enabled', async () => {
    const g = new MockPaymentGateway({
      successRate: 1,
      failureRate: 0,
      timeoutRate: 0,
      minLatencyMs: 1,
      maxLatencyMs: 2,
      timeoutMs: 100,
      enableGatewayIdempotency: true,
    });
    const a = await g.charge({
      paymentId: 'p1',
      amount: 100,
      currency: 'USD',
      customerId: 'c1',
      idempotencyKey: 'same',
    });
    const b = await g.charge({
      paymentId: 'p1',
      amount: 100,
      currency: 'USD',
      customerId: 'c1',
      idempotencyKey: 'same',
    });
    expect(a).toEqual(b);
  });
});
