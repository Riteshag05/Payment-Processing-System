import { CircuitBreaker } from '../src/services/circuitBreaker';
import { CircuitOpenError } from '../src/utils/errors';

describe('CircuitBreaker', () => {
  it('opens after the failure threshold and rejects immediately', async () => {
    const cb = new CircuitBreaker('test', {
      failureThreshold: 3,
      successThreshold: 1,
      timeoutMs: 1000,
    });

    const failing = () => Promise.reject(new Error('boom'));

    for (let i = 0; i < 3; i += 1) {
      await expect(cb.execute(failing)).rejects.toThrow('boom');
    }
    expect(cb.getState()).toBe('OPEN');
    await expect(cb.execute(failing)).rejects.toThrow(CircuitOpenError);
  });

  it('moves OPEN -> HALF_OPEN after timeout, then CLOSED on success', async () => {
    let now = 1000;
    const cb = new CircuitBreaker('test', {
      failureThreshold: 1,
      successThreshold: 1,
      timeoutMs: 100,
      now: () => now,
    });

    await expect(cb.execute(() => Promise.reject(new Error('x')))).rejects.toThrow();
    expect(cb.getState()).toBe('OPEN');

    now += 200;
    expect(cb.getState()).toBe('HALF_OPEN');

    await cb.execute(() => Promise.resolve('ok'));
    expect(cb.getState()).toBe('CLOSED');
  });

  it('a failure in HALF_OPEN re-opens the breaker', async () => {
    let now = 1000;
    const cb = new CircuitBreaker('test', {
      failureThreshold: 1,
      successThreshold: 2,
      timeoutMs: 100,
      now: () => now,
    });

    await expect(cb.execute(() => Promise.reject(new Error('x')))).rejects.toThrow();
    now += 200;
    expect(cb.getState()).toBe('HALF_OPEN');

    await expect(cb.execute(() => Promise.reject(new Error('y')))).rejects.toThrow('y');
    expect(cb.getState()).toBe('OPEN');
  });
});
