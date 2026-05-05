export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly details?: unknown;

  constructor(message: string, statusCode = 500, code = 'INTERNAL_ERROR', details?: unknown) {
    super(message);
    this.name = this.constructor.name;
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
    Error.captureStackTrace?.(this, this.constructor);
  }
}

export class ValidationError extends AppError {
  constructor(message: string, details?: unknown) {
    super(message, 400, 'VALIDATION_ERROR', details);
  }
}

export class NotFoundError extends AppError {
  constructor(resource: string, id?: string) {
    super(`${resource}${id ? ` ${id}` : ''} not found`, 404, 'NOT_FOUND');
  }
}

export class ConflictError extends AppError {
  constructor(message: string, details?: unknown) {
    super(message, 409, 'CONFLICT', details);
  }
}

export class IdempotencyConflictError extends AppError {
  constructor(message = 'Idempotency key reused with a different request body') {
    super(message, 422, 'IDEMPOTENCY_CONFLICT');
  }
}

export class GatewayTimeoutError extends AppError {
  constructor(message = 'Gateway request timed out') {
    super(message, 504, 'GATEWAY_TIMEOUT');
  }
}

export class GatewayFailureError extends AppError {
  constructor(message = 'Gateway returned a failure', details?: unknown) {
    super(message, 502, 'GATEWAY_FAILURE', details);
  }
}

export class CircuitOpenError extends AppError {
  constructor(gateway: string) {
    super(`Circuit breaker is OPEN for gateway "${gateway}"`, 503, 'CIRCUIT_OPEN');
  }
}

export class RateLimitedError extends AppError {
  constructor(retryAfterMs: number) {
    super('Too many requests', 429, 'RATE_LIMITED', { retryAfterMs });
  }
}

export class StateTransitionError extends AppError {
  constructor(from: string, to: string) {
    super(`Illegal state transition: ${from} -> ${to}`, 409, 'INVALID_STATE_TRANSITION');
  }
}

export const isRetryable = (err: unknown): boolean => {
  if (err instanceof GatewayTimeoutError) return true;
  if (err instanceof GatewayFailureError) return true;
  if (err instanceof CircuitOpenError) return true;
  return false;
};
