import path from 'path';

const num = (v: string | undefined, fallback: number) =>
  v === undefined || v === '' ? fallback : Number(v);

const float = (v: string | undefined, fallback: number) =>
  v === undefined || v === '' ? fallback : parseFloat(v);

export const config = {
  env: process.env.NODE_ENV ?? 'development',
  port: num(process.env.PORT, 3000),

  db: {
    path: process.env.DB_PATH ?? path.join(process.cwd(), 'data', 'payments.db'),
  },

  retry: {
    maxAttempts: num(process.env.MAX_RETRY_ATTEMPTS, 3),
    baseDelayMs: num(process.env.RETRY_BASE_DELAY_MS, 1000),
    maxDelayMs: num(process.env.RETRY_MAX_DELAY_MS, 30000),
  },

  idempotency: {
    ttlSeconds: num(process.env.IDEMPOTENCY_TTL_SECONDS, 86400),
  },

  worker: {
    concurrency: num(process.env.WORKER_CONCURRENCY, 4),
    pollIntervalMs: num(process.env.WORKER_POLL_INTERVAL_MS, 500),
  },

  gateway: {
    successRate: float(process.env.GATEWAY_SUCCESS_RATE, 0.7),
    failureRate: float(process.env.GATEWAY_FAILURE_RATE, 0.2),
    timeoutRate: float(process.env.GATEWAY_TIMEOUT_RATE, 0.1),
    minLatencyMs: num(process.env.GATEWAY_MIN_LATENCY_MS, 50),
    maxLatencyMs: num(process.env.GATEWAY_MAX_LATENCY_MS, 500),
    timeoutMs: num(process.env.GATEWAY_TIMEOUT_MS, 2000),
    webhookDelayMs: num(process.env.GATEWAY_WEBHOOK_DELAY_MS, 200),
  },

  circuitBreaker: {
    failureThreshold: num(process.env.CB_FAILURE_THRESHOLD, 5),
    successThreshold: num(process.env.CB_SUCCESS_THRESHOLD, 2),
    timeoutMs: num(process.env.CB_TIMEOUT_MS, 10000),
  },

  webhook: {
    secret: process.env.WEBHOOK_SECRET ?? 'dev-webhook-secret',
  },

  lock: {
    processingTtlMs: num(process.env.PROCESSING_LOCK_TTL_MS, 60000),
  },
} as const;

export type AppConfig = typeof config;
